/* The debug monitor (test channel command 80, docs/design/system/debug-monitor.md): a few generic primitives and a
 * layer of reads on the existing test channel (devtest.c). Stage 1 (2026-11-28), a TEST BUILD only.
 *
 *   PEEK    read up to 8 ranges in one request, anywhere readable (RAM, SRAM, the TDM window, the peripheral
 *           registers: those with a flag), never the read-sensitive ones that eat data (eSDHC data port, the
 *           interrupt controller's IACK registers).
 *   POKE    write 1..16 bytes into RAM the stock firmware keeps its state in. Armed with the destructive flag.
 *   CALL    run a function of the stock code or of ours, from the UI task (dt_poll), with up to 4 arguments.
 *           Armed with the destructive flag. The result is read with CALLRES.
 *   DUMP    one command, `DUMP id arg`: a structured block that describes itself (its field table: name, type, width,
 *           count, address, stride), then the values. Reads only, no arming. Each dump is a small C function
 *           (dump_*, below); a new one is one more row of dumps[] and its fields.
 *   DSP     the read-only DSP mailbox: a request word for the SHARC and its reply (the carrier addresses are
 *           MBX_ON, 0 = this build has no DSP peek: the sub-command answers status 2).
 *   LOG     the last 32 pokes and calls with their addresses and values (the TRACE ring has them too, 16 bits).
 *
 * Nothing here writes flash, the +Drive, the eSDHC, the code of stock or of ours, or the monitor's own words: wr_ok()
 * is the one list of what POKE may write, rd_class() the one of what PEEK and DUMP may read. Audit those two.
 *
 * The state lives in the tail of the profiler's RAM extent (PROF_RAM + MON_AT, already claimed in rammap for the
 * whole of PROF_RAM): no new RAM claim. It is set up on first use (a magic word: that RAM is not cleared at boot). */
#include "devtest.h"

#define NOJT __attribute__((optimize("no-jump-tables")))

#include "monitor.h"

#define NOJT __attribute__((optimize("no-jump-tables")))

/* ---- what may be read and written ---- */
int within(u32 a, u32 n, u32 lo, u32 hi)
{
    return a >= lo && a < hi && n <= hi - a;
}

int overlaps(u32 a, u32 n, u32 lo, u32 hi)
{
    return a < hi && a + n > lo;
}

/* peripheral blocks whose reads have no side effect, known from our own code's reads of them: the DMA timers, the
 * interrupt controllers (below their IACK registers), the eDMA, the USB device controller */
static int mbar_safe(u32 a, u32 n)
{
    return within(a, n, 0xFC070000u, 0xFC080000u) || within(a, n, 0xFC044000u, 0xFC046000u)
        || within(a, n, 0xFC0B0000u, 0xFC0B1000u)
        || within(a, n, 0xFC048000u, INTC0_IACK) || within(a, n, 0xFC04C000u, INTC1_IACK);
}

u32 rd_class(u32 a, u32 n)
{
    if (n == 0 || a + n < a)
        return RD_OUT;
    if (within(a, n, SDRAM_LO, SDRAM_HI) || within(a, n, SRAM_LO, SRAM_HI) || within(a, n, TDM_LO, TDM_HI))
        return RD_OK;
    if (!within(a, n, MBAR_LO, MBAR_HI))
        return RD_OUT;
    if (overlaps(a, n, SDHC_DATA, SDHC_DATA + 4u) || overlaps(a, n, INTC0_IACK, INTC0_IACK + IACK_LEN)
        || overlaps(a, n, INTC1_IACK, INTC1_IACK + IACK_LEN))
        return RD_NEVER;
    return mbar_safe(a, n) ? RD_OK : RD_SENS;
}

/* ---- POKE: named regions, one selected at a time, and the never-writable list ----------------------------------
 * POKE writes only inside the region the host SELECTed (sub 8) while armed with the destructive flag; the selection ends at
 * DISARM / the auto-disarm / REMOTE CONTROL off (it belongs to one arm: dt_arm_gen) and SEL_SECONDS after the select or the
 * last poke. Two independent lists decide: `never` first (nothing selected can reach it: flash, the boot window, stock's
 * image and vectors, our chunk with its .data, the mods' RAM, everything above the SRAM: all peripherals, the eSDHC, the
 * flash controller, DMA and the interrupt controllers), then the selected region's ranges. The regions are all inside
 * SDRAM or the SRAM, so even an error in `never` cannot reach a peripheral or the flash; `never` is checked against
 * every region by test (scripts/emu_monitor.py) so the two cannot drift. */
#define F_SAVED 1u                               /* project data: the next SAVE may write it to the +Drive */
#define F_REBOOT 2u                              /* stock's live state: a bad value can crash or reboot the unit */
#define F_OTHER 4u                               /* may hold saved objects not listed (songs, settings): not known one by one */
#define P0 0x4121998Cu                           /* the patterns: 128 x 122,478 B (csrc/livectl/seq.c); they end where the kits begin */
#define KIT0 0x4210D08Cu                         /* the kits: 128 x 23,921 B */
#define KITS_END 0x423F890Cu
#define PRJ_LO 0x42432A00u                       /* the project settings object (0x42432A61 ...: UI track, song, mode, quantise) */
#define PRJ_HI 0x42432C00u

struct region { u8 id, flags; char name[8]; u8 n; u32 r[4][2]; };
static const struct region regions[] = {
    {1, 0,                 "SCRATCH", 1, {{SCRATCH_LO, SCRATCH_LO + SCRATCH_BYTES}}},
    {2, F_REBOOT | F_OTHER, "STOCKRAM", 3, {{STOCK_HI, P0}, {KITS_END, PRJ_LO}, {PRJ_HI, BSS_HI}}},
    {3, F_REBOOT,          "SRAM",    1, {{SRAM_LO, SRAM_HI}}},
    {4, F_SAVED,           "KITS",    1, {{KIT0, KITS_END}}},
    {5, F_SAVED,           "PATTERNS", 1, {{P0, KIT0}}},
    {6, F_SAVED,           "PROJECT", 1, {{PRJ_LO, PRJ_HI}}},
};
#define NREGIONS (sizeof regions / sizeof regions[0])

struct never { char name[8]; u32 lo, hi; };
static const struct never nevers[] = {           /* a range overlapping any of these is refused, whatever is selected */
    {"BOOTFLSH", 0x00000000u, 0x40000000u},      /* flash, its XIP window, the boot ROM and the bootstrap/recovery area below SDRAM */
    {"STOCKIMG", 0x40000000u, STOCK_HI},         /* stock's image: vectors, code, rodata, tables */
    {"MODSRAM1", BSS_HI, SCRATCH_LO},            /* the mods' RAM above stock's BSS (but the scratch) */
    {"MODSRAM2", SCRATCH_LO + SCRATCH_BYTES, SDRAM_HI},
    {"DMAWIN",   SDRAM_HI, SRAM_LO},             /* the aliases and DMA windows above SDRAM (the TDM buffers) */
    {"ABOVESRM", SRAM_HI, 0xFFFFFFFFu},          /* every peripheral: eSDHC, flash controller, DMA, interrupt controllers, MBAR */
};
#define NNEVERS (sizeof nevers / sizeof nevers[0])

static const struct region *region_of(u32 id)
{
    for (u32 k = 0; k < NREGIONS; k++)
        if (regions[k].id == id)
            return &regions[k];
    return 0;
}

enum { W_OK, W_NEVER, W_NOSEL, W_OUT };          /* wr_class(): writable, never writable, no region selected, outside the selected one */

static int never_hit(u32 a, u32 n)
{
    if (a + n < a || a + n == 0xFFFFFFFFu)       /* wraps or touches the last byte */
        return 1;
    if (overlaps(a, n, (u32)__image_start, (u32)__image_end))
        return 1;                                /* our chunk: code, rodata, .data (the arm state, the switches) */
    for (u32 k = 0; k < NNEVERS; k++)
        if (overlaps(a, n, nevers[k].lo, nevers[k].hi))
            return 1;
    return 0;
}

static u32 wr_class(u32 a, u32 n)
{
    if (n == 0 || n > POKE_MAX || never_hit(a, n))
        return W_NEVER;
    const struct region *g = region_of(M->sel_id);
    u32 secs = SEL_SECONDS * dt_tps();
    if (!g || M->sel_gen != dt_arm_gen() || !(dt_state_bits() & 2u) || dt_now() - M->sel_at > secs) {
        M->sel_id = 0;
        return W_NOSEL;
    }
    for (u32 k = 0; k < g->n; k++)
        if (within(a, n, g->r[k][0], g->r[k][1]))
            return W_OK;
    return W_OUT;
}

/* CALL: a stock function (even address inside its image) or one of ours (inside our text) */
static int call_ok(u32 f)
{
    return (f & 1u) == 0 && (within(f, 2, STOCK_LO, STOCK_HI) || within(f, 2, (u32)__image_start, (u32)__text_end));
}

static void init(void)
{
    if (M->magic == MON_MAGIC)
        return;
    volatile u32 *p = (volatile u32 *)M;         /* volatile: the compiler must not turn the loop into a memset call */
    for (u32 k = 0; k < sizeof(struct mon) / 4u; k++)
        p[k] = 0;
    M->magic = MON_MAGIC;
}

static inline u32 irq_off(void)
{
    u32 sr;
    __asm__ volatile ("move.w %%sr, %0\n\tmove.w #0x2700, %%sr" : "=d"(sr) : : "memory");
    return sr;
}

static inline void irq_restore(u32 sr)
{
    __asm__ volatile ("move.w %0, %%sr" : : "d"(sr) : "memory");
}

static void log_add(u32 kind, u32 addr, u32 val)
{
    struct logent *e = &M->log[M->log_n % LOG_N];
    e->tick = dt_now();
    e->kind = kind;
    e->addr = addr;
    e->val = val;
    M->log_n++;
}

static void refused(u32 sub, u32 why, u8 *st, u32 status)
{
    *st = (u8)status;
    dt_trace(TR_MONREF, sub, why);
}

/* ---- PEEK ------------------------------------------------------------------------------------------------ */
/* request: u8 sub=1, u8 flags (bit 0: read-sensitive peripheral registers allowed), u8 n (1..8), n x (u32 address, u8 length)
 * reply data: u8 n, then n x (u8 status 0 ok / 4 never / 6 not mapped / 9 needs the sensitive flag, u8 length, bytes) */
static u32 do_peek(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st)
{
    u32 flags = n >= 6 ? rq[4] : 0, cnt = n >= 6 ? rq[5] : 0;
    if (n < 6 || cnt < 1 || cnt > PEEK_RANGES || n < 6u + 5u * cnt || (flags & ~1u)) {
        *st = ST_ARGS;
        return r;
    }
    u32 total = 1;
    for (u32 j = 0; j < cnt; j++) {              /* the whole reply must fit, checked before any read */
        u32 len = rq[6 + 5 * j + 4];
        if (len < 1 || len > PEEK_MAX) {
            *st = ST_ARGS;
            return r;
        }
        total += 2 + len;
    }
    if (total > 151u) {
        *st = ST_ARGS;
        return r;
    }
    rp[r++] = (u8)cnt;
    for (u32 j = 0; j < cnt; j++) {
        u32 a = get32(rq + 6 + 5 * j), len = rq[6 + 5 * j + 4];
        u32 c = rd_class(a, len), s = c == RD_OK || (c == RD_SENS && (flags & 1u)) ? 0u
                                    : c == RD_NEVER ? 4u : c == RD_SENS ? 9u : 6u;
        rp[r++] = (u8)s;
        rp[r++] = (u8)(s ? 0u : len);
        if (s) {
            dt_trace(TR_MONREF, 1, s == 4u ? 4u : s == 9u ? 4u : 1u);
            continue;
        }
        for (u32 k = 0; k < len; k++)
            rp[r++] = rd8(a + k);
    }
    return r;
}

/* ---- POKE ------------------------------------------------------------------------------------------------ */
/* request: u8 sub=2, u8 len (1..16), u8 flags (0), u32 address, len bytes. Armed with the destructive flag.
 * reply data: u32 address, u8 len, the old bytes */
static u32 do_poke(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st)
{
    u32 len = n >= 7 ? rq[4] : 0;
    if (n < 11 || len < 1 || len > POKE_MAX || n < 10u + len || rq[5] != 0) {
        *st = ST_ARGS;
        return r;
    }
    u32 a = get32(rq + 6), bits = dt_state_bits();
    if (!(bits & 2u)) {
        refused(2, 2, st, ST_UNARMED);
        return r;
    }
    if (!(bits & 1u)) {
        refused(2, 3, st, ST_REFUSED);
        return r;
    }
    u32 w = wr_class(a, len);
    if (w != W_OK) {
        refused(2, 1, st, w == W_NEVER ? ST_REFUSED : w == W_NOSEL ? ST_NOSEL : ST_RANGE);
        if (w == W_NEVER)
            dt_trace(TR_MONREF, 2, 5);           /* why 5: on the never-writable list */
        return r;
    }
    M->sel_at = dt_now();                        /* a poke keeps its region selected */
    dt_touch();
    put32(rp + r, a); r += 4;
    rp[r++] = (u8)len;
    u32 old = 0;
    for (u32 k = 0; k < len; k++) {
        rp[r++] = rd8(a + k);
        if (k < 4)
            old = old << 8 | rp[r - 1];
    }
    const u8 *src = rq + 10;
    if (len == 1) {
        *(volatile u8 *)a = src[0];
    } else if (len == 2 && !(a & 1u)) {
        *(volatile u16 *)a = (u16)((u32)src[0] << 8 | src[1]);
    } else if (len == 4 && !(a & 3u)) {
        *(volatile u32 *)a = get32(src);
    } else {                                      /* not one access: the bytes one by one, interrupts masked */
        u32 sr = irq_off();
        for (u32 k = 0; k < len; k++)
            *(volatile u8 *)(a + k) = src[k];
        irq_restore(sr);
    }
    log_add(TR_POKE, a, get32(src));
    dt_trace(TR_POKE, len, a & 0xFFFFu);
    (void)old;
    return r;
}

/* ---- CALL ------------------------------------------------------------------------------------------------ */
/* request: u8 sub=3, u8 nargs (0..4), u32 function, nargs x u32. Armed with the destructive flag. Queued: dt_poll (the
 * UI task) runs it. reply data: u8 state, u32 seq */
static u32 do_call(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st)
{
    u32 na = n >= 5 ? rq[4] : 99;
    if (na > 4 || n < 9u + 4u * na) {
        *st = ST_ARGS;
        return r;
    }
    u32 f = get32(rq + 5), bits = dt_state_bits();
    if (!(bits & 2u)) {
        refused(3, 2, st, ST_UNARMED);
        return r;
    }
    if (!(bits & 1u)) {
        refused(3, 3, st, ST_REFUSED);
        return r;
    }
    if (!call_ok(f)) {
        refused(3, 1, st, ST_RANGE);
        return r;
    }
    if (M->call_state == CS_QUEUED || M->call_state == CS_RUNNING) {
        *st = ST_BUSY;
        return r;
    }
    dt_touch();
    M->call_fn = f;
    M->call_n = na;
    for (u32 k = 0; k < 4; k++)
        M->call_args[k] = k < na ? get32(rq + 9 + 4 * k) : 0;
    M->call_at = dt_now();
    M->call_seq++;
    M->call_state = CS_QUEUED;
    log_add(TR_CALL, f, na ? M->call_args[0] : 0);
    dt_trace(TR_CALL, na, f & 0xFFFFu);
    rp[r++] = CS_QUEUED;
    put32(rp + r, M->call_seq); r += 4;
    return r;
}

/* the function, as stock's code calls its own: arguments on the stack (cdecl), the result in d0 (a returned pointer
 * too: stock answers in d0, so a0 is read apart). d0, d1, a0, a1 are the callee's; the rest the callee keeps. */
static u32 NOJT call_now(u32 f, const u32 *a, u32 *a0out)
{
    u32 d0, a0v;
    __asm__ volatile (
        "move.l %[a3], -(%%sp)\n\t"
        "move.l %[a2], -(%%sp)\n\t"
        "move.l %[a1], -(%%sp)\n\t"
        "move.l %[a0], -(%%sp)\n\t"
        "jsr (%[fn])\n\t"
        "lea 16(%%sp), %%sp\n\t"
        "move.l %%a0, %[oa]\n\t"
        "move.l %%d0, %[od]\n\t"
        : [od] "=&d"(d0), [oa] "=&a"(a0v)
        : [fn] "a"(f), [a0] "r"(a[0]), [a1] "r"(a[1]), [a2] "r"(a[2]), [a3] "r"(a[3])
        : "d1", "a1", "cc", "memory");
    *a0out = a0v;
    return d0;
}

/* dt_poll (the UI task, once a UI pass): run the queued call. Not armed any more, not the UI task's level (an
 * interrupt mask set), or a stale request: cancelled. Never inside an interrupt: dt_poll is the UI task's. */
NOJT void mon_poll(void)
{
    if (M->magic != MON_MAGIC || M->call_state != CS_QUEUED)
        return;
    u32 sr;
    __asm__ volatile ("move.w %%sr, %0" : "=d"(sr));
    if (!(dt_state_bits() & 2u) || (sr & 0x0700u) != 0 || !call_ok(M->call_fn)) {
        M->call_state = CS_CANCELLED;
        dt_trace(TR_CALLEND, 1, 0);
        return;
    }
    M->call_state = CS_RUNNING;
    u32 t = DTCN0, a0;
    u32 d0 = call_now(M->call_fn, M->call_args, &a0);
    M->call_ticks = DTCN0 - t;
    M->call_d0 = d0;
    M->call_a0 = a0;
    M->call_state = CS_DONE;
    log_add(TR_CALLEND, M->call_fn, d0);
    dt_trace(TR_CALLEND, 0, d0 & 0xFFFFu);
}

/* ---- DSP: a request word for the SHARC and its reply ----------------------------------------------------- */
/* request: u8 sub=6, u8 op (0 STATUS, 1 REQUEST: u8 kind (0 memory, 1 stack, 2 registers), u32 address, u8 words (1..7), 2 READ).
 * REQUEST leaves two words for link.c (mbx_take), which sends them to the pool cell the DSP reads every block (dnfw.waverider.mbx,
 * as ampsw.asm reads its word): word 0 = seq << 16 | kind << 8 | words, word 1 = the address (kind 1: relative to the DSP's stack
 * pointer I7). The DSP (mbx.asm, once a block) puts the seq and the words in a buffer and the sample link's next idle packet
 * carries them (an MBX_MAGIC packet; smp_tdm hands it to mbx_in below). READ: status 5 until the answer's seq is the request's,
 * then the seq and the 7 words. The answer stays until READ takes it (MBX_HOLD, monitor.h: wr_ld's page shares the packet). */
/* link.c's smp_tdm: an MBX_MAGIC packet's units (the seq, then 7 words as low and high halves): the DSP's answer to the last request */
void mbx_in(const u16 *u)
{
    if (M->magic != MON_MAGIC)
        return;
    if (M->rep_hold > MBX_HOLD)                  /* (a word the struct did not have before this build: not ours) */
        M->rep_hold = 0;
    if (M->rep_hold && M->dsp_seq && M->rep_seq == M->dsp_seq && u[0] != M->rep_seq) {
        M->rep_hold--;                           /* the answer waits for READ: another packet (wr_ld's page) is dropped */
        return;
    }
    for (u32 k = 0; k < MBX_WORDS; k++)
        M->rep[k] = (u32)u[1 + 2 * k] | (u32)u[2 + 2 * k] << 16;
    M->rep_hold = M->dsp_seq && u[0] == M->dsp_seq ? MBX_HOLD : 0u;
    M->rep_seq = u[0];                           /* last: the seq says the words are whole */
}

static u32 do_dsp(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st)
{
    u32 op = n >= 5 ? rq[4] : 99;
    if (!MBX_ON || op > 2) {
        *st = ST_ARGS;
        return r;
    }
    if (op == 1) {
        if (n < 11 || rq[5] > 2 || rq[10] < 1 || rq[10] > MBX_WORDS) {
            *st = ST_ARGS;
            return r;
        }
        M->dsp_seq = (M->dsp_seq + 1u) & MBX_SEQ_MASK;   /* below 0x8000: never a page's seq (OUT_TAG) */
        if (!M->dsp_seq)
            M->dsp_seq = 1;
        M->rep_hold = 0;
        M->rep_seq = 0;                          /* the old answer is not this one's */
        M->mbx_req[1] = get32(rq + 6);
        M->mbx_req[0] = M->dsp_seq << 16 | (u32)rq[5] << 8 | rq[10];
        M->mbx_new = 1;                          /* link.c's next free packet sends it (mbx_take) */
    }
    put32(rp + r, M->dsp_seq); r += 4;
    if (op == 2) {
        if (M->rep_seq != M->dsp_seq || !M->dsp_seq) {
            *st = ST_BUSY;
            return r;
        }
        put32(rp + r, M->rep_seq); r += 4;       /* word 0 the seq it answers, then the 7 words */
        for (u32 k = 0; k < MBX_WORDS; k++) {
            put32(rp + r, M->rep[k]); r += 4;
        }
        M->rep_hold = 0;                         /* taken: the next page may replace it */
    }
    return r;
}

/* ---- SELECT ----------------------------------------------------------------------------------------------- */
/* request: u8 sub=8, u8 region id (0 clears). Armed with the destructive flag. One region at a time: a new select replaces the
 * old. reply data: u8 id, u8 flags (F_SAVED 1: the next SAVE may write it to the +Drive; F_REBOOT 2; F_OTHER 4), u8 n,
 * n x (u32 lo, u32 hi) */
static u32 do_select(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st)
{
    u32 id = n >= 5 ? rq[4] : 0xFFu, bits = dt_state_bits();
    const struct region *g = region_of(id);
    if (n < 5 || (id && !g)) {
        *st = ST_ARGS;
        return r;
    }
    if (!(bits & 2u)) {
        refused(8, 2, st, ST_UNARMED);
        return r;
    }
    if (!(bits & 1u)) {
        refused(8, 3, st, ST_REFUSED);
        return r;
    }
    dt_touch();
    M->sel_id = id;
    M->sel_gen = dt_arm_gen();
    M->sel_at = dt_now();
    dt_trace(TR_SELECT, id, 0);
    rp[r++] = (u8)id;
    rp[r++] = g ? g->flags : 0;
    rp[r++] = g ? g->n : 0;
    for (u32 k = 0; g && k < g->n; k++) {
        put32(rp + r, g->r[k][0]); r += 4;
        put32(rp + r, g->r[k][1]); r += 4;
    }
    return r;
}

/* link.c (the UI/MIDI side's packet sender): the request waiting for the DSP, once; 0 when none or the monitor is not set up */
int mbx_take(u32 *w)
{
    if (M->magic != MON_MAGIC || !M->mbx_new)
        return 0;
    w[0] = M->mbx_req[0];
    w[1] = M->mbx_req[1];
    M->mbx_new = 0;
    return 1;
}

/* ---- LOG and INFO ---------------------------------------------------------------------------------------- */
static u32 do_log(const u8 *rq, u32 n, u8 *rp, u32 r)
{
    u32 total = M->log_n, from = n >= 8 ? get32(rq + 4) : 0;
    if (total - from > LOG_N || (int)(total - from) < 0)
        from = total - (total < LOG_N ? total : LOG_N);
    u32 m = total - from > 8u ? 8u : total - from;
    put32(rp + r, total); r += 4;
    put32(rp + r, from); r += 4;
    rp[r++] = (u8)m;
    for (u32 j = 0; j < m; j++) {
        const struct logent *e = &M->log[(from + j) % LOG_N];
        put32(rp + r, e->tick); r += 4;
        rp[r++] = (u8)e->kind;
        put32(rp + r, e->addr); r += 4;
        put32(rp + r, e->val); r += 4;
    }
    return r;
}

/* the command 80: request RQ (N bytes: seq, cmd, sub, ...), reply data from RP + R, ST the status byte */
NOJT u32 mon_rx(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st)
{
    init();
    u32 sub = n >= 4 ? rq[3] : 0xFFu;
    if (sub == 0) {                                /* INFO */
        put32(rp + r, 0x4D4F4E31u); r += 4;        /* 'MON1' */
        rp[r++] = 1;                               /* protocol */
        rp[r++] = (u8)PEEK_MAX;
        put16(rp + r, 0x3Fu & ~(MBX_ON ? 0u : 0x10u)); r += 2;   /* bits: 0 PEEK 1 POKE 2 CALL 3 DUMP 4 DSP 5 LOG */
        rp[r++] = (u8)mon_ndumps();
        rp[r++] = (u8)MBX_ON;
        put32(rp + r, M->call_state); r += 4;
        put32(rp + r, M->call_seq); r += 4;
        rp[r++] = (u8)NREGIONS;                    /* the regions POKE can be told to write: id, flags, name */
        for (u32 k = 0; k < NREGIONS; k++) {
            rp[r++] = regions[k].id;
            rp[r++] = regions[k].flags;
            for (u32 j = 0; j < 8; j++)
                rp[r++] = (u8)regions[k].name[j];
        }
    } else if (sub == 1) {
        r = do_peek(rq, n, rp, r, st);
    } else if (sub == 2) {
        r = do_poke(rq, n, rp, r, st);
    } else if (sub == 3) {
        r = do_call(rq, n, rp, r, st);
    } else if (sub == 4) {                         /* CALLRES: state, seq, d0, a0, ticks, age in panel ticks */
        rp[r++] = (u8)M->call_state;
        put32(rp + r, M->call_seq); r += 4;
        put32(rp + r, M->call_d0); r += 4;
        put32(rp + r, M->call_a0); r += 4;
        put32(rp + r, M->call_ticks); r += 4;
        put32(rp + r, dt_now() - M->call_at); r += 4;
    } else if (sub == 5) {
        r = mon_do_dump(rq, n, rp, r, st);
    } else if (sub == 6) {
        r = do_dsp(rq, n, rp, r, st);
    } else if (sub == 7) {
        r = do_log(rq, n, rp, r);
    } else if (sub == 8) {
        r = do_select(rq, n, rp, r, st);
    } else {
        *st = ST_ARGS;
    }
    return r;
}
