/* Multitone stage 1: the FORMAT GUARD (docs/design/multitone/format-guard.md; s1.h struct mt1_fg). The User,
 * 2026-11-27: at power-on, when stock 1.12 is about to format the +Drive, stage 1 asks first instead of letting stock
 * wipe it. FORMAT: stock formats, as today. NO: the +Drive stays untouched, and stock goes on without it.
 *
 * mt1_fg_guard, mt1_late's first step (the decision point 0x400cf0f2: the eMMC up, nothing of stock's +Drive start-up
 * run yet), predicts stock's verdict from the inputs stock will use [R, the design's section 1]:
 *   FG_NOHDR    sector 0's first word is not 0xBEEFBACE (0x4012d484 will say 1: the boot task formats);
 *   FG_RESET    the flags word 0x40287A60 has bit 4 (the bootstrap's FUNC + 3: format + factory content);
 *   FG_SERVICE  the working-state record's word +0x14 has bit 1 (stock's 0x400f21c4 sets flags |= 0x92);
 *   FG_FACTORY  flags bit 1, or the record's bit 0 (0x400f21d2: flags |= 2): the factory content alone, written over
 *               project 1, presets 0..426 and kits 0..13 (the design's section 8).
 * Nothing to ask when MT_READY is 0 (stock cannot mount), when flags bit 6 is set (the service path: no boot task),
 * or when sector 0 cannot be read (3 tries): the boot task's check (mt_fg_state) decides, and it keeps the data.
 *
 * The question is drawn and read as the fast PLAY menu does (menu.c, proven on the DN2): the frame through stock's
 * group sender and show, each group also into stock's BACK buffer, stock's UART ring tested for room before every
 * update after the first; the keys from stock's button state (YES channel 1 bit 1, NO channel 1 bit 3), a key counts
 * once stable for MT1_FM_DEBOUNCE_MS; DMA timer 0 for time. Keys held at power-on never count: it waits until YES,
 * NO, UP, DOWN, PLAY and STOP are all let go, then counts presses only. 60 s without an answer (held or not) or
 * MT1_FM_SPINS polls: NO. The last row counts the seconds down.
 *
 * YES (FORMAT): mt1_fg.answer FORMAT, stock does what it was about to do. NO: MT_READY = 0 (every read, write and
 * TRIM of stock's driver refused, no mount: stock goes on without its +Drive, the design's section 3) and flags
 * bits 4 and 1 cleared. Nothing is written to the +Drive by stage 1 on a guarded boot, and it never chains on one.
 *
 * The test question (the design's "What needs the DN2", point 1): STOP and NO held at power-on on a +Drive where
 * nothing would be asked show the same question titled FORMAT GUARD TEST; YES there acts as NO (nothing formatted),
 * so the User sees the screen, the countdown, the keys and a boot without the +Drive with no risk.
 *
 * The boot task's check (mt_fg_state) and mt1_fg live in fgstate.c: the kernel's guest patch needs them alone. */

#include "s1.h"

typedef uint32_t u32;
typedef uint8_t u8;

#define DRV_READY   (*(volatile u32 *)0x4461C68Cu)              /* MT_READY: set once by the eMMC init 0x4012c3b4 */
#define FLAGS       (*(volatile u32 *)0x40287A60u)              /* stock's copy of the bootstrap's flags word */
#define FL_FACTORY  0x02u
#define FL_FORMAT   0x10u
#define FL_SERVICE  0x40u                                       /* 0x400cf0fa: the path that never makes the boot task */
#define STORE_MAGIC 0xBEEFBACEu
#define WS_BANK_A   0x40000u                                    /* the working-state record's banks (boot.h) */
#define WS_BANK_B   0x48000u
#define PROJECT0    0x58000u                                    /* project slot 0's header sector */
#define KEYS        ((volatile const u8 *)0x445A2E30u)          /* stock's button state, one byte a channel */
#define K_YES       0x02u                                       /* channel 1 */
#define K_UP        0x04u
#define K_NO        0x08u
#define K_DOWN      0x20u
#define K2_PLAY     0x08u                                       /* channel 2 */
#define K2_STOP     0x10u
#define DTCN0       (*(volatile const u32 *)0xFC07000Cu)        /* DMA timer 0, 132 MHz, free running */
#define TICKS_MS    132000u
#define P_GROUP     ((void (*)(u32, u32, const u8 *))0x40131F04u)
#define P_SHOW      ((void (*)(void))0x40131EECu)
#define P_BACK      (*(volatile u32 *)0x402A10CCu)
#define P_QUEUED    (*(volatile const u32 *)0x4058E5D8u)
#define P_CITER     (*(volatile const uint16_t *)0xFC045474u)
#define P_BITER     (*(volatile const uint16_t *)0xFC04547Cu)
#define P_HEAD      (*(volatile const u32 *)0x4058E5D0u)
#define P_SENT      (*(volatile const u32 *)0x4058E5DCu)
#define PAGE_BYTES  (16u * 10u)
#define W           128u
#define ADV         6u
#define X0          2u
#define COLS        21u
#define ROOM_MS     200u                                        /* a whole frame waits this long for ring room */
#define SHOW_MS     1000u                                       /* NO's message stays this long */
#define WAIT_SPINS  0x01000000u                                 /* polls: a bound for both waits */

#ifdef MT1_SEC_FMTGUARD                                  /* stock's block read fills it by DMA: outside the chunk (gen_multitone_code.py S1_SECS, 2026-12-12) */
static u8 *const fgsec = (u8 *)MT1_SEC_FMTGUARD;
#else
static u8 fgsec[512] __attribute__((section(".data"), aligned(16))) = {0};
#endif

/* the screens (the texts are data, in .data, as msg.c's) */
static char t_nohdr[] __attribute__((section(".data"))) = "+DRIVE NOT FORMATTED";
static char t_reset[] __attribute__((section(".data"))) = "FACTORY RESET ASKED";
static char t_factory[] __attribute__((section(".data"))) = "FACTORY SOUNDS ASKED";
static char t_drill[] __attribute__((section(".data"))) = "FORMAT GUARD TEST";
static char t_found[] __attribute__((section(".data"))) = "DATA FOUND ON IT";
static char t_empty[] __attribute__((section(".data"))) = "IT LOOKS EMPTY";
static char t_yes_fmt[] __attribute__((section(".data"))) = "YES: FORMAT IT";
static char t_erases1[] __attribute__((section(".data"))) = "  ERASES PROJECTS,";
static char t_erases2[] __attribute__((section(".data"))) = "  SOUNDS AND KITS";
static char t_notdone[] __attribute__((section(".data"))) = "  (TEST: NOT DONE)";
static char t_yes_fac[] __attribute__((section(".data"))) = "YES: WRITES OVER";
static char t_fac1[] __attribute__((section(".data"))) = "  PROJECT 1,";
static char t_fac2[] __attribute__((section(".data"))) = "  SOUNDS A1-B171,";
static char t_fac3[] __attribute__((section(".data"))) = "  KITS A1-A14";
static char t_no[] __attribute__((section(".data"))) = "NO: KEEP, NO +DRIVE";
static char t_count[] __attribute__((section(".data"))) = "NO BY ITSELF IN 60 S";   /* (digits at 16, 17) */
static char t_kept1[] __attribute__((section(".data"))) = "+DRIVE KEPT,";
static char t_kept2[] __attribute__((section(".data"))) = "NOT MOUNTED";
static char t_test[] __attribute__((section(".data"))) = "TEST: NOT FORMATTED";
static char t_fmt1[] __attribute__((section(".data"))) = "STOCK 1.12 FORMATS";
static char t_fmt2[] __attribute__((section(".data"))) = "THE +DRIVE NOW";
static char t_fac_y1[] __attribute__((section(".data"))) = "STOCK 1.12 INSTALLS";
static char t_fac_y2[] __attribute__((section(".data"))) = "ITS FACTORY SOUNDS";
#define COUNT_AT    16u

static const char *rows[8] __attribute__((section(".data"))) = {0};   /* the screen: page 7 (the title) .. page 0 */

void mt_crc_init(void);                                         /* kernel.c (mt1_root_read's CRC) */

static u32 be32(const u8 *p)
{
    return (u32)p[0] << 24 | (u32)p[1] << 16 | (u32)p[2] << 8 | p[3];
}

static int rd(u32 sector)                                       /* -> 0 when read (up to 3 tries) */
{
    for (u32 k = 0; k < 3u; k++)
        if (!mt1_rd(sector, 512u, fgsec))
            return 0;
    return -1;
}

/* stock's check of a working-state bank's first 256 B (csrc/mtdata/boot.c mt_ws_header_ok, 0x400bb5e8) */
static int ws_ok(const u8 *h)
{
    if (be32(h) != 0x434F4B69u || be32(h + 12) > 240u)          /* 'COKi', the length at +12 */
        return 0;
    u32 n = (be32(h + 12) + 8u) >> 2, sum = 0;
    for (u32 k = 1; k <= n; k++)
        sum += be32(h + 8u + 4u * (k - 1u)) ^ k;
    return sum == be32(h + 4);
}

/* the record's word +0x14 as stock's 0x400f2168 will take it: bank A when its header is valid, else bank B, else
 * none (0xFFFFFFFF). A failed read: none (stock would then use whatever its buffer holds; the boot task's check
 * covers that case) */
static u32 ws_word(void)
{
    if (!rd(WS_BANK_A) && ws_ok(fgsec))
        return be32(fgsec + 0x14);
    if (!rd(WS_BANK_B) && ws_ok(fgsec))
        return be32(fgsec + 0x14);
    return 0xFFFFFFFFu;
}

/* what the +Drive holds that a format would lose: Multitone's root, a working-state bank, project slot 0 */
static u32 data_found(void)
{
    u32 d = 0;
    struct mt1_root r;
    mt_crc_init();
    if (!mt1_root_read(&r))
        d |= 1u;
    if ((!rd(WS_BANK_A) && ws_ok(fgsec)) || (!rd(WS_BANK_B) && ws_ok(fgsec)))
        d |= 2u;
    if (!rd(PROJECT0) && be32(fgsec) == STORE_MAGIC)
        d |= 4u;
    return d;
}

/* -> the MT1_FG_* bits stock's start-up is about to act on (0: nothing to ask; mt1_fg.end says why) */
u32 mt1_fg_predict(void)
{
    u32 flags = FLAGS;
    mt1_fg.flags_in = flags;
    mt1_fg.rec = 0xFFFFFFFFu;
    if (!mt1_io_early && !DRV_READY) {           /* (early: the early driver is up when this runs, s1early.c) */
        mt1_fg.end = MT1_FG_END_NOREADY;
        return 0;
    }
    if (flags & FL_SERVICE) {
        mt1_fg.end = MT1_FG_END_BIT6;
        return 0;
    }
    if (rd(0)) {
        mt1_fg.end = MT1_FG_END_READFAIL;
        return 0;
    }
    u32 want = 0, w0 = be32(fgsec), rec = ws_word();
    mt1_fg.word0 = w0;
    mt1_fg.rec = rec;
    if (w0 != STORE_MAGIC)
        want |= MT1_FG_NOHDR;
    if (flags & FL_FORMAT)
        want |= MT1_FG_RESET;
    if (flags & FL_FACTORY)
        want |= MT1_FG_FACTORY;
    if (rec != 0xFFFFFFFFu) {
        if (rec & 2u)
            want |= MT1_FG_SERVICE;
        else if (rec & 1u)
            want |= MT1_FG_FACTORY;
    }
    mt1_fg.end = want ? MT1_FG_END_NONE : MT1_FG_END_CLEAN;
    return want;
}

/* the screen for WANT into rows[] (page 7 the title .. page 0 the countdown) */
static void compose(u32 want, u32 data)
{
    for (u32 p = 0; p < 8u; p++)
        rows[p] = 0;
    rows[0] = t_count;
    rows[2] = t_no;
    if (want == MT1_FG_FACTORY) {                               /* the factory content alone (the design's 2.2) */
        rows[7] = t_factory;
        rows[6] = t_yes_fac;
        rows[5] = t_fac1;
        rows[4] = t_fac2;
        rows[3] = t_fac3;
        return;
    }
    rows[7] = want & MT1_FG_DRILL ? t_drill : want & MT1_FG_NOHDR ? t_nohdr : t_reset;
    rows[6] = data ? t_found : t_empty;
    rows[5] = t_yes_fmt;
    rows[4] = want & MT1_FG_DRILL ? t_notdone : t_erases1;
    rows[3] = want & MT1_FG_DRILL ? 0 : t_erases2;
}

static u32 glyph(u32 ch, u32 c)
{
    if (c >= 5u)
        return 0;
    if (ch >= 'a' && ch <= 'z')
        ch -= 32u;
    if (ch < 0x20u || ch > 0x5Fu)
        ch = '?';
    return mt1_font[ch - 0x20u][c];
}

/* one byte of the frame: PAGE (7 the top), column X; the title on rows 0..6 of page 7 with a rule on its row 7, the
 * other rows' text on rows 1..7 of their page, from X0 */
static u32 cell(u32 page, u32 x)
{
    const char *s = rows[page];
    u32 v = 0;
    if (s && x >= X0) {
        u32 i = (x - X0) / ADV;
        u32 k = 0;
        while (k < i && k < COLS && s[k])
            k++;
        if (i < COLS && k == i && s[i])
            v = glyph((u8)s[i], (x - X0) % ADV);
    }
    return page == 7u ? (v | 0x80u) & 0xFFu : (v << 1) & 0xFFu;
}

static volatile u8 *back(void)
{
    u32 b = P_BACK;
    return b >= 0x40000000u && b <= 0x48000000u - 1024u ? (volatile u8 *)b : 0;
}

static int ring_room(u32 n)                                     /* menu.c's, stock's own test with a margin */
{
    u32 used = ((u32)P_CITER - (u32)P_BITER + P_HEAD - P_SENT) & 0xFFFu;
    return 4096u - used >= P_QUEUED + n + 64u;
}

/* the pages in MASK sent (each group also into BACK), then one show */
static void send(u32 mask)
{
    volatile u8 *fb = back();
    for (u32 page = 0; page < 8u; page++) {
        if (!(mask >> page & 1u))
            continue;
        for (u32 col = 0; col < W; col += 8u) {
            u8 b[8];
            for (u32 k = 0; k < 8u; k++) {
                b[k] = (u8)cell(page, col + k);
                if (fb)
                    fb[page + 8u * (col + k)] = b[k];
            }
            P_GROUP(col, page, b);
        }
    }
    P_SHOW();
    mt1_fg.shows++;
}

/* up to MS for room for N bytes in stock's ring (DMA timer 0, WAIT_SPINS polls) -> 1 when there is */
static int wait_room(u32 n, u32 ms)
{
    u32 last = DTCN0, ticks = 0;
    for (u32 i = 0; i < WAIT_SPINS; i++) {
        if (ring_room(n))
            return 1;
        u32 now = DTCN0;
        ticks += now - last;
        last = now;
        if (ticks > ms * TICKS_MS)
            return 0;
    }
    return 0;
}

static void set_count(u32 secs)
{
    t_count[COUNT_AT] = secs >= 10u ? (char)('0' + secs / 10u) : ' ';
    t_count[COUNT_AT + 1u] = (char)('0' + secs % 10u);
}

/* the question: -> MT1_FG_END_* (YES, NO, TIMEOUT, HELD, SPIN) */
static u32 ask(void)
{
    u32 last = DTCN0, ms_ticks = 0, idle_ms = 0, held_ticks = 0;
    u32 cand = ((u32)KEYS[1] & (K_YES | K_NO | K_UP | K_DOWN)) | ((u32)KEYS[2] & (K2_PLAY | K2_STOP)) << 8;
    u32 stable = cand, open = 0, shown = MT1_FG_TIMEOUT_MS / 1000u, dirty = 0;
    set_count(shown);
    mt1_fg.t_open = last;
    if (wait_room(8u * PAGE_BYTES + 1u, ROOM_MS))
        send(0xFFu);                                            /* the whole frame */
    else
        dirty = 0xFFu;
    for (u32 spin = 0; spin < MT1_FM_SPINS; spin++) {
        mt1_fg.polls++;
        u32 now = DTCN0, d = now - last;                        /* (successive reads: far less than a wrap apart) */
        last = now;
        for (ms_ticks += d; ms_ticks >= TICKS_MS; ms_ticks -= TICKS_MS)
            idle_ms++;
        u32 raw = ((u32)KEYS[1] & (K_YES | K_NO | K_UP | K_DOWN)) | ((u32)KEYS[2] & (K2_PLAY | K2_STOP)) << 8;
        if (raw != cand) {
            cand = raw;
            held_ticks = 0;
        } else if (held_ticks < MT1_FM_DEBOUNCE_MS * TICKS_MS) {
            held_ticks += d;
        }
        u32 edges = 0;
        if (cand != stable && held_ticks >= MT1_FM_DEBOUNCE_MS * TICKS_MS) {
            edges = cand & ~stable;
            stable = cand;
        }
        if (!open) {
            if (!stable) {                                      /* every key let go: presses count from now */
                open = 1;
                mt1_fg.t_release = now;
                idle_ms = 0;
            } else if (idle_ms >= MT1_FG_TIMEOUT_MS) {
                return MT1_FG_END_HELD;
            }
        } else if (edges & (K_YES | K_NO)) {
            mt1_fg.presses++;
            return edges & K_NO ? MT1_FG_END_NO : MT1_FG_END_YES;   /* (both at once: NO) */
        } else if (idle_ms >= MT1_FG_TIMEOUT_MS) {
            return MT1_FG_END_TIMEOUT;
        }
        u32 left = idle_ms >= MT1_FG_TIMEOUT_MS ? 0 : (MT1_FG_TIMEOUT_MS - idle_ms + 999u) / 1000u;
        if (left != shown) {
            shown = left;
            set_count(left);
            dirty |= 1u;                                        /* page 0 */
        }
        if (dirty) {
            u32 n = 0;
            for (u32 m = dirty; m; m >>= 1)
                n += m & 1u;
            if (ring_room(n * PAGE_BYTES + 1u)) {
                send(dirty);
                dirty = 0;
            } else {
                mt1_fg.deferred++;
            }
        }
    }
    return MT1_FG_END_SPIN;
}

static void message(const char *a, const char *b, const char *c)
{
    const char *const lines[3] = {a, b, c};
    if (wait_room(8u * PAGE_BYTES + 1u, ROOM_MS))
        mt1_show(lines, c ? 3u : 2u);
}

static void hold(u32 ms)
{
    u32 last = DTCN0, ticks = 0;
    for (u32 i = 0; i < WAIT_SPINS && ticks < ms * TICKS_MS; i++) {
        u32 now = DTCN0;
        ticks += now - last;
        last = now;
    }
}

u32 mt1_fg_guard(u32 keys2)
{
    u32 want = mt1_fg_predict();
    if (!want) {                                                /* the test question: STOP + NO on a good +Drive */
        if (mt1_fg.end != MT1_FG_END_CLEAN || !(keys2 & K2_STOP) || !(KEYS[1] & K_NO))
            return 0;
        want = MT1_FG_DRILL;
    }
    mt1_fg.want = want;
    mt1_fg.data = data_found();
    compose(want, mt1_fg.data);
    u32 end = ask();
    mt1_fg.t_end = DTCN0;
    if (end == MT1_FG_END_YES && want & MT1_FG_DRILL)
        end = MT1_FG_END_DRILL_YES;
    mt1_fg.end = end;
    if (end == MT1_FG_END_YES) {                                /* stock does what it was about to do */
        mt1_fg.answer = MT1_FG_ANS_FORMAT;
        if (want == MT1_FG_FACTORY)
            message(t_fac_y1, t_fac_y2, 0);
        else
            message(t_fmt1, t_fmt2, 0);
        return MT1_WHY_FMT_YES;
    }
    mt1_fg.answer = MT1_FG_ANS_NO;                              /* NO, no answer, the test: the +Drive off */
    DRV_READY = 0;
    FLAGS &= ~(FL_FORMAT | FL_FACTORY);
    if (end == MT1_FG_END_DRILL_YES)
        message(t_test, t_kept1, t_kept2);
    else
        message(t_kept1, t_kept2, 0);
    hold(SHOW_MS);
    return MT1_WHY_FMT_NO;
}
