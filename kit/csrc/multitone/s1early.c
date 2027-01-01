/* Multitone stage 1's EARLY decision (nobs2 stage B2; docs/design/multitone/nobs2.md, sections 2 and 9; s1.h). The User,
 * 2026-11-28: "less drivers => less problems. faster"; GO for B2 the same evening.
 *
 * kernel.c's mt_init runs where the platform loader calls a chunk's init (0x4000053E: stock's data copied, the chunks
 * placed, before stock's BSS clear and main; interrupts masked at the CPU, the data cache off). With no mark of ours it
 * calls mt1_early, which decides what stage 1 decided at 0x400cf0f2 so far, before stock starts, with the three polled
 * drivers of csrc/multitone/early/ and nothing of stock's:
 *
 *   e_save          the drivers' declared registers read (e_before)
 *   the keys        the panel asked as the 1.12 bootstrap asks it at every boot (`60 01`, seven tag-2 reports,
 *                   e_keys_ask): none within MT1_EARLY_KEYS_MS -> DEFER (KEYS); STOP held -> DEFER (STOP): recovery
 *                   stays the late hook's path, exactly as before
 *   the +Drive      e_mmc_init (read only, polled; its guard: scripts/check_early_readonly.py) -> DEFER (MMC) when it
 *                   does not come up; a card smaller than the Multitone range -> DEFER (DRIVE)
 *   what stays late the format guard's prediction (fmtguard.c mt1_fg_predict, read through the early driver): anything
 *                   it would ask about -> DEFER (GUARD); a scheduled erase (the MTER record at 0x4D80F0) -> DEFER
 *                   (ERASE): both write the +Drive and run through stock's driver, late
 *   the decision    stage1.c mt1_decide, the same code as late: PLAY (the menu, keys from the panel's change reports),
 *                   the root, a pick, its fallback, a removed pick's list. Any read failing -> DEFER (READ)
 *   a chain         (stage1.c chain_early) the root's new value packed into the mark (option D: the guest writes it
 *                   through stock's driver, fgstate.c); the jump without the reset when the root has MT1_ROOT_NOBS and
 *                   every driver put its registers back, else our soft reset; either way the card IDLE (CMD0), the
 *                   eSDHC reset and its clock off, the bus pins and port E as found, the panel `60 02` and empty
 *   stock goes on   (pick 0, no root, a bad slot, the menu's NO or 1.12 + MULTITONE) -> STOCK: the same put-back, and
 *                   the late hook only finishes: what was drawn replayed through stock's sender (so stock's BACK holds
 *                   the glass), the root the menu chose written through stock's driver, the why
 *
 * DEFER puts everything back the same way and returns: the late hook then decides as it always did (stage 1 f2c324b1,
 * on the DN2 since 2026-11-28). So every early failure falls back to the proven path, never to a guess.
 *
 * The io below is what stage1.c, list.c, menu.c, msg.c and fmtguard.c's prediction read and draw through: stock's
 * driver, sender and key state late, the early drivers while mt1_io_early is 1. Nothing here calls stock's code. */

#include "s1.h"
#include "early/early.h"
#include "wavepump.h"

typedef uint32_t u32;
typedef uint8_t u8;

#define DRV_READ    ((int (*)(u32, u32, void *))0x4012C87Au)       /* stock's block driver: (sector, bytes, buf) */
#define KEYS        ((volatile const u8 *)0x445A2E30u)              /* stock's button state, one byte a channel */
#define P_GROUP     ((void (*)(u32, u32, const u8 *))0x40131F04u)   /* stock: one group (column, page, 8 bytes) */
#define P_SHOW      ((void (*)(void))0x40131EECu)                    /* stock: the panel's show (0xB8) */
#define P_BACK      (*(volatile u32 *)0x402A10CCu)                    /* stock's BACK: -> the frame on the glass */
#define DTCN0       (*(volatile const u32 *)0xFC07000Cu)
#define KEY_STOP    0x10u                                            /* channel 2 */
#define ER_REQ      (MT1_DRV_BASE + 0xF0u)                           /* guestrx.c: the scheduled erase's request */
#define ER_MTER     0x4D544552u

void mt_crc_init(void);                                              /* kernel.c */
void mt_cache(int on);
extern struct mt1_state mt1_state;                                  /* stage1.c */
extern struct mt1_msg mt1_msg;                                      /* msg.c */

u32 mt1_io_early __attribute__((section(".data"))) = 0;
struct mt1_early mt1_early_st __attribute__((section(".data"), aligned(4))) = {0};
struct mt_pump mt1_pump_st __attribute__((section(".data"), aligned(4))) = {0};
static u8 glass[1024] __attribute__((section(".data"), aligned(4))) = {0};   /* what the early decision drew */

/* --- the io ------------------------------------------------------------------------------------------------------ */

int mt1_rd(u32 sector, u32 bytes, void *buf)
{
    if (mt1_io_early) {
        if (e_mmc_read(sector, (bytes + 511u) >> 9, (u32 *)buf, 0)) {
            mt1_early_st.io_err++;
            return -1;
        }
        return 0;
    }
    return DRV_READ(sector, bytes, buf);
}

u32 mt1_keys12(void)
{
    if (mt1_io_early) {
        /* 2026-11-29, measured on the DN2 (stage 1 bb55d4af): the panel's change reports (`60 00`) left PLAY "held"
         * after its release (chan[2] 0x08, 7 reports on channel 2, the menu never left HELD). Its answers to `60 01`
         * are full key states (all seven channels within ~1 ms). So the state is asked again every
         * MT1_EARLY_ASK_MS and the menu debounces the level, as the late menu did with stock's state. */
        static u32 ask_at __attribute__((section(".data"))) = 0;
        if ((u32)(E_DTCN0 - ask_at) >= MT1_EARLY_ASK_MS * 132000u) {
            (void)e_keys_ask(MT1_EARLY_KEYS_MS);
            ask_at = E_DTCN0;
        } else {
            e_keys_poll();
        }
        return (e_keys_st.chan[1] & 0xFFu) | (e_keys_st.chan[2] & 0xFFu) << 8;
    }
    return (u32)KEYS[1] | (u32)KEYS[2] << 8;
}

/* the menu opens (menu.c): early, the keys asked again (`60 01`: PLAY may have been let go since the first ask, which
 * the panel does not report in that mode), then the panel reports its changes from now (`60 00`, the bootstrap's
 * start-up menu's mode); the presses latched so far dropped */
void mt1_keys_open(void)
{
    if (!mt1_io_early)
        return;
    (void)e_keys_ask(MT1_EARLY_KEYS_MS);                 /* (no answer: the state of the first ask stays; from now
                                                          * mt1_keys12 asks again every MT1_EARLY_ASK_MS) */
}

void mt1_p_group(u32 col, u32 page, const u8 *b8)
{
    if (mt1_io_early)
        e_panel_group(col, page, b8);
    else
        P_GROUP(col, page, b8);
}

void mt1_p_show(void)
{
    if (mt1_io_early) {
        e_panel_show();
        mt1_early_st.drew++;
    } else {
        P_SHOW();
    }
}

volatile u8 *mt1_p_back(void)
{
    if (mt1_io_early)
        return glass;                                    /* (msg.c and menu.c write each group they send into it) */
    u32 b = P_BACK;
    return b >= 0x40000000u && b <= 0x48000000u - 1024u ? (volatile u8 *)b : 0;
}

/* the boot wave while a firmware loads (wavepump.h; its code is in the services chunk): on from a boot frame drawn here to
 * the next byte anything else sends (e_panel_byte) or the leave, whichever is first */
void mt1_pump(void)
{
    if (mt1_pump_st.on)
        (void)((u32 (*)(struct mt_pump *, volatile u8 *, struct mt_wave *, u32))MT1_PUMP_STEP)(&mt1_pump_st, glass, &mt_wave, 0);
}

void mt1_pump_start(u32 pct)
{
    ((void (*)(struct mt_pump *, struct mt_wave *, u32))MT1_PUMP_START)(&mt1_pump_st, &mt_wave, pct);
}

void mt1_pump_stop(void)
{
    if (!mt1_pump_st.on)
        return;
    ((void (*)(struct mt_pump *, volatile u8 *, struct mt_wave *))MT1_PUMP_STOP)(&mt1_pump_st, glass, &mt_wave);
    mt1_msg.bar = mt1_pump_st.bar;
}

/* --- leaving --------------------------------------------------------------------------------------------------- */

/* every driver's state put back: the panel in the bootstrap's hand-over mode, the card IDLE and the eSDHC reset with
 * its clock off, the bus pins and port E as found, the transmitter empty; then all read again -> 0 when everything
 * ended as found (the park clean, e_check's mask 0, the transmitter empty) */
int mt1_early_leave(void)
{
    struct mt1_early *e = &mt1_early_st;
    mt1_pump_stop();
    e_keys_mode(E_KEYS_QUIET);
    e->park = (u32)e_mmc_park();
    if (e_mmc_st.reached)                                /* (pins and port E written only if the +Drive was started) */
        e_restore();
    e->drained = e_panel_drain();
    e->diff = e_check();
    e->t_exit = DTCN0;
    return e->park || e->diff || e->drained != 1u;
}

void mt1_early_stamp(void)
{
    const struct mt1_early *e = &mt1_early_st;
    volatile u32 *w = (volatile u32 *)MT1_EARLY_STAMP_AT;   /* (the data cache off or write-through here) */
    w[0] = 0xE1000000u | (e->verdict & 0xFFu) << 16 | (e->why & 0xFFu) << 8 | (e->keys2 & 0xFFu);
    w[1] = (e->keys1 & 0xFFu) << 24 | (e->mmc & 0xFFu) << 16 | (e->park & 0xFFu) << 8 | (e->diff & 0xFFu);
    w[2] = e->t_exit - e->t_entry;
    w[3] = e->root_word;
}

static void done(u32 verdict, u32 why)
{
    struct mt1_early *e = &mt1_early_st;
    e->verdict = verdict;
    e->why = why;
    (void)mt1_early_leave();
    mt1_early_stamp();
    mt1_state.why = MT1_WHY_NOT_RUN;                     /* (the receiver stays held until the late hook's end) */
    mt_cache(0);
    mt1_io_early = 0;
}

u32 mt1_early_defer(u32 why)
{
    done(MT1_EV_DEFER, why);
    return 0;
}

/* --- the decision ---------------------------------------------------------------------------------------------- */

static int erase_pending(void)
{
    u32 w[128];                                          /* (on the start-up stack: the chunk ends at the mark) */
    const u8 *esec = (const u8 *)w;
    return !mt1_rd(ER_REQ, 512u, w)
        && ((u32)esec[0] << 24 | (u32)esec[1] << 16 | (u32)esec[2] << 8 | esec[3]) == ER_MTER;
}

void mt1_early(void)
{
    struct mt1_early *e = &mt1_early_st;
    e->t_entry = DTCN0;
    e_clock_probe();
    e_save();
    mt1_io_early = 1;
    if (!e_keys_ask(MT1_EARLY_KEYS_MS)) {
        mt1_early_defer(MT1_ED_KEYS);
        return;
    }
    e->t_keys = DTCN0;
    e->keys1 = e_keys_st.chan[1] & 0xFFu;
    e->keys2 = e_keys_st.chan[2] & 0xFFu;
    if (e->keys2 & KEY_STOP) {
        mt1_early_defer(MT1_ED_STOP);
        return;
    }
    mt_cache(1);
    e->mmc = (u32)e_mmc_init();
    e->t_mmc = DTCN0;
    if (e->mmc) {
        mt1_early_defer(MT1_ED_MMC);
        return;
    }
    if (!mt1_drive_ok()) {
        mt1_early_defer(MT1_ED_DRIVE);
        return;
    }
    mt_crc_init();
    u32 want = mt1_fg_predict();
    e->fg_end = mt1_fg.end;
    if (!e->io_err && erase_pending()) {
        mt1_early_defer(MT1_ED_ERASE);
        return;
    }
    if (e->io_err) {
        mt1_early_defer(MT1_ED_READ);
        return;
    }
    if (want || mt1_fg.end != MT1_FG_END_CLEAN) {
        mt1_early_defer(MT1_ED_GUARD);
        return;
    }
    u32 why = mt1_decide(e->keys2);                      /* (a chain does not come back; CHECK came back deferred) */
    if (e->verdict == MT1_EV_DEFER)
        return;
    if (e->io_err) {
        mt1_early_defer(MT1_ED_READ);
        return;
    }
    done(MT1_EV_STOCK, why);
}

/* the late hook's first step (stage1.c mt1_late): what the early decision drew sent again through stock's own sender,
 * every group also into stock's BACK, so stock's next draw diffs against what is on the glass */
void mt1_early_replay(void)
{
    if (!mt1_early_st.drew)
        return;
    volatile u8 *fb = mt1_p_back();
    for (u32 page = 0; page < 8u; page++)
        for (u32 col = 0; col < 128u; col += 8u) {
            u8 b[8];
            for (u32 k = 0; k < 8u; k++) {
                b[k] = glass[page + 8u * (col + k)];
                if (fb)
                    fb[page + 8u * (col + k)] = b[k];
            }
            P_GROUP(col, page, b);
        }
    P_SHOW();
}
