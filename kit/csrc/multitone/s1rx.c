/* Multitone stage 1's own firmware receiver (7D 03): stage 1 runs itself, 1.12 + Multitone (no pick, STOP held, PLAY
 * -> 1.12 + MULTITONE, a fallback) and the page (site/wishes-multitone.js) and scripts/mt_cli.py still list, install, pick and forget
 * firmwares. The protocol and its code are Wishes' own (guestrx.c, included here with MT_RX_STAGE1): protocol 3, the
 * same commands 1-9 (BEGIN2 8, ROUTE 9), the same replies, INFO's 12 words with booted-as-a-guest and the healthy
 * words 0.
 *
 * It is called from stock's SysEx router, in the MIDI input task, by the edit Wishes makes for its sample link
 * (0x4012197a `lea 0x40207f9e,%a3` -> `jsr mt1_rx_hook`, s1rxhook.S); mt_rx answers only F0 00 20 3C 7D 03 from USB and
 * returns at once for every other message, which goes on to stock as before.
 *
 * The +Drive: stock's block driver (read 0x4012c87a, write 0x4012ca60), as Wishes' receiver calls it from the same
 * task. Stock 1.12's read and write each call 0x400015a0(0x4667bd00) before touching the eSDHC and
 * 0x400016d2(0x4667bd00) after (read in the disassembly: 0x4012c8cc / 0x4012ca46, write 0x4012cab2; a call over 64 KiB
 * is split into calls that each do so); that pair is taken to be the RTOS's mutex take and give, by its use, not
 * traced inside the RTOS. The receiver has its own sector buffer (guestrx.c's `sec`), never stage1.c's: the list (UI task) and the receiver
 * (MIDI task) never share one.
 *
 * Held (status 4, nothing read or written) until stage 1's decision is taken: mt1_state.why is 0 while mt1_late runs
 * (its scan of the root and the slots, its read of a pick's container) and CHAINED from the root's write to our soft
 * reset; every other value is written as mt1_late's last step, when it returns and stock goes on. So a receive never
 * overlaps the decision point's reads or its write. */

#define MT_RX_STAGE1 1

#include "s1.h"

extern struct mt1_state mt1_state;                     /* stage1.c */

static int mt1_rx_held(void)
{
    uint32_t why = mt1_state.why;
    return why == MT1_WHY_NOT_RUN || why == MT1_WHY_CHAINED;
}

static int mt1_store(unsigned char *b);
#define MT_RX_STORE(b) mt1_store(b)
#include "guestrx.c"
#include "../mtlib/foreign.h"

/* the debug channel (s1dbg.c, 2026-11-29): its own CODE chunk at S1DBG_LOAD, found by its head; absent (a harness that
 * places the kernel alone) or not its head: nothing is called. S1DBG_LOAD and S1DBG_END come from
 * scripts/gen_multitone_code.py, which links that chunk first. */
#ifndef S1DBG_LOAD
#define S1DBG_LOAD 0u
#define S1DBG_END  0u
#endif
#define S1DBG_MAGIC 0x4D544442u                      /* 'MTDB' */

struct s1dbg_head {
    uint32_t magic, version;
    int (*rx)(const uint8_t *, uint32_t, uint32_t);
    int (*poll)(void *);                             /* (2026-12-01) the UI loop's screen; 0 at mt1_member_late */
    void (*hlog)(uint32_t, uint32_t, const uint8_t *);   /* version 2 (2026-11-30): the header recorder (hlrec.h) */
    void (*screen)(void *, void *);                  /* version 3 (2026-12-05, 1.0.1): the overlay over stock's frame
                                                        (the install's box, s1ipbox.c); and rx takes 7D 03 first */
    mt_u32 (*theirs)(mt_u32, mt_u8 *, mt_u32 *);     /* version 4 (2026-12-29, 1.3.0): ERASE SAMPLES' look for a
                                                        library that has not joined (s1theirs.c) */
    const char *(*stop)(mt_u8 *);                    /* version 5 (1.3.0): STOP held with an erase scheduled (s1stop.c) */
    int (*store)(mt_u8 *);                           /* version 6 (1.3.0): the working project before a RESTART (wstore.c) */
};

static const struct s1dbg_head *s1dbg(void)
{
    const struct s1dbg_head *h = (const struct s1dbg_head *)S1DBG_LOAD;
    if (!S1DBG_LOAD || h->magic != S1DBG_MAGIC || h->version != 6u)
        return 0;
    uint32_t rx = (uint32_t)h->rx, poll = (uint32_t)h->poll;
    if (((rx ^ S1DBG_LOAD) | (poll ^ S1DBG_LOAD)) & ((0u - (S1DBG_END - S1DBG_LOAD)) | 1u))
        return 0;                                    /* (2026-12-01) both inside the chunk's window and even: the window
                                                        is 64 KiB at a 64 KiB boundary (gen_multitone_code.py checks it),
                                                        so one mask test (the kernel's room paid for the type guard's call;
                                                        hlog, screen, theirs: built with them, same head version; not checked
                                                        again: the kernel has no room left, 2026-11-30) */
    return h;
}

static int mt1_store(unsigned char *b)               /* (no chunk, never in a build: no restart) */
{
    const struct s1dbg_head *h = s1dbg();
    return h ? h->store(b) : -1;
}

#include "s1erase.c"                                 /* a scheduled erase, at the decision point */

/* the header recorder (guestrx.c's hl_log): the entry stored by the debug chunk (hlrec.h, its own buffer, s1dbg_hlog:
 * CMD, SLOT, the request's first two bytes, its seq); no chunk: nothing recorded */
static void hl_log(uint32_t cmd, uint32_t slot)
{
    const struct s1dbg_head *h = s1dbg();
    if (h)
        h->hlog(cmd, slot, rq);
}

/* the SysEx router's hook (s1rxhook.S): the debug chunk's rx (head version 3, 2026-12-05, 1.0.1), which hands every
 * message to the firmware receiver (7D 03, mt_rx) first, with the install's box phases set around it as Wishes'
 * receiver sets them inside it (s1ipbox.c s1ip_rx: the kernel has no room for them), then to the debug channel (7D 01);
 * no debug chunk: the firmware receiver alone */
int mt1_rx_any(const uint8_t *msg, uint32_t len, uint32_t source)
{
    const struct s1dbg_head *h = s1dbg();
    return (h ? h->rx : mt_rx)(msg, len, source);           /* (one tail call: the kernel's room) */
}

/* the UI loop's draw of its screen (1.0.1: 0x4002e4ca, `jsr 0x4011d60a` -> `jsr mt1_screen`; dnfw.mods.multitone
 * SCREEN_SITE, the site Wishes' wr_screen uses): the debug chunk's screen (s1ipbox.c s1ip_screen: stock's draw with the
 * same two arguments, then the install's box over the frame); no chunk: stock's draw alone. One tail call (the
 * kernel's room) */
void mt1_screen(void *screen, void *canvas)
{
    const struct s1dbg_head *h = s1dbg();
    (h ? h->screen : (void (*)(void *, void *))0x4011D60Au)(screen, canvas);
}

/* the UI loop (mt1_poll, every pass, every boot: SCREEN), and mt1_member_late on a member boot (SCREEN 0): the debug
 * channel's keys and auto-disarm, the type guard (s1type.c) */
int mt1_dbg_poll(void *screen)
{
    const struct s1dbg_head *h = s1dbg();
    return h ? h->poll(screen) : 0;
}
