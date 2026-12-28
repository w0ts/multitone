/* Multitone: the format guard's boot-task check (docs/design/multitone/format-guard.md, section 3.4; s1.h struct
 * mt1_fg). Apart from the question (fmtguard.c) because the kernel's guest patch (kernel.c) needs only this, and the
 * emulator's own kernel builds (scripts/emu_multitone_p3.py) link kernel.c with it alone.
 *
 * Stock 1.12's boot task calls 0x4012D484 (MmcFs: 0 not mounted, 1 mounted without 0xBEEFBACE, 2 formatted) at
 * 0x4002ED5E and formats on 1, or on flags bit 4; else it posts the factory content when flags bit 1 is set (stock
 * 1.11's boot task: the same code at the same address, its state call 0x4012D1A4). That call
 * becomes `jsr mt_fg_state`: in stage 1 (dnfw.mods.multitone) and in every guest the kernel boots (kernel.c patch). */

#include "s1.h"

typedef uint32_t u32;

/* stock's addresses, 1.12's (stage 1 itself and a 1.12 guest) and 1.11's (a 1.11 guest; MT111, 2026-12-28, the same
 * code at the addresses fgsites.h's 1.11 table checks: ANCHOR 2 and 3's MT_READY, ANCHOR 1's flags word, ANCHOR 4's
 * routine; the driver's entries as port_os112.py's alignment places them, their 12 bytes checked here as 1.12's).
 * mt_fg_base picks one (kernel.c patch: the guest's table; 0 for stage 1's own boot). */
enum { AT_READY, AT_FLAGS, AT_STATE, AT_DRV_READ, AT_DRV_WRITE, AT_N };
static const u32 fg_at[2][AT_N] = {
    {0x4461C68Cu, 0x40287A60u, 0x4012D484u, 0x4012C87Au, 0x4012CA60u},     /* MT_FG_T112 */
    {0x4461B68Cu, 0x40287520u, 0x4012D1A4u, 0x4012C59Au, 0x4012C780u},     /* MT_FG_T111 */
};
uint32_t mt_fg_base __attribute__((section(".data"))) = 0;
#define FG_AT(k)    fg_at[mt_fg_base & 1u][k]

#define DRV_READY   (*(volatile u32 *)FG_AT(AT_READY))          /* MT_READY: set once by the eMMC init 0x4012c3b4 */
#define FLAGS       (*(volatile u32 *)FG_AT(AT_FLAGS))          /* stock's copy of the bootstrap's flags word */
#define FL_FACTORY  0x02u
#define FL_FORMAT   0x10u
#define STATE_FN    ((u32 (*)(void *))FG_AT(AT_STATE))

struct mt1_fg mt1_fg __attribute__((section(".data"), aligned(4))) = {0};

/* --- the deferred root write (nobs2 B2, option D: the early decision never writes the +Drive) ---------------------
 * A chain decided early carries the root's new value in the mark (spare[1], s1.h MT1_RW_*): pick, pending 1, tries +
 * 1, last why CHAINED (and a PLAY-menu pick's GONE cleared). The kernel's boot copies it here; the guest's boot task
 * reaches this call once its +Drive is up (stock's state call: 2 = mounted and formatted), and the root is written
 * there through STOCK's driver, on a controller stock started. A guest that hangs before that point is not counted
 * (the User's choice of D, 2026-11-28: STOP held at power-on is the way out). Never on a format path (state 1), never
 * without MT_READY, never unless the two driver entries hold stock's bytes (1.12's and 1.11's are the same). */
#define DRV_READ    ((int (*)(u32, u32, void *))FG_AT(AT_DRV_READ))
#define DRV_WRITE   ((int (*)(u32, u32, const void *))FG_AT(AT_DRV_WRITE))
#define MT1_DRV_BASE_SEC MT1_DRV_BASE

uint32_t mt_crc32(const void *p, uint32_t n);                      /* kernel.c */
void mt_crc_init(void);

struct mt1_dfr mt1_dfr __attribute__((section(".data"), aligned(4))) = {0};
static uint8_t dfr_sec[512] __attribute__((section(".data"), aligned(16))) = {0};
static uint8_t drv_head[12] __attribute__((section(".data"))) = {0x4F, 0xEF, 0xFF, 0xEC, 0x48, 0xD7, 0x04, 0x3C, 0x28, 0x2F, 0x00, 0x18};

u32 mt1_root_pack(const struct mt1_root *r)
{
    u32 tries = r->tries > 0xFFu ? 0xFFu : r->tries;
    return MT1_RW_TAG | (r->spare & 0xFu) << 20 | (r->last_why & 0x1Fu) << 15 | (r->pending & 1u) << 14
        | tries << 6 | (r->pick & 0x3Fu);
}

int mt1_root_unpack(u32 w, struct mt1_root *r)
{
    if ((w & 0xFF000000u) != MT1_RW_TAG || (w & 0x3Fu) >= MT_SLOTS)
        return -1;
    r->magic = MT1_MAGIC_ROOT;
    r->version = MT1_VERSION;
    r->pick = w & 0x3Fu;
    r->tries = (w >> 6) & 0xFFu;
    r->pending = (w >> 14) & 1u;
    r->last_why = (w >> 15) & 0x1Fu;
    r->spare = (w >> 20) & 0xFu;
    r->crc = mt_crc32(r, sizeof *r - 4u);
    return 0;
}

static int stock_driver(void)
{
    for (u32 i = 0; i < sizeof drv_head; i++)
        if (((const volatile uint8_t *)DRV_READ)[i] != drv_head[i]
            || ((const volatile uint8_t *)DRV_WRITE)[i] != drv_head[i])
            return 0;
    return 1;
}

static void dfr_apply(u32 state)
{
    struct mt1_dfr *d = &mt1_dfr;
    struct mt1_root r;
    d->calls++;
    if (d->done || !mt1_fg.guest || (d->word & 0xFF000000u) != MT1_RW_TAG)
        return;
    if (state != 2u || !DRV_READY) {
        d->rc = MT1_DFR_NOT_NOW;                                /* (asked again at the next call, if any) */
        return;
    }
    d->done = 1;
    if (!stock_driver()) {
        d->rc = MT1_DFR_DRIVER;
        return;
    }
    mt_crc_init();
    if (mt1_root_unpack(d->word, &r)) {
        d->rc = MT1_DFR_FAILED;
        return;
    }
    for (u32 i = 0; i < 512u / 4u; i++)
        ((u32 *)dfr_sec)[i] = i < sizeof r / 4u ? ((const u32 *)&r)[i] : 0u;
    d->rc = DRV_WRITE(MT1_DRV_BASE_SEC, 512u, dfr_sec) ? MT1_DFR_FAILED : MT1_DFR_WRITTEN;
}

/* the boot task's state call (0x4002ED5E `jsr 0x4012D484` -> `jsr mt_fg_state`; the MmcFs at 4(sp), the state in
 * d0, as stock's): stock's own verdict, and the same NO when it is "format" (state 1, or flags bit 4) or "factory
 * content" (flags bit 1) and this boot has no YES. State 1 with no YES: MT_READY cleared (the mount read only;
 * nothing may write the store) and 0 returned (the no-format path). State 2: the +Drive stays mounted and in use,
 * only the job is stopped; the record keeps its armed bit, so the next power-on predicts it and asks. */
u32 mt_fg_state(void *fs)
{
    u32 r = STATE_FN(fs), flags = FLAGS;
    mt1_fg.calls++;
    mt1_fg.state = r;
    if ((r == 1u || (flags & (FL_FORMAT | FL_FACTORY))) && mt1_fg.answer != MT1_FG_ANS_FORMAT) {
        mt1_fg.late = 0x80000000u | (flags & 0xFFFFu) << 8 | r;
        if (r == 1u) {
            DRV_READY = 0;
            r = 0;
        }
        FLAGS = flags & ~(FL_FORMAT | FL_FACTORY);
    }
    dfr_apply(r);
    return r;
}
