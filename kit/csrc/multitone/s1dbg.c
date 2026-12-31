/* Multitone stage 1's debug channel (the User, 2026-11-29: "Use the debug tools to find out. Add them to multitone if
 * needed"): Wishes' test channel (csrc/devtest/devtest.c, the SysEx commands 33..42 of docs/guides/tools/remote-ui-protocol.md,
 * the same wire format, the same code built with DT_STAGE1) on stage 1's stock 1.12, so tools/dn2tools (TestChannel,
 * Keys, the screen) and scripts/remote_yes.py work unchanged against "1.12 + MULTITONE": BUILDINFO, SWITCH, PEEK (the
 * whitelist of csrc/devtest/whitelist.c: the DDR 0x40000000..0x48000000 holds stock's state and stage 1's own,
 * mt1_state, mt1_mem, mt112_state, mt112_asked, the boot flags 0x40287a60), COUNTERS, TRACE, STATE, SCREEN (stock's
 * frame buffers), ARM and KEY with devtest.c's refuse() (SETTINGS refused, FUNC with a saving or clearing key refused,
 * unless armed with the destructive flag). No PROFILE, MONITOR or glass inversion (status 2; CAPS says so).
 *
 * Its own CODE chunk at S1DBG_LOAD (Wishes' C chunk's address: RAM stock 1.12 never writes, Wishes' rammap; stage 1
 * runs no Wishes, and a guest's own loader writes its chunk there after our reset), not in the kernel's 64 KiB, whose
 * room is the kernel's. The kernel finds it by its head (magic, version, the two entries inside the chunk) and calls:
 *   s1dbg_rx    from mt1_rx_any (s1rx.c), the SysEx router's hook in the MIDI task, for every message (head version
 *               3, 1.0.1): first the kernel's firmware receiver (7D 03, mt_rx) with the install's box phases around
 *               it (s1ipbox.c s1ip_rx); then, for every message it does not take, F0 00 20 3C 7D 01 from USB only (as
 *               Wishes' link.c smp_rx), the reply sent through stock's sender as the receiver's are; every other
 *               message goes on to stock; (2026-12-10) before all of it, 7D 03 command 16 (SIDECAR, s1sp.c), which
 *               the kernel has no room for;
 *   s1dbg_poll  from mt1_poll (s1member.c), the UI loop's redraw test, every pass and on every boot: devtest.c's
 *               dt_poll (the queued keys, their release, the auto-disarm), and s1type.c's keep-on-top of the
 *               kernel's question, the install's box (s1ip_poll); with a 0 screen, once from mt1_member_late on a
 *               member boot: the type guard's two sites patched;
 *               (2026-12-10) and the slot write's exit pointed at the empty sidecar's detour (s1sp.c);
 *   s1ip_screen from mt1_screen (s1rx.c), the UI loop's draw of its screen: stock's draw, then the install's box.
 * Inert unless a host talks to it: stock 1.12 has no REMOTE CONTROL setting, so the reads answer always (they change
 * nothing) and the keys only after the host's ARM handshake (a nonce, ten seconds to confirm), disarmed after ARMTIME
 * (300 s) without a command; nothing is armed at power-on. Nothing here writes flash or the frame; the +Drive writes
 * are the header recorder's sector (s1dbg_hlog below, head version 2), for the kernel's receiver, and (2026-12-10) a
 * saved slot's empty sidecar, one sector (s1sp.c). */
#include "../devtest/devtest.h"
#include "guest.h"
#include "s1.h"

#define S1DBG_MAGIC 0x4D544442u                   /* 'MTDB' (s1rx.c checks it before any call) */
#define S1DBG_VERSION 6u                  /* 6 (1.3.0): store, RESTART's (wstore.c); 5 (1.3.0): stop, STOP held with an erase scheduled; 4 (1.3.0): theirs, ERASE SAMPLES' look; 2 (2026-11-30): hlog, the header recorder; 3 (2026-12-05, 1.0.1): screen,
                                                   * and rx takes the firmware receiver's messages first (s1ipbox.c) */
#define RQ_MAX 160u
#define SX_LEN 6u

int s1dbg_rx(const u8 *msg, u32 len, u32 source);
int s1dbg_poll(void *screen);
void s1t_boot(void);                              /* s1type.c */
void s1t_poll(void *screen);
void s1dbg_hlog(u32 cmd, u32 slot, const u8 *rq);
int s1ip_rx(const u8 *msg, u32 len, u32 source);     /* s1ipbox.c: the install's box */
void s1sp_boot(void);                             /* s1sp.c: the sample sidecar (2026-12-10) */
u32 s1sp_cmd(const u8 *args, u32 n, u8 *out, u8 *st);
void s1ip_poll(void *screen);
void s1ip_screen(void *screen, void *canvas);
u32 s1_theirs(u32 sectors, u8 *buf, u32 *range);  /* s1theirs.c */
#include "wstore.h"                               /* mt_ws_store */
uint32_t mt_crc32(const void *p, uint32_t n);     /* csrc/mtdata/stamp.c's, bitwise (not the kernel's: that one needs mt_crc_init) */
/* RESTART asked for in stock 1.12 + Multitone: the pick starts afresh (the User, 2026-12-30): a pick given up after two
 * failed starts is tried again, twice at most as ever. Only a valid root that counts tries is written, only its pending
 * and tries. B: a sector stock's driver may fill by DMA. A failed read or write: the root stays, the reset goes on */
static void s1_afresh(u8 *b)
{
    struct mt1_root *r = (struct mt1_root *)b;
    if (((int (*)(u32, u32, void *))0x4012C87Au)(MT1_DRV_BASE, 512u, b))
        return;
    if (r->magic != MT1_MAGIC_ROOT || r->version != MT1_VERSION || r->crc != mt_crc32(r, sizeof *r - 4u)
        || !(r->pending | r->tries))
        return;
    r->pending = 0;
    r->tries = 0;
    r->crc = mt_crc32(r, sizeof *r - 4u);
    (void)((int (*)(u32, u32, const void *))0x4012CA60u)(MT1_DRV_BASE, 512u, b);
}

/* RESTART's store, the root's tries cleared, then the drive's lock, the panel link quiet and USB left (guest.h mt_usb_detach), as
 * guestrx.c mt_rx_poll does for a guest: a store that succeeds returns with interrupts masked and is always followed by the reset
 * there (its own lock and quiet end at once); one that is refused keeps USB and the interrupts */
static int s1_store(u8 *b)
{
    int st = mt_ws_store(b);
    if (!st) {
        s1_afresh(b);
        ((void (*)(u32))0x400015A0u)(0x4667BD00u);           /* guestrx.c MT_DRIVE_LOCK */
        ((void (*)(void))S1DBG_QUIET)();                     /* the kernel's mt1_panel_quiet */
        mt_usb_detach();
    }
    return st;
}
const char *s1_stop(u8 *b);                       /* s1stop.c */
extern u32 dt_rx(u32 cmd, const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st);

struct s1dbg_head {
    u32 magic, version;
    int (*rx)(const u8 *, u32, u32);
    int (*poll)(void *);
    void (*hlog)(u32, u32, const u8 *);
    void (*screen)(void *, void *);
    u32 (*theirs)(u32, u8 *, u32 *);
    const char *(*stop)(u8 *);
    int (*store)(u8 *);
};
const struct s1dbg_head s1dbg_head __attribute__((section(".text.entry"), used)) = {
    S1DBG_MAGIC, S1DBG_VERSION, s1dbg_rx, s1dbg_poll, s1dbg_hlog, s1ip_screen, s1_theirs, s1_stop, s1_store};

/* the header recorder for stage 1's receiver (hlrec.h; the User, 2026-11-30): the kernel's 64 KiB has no room for it.
 * Called from the kernel's hl_log (s1rx.c) in the MIDI task, before a slot header is cleared or written; its own
 * sector buffer. RQ: the request (its seq, the first two bytes); who 1 (stage 1), number 0 (stock 1.12), booted 0 */
#include "hlrec.h"
#ifdef MT1_SEC_HLOG                                  /* stock's block read fills it by DMA: outside the chunk (gen_multitone_code.py S1_SECS, 2026-12-12) */
static u8 *const hl_sec = (u8 *)MT1_SEC_HLOG;
#else
static u8 hl_sec[512] __attribute__((section(".data"), aligned(16)));
#endif

void s1dbg_hlog(u32 cmd, u32 slot, const u8 *rq)
{
    hl_record(hl_sec, cmd, slot, (u32)rq[0] << 8 | rq[1], 1u << 24);
}

/* what devtest.c takes from Wishes, as stage 1 has it */
u8 set_remote __attribute__((section(".data"))) = 1;    /* no USB CONFIG in stock 1.12: the reads always answer */
u8 ins_sel[16][2] __attribute__((section(".data")));    /* no inserts: STATE's 32 bytes are zero */

int smp_dsp_load(void)
{
    return 0;                                     /* (COUNTERS' DSP maximum stays 0: no sample link here) */
}

/* devtest.c's byte helpers: the Wishes chunk's one copy is sampler/link.c (room, 2026-12-05, 3fd8ea09), which this
 * chunk does not link, so stage 1's debug chunk carries its own (without them gen_multitone_code.py failed to link) */
void put32(u8 *p, u32 v)
{
    p[0] = v >> 24; p[1] = v >> 16; p[2] = v >> 8; p[3] = v;
}

u32 get32(const u8 *p)
{
    return (u32)p[0] << 24 | (u32)p[1] << 16 | (u32)p[2] << 8 | p[3];
}

void mon_poll(void)
{
}

u32 mon_rx(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st)
{
    (void)rq; (void)n; (void)rp;
    *st = 2;                                      /* no debug monitor in stage 1 */
    return r;
}

u32 prof_rx(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st)
{
    (void)rq; (void)n; (void)rp;
    *st = 2;                                      /* no profiler in stage 1 */
    return r;
}

#define SYSEX_SEND ((int (*)(const u8 *, u32, void *, u32))0x401236D2u)  /* stock's sender (buf, len, abort*, port) */
#define PORT_USB 2u

static const u8 sx_hdr[SX_LEN] = {0xF0, 0x00, 0x20, 0x3C, 0x7D, 0x01};
static const u8 sx_fw[SX_LEN] = {0xF0, 0x00, 0x20, 0x3C, 0x7D, 0x03};
static u8 rq[RQ_MAX] __attribute__((section(".data")));
static u8 rp[RQ_MAX] __attribute__((section(".data")));
static u8 tx[8u + RQ_MAX * 8u / 7u + 8u] __attribute__((section(".data")));

static u32 unpack7(const u8 *src, u32 n, u8 *dst, u32 room)   /* (link.c's) */
{
    u32 out = 0;
    while (n) {
        u8 top = *src++;
        n--;
        for (int k = 0; k < 7 && n; k++) {
            u8 b = *src++ & 0x7F;
            n--;
            if (top & (0x40 >> k))
                b |= 0x80;
            if (out < room)
                dst[out++] = b;
        }
    }
    return out;
}

static u32 pack7(const u8 *src, u32 n, u8 *dst)                 /* (link.c's) */
{
    u32 out = 0;
    while (n) {
        u8 *head = dst + out++;
        u8 top = 0;
        for (int k = 0; k < 7 && n; k++, n--) {
            u8 b = *src++;
            if (b & 0x80)
                top |= 0x40 >> k;
            dst[out++] = b & 0x7F;
        }
        *head = top;
    }
    return out;
}

/* -> 1 when MSG was the test channel's (answered, or dropped as malformed), 0 when it is someone else's */
__attribute__((optimize("no-jump-tables")))
static int is(const u8 *msg, const u8 *hdr)
{
    for (u32 k = 0; k < SX_LEN; k++)
        if (msg[k] != hdr[k])
            return 0;
    return 1;
}

static void reply(const u8 *hdr, u32 r)
{
    for (u32 k = 0; k < SX_LEN; k++)
        tx[k] = hdr[k];
    u32 m = SX_LEN + pack7(rp, r, tx + SX_LEN);
    tx[m++] = 0xF7;
    SYSEX_SEND(tx, m, 0, PORT_USB);
}

/* (2026-12-10) the firmware receiver's command 16, SIDECAR (s1sp.c): the kernel has no room for it. Framed as the
 * kernel's mt_rx frames (USB, guestrx.c); any other 7D 03 command goes on to the kernel's receiver -> 1 answered */
static int sidecar_rx(const u8 *msg, u32 len, u32 source)
{
    if (source != 2u || len < 10u || len > 7u + (RQ_MAX * 8u) / 7u || msg[len - 1u] != 0xF7 || !is(msg, sx_fw))
        return 0;
    u32 n = unpack7(msg + SX_LEN, len - 7u, rq, RQ_MAX);
    if (n < 3u || rq[2] != 16u)
        return 0;
    rp[0] = rq[0];
    rp[1] = rq[1];
    rp[2] = 16u | 0x80u;
    rp[3] = 0;
    reply(sx_fw, 4u + s1sp_cmd(rq + 3, n - 3u, rp + 4, &rp[3]));
    return 1;
}

int s1dbg_rx(const u8 *msg, u32 len, u32 source)
{
    if (sidecar_rx(msg, len, source))
        return 1;
    if (s1ip_rx(msg, len, source))                /* (1.0.1) the firmware receiver first, the install's box phases set */
        return 1;
    if (source != 2u && source != 4u)
        return 0;                                 /* USB only (link.c smp_rx) */
    if (len < SX_LEN + 1u || !is(msg, sx_hdr))
        return 0;
    if (len < 10u || len > 7u + (RQ_MAX * 8u) / 7u || msg[len - 1u] != 0xF7)
        return 1;
    u32 n = unpack7(msg + SX_LEN, len - 7u, rq, RQ_MAX);
    if (n < 3u)
        return 1;
    u8 cmd = rq[2];
    u32 r = 4;
    rp[0] = rq[0];
    rp[1] = rq[1];
    rp[2] = cmd | 0x80u;
    rp[3] = 0;
    if ((cmd >= 33u && cmd <= 43u && cmd != 39u) || cmd == 80u)
        r = dt_rx(cmd, rq, n, rp, r, &rp[3]);
    else
        rp[3] = 2;                                /* HELLO, TLM, the sample link's commands: not here */
    reply(sx_hdr, r);
    return 1;
}

/* SCREEN: the UI loop's (every pass, STOP boots too); 0: mt1_member_late, once, on a member boot only (2026-12-01) */
int s1dbg_poll(void *screen)
{
    extern int dt_poll(void);
    if (!screen) {
        s1t_boot();                               /* the type guard's two sites (s1type.c) */
        s1sp_boot();                              /* (2026-12-10) the slot write's exit: the empty sidecar (s1sp.c) */
        return 0;
    }
    s1t_poll(screen);                             /* the kernel's question kept on top (nothing on a STOP boot) */
    s1ip_poll(screen);                            /* (1.0.1) the install's box: the screen dirty once a change */
    return dt_poll();
}
