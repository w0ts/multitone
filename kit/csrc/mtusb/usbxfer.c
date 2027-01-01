/* USB TRANSFER: a USB mode of our own with one fast channel (2026-12-25; the kit's since 2026-12-29). Measured on a Digitone
 * II: samples in at 5 to 7 MB/s, against 0.16 MB/s as SysEx. What a firmware gives it: usbxfer.h.
 *
 * Stock's USB MIDI device plus a vendor interface (bulk OUT 0x02, IN 0x82). Stock's mode word stays 2 (USB MIDI): while
 * xf_on is set, the speed hook (usbhook.c, or the firmware's own) puts xf_entry in stock's entry pointer before each SETUP. The mode is asked with
 * command 87, code 18 (usbtmp.c).
 *
 * Stage 1: a library sample's frames as raw blocks. 18 BEGIN and 20 END stay as they are; 101 START says that the frames
 * come on EP2. Each block is a 32-byte header (its own USB transfer), then its data, straight into one of two 64 KB
 * buffers. Who does what:
 *   the USB bottom half   xf_hdr_done, xf_data_done: check the header, post the data's descriptors, mark the buffer full
 *   our task (xf_main)    the sums, then the firmware's MT_XF_PUT (its library's bounds); the buffer is free again
 * With both buffers full nothing is posted: the controller NAKs and the host waits.
 *
 * Reading back (2026-12-28, the User: fast mode for "the big things": samples read back): 101 READ sector, count. Our task
 * reads the sectors into the same two buffers (only those MT_XF_MAY allows), sums them and posts the block on
 * EP2 IN: its 32-byte header (a short packet: its own transfer), then its data in packets of PIECE_IN; the host's reads take them in order. The
 * bottom half (xf_in_piece) frees a buffer when its last piece is gone; the task reads the next block into it. Nothing is
 * written; while it runs the firmware refuses its library's writes (xf_busy), as for a send. */
#include "usbxfer.h"

#define D
#define NOJT __attribute__((optimize("no-jump-tables")))

/* stock 1.12 */
#define DTD_QUEUE ((int (*)(u32, u32 *))0x40005A86u)        /* (pipe, descriptor): < 0 not queued; pipe 2 = EP2 OUT */
#define RETIRE    ((void (*)(u32))0x400059AAu)              /* a flushed pipe's descriptors freed */
#define REPLY     ((void (*)(u32, const void *))0x40005F30u)   /* (bytes, data): a control IN's data; data is copied */
#define MIDI_SETUP    ((void (*)(u32))0x400044B8u)
#define MIDI_TEARDOWN ((void (*)(void))0x4000436Eu)
#define TASK_CREATE ((void (*)(void *, void (*)(void), u32, void *, u32))0x400012C8u)   /* (tcb, entry, prio, stack, bytes) */
#define TASK_START  ((void (*)(void *))0x40001314u)
#define EV_WAIT   ((void (*)(void *))0x4000141Au)
#define EV_SIGNAL ((void (*)(void *))0x4000155Cu)
#define SETUP0    (*(volatile u32 *)0x4664BF10u)            /* bmRequestType, bRequest, wValue low, high */
#define SETUP1    (*(volatile u32 *)0x4664BF14u)            /* wIndex low, high, wLength low, high */
#define ENDPTPRIME (*(volatile u32 *)0xFC0B01B0u)
#define ENDPTFLUSH (*(volatile u32 *)0xFC0B01B4u)
#define ENDPTSTAT  (*(volatile u32 *)0xFC0B01B8u)
#define ENDPTCTRL2 (*(volatile u32 *)0xFC0B01C8u)
#define DQH(n)    ((volatile u32 *)(0x80000000u + 64u * (n)))
#define BLK_READ  ((int (*)(u32, u32, void *))0x4012C87Au)          /* (sector, bytes, buf) -> 0 ok */
/* stock's pipes (its tables 0x401d0a4c / 0x401d0a70): 0..3 EP0..3 OUT, 4..7 EP0..3 IN */
#define PIPE_OUT 2u
#define PIPE_IN  6u
#define EP2_OUT_BIT 0x00004u                                /* ENDPTFLUSH / ENDPTSTAT: EP2 OUT, EP2 IN */
#define EP2_IN_BIT  0x40000u
#define STALL_OUT 0x00001u                                  /* ENDPTCTRL2: RXS, TXS */
#define STALL_IN  0x10000u
#define TICKS     (*(volatile u32 *)0xFC07000Cu)            /* the free-running counter stock times itself with */
#define FRAMES    (*(volatile u32 *)0x4058F8D4u)            /* audio frames, 1,500 a second */
#define IDLE_FRAMES 15000u                                  /* 10 s: a send that took nothing for this long lost its host */
#define OWN_FRAMES  90000u                                  /* 60 s: our task owes the next step and never got to it */
#define END_OF_LIST 0xDEAD0001u

#define BLOCK   0x10000u
#define HDR     32u
#define PIECE_IN 64u                                        /* to the host: one packet a descriptor, and never more than the
        * controller's transmit buffer: 64 bytes an endpoint (HWTXBUF reads 0x80040604: 2^4 words). Of a larger packet the rest has to
        * come from RAM while it is on the wire. Measured on the DN2, 2026-12-30, one build: 64 bytes 41 MB read back right, 128 bytes
        * 2.6 MB right, 256 and 512 bytes stopped the whole controller (MIDI too) within 120 KB. Each is a short packet, so it ends the
        * host's transfer: the host asks once a packet */
#define IN_MAX  10u                                         /* of them queued at once */
#define PIECE   0x4000u                                     /* one descriptor: four whole pages */
#define ALIAS   0x08000000u                                 /* the uncached view of RAM */
#define BUF0    (MT_XF_BUF0)
#define BUF1    (MT_XF_BUF1)
#define STACK   (MT_XF_WORK)
#define STACK_BYTES 0x2000u
#define HDRBUF  (MT_XF_WORK + STACK_BYTES)
_Static_assert(!(BUF0 & 0xFFFu) && !(BUF1 & 0xFFFu) && !(STACK & 0xFFFu), "a descriptor's pages");

#define MAGIC   0x31305857u                                 /* 'WX01', little-endian on the wire */
#define KIND_DATA 1u                                        /* 2 COMMAND and 3 ELEKTRON: later stages */
#define VENDOR_MS 0x20u                                     /* bRequest: the Microsoft OS 2.0 set */
#define VENDOR_STATUS 0x21u

enum { X_IDLE = 0, X_RUN = 1, X_DONE = 2, X_ERROR = 3 };
/* 2026-12-28 (reconnect): 8 nothing came for 10 s (the host went away without unplugging: a closed page, a crash), 9 the
 * host enumerated the DN2 again (a bus reset, then SET_CONFIGURATION). Both leave no send open, so the next START works */
enum { E_NONE = 0, E_HEADER = 1, E_ORDER = 2, E_SHORT = 3, E_SUM = 4, E_WRITE = 5, E_NODTD = 6, E_ENDED = 7, E_IDLE = 8,
       E_RESET = 9, E_READ = 10 };                          /* 10: the +Drive refused a read (reading back) */
enum { B_FREE = 0, B_FILLING = 1, B_FULL = 2, B_SENT = 3 };

u32 xf_on D = 0;                                            /* the mode is on (usbtmp.c sets it) */
volatile u32 xf_state D = 0, xf_err D = 0;
/* 1: a flush did not end, so the controller may still hold EP2's descriptors and write into our buffers (2026-12-30). Until
 * the host enumerates the DN2 again EP2 is off, its descriptors stay out of the pool, no transfer starts and the library is
 * not written (xf_busy) */
static volatile u32 xf_dead D = 0;
static volatile u32 b_state[2] D = {0, 0};
static u32 b_len[2] D = {0, 0}, b_at[2] D = {0, 0}, b_s1[2] D = {0, 0}, b_s2[2] D = {0, 0};
static u32 fill D = 0, take D = 0;                          /* the buffer filled next, written next */
static u32 total D = 0, asked D = 0, got D = 0;             /* the sample's bytes, the bytes headers named, this block's bytes */
static u32 seq D = 0, dry D = 0;
static u32 rd D = 0, r_first D = 0;                         /* reading back: 1, its first sector */
static volatile u32 done D = 0, writing D = 0;
static u32 wr_ticks D = 0, wr_worst D = 0;
static u32 t_made D = 0;
static volatile u32 seen D = 0;                             /* FRAMES | 1 at the send's last sign of life (its START, a block) */
static u32 tcb[24] D = {0};
static u32 event[2] D = {0, 0};

static u32 irq_off(void)
{
    u32 sr;
    __asm__ volatile("move.w %%sr, %0\n\tmove.w #0x2700, %%sr" : "=d"(sr) : : "cc", "memory");
    return sr;
}

static void irq_back(u32 sr) { __asm__ volatile("move.w %0, %%sr" : : "d"(sr) : "cc", "memory"); }

static void cache_push(u32 a, u32 n)
{
    for (u32 e = a + n; a < e; a += 16u)
        __asm__ volatile("cpushl %%dc, (%0)" : : "a"(a) : "memory");
}

/* -- receiving: the USB bottom half ------------------------------------------------------------------------------------- */

static void fail(u32 why)
{
    if (xf_state != X_RUN)
        return;
    xf_err = why;
    xf_state = X_ERROR;
    ENDPTCTRL2 |= rd ? STALL_IN : STALL_OUT;                /* EP2 stalls: the host's next transfer fails at once */
}

/* our own transfer descriptors, used in turn: none taken from stock's pool of 32, and one completed rests before its next use (Linux'
 * drivers/usb/chipidea/udc.c keeps the last one back: the controller may still look at it) */
#define DTDS 24u                                            /* at most 10 are queued: one rests for 14 others before its next use */
#define DTD_AT(k) (HDRBUF + 0x80u + 64u * (k))
_Static_assert(!((MT_XF_WORK + STACK_BYTES) & 63u), "a descriptor's 64 bytes");
static volatile u32 dtd_used D = 0;                         /* a bit each */
static u32 dtd_next D = 0;

static void dtd_done(u32 *t)                                /* stock calls it for a completed or flushed one, before its callback */
{
    dtd_used &= ~(1u << ((((u32)t - ALIAS) - DTD_AT(0)) >> 6 & 31u));
}

static int post(u32 pipe, u32 at, u32 n, void (*cb)(int, u32))
{
    u32 bit = 1u << dtd_next, *t = (u32 *)(DTD_AT(dtd_next) + ALIAS);
    if (dtd_used & bit)
        return -1;
    for (u32 k = 0; k < 16u; k++)
        t[k] = 0;
    t[0] = END_OF_LIST;
    t[1] = n << 16 | 0x80u;
    for (u32 k = 0; k < 5u; k++)
        t[2 + k] = at + ALIAS + 0x1000u * k;
    t[8] = n;
    t[9] = (u32)cb;
    t[14] = (u32)dtd_done;
    dtd_used |= bit;
    if (DTD_QUEUE(pipe, t) < 0) {
        dtd_used &= ~bit;
        return -1;
    }
    dtd_next = dtd_next + 1u < DTDS ? dtd_next + 1u : 0u;
    return 0;
}

static void xf_hdr_done(int n, u32 buf);

/* the next header, if a block is still to come and its buffer is free (the bottom half, or with interrupts off) */
static void next_header(void)
{
    if (xf_state != X_RUN || asked >= total || b_state[fill] != B_FREE)
        return;
    b_state[fill] = B_FILLING;
    if (post(PIPE_OUT, HDRBUF, HDR, xf_hdr_done) != 0)
        fail(E_NODTD);
}

static void xf_data_done(int n, u32 buf)
{
    (void)buf;
    if (xf_state != X_RUN)
        return;
    u32 left = b_len[fill] - got, want = left < PIECE ? left : PIECE;
    if (n != (int)want) {
        fail(E_SHORT);
        return;
    }
    got += want;
    seen = FRAMES | 1u;
    if (got < b_len[fill])
        return;
    b_state[fill] = B_FULL;
    fill ^= 1u;
    EV_SIGNAL(event);
    next_header();
}

static void xf_hdr_done(int n, u32 buf)
{
    const u8 *h = (const u8 *)(HDRBUF + ALIAS);
    (void)buf;
    if (xf_state != X_RUN)
        return;
    u32 at = le32(h + 12), len = le32(h + 16);
    if (n != (int)HDR || le32(h) != MAGIC || le32(h + 4) != KIND_DATA) {
        fail(E_HEADER);
        return;
    }
    if (le32(h + 8) != seq || at != asked || len != (total - asked < BLOCK ? total - asked : BLOCK)) {
        fail(E_ORDER);
        return;
    }
    b_at[fill] = at;
    b_len[fill] = len;
    b_s1[fill] = le32(h + 20);
    b_s2[fill] = le32(h + 24);
    got = 0;
    seen = FRAMES | 1u;
    seq++;
    asked += len;
    u32 to = fill ? BUF1 : BUF0;
    for (u32 k = 0; k < len; k += PIECE)
        if (post(PIPE_OUT, to + k, len - k < PIECE ? len - k : PIECE, xf_data_done) != 0) {
            fail(E_NODTD);
            return;
        }
}

/* -- writing: our task -------------------------------------------------------------------------------------------------- */

/* two running sums over the block's big-endian words (a short last word filled with zeros) */
static int sums_ok(u32 k, const u32 *p)
{
    u32 a = 0, b = 0;
    for (u32 n = (b_len[k] + 3u) >> 2; n; n--) {
        a += *p++;
        b += a;
    }
    return a == b_s1[k] && b == b_s2[k];
}

static void write_one(u32 k)
{
    u8 *p = (u8 *)(k ? BUF1 : BUF0);
    u32 e = E_NONE, t = 0;
    for (u32 z = b_len[k]; z & 511u; z++)
        p[z] = 0;
    if (!sums_ok(k, (const u32 *)p))
        e = E_SUM;
    else if (!dry) {
        t = TICKS;
        if (MT_XF_PUT(b_at[k], b_len[k], p) != 0)
            e = E_WRITE;
        t = TICKS - t;
    }
    if (dry || e)
        cache_push((u32)p, BLOCK);                          /* (stock's block write pushes the lines itself) */
    u32 sr = irq_off();
    wr_ticks += t;
    if (t > wr_worst)
        wr_worst = t;
    if (e)
        fail(e);
    else if (xf_state == X_RUN) {
        seen = FRAMES | 1u;
        done += b_len[k];
        if (done == total)
            xf_state = X_DONE;
    }
    b_state[k] = B_FREE;
    next_header();
    irq_back(sr);
}

/* -- reading back: our task reads and posts, the bottom half frees --------------------------------------------------------- */

static u32 in_q D = 0, in_k D = 0, in_at D = 0, in_hdr D = 0;   /* queued now; the block being queued, how far, its header queued */

static void xf_in_hdr(int n, u32 buf);
static void xf_in_piece(int n, u32 buf);

/* the full blocks queued in order, a header, then its data a packet at a time, IN_MAX at most (interrupts off) */
static void in_more(void)
{
    while (xf_state == X_RUN && in_q < IN_MAX && b_state[in_k] == B_FULL) {
        u32 left = b_len[in_k] - in_at, n = left < PIECE_IN ? left : PIECE_IN;
        if (post(PIPE_IN, in_hdr ? (in_k ? BUF1 : BUF0) + in_at : HDRBUF + 64u * in_k, in_hdr ? n : HDR,
                 in_hdr ? xf_in_piece : xf_in_hdr) != 0) {
            if (!in_q)                                      /* (else the next one done tries again) */
                fail(E_NODTD);
            return;
        }
        in_q++;
        if (!in_hdr) {
            in_hdr = 1;
            continue;
        }
        in_at += n;
        if (in_at < b_len[in_k])
            continue;
        b_state[in_k] = B_SENT;
        in_k ^= 1u;
        in_at = in_hdr = 0;
    }
}

static void in_done(void)
{
    u32 sr = irq_off();
    if (in_q)
        in_q--;
    in_more();
    irq_back(sr);
}

static void xf_in_hdr(int n, u32 buf)
{
    (void)buf;
    if (xf_state != X_RUN || !rd)
        return;
    if (n != (int)HDR)
        fail(E_SHORT);
    else
        in_done();
}

/* a piece of block TAKE's data gone to the host, in order (one pipe) */
static void xf_in_piece(int n, u32 buf)
{
    (void)buf;
    if (xf_state != X_RUN || !rd)
        return;
    u32 left = b_len[take] - got, want = left < PIECE_IN ? left : PIECE_IN;
    if (n != (int)want) {
        fail(E_SHORT);
        return;
    }
    got += want;
    seen = FRAMES | 1u;
    if (got < b_len[take]) {
        in_done();
        return;
    }
    got = 0;
    done += b_len[take];
    b_state[take] = B_FREE;
    take ^= 1u;
    if (done == total)
        xf_state = X_DONE;
    in_done();
    EV_SIGNAL(event);
}

/* block K: its sectors read, summed and posted with its header (our task) */
static void read_one(u32 k)
{
    u32 at = asked, len = total - at < BLOCK ? total - at : BLOCK, e = E_NONE, a = 0, b = 0;
    u32 *p = (u32 *)(k ? BUF1 : BUF0), *h = (u32 *)(HDRBUF + 64u * k);
    cache_push((u32)p, len);                                /* no line of an earlier use over what the read brings */
    if (BLK_READ(r_first + at / 512u, len, p) != 0)
        e = E_READ;
    for (u32 n = 0; !e && n < len / 4u; n++) {
        a += p[n];
        b += a;
    }
    cache_push((u32)p, len);                                /* the controller reads RAM */
    put_le32((u8 *)h, MAGIC);                               /* little-endian on the wire, as the host's headers */
    put_le32((u8 *)h + 4, KIND_DATA);
    put_le32((u8 *)h + 8, seq);
    put_le32((u8 *)h + 12, at);
    put_le32((u8 *)h + 16, len);
    put_le32((u8 *)h + 20, a);
    put_le32((u8 *)h + 24, b);
    put_le32((u8 *)h + 28, 0);
    cache_push((u32)h, HDR);
    u32 sr = irq_off();
    if (e)
        fail(e);
    else if (xf_state == X_RUN) {
        b_len[k] = len;
        b_state[k] = B_FULL;
        seen = FRAMES | 1u;                                 /* from here on it is the host's turn */
        asked += len;
        seq++;
        in_more();
    }
    irq_back(sr);
}

static void xf_read_work(void)
{
    while (xf_state == X_RUN && asked < total && b_state[fill] == B_FREE) {
        writing = 1;
        read_one(fill);
        fill ^= 1u;
        writing = 0;
    }
}

void xf_work(void)                                          /* the full buffers, in order (its own function: the checks) */
{
    if (rd) {
        xf_read_work();
        return;
    }
    while (xf_state == X_RUN && b_state[take] == B_FULL) {
        writing = 1;
        write_one(take);
        take ^= 1u;
        writing = 0;
    }
}

void xf_main(void)
{
    for (;;) {
        EV_WAIT(event);
        xf_work();
    }
}

/* -- the mode ------------------------------------------------------------------------------------------------------------ */

/* EP2 emptied, both ways. Interrupts off, so the wait is bounded (2026-12-30): the controller ends a flush within a packet's
 * time (microseconds); one that has not after 1 ms never will, and waiting on would stop the whole DN2. By polls too, for a
 * counter that stands still */
#define FLUSH_TICKS 132000u                                 /* 1 ms of TICKS */
#define FLUSH_POLLS 50000u
static void flush_pipe(u32 bit, u32 pipe)                  /* (retired only when the controller has let go: xf_dead) */
{
    u32 t0 = TICKS, n = 0;
    do {
        if ((ENDPTPRIME | ENDPTSTAT) & bit)                 /* nothing primed: nothing to ask for (usbtmp.c ut_flush) */
            ENDPTFLUSH = bit;
        while ((ENDPTFLUSH & bit) && ++n < FLUSH_POLLS && TICKS - t0 < FLUSH_TICKS)
            ;
    } while (((ENDPTPRIME | ENDPTSTAT) & bit) && ++n < FLUSH_POLLS && TICKS - t0 < FLUSH_TICKS);
    if ((ENDPTFLUSH | ENDPTPRIME | ENDPTSTAT) & bit) {
        xf_dead = 1;
        mt_usb_held();
        ENDPTCTRL2 = 0;
    } else
        RETIRE(pipe);
}

static void flush_ep2(void)
{
    if (xf_dead)
        return;
    flush_pipe(EP2_OUT_BIT, PIPE_OUT);
    flush_pipe(EP2_IN_BIT, PIPE_IN);
}

static void end_all(void)
{
    if (xf_state == X_RUN) {
        xf_err = E_ENDED;
        xf_state = X_ERROR;
    }
    MT_XF_DROP();
}

/* a send still running here is the earlier connection's: stock's bus reset re-initialised the descriptor pool under it, so
 * nothing of it is posted any more. It ends (no send left open) and the host's next START begins again (2026-12-28) */
static void xf_setup(u32 config)
{
    if (xf_state == X_RUN) {
        xf_err = E_RESET;
        xf_state = X_ERROR;
        MT_XF_DROP();
    }
    MIDI_SETUP(config);
    /* a bus reset ends every transfer and rebuilds stock's pool. (A second SET_CONFIGURATION without one, once the controller
     * did let go: the descriptors kept back, 10 of 32 at most, return with the next bus reset) */
    xf_dead = ((ENDPTFLUSH | ENDPTSTAT) & (EP2_OUT_BIT | EP2_IN_BIT)) != 0;
    if (xf_dead) {
        ENDPTCTRL2 = 0;
        return;
    }
    for (u32 q = 4; q <= 5u; q++) {                         /* EP2 OUT, EP2 IN: 512 bytes, no zero-length packet */
        volatile u32 *h = DQH(q);
        h[0] = 0x22000000u;
        h[1] = 0;
        h[2] = END_OF_LIST;
        h[3] = 0;
        h[12] = 0;                                          /* stock's list head and tail */
        h[13] = 0;
    }
    ENDPTCTRL2 = 0x00C800C8u;                               /* both ways: bulk, enabled, data toggles reset */
}

static void xf_teardown(void)
{
    u32 sr = irq_off();
    end_all();
    flush_ep2();                                            /* while EP2 is on: one switched off first may never end its flush */
    ENDPTCTRL2 = 0;
    irq_back(sr);
    MIDI_TEARDOWN();
}

/* stock's USB MIDI configuration (0x402fc1ce, 0x65 bytes) with its function named and our interface after it */
#define STOCK_CFG ((const u8 *)0x402FC1CEu)
#define CFG_BYTES 0x84u
static u8 cfg[CFG_BYTES] D = {0};
static const u8 MIDI_FN[8] = {8, 11, 0, 2, 1, 1, 0, 0};
static const u8 OURS[23] = {9, 4, 2, 0, 2, 0xFF, 0, 0, 0, 7, 5, 0x02, 2, 0, 2, 0, 7, 5, 0x82, 2, 0, 2, 0};
_Static_assert(9u + sizeof MIDI_FN + 0x5Cu + sizeof OURS == CFG_BYTES, "the configuration");
/* USB 2.01 (a BOS is asked for) and the mode's own USB ID. XF_VID is the one constant to change: today the PROTOTYPE's
 * 0x1935 (Elektron's vendor ID, an unused product ID); the User chose a free pid.codes ID (2026-12-25), requested as
 * 0x1209:0x5758 (not granted yet), so only the vendor ID changes once it is granted. The host sides carry the same
 * value: Multitone site/manager/fastlink.js DEVICE, Wishes' app crates/wishmidi/src/fastusb.rs (its test/test_usb_id.py compares).
 * One ID for every Multitone firmware, so one page and one app know them all */
#define XF_VID 0x1935u
#define XF_PID 0x5758u
static const u8 DEVICE[18] = {18, 1, 0x01, 2, 0xEF, 2, 1, 64, XF_VID & 0xFFu, XF_VID >> 8, XF_PID & 0xFFu, XF_PID >> 8, 1, 0, 1, 2,
    3, 1};
u32 xf_entry[10] D = {(u32)xf_setup, (u32)xf_teardown, (u32)DEVICE, (u32)cfg, CFG_BYTES, 0, 0, 0x40287C08u, 9, 1};

/* before the mode's first SETUP (usbtmp.c) */
void xf_ready(void)
{
    u32 n = 0;
    for (u32 k = 0; k < 9u; k++)
        cfg[n++] = STOCK_CFG[k];
    for (u32 k = 0; k < sizeof MIDI_FN; k++)
        cfg[n++] = MIDI_FN[k];
    for (u32 k = 9; k < 0x65u; k++)
        cfg[n++] = STOCK_CFG[k];
    for (u32 k = 0; k < sizeof OURS; k++)
        cfg[n++] = OURS[k];
    cfg[2] = (u8)CFG_BYTES;
    cfg[3] = 0;
    cfg[4] = 3;
}

/* -- the control requests stock does not know --------------------------------------------------------------------------- */

#define MS_BYTES 178u
static const u8 BOS[33] = {5, 15, 33, 0, 1,
    28, 16, 5, 0, 0xDF, 0x60, 0xDD, 0xD8, 0x89, 0x45, 0xC7, 0x4C, 0x9C, 0xD2, 0x65, 0x9D, 0x9E, 0x64, 0x8A, 0x9F,
    0, 0, 3, 6, MS_BYTES, 0, VENDOR_MS, 0};
/* the set for Windows 8.1 and later; configuration 0; our function from interface 2: WINUSB; its interface GUID */
static const u8 MS_HEAD[46] = {10, 0, 0, 0, 0, 0, 3, 6, MS_BYTES, 0,  8, 0, 1, 0, 0, 0, 168, 0,  8, 0, 2, 0, 2, 0, 160, 0,
    20, 0, 3, 0, 'W', 'I', 'N', 'U', 'S', 'B', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0};
static const char MS_NAME[21] = "DeviceInterfaceGUIDs";
static const char MS_GUID[40] = "{6B0C2F5E-3D41-4C8A-9E57-1A7D20C4B863}\0";

static void reply_ms(u32 want)
{
    u8 b[MS_BYTES];
    u32 n = 0;
    for (; n < sizeof MS_HEAD; n++)
        b[n] = MS_HEAD[n];
    b[n++] = 132; b[n++] = 0; b[n++] = 4; b[n++] = 0;       /* a registry property: REG_MULTI_SZ */
    b[n++] = 7; b[n++] = 0; b[n++] = 42; b[n++] = 0;
    for (u32 k = 0; k < 21u; k++) {
        b[n++] = (u8)MS_NAME[k];
        b[n++] = 0;
    }
    b[n++] = 80; b[n++] = 0;
    for (u32 k = 0; k < 40u; k++) {
        b[n++] = (u8)MS_GUID[k];
        b[n++] = 0;
    }
    REPLY(want < n ? want : n, b);
}

/* 32 bytes, little-endian: also command 101's answer */
u32 xf_status(u8 *b)
{
    b[0] = 1;                                               /* the format's version */
    b[1] = (u8)xf_state;
    b[2] = (u8)xf_err;
    b[3] = (u8)(xf_on | dry << 1 | rd << 2);
    put_le32(b + 4, total);
    put_le32(b + 8, asked);
    put_le32(b + 12, done);
    put_le32(b + 16, wr_ticks);
    put_le32(b + 20, wr_worst);
    put_le32(b + 24, BLOCK);
    put_le32(b + 28, TICKS);
    return 32u;
}

/* xf_request_hook (usbhook.S, or the firmware's own), the first instruction of stock's request handler -> 1: answered here */
int xf_request(void)
{
    if (!xf_on)
        return 0;
    u32 r = SETUP0, i = SETUP1, want = (i >> 8 & 0xFFu) | (i & 0xFFu) << 8;
    if (r == 0x8006000Fu) {                                 /* GET_DESCRIPTOR, BOS */
        REPLY(want < sizeof BOS ? want : sizeof BOS, BOS);
        return 1;
    }
    if (r >> 16 == (0xC000u | VENDOR_MS) && i >> 16 == 0x0700u) {   /* wIndex 7: the OS 2.0 set */
        reply_ms(want);
        return 1;
    }
    if (r >> 16 == (0xC100u | VENDOR_STATUS)) {
        u8 b[32];
        u32 n = xf_status(b);
        REPLY(want < n ? want : n, b);
        return 1;
    }
    return 0;
}

/* -- command 101 (the firmware's receiver, the MIDI task): op 0 STATUS, 1 START flags (bit 0: received and dropped), 2 STOP,
 *    3 READ u32 sector, u32 count (2026-12-28: COUNT sectors from SECTOR on EP2 IN; READ 11's bounds) -------------------- */

int xf_busy(void) { return xf_state == X_RUN || writing || (xf_on && xf_dead); }

/* (2027-01-01) the next step is ours: a full buffer waits to be written, or a free one to be read into. The host is not silent then, it
 * waits for us. Our task is below the UI's, and a screen that changes more than the panel's serial line takes keeps the UI
 * in stock's writer (0x4000220c, a loop without a wait): measured on a DN2, a task below it got no turn for 11 s. So the host's
 * 10 s do not count then. A limit stays, or a task that never runs again would hold the library and the mode's lease for good */
static int our_turn(void)
{
    return rd ? asked < total && b_state[fill] == B_FREE : b_state[take] == B_FULL;
}

/* usbtmp.c ut_poll, once a UI pass: a send that took nothing for 10 s lost its host without an unplug (a closed or reloaded
 * page, a crashed browser). It ends as STOP ends it, so its BEGIN does not hold the library, the lease's switch back or the
 * next page's START (2026-12-28) */
void xf_poll(void)
{
    if (xf_state != X_RUN || writing || (int)(FRAMES - seen) < (int)IDLE_FRAMES)
        return;
    u32 sr = irq_off();                                     /* (asked again: a block may have come meanwhile) */
    if (xf_state == X_RUN && !writing && (int)(FRAMES - seen) >= (int)(our_turn() ? OWN_FRAMES : IDLE_FRAMES)) {
        xf_err = E_IDLE;
        xf_state = X_ERROR;
        MT_XF_DROP();
        flush_ep2();
        if (!xf_dead)
            ENDPTCTRL2 |= rd ? STALL_IN : STALL_OUT;        /* stalled, as after an error: a late transfer fails at once */
    }
    irq_back(sr);
}

/* a send (READING 0) or a read back begun: both pipes empty, nothing of an earlier one left -> 1; 0: EP2 does not let go */
static int begin_run(u32 bytes, u32 reading, u32 first, u32 dry_run)
{
    if (!t_made) {
        t_made = 1;
        TASK_CREATE(tcb, xf_main, 4u, (void *)STACK, STACK_BYTES);
        TASK_START(tcb);
    }
    cache_push(BUF0, BLOCK);                                /* no line of an earlier use may land on what USB writes */
    cache_push(BUF1, BLOCK);
    cache_push(HDRBUF, 128u + 64u * DTDS);
    u32 sr = irq_off();
    flush_ep2();
    if (xf_dead) {
        irq_back(sr);
        return 0;
    }
    dtd_used = 0;                                           /* (EP2 is empty) */
    b_state[0] = b_state[1] = B_FREE;
    fill = take = asked = got = seq = done = wr_ticks = wr_worst = 0;
    in_q = in_k = in_at = in_hdr = 0;
    total = bytes;
    rd = reading;
    r_first = first;
    dry = dry_run;
    seen = FRAMES | 1u;
    xf_err = E_NONE;
    xf_state = X_RUN;
    if (!rd)
        next_header();
    irq_back(sr);
    return 1;
}

NOJT u32 xf_rx(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st)
{
    u32 op = n >= 4u ? rq[3] : 0xFFu, bytes = 0;
    if (op == 1u && n == 5u) {
        if (!xf_on || xf_busy() || !MT_XF_OPEN(&bytes)) {
            *st = 4;
            return r + xf_status(rp + r);
        }
        if (!begin_run(bytes, 0u, 0u, rq[4] & 1u)) {
            MT_XF_DROP();
            *st = 4;
        }
    } else if (op == 3u && n == 12u) {
        u32 sector = le32(rq + 4), count = le32(rq + 8), why = !xf_on || xf_busy() ? 4u : (u32)MT_XF_MAY(sector, count);
        if (why || count > 0x7FFFFFu) {                     /* (a count's bytes in a u32) */
            *st = (u8)(why ? why : 1u);
            return r + xf_status(rp + r);
        }
        if (begin_run(512u * count, 1u, sector, 0u))
            EV_SIGNAL(event);                               /* our task reads the first two blocks */
        else
            *st = 4;
    } else if (op == 2u && n == 4u) {
        u32 sr = irq_off();
        end_all();
        if (xf_on)
            flush_ep2();
        irq_back(sr);
    } else if (op != 0u || n != 4u)
        *st = 2;
    return r + xf_status(rp + r);
}
