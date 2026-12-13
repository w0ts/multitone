/* Stage 1's install box (Multitone 1.0.1, 2026-12-05; the User: "this EXISTS IN WISHES. im asking you to back port it
 * to multitone"): while a firmware goes into a slot through stage 1's own receiver (the page's firmware panel,
 * scripts/mt_cli.py install), the same line Wishes shows under TRANSFER: ENGINE PAUSED, alone in Wishes' one-line box:
 * INSTALLING SLOT n  42% / CHECKING SLOT n / INSTALLED SLOT n / INSTALL FAILED, with Wishes' phases and timings
 * (ipbox.h, shared with csrc/sampler/pause.c; docs/design/multitone/install-pause.md). Stage 1 pauses nothing: stock
 * 1.12 has none of Wishes' UI work to skip, so there is no TRANSFER: ENGINE PAUSED line.
 *
 * It lives in the debug chunk (s1dbg.c: the kernel's 64 KiB had 32 B left), reached through the chunk's head (version 3):
 *   s1ip_rx      from s1dbg_rx, which the kernel's mt1_rx_any (s1rx.c) calls for every message, in the MIDI task:
 *                the kernel's own receiver mt_rx (guestrx.c, unchanged) run with the phases set around it exactly where
 *                Wishes' receiver sets them inside it (guestrx.c's IP_* macros, no-ops in stage 1's build): END's
 *                CHECKING before its read-back when an install is open, then after the reply the stamp (BEGIN, WRITE,
 *                END), BEGIN's phase, END's result and a closed install. The receiver's state is read at the kernel's
 *                addresses (gen_multitone_code.py DBG_KERNEL), never written;
 *   s1ip_poll    from s1dbg_poll, the UI loop's redraw test (mt1_poll, every pass, every boot): the line made again and
 *                the screen marked dirty ONCE when the line changes (shown, its percent moved, gone; s1quest.c's rule:
 *                never every pass, never an answer of 1 without stock's byte), the box drawn on stock's next pass;
 *   s1ip_screen  from the kernel's mt1_screen, the UI loop's draw of its screen (0x4002e4ca: reached only when stock
 *                draws the whole frame): stock's draw, then the box over it.
 * Never over a stock window of stage 1's (the LOAD / NEW question, mt112_asked 1; the slot check's, mt_sc_state 1) or
 * the screen saver (TimeoutView on the screen's view list): as Wishes' box, never over a dialog. */
#include "../devtest/devtest.h"

#define D __attribute__((section(".data")))

#define TEXT ((void (*)(void *, u32, int, int, int, const char *, ...))0x4011573Cu)
#define FONT 0x44508ED8u                                    /* the grid's label font (Wishes' box's) */
#define SET_DIRTY ((void (*)(void *))0x4011D5DEu)           /* stock: screen + 32 = 1 (its draw 0x4011d60a reads it) */
#define FRAMES (*(volatile u32 *)0x4058F8D4u)               /* 1,500 a second */
#define SAVER_VT 0x40205C94u                                /* TimeoutView, the screen saver's black view */
#define LIST_WALK 32                                        /* views looked at, at most (s1quest.c's) */

/* the kernel's receiver state (guestrx.c, through s1rx.c), its addresses from scripts/gen_multitone_code.py */
#ifndef S1IP_MT_RX
#error "S1IP_* (the kernel's addresses) come from scripts/gen_multitone_code.py"
#endif
#define MT_RX ((int (*)(const u8 *, u32, u32))S1IP_MT_RX)
#define K32(a) (*(volatile u32 *)(a))
#define K_RP ((const volatile u8 *)S1IP_RP)                 /* the reply being made: seq, cmd | 0x80, status */
#define RQ_MAX_K 520u                                       /* guestrx.c RQ_MAX: its largest request */

static const u8 MT_HDR[6] = {0xF0, 0x00, 0x20, 0x3C, 0x7D, 0x03};

volatile u32 ip_phase D = 0;                                /* 0 none, 1 installing, 2 checking, 3 installed, 4 failed */
volatile u32 ip_last D = 0;                                 /* FRAMES | 1 of the install's last message or phase */
volatile u32 ip_slot D = 0;                                 /* the slot being installed */
u32 ip_starts D = 0, ip_ends D = 0;                         /* (the checks: phases 1 and 3/4 entered) */
u32 ip_key D = 0;                                           /* the line shown now (phase << 8 | percent), 0 none */
u32 ip_dirty D = 0, ip_draws D = 0;                         /* (the checks: screens marked dirty here, boxes drawn) */
char ip_text[24] D = {0};

/* (ipbox.h's ip_active) -> 1 while an install is open; *NEXT the next offset, *LEN its length */
u32 mt_rx_progress(u32 *next, u32 *len)
{
    *next = K32(S1IP_RX_NEXT);
    *len = K32(S1IP_RX_LEN);
    return K32(S1IP_RX_ON);
}

#include "ipbox.h"
#include "../waverider/cvfill.h"
#include "../livectl/glyphw.h"

static int text_width(const char *s)                       /* (pause.c's, with msg.c's lc_char_adv) */
{
    int w = 0;
    for (; *s; s++) {
        u32 ch = (u8)*s;
        w += ch >= 0x21u && ch <= 0x7Eu ? GLYPH_W[ch - 0x21u] + 1 : 2;
    }
    return w > 0 ? w - 1 : 0;
}

/* s1dbg_rx (the MIDI task), every message: the kernel's receiver with the phases around it -> mt_rx's answer.
 * A message mt_rx answers with a reply (USB, F0 00 20 3C 7D 03, F7, 11 bytes or more: three body bytes, seq and the
 * command): the command is the body's third byte, its top bit the first head byte's 0x10 (pack7) */
int s1ip_rx(const u8 *msg, u32 len, u32 source)
{
    int ours = source == 2u && len >= 11u && len <= 7u + (RQ_MAX_K * 8u) / 7u && msg[len - 1u] == 0xF7u;
    for (u32 k = 0; ours && k < 6u; k++)
        ours = msg[k] == MT_HDR[k];
    if (!ours)
        return MT_RX(msg, len, source);
    u32 cmd = msg[9] | ((msg[6] & 0x10u) << 3), ph0 = ip_phase, at0 = ip_last, end = 0;
    if (cmd == 4u && K32(S1IP_RX_ON)) {                     /* IP_END_START: CHECKING while it reads back */
        ip_set(2u, 0u);
        end = 1;
    }
    int r = MT_RX(msg, len, source);
    u32 st = K_RP[3];
    if (st == 4u && end) {                                  /* held (status 4, only the hold gives it): Wishes' END
                                                             * never reaches CHECKING then */
        ip_phase = ph0;
        ip_last = at0;
        end = 0;
    }
    if (cmd == 2u || cmd == 3u || cmd == 4u || cmd == 8u)   /* IP_MSG */
        ip_msg();
    if ((cmd == 2u || cmd == 8u) && st != 4u)               /* IP_BEGIN (a held BEGIN is not dispatched) */
        ip_set(st ? 0u : 1u, st ? 0u : K32(S1IP_RX_SLOT));
    if (end)                                                /* IP_END_DONE */
        ip_set(st ? 4u : 3u, 0u);
    if (!(cmd == 11u && st == 0u) && ip_phase == 1u && !K32(S1IP_RX_ON))   /* IP_CLOSED (a LOCK taken returns before) */
        ip_set(4u, 0u);
    return r;
}

static int ram_ok(u32 a)
{
    return a >= 0x40000000u && a < 0x48000000u && !(a & 3u);
}

/* a window of stage 1's up, or the screen saver on the screen's view list (stock's draw walks it: the first node at
 * +28, the end at +20, the view at node + 8, the next node at node + 0) -> 1: no box */
static int covered(void *screen)
{
    if (K32(S1IP_ASKED) == 1u || K32(S1IP_SC_STATE) == 1u)
        return 1;
    u32 s = (u32)screen, end = s + 20u, n = K32(s + 28u);
    for (int k = 0; k < LIST_WALK && n != end; k++) {
        if (!ram_ok(n))
            return 0;
        u32 v = K32(n + 8u);
        if (ram_ok(v) && K32(v) == SAVER_VT)
            return 1;
        n = K32(n);
    }
    return 0;
}

/* s1dbg_poll (the UI loop's redraw test, after stock's isDirty was read): the line made again and the screen marked
 * dirty once when it changes; stock draws it on its next pass */
void s1ip_poll(void *screen)
{
    u32 pct = 0, ip = ip_active(&pct);
    if (ip && covered(screen))
        ip = 0;
    u32 key = ip ? (ip << 8) | pct : 0u;
    if (key == ip_key)
        return;
    ip_key = key;
    if (ip)
        ip_line(ip, pct);
    ip_dirty++;
    SET_DIRTY(screen);                                      /* the box drawn, or stock's page back whole */
}

/* the kernel's mt1_screen (the UI loop's draw of its screen, reached only when stock draws the whole frame): stock's
 * draw with the loop's two arguments, then the box over it */
void s1ip_screen(void *screen, void *canvas)
{
    ((void (*)(void *, void *))0x4011D60Au)(screen, canvas);
    if (!ip_key)
        return;
    cv_fill(canvas, BOX_X0, BOX_Y0, BOX_X1, BOX_Y1, 0);
    cv_fill(canvas, BOX_X0, BOX_Y0, BOX_X1, BOX_Y0, 1);     /* the frame */
    cv_fill(canvas, BOX_X0, BOX_Y1, BOX_X1, BOX_Y1, 1);
    cv_fill(canvas, BOX_X0, BOX_Y0, BOX_X0, BOX_Y1, 1);
    cv_fill(canvas, BOX_X1, BOX_Y0, BOX_X1, BOX_Y1, 1);
    TEXT(canvas, FONT, (128 - text_width(ip_text)) / 2, TEXT_Y, 0, "%s", ip_text);
    ip_draws++;
}
