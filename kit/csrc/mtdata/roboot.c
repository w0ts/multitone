/* A project opened with OPEN READ-ONLY (slotchk112.c) stays read-only over a power-off (2026-12-30), on stock 1.12.
 *
 * The session's read-only slots are in RAM, and stock's power-off write makes the working project ours: its stamp is this
 * firmware's, so the next power-on opens it with no question, still belonging to the other firmware's slot. A SAVE then wrote over
 * that slot. So at power-on, once, the stamp of the slot the working project belongs to is read as before a LOAD, and a slot of a
 * firmware that is not compatible is marked again. Nothing new is stored. A SAVE AS onto a slot stamps it as ours, so a slot
 * the user chose to write over is not marked later.
 *
 * mt_ro_boot_poll: the UI loop's, before anything else of the build asks for the read-only slots. A sector that cannot be read is
 * not taken for a compatible one: the slot is read-only until it can be read, tried once a second. */
#include "slotchk.h"

typedef mt_u32 u32;
typedef mt_u8 u8;
#define D_ __attribute__((section(".data")))

#ifdef MT_RO_KERNEL                             /* stage 1: this file is in the debug chunk, these are the kernel's */
#define ME(s)        ((int (*)(struct mt_self *))MT_RO_ME)(s)
#define RO_BITS      ((u32 *)MT_RO_BITS)
#define HELD         (*(volatile u32 *)MT_RO_HELD)
#else
extern int mt_me(struct mt_self *s);
extern u32 mt_ro_bits[];
extern volatile u32 mt112_armed;
#define ME(s)        mt_me(s)
#define RO_BITS      mt_ro_bits
#define HELD         mt112_armed
#endif
#define BLK_READ     ((int (*)(u32, u32, void *))0x4012C87Au)              /* (sector, bytes, buf) -> 0 ok */
#define BLK_READY    (*(volatile u32 *)0x4461C68Cu)
#define BLK_SECTORS  (*(volatile u32 *)0x4461C6B0u)
#define FRAMES       (*(volatile u32 *)0x4058F8D4u)                        /* 1,500 a second */
#define ACTIVE       (*(volatile signed char *)0x405CE899u)                /* the working project's slot, -1 none */
#define AGAIN        1500u

/* slotchk112.c's two sectors: the UI task's too, and filled and read within one call there and here */
#ifdef WR_SEC_SLOTCHK_HEAD
static u8 *const head = (u8 *)WR_SEC_SLOTCHK_HEAD;
#elif defined(MT_SEC_BSS)
static u8 head[512] __attribute__((aligned(16)));
#else
static u8 head[512] __attribute__((section(".data"), aligned(16)));
#endif
#ifdef WR_SEC_SLOTCHK_STAMP
static u8 *const stamp = (u8 *)WR_SEC_SLOTCHK_STAMP;
#elif defined(MT_SEC_BSS)
static u8 stamp[512] __attribute__((aligned(16)));
#else
static u8 stamp[512] __attribute__((section(".data"), aligned(16)));
#endif

u32 mt_ro_boot D_ = 0;                          /* 0 to look, 1 looked, 2 a read failed: read-only until it can be read */
u32 mt_ro_boot_marks D_ = 0;
static u32 tried D_ = 0;
int mt_ro_unread D_ = -1;                       /* the slot marked only because it could not be read (who marks it for a reason of
                                                 * its own meanwhile sets this to -1: Wishes' mk2.c) */

/* -> 1 slot N is of a firmware that is not compatible, 0 it is not, -1 not read */
static int foreign(u32 n)
{
    struct mt_self me;
    u8 last[MT_ID_BODY];

    if (BLK_READ(mt_slot_sector(n), 512u, head) != 0 || BLK_READ(MT_STAMP_SLOT(n), 512u, stamp) != 0)
        return -1;
    return ME(&me) == 0 && mt_slot_verdict(&me, head, stamp, last) != MT_OK;
}

void mt_ro_boot_poll(void)
{
    int n = ACTIVE, was = mt_ro_unread, is = 0;

    if (mt_ro_boot == 1u || (mt_ro_boot == 2u && FRAMES - tried < AGAIN) || !BLK_READY)
        return;                                 /* (no +Drive yet: nothing can be saved either) */
    /* (held: the working project is not open, and a LOAD asks for itself) */
    if (!HELD && n >= 0 && BLK_SECTORS > MT_STAMP_SLOT((u32)n) && (was == n || !mt_ro_has(RO_BITS, (u32)n)))
        is = foreign((u32)n);
    if (was >= 0 && (was != n || !is))
        RO_BITS[(u32)was >> 5] &= ~(1u << ((u32)was & 31u));
    mt_ro_unread = -1;
    mt_ro_boot = 1;
    if (!is)
        return;
    mt_ro_mark(RO_BITS, (u32)n);
    if (is > 0) {
        mt_ro_boot_marks++;
        return;
    }
    mt_ro_unread = n;
    tried = FRAMES;
    mt_ro_boot = 2;
}
