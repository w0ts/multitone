/* Multitone stage 1: the FAST PLAY menu (docs/design/multitone/multitone-list.md). The User, 2026-11-25: "can the play menu stop
 * or pause the boot of the firmware and appear as soon as possible? ... in play mode, we have a different boot sequence
 * to reach the menu as fast as possible".
 *
 * PLAY held at power-on: at the decision point (mt1_late, the eMMC up, no DSP program, no UI) stage 1 scans the slots
 * (list.c) and draws the FIRMWARE list itself, the way msg.c draws its messages: through stock's own panel link (its
 * group sender 0x40131f04 and show 0x40131eec, each group also written into stock's BACK buffer), a page (8 rows) a
 * line: the title and the cursor's place on page 7, six rows on pages 6..1 in a 3 x 5 font, page 0 the cursor's note
 * (drawn once the cursor rests; 2026-12-02) (the valid slots: number, identity and note, list.c; the root's pick
 * marked '*', then 1.12 + MULTITONE), the cursor row inverted, scrolled to keep the cursor in view. Whole frame first, then
 * only the pages that change, and only while stock's UART ring has room for them (stock's own test, as msg.c's
 * mt1_ring_room): a draw that does not fit waits for a later pass, never blocks.
 *
 * The keys come from stock's button state (0x445A2E30, a byte a panel channel), which stock's panel interrupt keeps
 * (eDMA channel 34's interrupt 0x40001f1a -> 0x4011ffbc -> 0x4011fc8c, interrupt level 3; nothing of it runs in a
 * task) [R]. Codes and bits read in stock's table 0x401f3d10 (code = bit + 1): YES 10 = channel 1 bit 1, UP 11 =
 * channel 1 bit 2, NO 12 = channel 1 bit 3, DOWN 14 = channel 1 bit 5, PLAY 20 = channel 2 bit 3. The encoders are not
 * used: stock's per-encoder counter 0x445a1dc4 adds the turn's size (0x4017d184 is abs), and the signed turn
 * (0x46676814 + 8 x n) is taken and zeroed by the timer wheel's panel tick (0x4011f9f6) [R].
 *
 * Early (nobs2 B2, s1early.c) the keys are the panel's own change reports: the panel's level for PLAY's release, and a
 * press for every report with a key going down (latched by e_keys.c, so a tap shorter than a pass counts; the panel
 * reports clean changes, the bootstrap's start-up menu acts on each with no debounce). The debounce below is the late
 * path's, on stock's button state.
 *
 * Time is DMA timer 0's counter (132 MHz, free running; it wraps every 32.5 s, so the menu adds up the differences of
 * successive reads). A key counts once its state stayed the same for MT1_FM_DEBOUNCE_MS; a press acts once (one move a
 * press, however the contact bounces), and UP or DOWN held repeats as stock's arrows do (1.2.1: MT1_FM_REPEAT_MS, then
 * every MT1_FM_REPEAT_EVERY_MS, while the key reads down). The menu waits for PLAY's release before it reads a key. No
 * key for MT1_FM_TIMEOUT_MS after the release, or PLAY never released for that long: stock goes on. A bounded count of
 * polls (MT1_FM_SPINS) ends it too, should the counter ever stand still: it never hangs.
 *
 *   YES on a firmware        -> the root written (pick = its slot, pending 0, tries 0, last why PLAY); mt1_late chains
 *                               it at once (the same code as a normal chain: no extra boot of stock);
 *   YES on 1.12 + MULTITONE  -> (stage 1 itself; the User, 2026-11-26: not "STOCK 1.12") the root written with pick 0
 *                               when it held another pick (nothing written otherwise), stage 1's own frame drawn over
 *                               the menu (mt1_late: MULTITONE and its version, 2026-11-28), stock goes on;
 *   NO, the timeouts         -> nothing written, the screen cleared, stock goes on.
 * Key items stock's interrupt posts meanwhile go to its null queue (0x4029f0d0 holds 0x4664bce8, a ring of one, until
 * the UI's set-up 0x4002ee9c installs the UI's queue) [R]: stock's UI never sees the menu's keys. */

#include "s1.h"

typedef uint32_t u32;
typedef uint8_t u8;

#define K_YES       0x02u                                       /* channel 1 */
#define K_UP        0x04u
#define K_NO        0x08u
#define K_DOWN      0x20u
#define K_PLAY      0x0800u                                     /* channel 2 bit 3, as (channel 2 << 8) */
#define K_MASK      (K_YES | K_UP | K_NO | K_DOWN | K_PLAY)
#define DTCN0       (*(volatile const u32 *)0xFC07000Cu)        /* DMA timer 0, 132 MHz, free running */
#define TICKS_MS    132000u
#define P_GROUP     ((void (*)(u32, u32, const u8 *))0x40131F04u)   /* stock: one group (column, page, 8 bytes) */
#define P_SHOW      ((void (*)(void))0x40131EECu)                    /* stock: the panel's show (0xB8) */
#define PAGE_BYTES  (16u * 10u)                                      /* a page on the wire: 16 groups of 10 bytes */
#define W           128u
#define ADV         6u
#define X0          2u                                               /* the text's left edge */
#define COLS        21u                                              /* characters a line (the title's font) */
#define ADV_S       4u                                               /* the rows' small font: 3 px and a gap */
#define SHIFT_S     2u                                               /* its 5 rows on rows 2..6 of the page */
#define VISIBLE     6u                                               /* list rows on the screen (pages 6..1; page 0 the
                                                                        cursor's note, 2026-12-02) */
#define TITLE_PAGE  7u
#define CLEAR_MS    200u                                             /* the clear waits this long for ring room */
/* nobs2 B2: the same menu at the early decision point (s1early.c): its pages through the io there (our polled UART8
 * transmitter while the early decision runs, stock's sender late), its keys from the panel's own reports (the
 * panel put in its report-changes mode, as the bootstrap's start-up menu does) */
#undef P_GROUP
#undef P_SHOW
#define P_GROUP     mt1_p_group
#define P_SHOW      mt1_p_show

static char txt_title[] __attribute__((section(".data"))) = "MULTITONE FIRMWARES";   /* (the rows' small font: 76 px, the counter keeps the big one) */
static char txt_gone[] __attribute__((section(".data"))) = "PICK WHAT TO BOOT";   /* (a removed pick: no counter) */
static char txt_stock[] __attribute__((section(".data"))) = " 0*1.12 + MULTITONE";  /* (slot 0, the first row; the slots'
                                                                   '*' column: ' ' when not the pick, label) */
uint32_t mt1_fm_gone __attribute__((section(".data"))) = 0;

/* the rows' small font (2026-11-29, the User: "use a smaller font"): 3 x 5, 0x20..0x5F (lower case shown as upper
 * case), a glyph a halfword: its three columns in bits 0-4, 5-9, 10-14, bit 0 of each the top row; drawn 4 px a character, MT1_ROW_COLS a row. Our own, as msg.c's:
 * stock's fonts are reached through the UI's registry, which the decision point does not use. In .data, as msg.c's */
uint16_t mt1_font_s[64] __attribute__((section(".data"), aligned(4))) = {
    0x0000, 0x02E0, 0x0C03, 0x7D5F, 0x27F2, 0x4889, 0x6AAA, 0x0060,
    0x45C0, 0x01D1, 0x288A, 0x11C4, 0x0110, 0x1084, 0x0200, 0x0C98,
    0x7E3F, 0x43F2, 0x5EBD, 0x7EB5, 0x7C87, 0x76B7, 0x76BF, 0x1F21,
    0x7EBF, 0x7EB7, 0x0140, 0x0150, 0x4544, 0x294A, 0x1151, 0x0AA1,
    0x5EAF, 0x78BE, 0x2ABF, 0x462E, 0x3A3F, 0x46BF, 0x04BF, 0x762E,
    0x7C9F, 0x47F1, 0x3E08, 0x6C9F, 0x421F, 0x7CDF, 0x783F, 0x3A2E,
    0x08BF, 0x5B2E, 0x68BF, 0x26B2, 0x07E1, 0x7E1F, 0x3E0F, 0x7D9F,
    0x6C9B, 0x0F83, 0x4EB9, 0x023F, 0x6083, 0x7E20, 0x0822, 0x4210,
};

struct mt1_fm mt1_fm __attribute__((section(".data"), aligned(4))) = {0};

static struct mt1_tab *tab(void)
{
    return (struct mt1_tab *)MT1_LIST_AT;
}

/* the label of list row I (0: 1.12 + MULTITONE, slot 0, the first row since 2026-12-02, the User: "1.12 + multitone
 * should be slot zero"; 1 .. rows: the firmwares) */
static const char *label(u32 i)
{
    if (i)
        return tab()->row[i - 1u].name;
    txt_stock[2] = !mt1_list.root_ok || mt1_list.root.pick == 0 ? '*' : ' ';
    return txt_stock;
}

/* the glyph column C (the gap past its width) of character CH, bit 0 the top row: the title's 5 x 7 font (msg.c), or
 * SMALL the rows' 3 x 5 */
static u32 glyph(u32 ch, u32 c, u32 small)
{
    if (c >= (small ? 3u : 5u))
        return 0;
    if (ch >= 'a' && ch <= 'z')
        ch -= 32u;
    if (ch < 0x20u || ch > 0x5Fu)
        ch = '?';
    return small ? (u32)mt1_font_s[ch - 0x20u] >> (5u * c) & 0x1Fu : mt1_font[ch - 0x20u][c];
}

/* the column byte of text S drawn from X0 at screen column X: the title's font (ADV a character, COLS at most) or
 * SMALL the rows' (ADV_S, MT1_ROW_COLS) */
static u32 text_at(const char *s, u32 x0, u32 x, u32 small)
{
    u32 adv = small ? ADV_S : ADV;
    if (x < x0)
        return 0;
    u32 i = (x - x0) / adv;
    if (i >= (small ? MT1_ROW_COLS : COLS))
        return 0;
    for (u32 k = 0; k < i; k++)
        if (!s[k])
            return 0;
    return s[i] ? glyph((u8)s[i], (x - x0) % adv, small) : 0;
}

/* V (0..99) in decimal at S + N -> the next place */
static u32 number(char *s, u32 n, u32 v)
{
    if (v >= 10u)
        s[n++] = (char)('0' + v / 10u);
    s[n++] = (char)('0' + v % 10u);
    return n;
}

/* "N/T": the cursor's row and the rows, right-aligned to column 126 of the title page */
static u32 counter_at(u32 x)
{
    char s[8];
    u32 n = number(s, 0, mt1_fm.cursor + 1u);
    s[n++] = '/';
    n = number(s, n, mt1_fm.rows + 1u);
    s[n] = 0;
    u32 x0 = W - 1u - (n * ADV - 1u);
    return text_at(s, x0, x, 0);
}

/* one byte of the frame: PAGE (7 the top), column X */
static u32 cell(u32 page, u32 x)
{
    if (page == TITLE_PAGE)
        return ((mt1_fm_gone ? text_at(txt_gone, X0, x, 0) : (text_at(txt_title, X0, x, 1) << 1) | counter_at(x)) | 0x80u)
               & 0xFFu;                                                     /* bit 7: the rule under the title */
    if (!page)                                            /* the bottom line: the cursor's note (layout D) */
        return text_at(mt1_fm.cursor ? tab()->row[mt1_fm.cursor - 1u].name + MT1_LINE2 : txt_stock + 19u, X0, x, 1)
               << SHIFT_S;                                /* (1.12 + MULTITONE has none: its NUL) */
    u32 i = mt1_fm.top + (TITLE_PAGE - 1u - page);
    if (i > mt1_fm.rows)
        return 0;
    u32 v = text_at(label(i), X0, x, 1) << SHIFT_S;                                    /* the text on rows 2..6 */
    return (i == mt1_fm.cursor ? ~v : v) & 0xFFu;
}

static volatile u8 *back(void)
{
    return mt1_p_back();
}

/* the pages in MASK (bit p = page p), composed (or blank) into BACK and sent, then one show */
static void send(u32 mask, int blank)
{
    volatile u8 *fb = back();
    for (u32 page = 0; page < 8u; page++) {
        if (!(mask >> page & 1u))
            continue;
        for (u32 col = 0; col < W; col += 8u) {
            u8 b[8];
            for (u32 k = 0; k < 8u; k++) {
                b[k] = blank ? 0 : (u8)cell(page, col + k);
                if (fb)
                    fb[page + 8u * (col + k)] = b[k];
            }
            P_GROUP(col, page, b);
        }
        mt1_fm.pages++;
    }
    P_SHOW();
    mt1_fm.shows++;
}

static u32 count(u32 mask)
{
    u32 n = 0;
    for (; mask; mask >>= 1)
        n += mask & 1u;
    return n;
}

/* the dirty pages sent when the ring has room for all of them (else they wait: -> still dirty) */
static u32 flush(u32 dirty)
{
    if (!dirty)
        return 0;
    if (!mt1_ring_room(count(dirty) * PAGE_BYTES + 1u)) {
        mt1_fm.deferred++;
        return dirty;
    }
    send(dirty, 0);
    return 0;
}

/* list row I's page, or 0 when it is not on the screen */
static u32 page_of(u32 i)
{
    return i >= mt1_fm.top && i < mt1_fm.top + VISIBLE ? 1u << (TITLE_PAGE - 1u - (i - mt1_fm.top)) : 0;
}

static u32 note_due __attribute__((section(".data"))) = 0;   /* the bottom line waits for the cursor to rest */

/* the cursor to row TO: -> the pages to redraw (the bottom line not: drawn once the cursor rests MT1_FM_NOTE_MS, so
 * a move sends as few pages as before it; the User: arrows that answer every press) */
static u32 move_to(u32 to)
{
    u32 from = mt1_fm.cursor, top = mt1_fm.top;
    mt1_fm.cursor = to;
    if (to < top)
        mt1_fm.top = to;
    else if (to >= top + VISIBLE)
        mt1_fm.top = to - (VISIBLE - 1u);
    mt1_fm.moves++;
    note_due = mt1_fm.top == top;                         /* the bottom line once the cursor rests (a scroll: now) */
    if (!note_due)
        return 0xFFu;                                     /* scrolled: every page */
    return 1u << TITLE_PAGE | page_of(from) | page_of(to);
}

static u32 sample(void)
{
    return mt1_keys12() & K_MASK;
}

/* the root with PICK (pending 0, tries 0, last why PLAY), from the scan's copy or new, made in R -> 0 written (R is
 * the root to chain only then) */
static int write_pick(u32 pick, struct mt1_root *r)
{
    for (u32 i = 0; i < sizeof *r / 4u; i++)
        ((u32 *)r)[i] = mt1_list.root_ok ? ((const u32 *)&mt1_list.root)[i] : 0;
    r->magic = MT1_MAGIC_ROOT;
    r->version = MT1_VERSION;
    r->pick = pick;
    r->pending = 0;
    r->tries = 0;
    r->last_why = MT1_WHY_PLAY;
    r->spare &= ~MT1_ROOT_GONE;                           /* (the User's choice made) */
    if (!mt1_drive_ok() || mt1_root_write(r))
        return -1;
    mt1_fm.wrote++;
    return 0;
}

/* the screen blank again before stock goes on (waits up to CLEAR_MS for ring room; skipped if none: stock's next
 * draw covers it) */
static void clear(void)
{
    u32 from = DTCN0;
    for (u32 i = 0; i < MT1_FM_SPINS && !mt1_ring_room(8u * PAGE_BYTES + 1u); i++)
        if (DTCN0 - from > CLEAR_MS * TICKS_MS)
            return;
    send(0xFFu, 1);
    mt1_fm.cleared = 1;
}

static u32 done(u32 end)
{
    mt1_fm.end = end;
    mt1_fm.state = MT1_FM_DONE;
    mt1_fm.t_end = DTCN0;
    if (end != MT1_FM_END_STOCK)                          /* 1.12 + MULTITONE: mt1_late draws stage 1's own frame */
        clear();
    return 0;
}

/* the cursor's first row: the root's pick when it is listed, else 1.12 + MULTITONE (row 0) */
static u32 first_row(void)
{
    u32 pick = mt1_list.root_ok ? mt1_list.root.pick : 0;
    for (u32 i = 0; i < mt1_fm.rows; i++)
        if (pick && tab()->row[i].slot == pick)
            return i + 1u;
    return 0;
}

/* a press (EDGES) once PLAY is let go: -> the pages to redraw; *END set when the menu ends */
static u32 act(u32 edges, u32 *end)
{
    if (edges & K_NO) {
        *end = MT1_FM_END_NO;
        return 0;
    }
    if (edges & K_YES) {
        *end = mt1_fm.cursor ? MT1_FM_END_SLOT : MT1_FM_END_STOCK;
        return 0;
    }
    if ((edges & K_UP) && mt1_fm.cursor > 0)
        return move_to(mt1_fm.cursor - 1u);
    if ((edges & K_DOWN) && mt1_fm.cursor < mt1_fm.rows)
        return move_to(mt1_fm.cursor + 1u);
    return 0;
}

/* the menu's end: -> the slot to chain (its root written into R), or 0 (stock goes on) */
static u32 finish(u32 end, struct mt1_root *r)
{
    if (end == MT1_FM_END_SLOT) {
        u32 slot = tab()->row[mt1_fm.cursor - 1u].slot;
        if (write_pick(slot, r))
            return done(MT1_FM_END_WRITE_FAIL);
        mt1_fm.picked = slot;
        mt1_fm.end = end;
        mt1_fm.state = MT1_FM_DONE;
        mt1_fm.t_end = DTCN0;
        return slot;                                      /* (mt1_late's chain draws its frame over the menu) */
    }
    if (((end == MT1_FM_END_STOCK && mt1_list.root_ok && mt1_list.root.pick != 0) || mt1_fm_gone) && write_pick(0, r))
        end = MT1_FM_END_WRITE_FAIL;                      /* (a removed pick: any end clears GONE, pick 0) */
    return done(end);
}

/* at the decision point, PLAY held, after mt1_list_scan: the menu -> a slot to chain now (R its root as written), or 0 */
u32 mt1_menu(struct mt1_root *r)
{
    mt1_keys_open();                                      /* (early: the panel's change reports from now) */
    mt1_fm.state = MT1_FM_HELD;
    mt1_fm.rows = mt1_list.rows;
    mt1_fm.top = 0;
    mt1_fm.cursor = 0;
    move_to(first_row());
    mt1_fm.moves = 0;
    u32 last = DTCN0, cand = sample(), stable = cand;
    u32 ticks = 0, ms = 0;                                /* the menu's clock: whole ms since it opened */
    u32 cand_at = 0, act_at = 0, rep_at = 0, rep_ms = 0;  /* when the key state last changed, a key last did something,
                                                           * the held arrow last moved; its wait to the next (0: none) */
    mt1_fm.t_open = last;
    send(0xFFu, 0);                                       /* the whole frame first (its bottom line too) */
    note_due = 0;
    u32 dirty = 0;
    for (u32 spin = 0; spin < MT1_FM_SPINS; spin++) {
        mt1_fm.polls++;
        u32 now = DTCN0;                                  /* (successive reads: far less than a wrap apart) */
        for (ticks += now - last; ticks >= TICKS_MS; ticks -= TICKS_MS)
            ms++;
        last = now;
        u32 raw = sample();
        if (raw != cand) {
            cand = raw;
            cand_at = ms;
        }
        u32 edges = 0, rep = 0, end = 0;
        if (cand != stable && ms - cand_at >= MT1_FM_DEBOUNCE_MS) {   /* early and late alike: the level,
                                                          * debounced (early: the panel's full state, asked again) */
            edges = cand & ~stable;
            stable = cand;
        }
        /* UP or DOWN, alone and held since its press, is due to move again (REP). One move at most a pass: after a
         * slow redraw it goes on from the key as it reads then, no moves are made up for */
        if (cand != stable || (stable != K_UP && stable != K_DOWN)) {
            rep_ms = 0;
        } else if (edges) {
            rep_ms = MT1_FM_REPEAT_MS;
            rep_at = ms;
        } else if (rep_ms && ms - rep_at >= rep_ms) {
            rep_ms = MT1_FM_REPEAT_EVERY_MS;
            rep_at = ms;
            rep = act(stable, &end);                      /* (0 at the list's end: the menu's timeout runs) */
        }
        if (mt1_fm.state == MT1_FM_HELD) {
            if (!(stable & K_PLAY)) {                     /* PLAY let go: the keys count from now */
                mt1_fm.state = MT1_FM_OPEN;
                mt1_fm.t_release = now;
                act_at = ms;
            } else if (ms - act_at >= MT1_FM_TIMEOUT_MS) {
                return finish(MT1_FM_END_HELD, r);
            }
        } else if (edges & (K_YES | K_UP | K_NO | K_DOWN)) {
            mt1_fm.presses++;
            act_at = ms;
            dirty |= act(edges, &end);
            if (end)
                return finish(end, r);
        } else if (rep) {
            act_at = ms;
            dirty |= rep;
        } else if (ms - act_at >= MT1_FM_TIMEOUT_MS) {
            return finish(MT1_FM_END_TIMEOUT, r);
        } else if (note_due && ms - act_at >= MT1_FM_NOTE_MS) {
            note_due = 0;
            dirty |= 1u;                                  /* the bottom line: the cursor's note */
        }
        dirty = flush(dirty);
    }
    return finish(MT1_FM_END_SPIN, r);
}
