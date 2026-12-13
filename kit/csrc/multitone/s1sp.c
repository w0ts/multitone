/* The sample sidecar in stage 1 (the Multitone repository's spec/sample-sidecar.md 5.1, 6.1; the User, 2026-12-10:
 * "stage 1 gets this part, and the SIDECAR command, in the same batch as Wishes' writer"), in stage 1's debug chunk:
 * the kernel's 64 KiB has 16 B left.
 *
 *   THE EMPTY SIDECAR. Stock 1.12 plays no samples: after every slot write that succeeded, place n gets N 0, flags 0,
 *   writer 0 (stock 1.12), version 1.12, PID none, SAVES 1, tied to the slot's first sector as it is now (after the
 *   kernel's stamp). The kernel already detours stock's slot write's one exit (0x40040282, `jmp mt112_slot_tail`,
 *   written by the multitone mod in the flash); on a member boot only (s1dbg_poll with a 0 screen, before stock reads
 *   the working project), s1sp_boot points that jump at s1sp_tail (s1sp.S), which replays the kernel's tail: the
 *   kernel's mt112_slot_written (the stamp), then s1sp_written (the sidecar), stock's result kept in d0. The jump's
 *   address is written only when the site holds exactly the kernel's jump (else nothing: s1sp_state 3); interrupts
 *   masked, through the DDR's uncached alias, then CACR as s1type.c does. A STOP boot never comes here: the kernel's
 *   tail then writes nothing either (no identity).
 *
 *   SIDECAR (7D 03 command 16), from s1dbg_rx before the kernel's receiver (s1dbg.c): the same answer as Wishes'
 *   (sidecar.c mt_sp_cmd), status 4 while the kernel's receiver is held (its decision not taken, a FORGET, no
 *   +Drive), as every 7D 03 command.
 *
 * +Drive writes: one sector, place n's first (MT_SP_PLACE(n)), in stock's saver task, where the kernel's stamp is
 * written. Reads: the slot's first sector. */
#include "../mtdata/sidecar.h"
#include "../mtdata/services.h"

#if !defined(S1SP_KTAIL) || !defined(S1SP_KWRITTEN) || !defined(S1SP_STATE) || !defined(S1SP_FORGETTING)
#error "the kernel's addresses: scripts/gen_multitone_code.py DBG_KERNEL"
#endif

#define D_ __attribute__((section(".data")))
#define MT_READ   ((int (*)(mt_u32, mt_u32, void *))0x4012C87Au)
#define MT_WRITE  ((int (*)(mt_u32, mt_u32, const void *))0x4012CA60u)
#define MT_READY  (*(volatile mt_u32 *)0x4461C68Cu)
#define MT_DEV_SECTORS (*(volatile mt_u32 *)0x4461C6B0u)
#define DRV_END   0x5D8000u                               /* s1.h MT1_DRV_END */
#define WHY       (*(volatile mt_u32 *)S1SP_STATE)        /* mt1_state.why: 0 not run, 1 chained (s1rx.c held) */
#define FORGETTING (*(volatile mt_u32 *)S1SP_FORGETTING)  /* guestrx.c rx_forgetting */
#define KWRITTEN  ((void (*)(mt_u32, mt_u32))S1SP_KWRITTEN)

#define TAIL_SITE 0x40040282u
#define ALIAS     0x08000000u
#define CACR_STOCK_NODCINVA 0xA40CE100u                   /* (s1type.c) */
#define VERSION_112 0x010C0000u

extern void s1sp_tail(void);                             /* s1sp.S */

mt_u32 s1sp_state D_ = 0;        /* 0 not pointed, 1 pointed, 3 the site not the kernel's jump (nothing written) */
mt_u32 s1sp_writes D_ = 0;       /* empty sidecars written */
mt_u32 s1sp_fails D_ = 0;
mt_u32 s1sp_cmds D_ = 0;         /* SIDECAR requests answered */
#ifdef MT1_SEC_SP_W                                  /* stock's block read fills it by DMA: outside the chunk (gen_multitone_code.py S1_SECS, 2026-12-12) */
static mt_u8 *const wsec = (mt_u8 *)MT1_SEC_SP_W;
#else
static mt_u8 wsec[512] __attribute__((section(".data"), aligned(16)));     /* stock's saver task */
#endif
#ifdef MT1_SEC_SP_R                                  /* stock's block read fills it by DMA: outside the chunk (gen_multitone_code.py S1_SECS, 2026-12-12) */
static mt_u8 *const rsec = (mt_u8 *)MT1_SEC_SP_R;
#else
static mt_u8 rsec[512] __attribute__((section(".data"), aligned(16)));     /* the MIDI task */
#endif

static int drive_ok(void)
{
    return MT_READY && MT_DEV_SECTORS >= DRV_END;
}

static int rd(mt_u32 s, mt_u8 *b)
{
    return MT_READ(s, 512u, b);
}

static int wr(mt_u32 s, const mt_u8 *b)
{
    if (s < MT_SP_FIRST || s >= MT_SP_PLACE(MT_SP_PLACES))
        return -1;
    return MT_WRITE(s, 512u, b);
}

static const struct mt_io io = {rd, wr};

/* s1sp.S: stock's slot write returned RESULT for SLOT */
void s1sp_written(mt_u32 slot, mt_u32 ok)
{
    struct mt_sp_head h;

    KWRITTEN(slot, ok);                                   /* the kernel's tail: the slot's stamp */
    if (!(ok & 0xFFu) || slot > 128u || !drive_ok())
        return;
    if (rd(mt_slot_sector(slot), wsec) || !mt_slot_used(wsec)) {
        s1sp_fails++;
        return;
    }
    h.tie = mt_slot_tie(wsec);
    h.writer = h.flags = h.n = 0;                        /* stock 1.12: no samples */
    h.version = VERSION_112;
    h.saves = 1;
    h.place = slot;
    h.pid = 0;
    for (mt_u32 i = 0; i < 512u; i++)
        wsec[i] = 0;
    mt_sp_head_put(wsec, &h);
    if (!mt_sv(MT_SV_SP_STORE) || mt_sp_store(&io, wsec))   /* (no services: written nowhere, a failure) */
        s1sp_fails++;
    else
        s1sp_writes++;
}

/* a member boot (s1dbg_poll, 0 screen) */
void s1sp_boot(void)
{
    volatile mt_u16 *p = (volatile mt_u16 *)TAIL_SITE, *a = (volatile mt_u16 *)(TAIL_SITE + ALIAS);
    mt_u32 to = (mt_u32)s1sp_tail, sr;

    if (s1sp_state)
        return;
    if (p[0] != 0x4EF9u || p[1] != (mt_u16)(S1SP_KTAIL >> 16) || p[2] != (mt_u16)S1SP_KTAIL) {
        s1sp_state = 3;
        return;
    }
    __asm__ volatile("move.w %%sr,%0\n\tmove.w #0x2700,%%sr" : "=d"(sr) :: "memory");
    a[1] = (mt_u16)(to >> 16);
    a[2] = (mt_u16)to;
    __asm__ volatile("nop\n\tmovec %0,%%cacr\n\tnop" :: "d"(CACR_STOCK_NODCINVA) : "memory");
    __asm__ volatile("move.w %0,%%sr" :: "d"(sr) : "memory");
    s1sp_state = 1;
}

/* SIDECAR's answer (s1dbg.c): ARGS, N bytes -> the reply's data in OUT, its length; *ST the status */
mt_u32 s1sp_cmd(const mt_u8 *args, mt_u32 n, mt_u8 *out, mt_u8 *st)
{
    if (!drive_ok() || WHY <= 1u || FORGETTING) {
        *st = 4;
        return 0;
    }
    s1sp_cmds++;
    *st = 1;                                              /* (the services set it; none: "not offered") */
    return mt_sp_cmd(&io, args, n, out, rsec, st);
}
