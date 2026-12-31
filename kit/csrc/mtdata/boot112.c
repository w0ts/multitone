/* Multitone on stock 1.12: the boot check of the working project, its hold, the LOAD / NEW question and the +Drive
 * stamps after stock's writes (boot.c is the plain part). The same file in Wishes and in stage 1's stock 1.12 (the
 * reference member); each build gives mt112_self, mt112_uses and MT112_DMA, and puts its own hooks (boot112.S) at:
 *
 *   0x400cf0f2  the eMMC-ready point (Wishes' dn7_late, stage 1's mt1_hook): mt112_boot(), before stock reads the
 *               working project (0x400cf102 -> 0x400f2168). Compatible: nothing changes. Not compatible: boot flag
 *               bit 0 (0x40287a60, the Early Start-up Menu's EMPTY RESET: the image read 0x400f21e4 skipped, stock's
 *               empty project built) and the hold armed.
 *   0x400bb4a0  `move.l %d0,0x405ce858` (the empty project's "Write project MRAM" request) -> jsr mt112_mram_store:
 *               skipped while held, replayed at the answer.
 *   0x4002f170  `jsr 0x400f2008` (the application task picks the bank its power-off write will fill; until then
 *               0x40296048 is -1 and the power-fail handler 0x400f19b4 writes nothing) -> jsr mt112_next: deferred
 *               while held, so NOTHING overwrites the other firmware's working project on the +Drive until the
 *               answer; replayed at the answer.
 *   0x4002e464  the UI loop's isDirty (Wishes' wr_poll, stage 1's mt1_poll): mt112_poll(screen): the question, the
 *               answer's work, and the working project's stamp kept up to date.
 *   0x40040282  stock's slot write 0x40040190's exit (`lea 52(%sp),%sp ; rts`) -> jmp mt112_slot_tail: the slot's
 *               stamp after a write that succeeded, the result returned as stock's.
 *
 * The question (the User's decision 2, 2026-11-25; a list since 2026-12-16, the User: "the popup is confusing. could we
 * have a popup, with two options, and select up down and yes?"), on stock's own MultiChoiceWindow (0x40118492, the
 * window SYSEX SEND's "SELECT INTERFACE" uses, 0x400a412a) in its vertical form, over MainScreenView:
 *     "<NAME> <M.m> LEFT AN" / "UNSAVED PROJECT:"  (the held project's header says it has unsaved changes: its byte
 *                                                   0x3E, boot.c mt_ws_unsaved; the User, 2026-11-26)
 *     "<NAME> <M.m> PROJECT:"                      (saved; the lines closer than stock's 13 px: tighten)
 *     LOAD A PROJECT          the first row, lit when the window opens
 *     START NEW (DROPS IT)
 * UP / DOWN move the lit row (stock's own), YES takes it:
 *   LOAD A PROJECT  (mt112_asked 3) the window closes, the hold stays; the user opens stock's own PROJECT menu, and
 *        stock's LOAD PROJECT (or NEW PROJECT) releases it the moment it succeeds (the build's mt112_switched() count);
 *   START NEW       (mt112_asked 2) the hold released, stock's empty project stays and is the working project from now.
 * NO does nothing: the window's vtable is a copy of stock's with its key entry ours (mt112_q_key), which drops NO
 * and hands every other key to stock's; stock's NO would close it with no answer. The question stays until a row is
 * taken. (Until 2026-12-16 stock's ConfirmWindow, 0x40112d0e: YES = NEW, NO = LOAD, found confusing.)
 * (Opening stock's LOAD list from here, ProjectMenuView's action 0x401ab704 with MainScreenView as its parent, hung
 * the UI task in the emulator, 2026-11-26: its parent must be the PROJECT menu; so the user opens it.)
 * "Save the projects before, if possible": at power-on the other firmware's working project cannot be opened here,
 * so it cannot be saved here; it stays untouched on the +Drive while the question is up (power off now: it is still
 * there for its own firmware to save). No save question is asked before a switch (a USB PICK, a pick in stage 1's
 * PLAY menu): this hold is what keeps the project, its unsaved byte included (the shared-data plan 14.2).
 *
 * Fail open everywhere: no +Drive, a read that failed MT_RD_TRIES times, no identity, a stamp that does not check ->
 * stock's boot as today. */
#include "boot.h"

typedef mt_u32 u32;
typedef mt_u8 u8;

#ifndef MT112_DMA
#define MT112_DMA (BANK_RAM + 0x80000u + 0x3F800u)  /* Wishes: a free 512 B of the bank list staging (normal.c) */
#endif
#define dma ((u8 *)(MT112_DMA))
/* the slot stamp's own sector (2026-12-31): mt112_slot_written runs in the task that wrote the slot (stock's job worker for a
 * SAVE), below the UI task, whose ws_refresh fills DMA: with one sector for both, the UI task's working stamp could be what the
 * slot's place got */
#ifdef WR_SEC_BOOT112_SLOT                                   /* stock's block read fills it by DMA: outside the chunk (as slotchk112.c's) */
static u8 *const slot_dma = (u8 *)WR_SEC_BOOT112_SLOT;
#elif defined(MT_SEC_BSS)
static u8 slot_dma[512] __attribute__((aligned(16)));
#else
static u8 slot_dma[512] __attribute__((section(".data"), aligned(16)));
#endif

#define BLK_READ   ((int (*)(u32, u32, void *))0x4012C87Au)     /* the stock block driver: 0 ok */
#define BLK_WRITE  ((int (*)(u32, u32, const void *))0x4012CA60u)
#define BLK_READY  (*(volatile u32 *)0x4461C68Cu)
#define BLK_SECTORS (*(volatile u32 *)0x4461C6B0u)
#define BOOT_FLAGS (*(volatile u32 *)0x40287A60u)
#define FLAG_EMPTY 1u
#define NEXT_BANK  (*(volatile int *)0x40296048)               /* the bank index the power-off write fills, or -1 */
#define MRAM_REQ   (*(volatile u32 *)0x405CE858u)
#define PICK_NEXT  ((void (*)(void))0x400F2008u)
#define FRAMES     (*(volatile u32 *)0x4058F8D4u)               /* the audio ISR's frames, 1,500 a second */
#define REFRESH    3000u                                         /* the working stamp looked at every 2 s */

#define Q_NEW        ((u32 (*)(u32))0x40120544u)
#define Q_STR        ((void (*)(void *, const char *, void *))0x401CEAB8u)
#define Q_STR_FREE   ((void (*)(void *))0x401CD008u)
#define Q_FN_FREE    ((void (*)(void *))0x40188366u)
#define Q_LIST       ((void (*)(void *, void *, void *, void *, int))0x40118492u)   /* MultiChoiceWindow(this, &rows,
                                                                    &title, &fn, vertical): rows a vector<string> */
#define Q_ROWS_FREE  ((void (*)(void *))0x4018DF60u)    /* ~vector<string> */
#define Q_KEY        ((u32 (*)(void *, const u32 *))0x401187B8u)   /* MultiChoiceWindow's keys (its vtable slot 2) */
#define Q_OPEN       ((void (*)(void *, void *, int))0x4011CB9Eu)
#define Q_COUNT_FREE ((void (*)(void *))0x401883ACu)
#define Q_MAIN_VIEW  0x44648980u
#define Q_BLOCK_VT   0x401EDBA4u        /* make_shared's block for MultiChoiceWindow (0x400a4128) */
#define Q_BYTES      0xE8u              /* the block (16 B) and the window (0xd8 B), as 0x400a40f2 allocates */
#define Q_VT_FROM    0x40206DECu        /* its vtable's offset-to-top and typeinfo, then 18 slots (0x40206df4..) */
#define Q_VT_WORDS   20u
#define Q_VT_KEY     4u                 /* slot 2 (the keys) in the copy */
#define Q_CODE_NO    12u                /* a key item's code at +12 (0x401162f8): NO 12 (0x401187b8's switch) */

#define D_ __attribute__((section(".data")))
volatile u32 mt112_armed D_ = 0;
volatile u32 mt112_state D_ = 0;      /* 0 not run, 1 compatible, 2 held, 3 no drive, 4 no identity, 5 released */
volatile u32 mt112_asked D_ = 0;
volatile u32 mt112_verdict D_ = 0;    /* mt_compatible's answer at power-on */
volatile u32 mt112_bank D_ = 0;       /* the current bank at power-on (0: none) */
volatile u32 mt112_unsaved D_ = 0;    /* the held project's header said "unsaved changes" (2026-11-26, the User) */
volatile u32 mt112_mram_d0 D_ = 0;    /* 0x400bb4a0's value, when it was held back */
volatile u32 mt112_mram_held D_ = 0;
volatile u32 mt112_next_held D_ = 0;  /* 0x4002f170's call, held back */
volatile u32 mt112_loads D_ = 0;      /* releases by stock's own LOAD / NEW (after NO) */
volatile u32 mt112_ws_writes D_ = 0, mt112_slot_writes D_ = 0, mt112_fails D_ = 0;
volatile u32 mt112_ws_last D_ = 0;    /* the bank and CRC of the working stamp written last (0: none) */
u32 mt112_q_vt[Q_VT_WORDS] D_;        /* the question's vtable: stock's MultiChoiceWindow's, the key entry ours; the
                                         window points at mt112_q_vt + 2 (the checks and Wishes' rec.c know it so) */
volatile u32 mt112_q_nos D_ = 0;      /* NO presses dropped while the question was up (the checks read it) */
static volatile u32 ws_crc D_ = 0, ws_at D_ = 0, pending D_ = 0, switched0 D_ = 0, switched_seen D_ = 0;
static u8 last[MT_ID_BODY] D_;
static u8 ws_keep[MT_WS_HALF] D_;     /* the stamp of the bank current at power-on, carried by every claim (boot.c) */

/* tried MT_RD_TRIES times (2026-12-31): one read refused at power-on let another firmware's project open as stock's own */
static int rd(u32 sector, u8 *buf)
{
    int st, k = MT_RD_TRIES;

    do
        st = BLK_READ(sector, 512u, buf);
    while (st && --k);
    return st;
}

static int wr(u32 sector, const u8 *buf)
{
    return BLK_WRITE(sector, 512u, buf);
}

static const struct mt_io io = {rd, wr};

static int drive_ok(void)
{
    return BLK_READY && BLK_SECTORS > MT_STAMP_SLOT(128u);
}

void mt112_boot(void)
{
    struct mt_self me;
    u32 bank = 0;

    if (!drive_ok()) {
        mt112_state = 3;
        return;
    }
    if (mt112_self(&me)) {
        mt112_state = 4;
        return;
    }
    mt112_verdict = (u32)mt_boot_check(&me, &io, dma, last, &bank);
    mt112_bank = bank;
    mt_ws_keep(dma, bank, ws_keep);     /* (DMA holds the stamp sector when BANK is not 0: it checks it again) */
    if (mt112_verdict == MT_OK) {
        mt112_state = 1;
        return;
    }
    if (NEXT_BANK >= 0)
        mt112_next_held = 1;            /* (picked already: picked again at the answer) */
    NEXT_BANK = -1;                     /* (its initial value: no power-off write until the application task picks) */
    if (bank && !rd(bank, dma) && mt_ws_header_ok(dma))
        mt112_unsaved = (u32)mt_ws_unsaved(dma);
    mt112_armed = 1;
    BOOT_FLAGS |= FLAG_EMPTY;
    mt112_state = 2;
}

#ifdef MT_WIDE_RUNS                             /* (mtdata.h) a firmware with lamps: the stamps name its wide machines too */
#define KSEC_ROOM (96u + 12u + 4u * MT_WUSES_MAX)
static u32 ksec_wide(u8 *ksec, u32 klen, const struct mt_self *me)
{
    extern void mt112_wuses(struct mt_wuses *u);
    struct mt_wuses w;
    u8 v[8u + 4u * MT_WUSES_MAX];
    int n;

    mt112_wuses(&w);
    if (!klen || (!w.n && !w.more))
        return klen;
    n = mt_tlv_put(ksec, klen, MT_K_WUSES, v, mt_wuses_bytes(&w, me->id, v), KSEC_ROOM);
    return n < 0 ? klen : (u32)n;
}
#else
#define KSEC_ROOM 96u
#define ksec_wide(ksec, klen, me) (klen)
#endif

/* the kernel's section of the live project, and its working stamp written when it changed (the UI task) */
static void ws_refresh(void)
{
    struct mt_self me;
    struct mt_uses u;
    u8 ksec[KSEC_ROOM];
    int next = NEXT_BANK;
    u32 klen, bank, crc;

    if (mt112_armed || next < 0 || next > 1 || !drive_ok() || mt112_self(&me))
        return;
    mt112_uses(&u);
    klen = ksec_wide(ksec, mt_ksec_build(ksec, sizeof ksec, me.id, &u), &me);
    bank = next ? MT_WS_BANK_B : MT_WS_BANK_A;
    if (!klen || mt_ws_claim(dma, bank, ksec, klen, ws_keep))
        return;
    crc = mt_crc32(dma, 512u) ^ bank;
    if (crc == ws_crc)
        return;
    if (wr(MT_STAMP_WS, dma)) {
        mt112_fails++;
        return;
    }
    ws_crc = crc;
    mt112_ws_last = bank;
    mt112_ws_writes++;
}

void mt112_slot_written(u32 slot, u32 ok)
{
    struct mt_self me;
    struct mt_uses u;
    u8 ksec[KSEC_ROOM];
    u32 klen;

    if (!(ok & 0xFFu) || slot > 128u || !drive_ok() || mt112_self(&me))
        return;
    mt112_uses(&u);
    klen = ksec_wide(ksec, mt_ksec_build(ksec, sizeof ksec, me.id, &u), &me);
    if (klen && !mt_slot_stamp(&io, slot, slot_dma, ksec, klen))
        mt112_slot_writes++;
    else
        mt112_fails++;
#ifdef MT112_SIDECAR
    {                                   /* 2026-12-10, Wishes: its sample sidecar, written by the UI loop (ident.c) */
        extern void smp_sp_note(u32 slot);
        smp_sp_note(slot);
    }
#endif
}

/* the hold released (either answer): the two held-back steps replayed, as stock would have run them at start-up */
static void release(void)
{
    mt112_armed = 0;
    if (mt112_mram_held)
        MRAM_REQ = mt112_mram_d0;
    if (mt112_next_held)
        PICK_NEXT();
    mt112_mram_held = mt112_next_held = 0;
    switched_seen = 0;                  /* (a later hold counts stock's switches from its own start) */
    mt112_state = 5;
    ws_crc = 0;
}

/* -- the question ------------------------------------------------------------------------------------------------ */

static int ram_ok(u32 a)
{
    return a >= 0x40000000u && a < 0x48000000u && !(a & 3u);
}

static void answer(void *functor, u32 row)          /* the std::function<void(int)>'s invoker: the row taken (by
                                                       value, as 0x4019d452 calls it); the work is done in the poll */
{
    (void)functor;
    mt112_asked = row == 1u ? 2u : 3u;              /* START NEW : LOAD A PROJECT */
    pending = 1;
}

/* the window's keys (its vtable slot 2): NO dropped (the question stays until a row is taken), every other key
 * stock's: UP / DOWN move the lit row, YES answers with it and closes the window, the rest is taken and dropped */
u32 mt112_q_key(void *view, const u32 *item)
{
    if (item[3] == Q_CODE_NO) {
        mt112_q_nos++;
        return 1;
    }
    return Q_KEY(view, item);
}

static int manage(u32 *dest, const u32 *src, int op)
{
    if (op == 0)
        dest[0] = 0;
    else if (op == 1)
        dest[0] = (u32)src;
    else if (op == 2) {
        dest[0] = src[0];
        dest[1] = src[1];
    }
    return 0;
}

static char upper(u8 c)
{
    return (char)(c >= 'a' && c <= 'z' ? c - 32 : c);
}

static u32 put_num(char *s, u32 n, u32 v)
{
    if (v >= 100u)
        s[n++] = (char)('0' + v / 100u);
    if (v >= 10u)
        s[n++] = (char)('0' + v / 10u % 10u);
    s[n++] = (char)('0' + v % 10u);
    return n;
}

/* the window's title, each line at most 21 characters (stock's line): "<NAME> <major>.<minor> PROJECT:", or, when the
 * held project has unsaved changes, "<NAME> <major>.<minor> LEFT AN" and "UNSAVED PROJECT:" on a second line (stock's
 * window breaks its title at '\n', 0x4015165c); the name cut to fit (the colons: the User, 2026-12-16) */
static void title_of(char *s, u32 unsaved)
{
    static const char saved[] = " PROJECT:", left[] = " LEFT AN\nUNSAVED PROJECT:";
    const char *tail = unsaved ? left : saved;
    char v[8];
    u32 n = 0, k, vlen = put_num(v, 0, last[4]) + 1u + put_num(v, 0, last[5]);
    u32 room = 21u - (unsaved ? 8u : 9u) - 1u - vlen;  /* where the name stops: " LEFT AN" 8, " PROJECT:" 9 */

    for (k = 0; k < 16u && last[24u + k] && n < room; k++)
        s[n++] = upper(last[24u + k]);
    s[n++] = ' ';
    n = put_num(s, n, last[4]);
    s[n++] = '.';
    n = put_num(s, n, last[5]);
    for (k = 0; tail[k]; k++)
        s[n++] = tail[k];
    s[n] = 0;
}

/* the lines closer together (the User, 2026-12-16: "why extra spaces between lines ?"). Stock's window puts every line,
 * title and rows alike, 13 px apart (its pitch at +168, 0x401185c2) and sizes its box for that (+84 = 13 x lines + 9,
 * 0x4011878e; the box centred on y 31 by 0x4011a524); its draw (0x401182b0) takes each line's y from the table at +180
 * (title lines first, 8 at most) and lights a row from y - 3 to y + the font's 5 px. Both are the instance's own
 * fields, filled once by the constructor: here they are filled again, the title lines Q_TITLE_PITCH apart, the rows
 * Q_ROW_PITCH (stock's menus step 8 px, VerticalMenuView 0x4011bc9c), Q_TITLE_GAP between the two, with stock's own
 * margins (height = span + 22, the first line at span / 2 + 28, as the constructor's for its 13 px) */
#define Q_HEIGHT       84u
#define Q_LINE_Y       180u
#define Q_TITLE_PITCH  7u
#define Q_TITLE_GAP    10u
#define Q_ROW_PITCH    9u
static void tighten(u32 *w, u32 title_lines)
{
    u32 span = (title_lines - 1u) * Q_TITLE_PITCH + Q_TITLE_GAP + Q_ROW_PITCH;   /* (two rows) */
    u32 *y = w + Q_LINE_Y / 4u, at = (span + 57u) / 2u, k;

    for (k = 0; k < title_lines + 2u; k++) {
        y[k] = at;
        at -= k + 1u < title_lines ? Q_TITLE_PITCH : k + 1u == title_lines ? Q_TITLE_GAP : Q_ROW_PITCH;
    }
    w[Q_HEIGHT / 4u] = span + 22u;
}

static void ask(void *screen)
{
    u32 main_view = *(volatile u32 *)Q_MAIN_VIEW;
    char title[48];
    char alloc = 0;
    u32 s_title = 0, rows[3], fn[4], sp[2], *blk, *row, k;

    if (!ram_ok(main_view) || *(volatile u32 *)(main_view + 44u) != (u32)screen)
        return;                                          /* not up yet: the next pass tries again */
    row = (u32 *)Q_NEW(8u);                              /* the rows: a vector<string> of two (0x400a40a0) */
    blk = (u32 *)Q_NEW(Q_BYTES);
    if (!ram_ok((u32)row) || !ram_ok((u32)blk)) {
        mt112_asked = 4;
        return;
    }
    Q_STR(&row[0], "LOAD A PROJECT", &alloc);
    Q_STR(&row[1], "START NEW (DROPS IT)", &alloc);
    rows[0] = (u32)row;
    rows[1] = rows[2] = (u32)(row + 2);
    blk[0] = Q_BLOCK_VT;
    blk[1] = 1;
    blk[2] = 1;
    blk[3] = (u32)blk + 16u;
    fn[0] = 0;
    fn[1] = 0;
    fn[2] = (u32)manage;
    fn[3] = (u32)answer;
    title_of(title, mt112_unsaved);
    Q_STR(&s_title, title, &alloc);
    Q_LIST(blk + 4, rows, &s_title, fn, 1);              /* (it copies the rows and the title) */
    tighten(blk + 4, mt112_unsaved ? 2u : 1u);
    Q_ROWS_FREE(rows);
    Q_STR_FREE(&s_title);
    Q_FN_FREE(fn);
    for (k = 0; k < Q_VT_WORDS; k++)                     /* stock's vtable, the keys ours */
        mt112_q_vt[k] = ((const u32 *)Q_VT_FROM)[k];
    mt112_q_vt[Q_VT_KEY] = (u32)mt112_q_key;
    blk[4] = (u32)(mt112_q_vt + 2);
    sp[0] = (u32)blk + 16u;
    sp[1] = (u32)blk;
    mt112_asked = 1;
    Q_OPEN((void *)main_view, sp, 0);
    Q_COUNT_FREE(&sp[1]);
}

/* the hold ends when stock's own LOAD or NEW succeeds: the project it brought is the working one. Every pass of the UI loop from
 * the first, also while the question still waits for a quiet page (s1quest.c, Wishes' wquest.c; 2026-12-31: counted only once it
 * could open, a LOAD before that was missed and the project the user had loaded stayed held, never written at power-off).
 * -> 1 released */
int mt112_hold_poll(void)
{
    u32 now = mt112_switched();

    if (!switched_seen) {
        switched0 = now;
        switched_seen = 1;
    }
    if (now == switched0)
        return 0;
    mt112_loads++;
    release();
    return 1;
}

int mt112_poll(void *screen)
{
    if (pending) {
        pending = 0;
        if (mt112_asked == 2u)
            release();                                  /* START NEW */
        return 1;                                       /* (LOAD A PROJECT: held until stock's own LOAD or NEW) */
    }
    if (mt112_armed) {
        if (mt112_hold_poll())
            return 0;
        if (!mt112_asked)
            ask(screen);
        return mt112_asked == 1u;
    }
    if (FRAMES - ws_at >= REFRESH) {
        ws_at = FRAMES;
        ws_refresh();
    }
    return 0;
}
