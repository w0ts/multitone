/* Which projects use each sample of the +Drive library (usedin.h: what it does and how a firmware calls it). Moved out of
 * Wishes' csrc/sampler/usedin.c, 2026-12-29 (the User: the sample management belongs in the kit). No data, no BSS, no stock
 * address: the firmware's sampler through struct mt_ids_host, the state in the caller's block. */
#include "usedin.h"
#include "boot.h"

typedef mt_u32 u32;
typedef mt_u8 u8;

#define COL(b, s) ((u32 *)((u8 *)(b) + 2048u * (u32)(s)))
#define SWEPT(b) ((u32 *)((u8 *)(b) + 0x40000u))
#define SNAP(b) ((u32 *)((u8 *)(b) + 0x50000u))
#define U(b) ((struct mt_usedin *)((u8 *)(b) + MT_USEDIN_STATE))
_Static_assert(MT_IDS_LIB == 16384u, "2 KB a column");

/* a frame's bytes by its format: 1 int16 mono, 2 int16 stereo (a build with MT_IDS_STEREO), 0 float32 (no identity) */
#ifdef MT_IDS_STEREO
#define FRAME_BYTES(f) ((u32)(f) == 1u ? 2u : 4u)
#else
#define FRAME_BYTES(f) ((f) ? 2u : 4u)
#endif
#define STEP_FAST 60u                           /* a slot every 40 ms while a sweep runs */
#define STEP_SLOW 750u                          /* else one every half second: is its slot the one seen? */
#define SWEEP_GAP 45000u                        /* a sweep for new identities 30 s after the last at the earliest */

static u32 be32(const u8 *p) { return (u32)p[0] << 24 | (u32)p[1] << 16 | (u32)p[2] << 8 | p[3]; }
static u32 le32(const u8 *p) { return p[0] | (u32)p[1] << 8 | (u32)p[2] << 16 | (u32)p[3] << 24; }

void mt_usedin_init(void *blk)
{
    for (u32 i = 0; i < sizeof(struct mt_usedin) / 4u; i++)
        ((u32 *)U(blk))[i] = 0;
    for (u32 k = 0; k < MT_IDS_LIB; k++)
        SWEPT(blk)[k] = 0;
}

/* project S's column from its sidecar, whole and checked in SC -> 1, 0: a library sample in it has no identity yet */
static int column(const struct mt_ids_host *h, struct mt_ids *st, void *blk, int s, const u8 *sc)
{
    u32 *c = COL(blk, s), *seen = (u32 *)((u8 *)st + MT_IDS_BUF), n = (u32)sc[36] << 8 | sc[37], ok = 1;
    for (u32 i = 0; i < MT_IDS_LIB / 32u; i++)      /* (a bit a library sample; the project's slots: any number) */
        c[i] = 0;
    for (u32 i = 0; i < 128u; i++)
        seen[i] = 0;
    for (u32 i = 0; i < n; i++) {
        const u8 *e = sc + MT_SP_H + MT_SP_E * i;
        u32 v = be32(e) >> 1;
        if (e[8] & MT_SP_NOHASH)
            ok &= !(e[8] & MT_SP_LIBRARY);
        else
            seen[v >> 5 & 127u] |= 1u << (v & 31u);
    }
    for (u32 k = 0; k < MT_IDS_LIB; k++) {
        u32 v = SNAP(blk)[k], b = v >> 1;
        if (!(v & 1u) || !(seen[b >> 5 & 127u] >> (b & 31u) & 1u))
            continue;
        u32 size = 64u + FRAME_BYTES(h->lib_fmt((int)k)) * h->lib_frames((int)k);
        for (u32 i = 0; i < n; i++) {
            const u8 *e = sc + MT_SP_H + MT_SP_E * i;
            if (be32(e) == v && be32(e + 4) == size) {
                c[k >> 5] |= 1u << (k & 31u);
                break;
            }
        }
    }
    return (int)ok;
}

void mt_usedin_poll(const struct mt_ids_host *h, struct mt_ids *st, void *blk)
{
    struct mt_usedin *u = U(blk);
    const struct mt_io *io = h->io;
    u32 now = *h->ticks;
    if (st->id_state != 1 || st->h_kind == 1 || st->uin_state == 1 || *h->lib_state != 2 || *h->erasing || h->lib_busy()
        || now - u->last < (u->left ? STEP_FAST : STEP_SLOW))
        return;
    if (!u->left && (!u->puts || (u->puts != st->id_writes + 1u && now - u->at >= SWEEP_GAP))) {
        const u32 *ids = (const u32 *)((const u8 *)st + MT_IDS_IDH);
        for (u32 k = 0; k < MT_IDS_LIB; k++)    /* a sweep: for the identities held now */
            SNAP(blk)[k] = ids[k];
        u->puts = st->id_writes + 1u;
        u->left = 128;
    }
    u->last = now;
    int s = u->left ? (int)(128u - u->left) : (int)(u->next++ & 127u);
    if (u->writes != st->sp_writes) {           /* a SAVE's sidecar: that project now */
        u->writes = st->sp_writes;
        if ((u32)st->sp_last < 128u)
            u->known[st->sp_last >> 5] &= ~(1u << (st->sp_last & 31));
        if (!u->left)
            s = st->sp_last & 127;
    }
    u8 *sc = (u8 *)st + MT_IDS_SC;
    u32 bit = 1u << (s & 31), *known = &u->known[s >> 5];
    if (io->read(mt_slot_sector((u32)s), sc))
        return;                                 /* (the same slot at the next step) */
    u32 used = (u32)mt_slot_used(sc), tie = mt_slot_tie(sc);
    if (u->left || !(*known & bit) || u->tie[s] != tie) {
        u->tie[s] = tie;
        *known &= ~bit;
        if (!used)
            sc[36] = sc[37] = 0;                /* an empty slot: no sample, known */
        if ((!used || mt_sp_lists(io, (u32)s, sc, 0, 1u) == 0) && column(h, st, blk, s, sc))
            *known |= bit;
    }
    if (u->left && !--u->left) {
        for (u32 k = 0; k < MT_IDS_LIB; k++)
            SWEPT(blk)[k] = SNAP(blk)[k];
        u->at = now;
    }
}

u32 mt_usedin_rx(const struct mt_ids_host *h, struct mt_ids *ids, void *blk, const u8 *rq, u32 n, u8 *rp, u32 r, u32 max, u8 *st)
{
    struct mt_usedin *u = U(blk);
    u32 k = n >= 6u ? (u32)rq[4] | (u32)rq[5] << 8 : MT_IDS_LIB;
    if (!ids || ids->id_state != 1 || *h->lib_state != 2) {
        *st = 4;
        return r;
    }
    if (rq[3] == 1u) {
        if (n < 14u || k >= MT_IDS_LIB || !h->lib_used((int)k) || !le32(rq + 6) || h->lib_sum((int)k) != le32(rq + 6) || !(rq[10] & 1u))
            *st = 1;
        else
            mt_ids_lib_put(h, ids, (int)k, le32(rq + 10));
        return r;
    }
    if (rq[3] || k >= MT_IDS_LIB) {
        *st = 1;
        return r;
    }
    const u32 *idh = (const u32 *)((const u8 *)ids + MT_IDS_IDH), *idt = (const u32 *)((const u8 *)ids + MT_IDS_IDT);
    u32 head = r, w = 0xFFFFFFFFu;
    r += 3u;
    for (u32 s = 0; s < 128u; s += 8u)
        rp[r++] = (u8)(u->known[s >> 5] >> (s & 31u));
    for (; k < MT_IDS_LIB && r + 18u <= max; k++) {
        if (!h->lib_used((int)k))
            continue;
        u32 sum = h->lib_sum((int)k);           /* (0: not known yet, ids.c lib_hashable) */
        u32 tie = sum ^ h->lib_first((int)k) * 0x9E3779B1u ^ h->lib_frames((int)k) * 0x85EBCA6Bu;
        u32 lost = !sum || !(idh[k] & 1u) || idt[k] != tie || SWEPT(blk)[k] != idh[k], any = 0;
        if (!lost && w != k >> 5) {
            w = k >> 5;                         /* 32 samples' word of each project, read once */
            for (u32 s = 0; s < 128u; s++)
                u->row[s] = COL(blk, s)[w];
        }
        for (u32 b = 0; b < 16u; b++) {
            u32 v = 0;
            for (u32 j = 0; !lost && j < 8u; j++)
                v |= (u->row[8u * b + j] >> (k & 31u) & 1u) << j;
            rp[r + 2u + b] = (u8)v;
            any |= v;
        }
        if (!lost && !any)
            continue;
        rp[r] = (u8)k;
        rp[r + 1u] = (u8)(k >> 8 | (lost ? 0x80u : 0u));
        r += lost ? 2u : 18u;
    }
    if (k >= MT_IDS_LIB)
        k = 0xFFFFu;
    rp[head] = 0;
    rp[head + 1u] = (u8)k;
    rp[head + 2u] = (u8)(k >> 8);
    return r;
}
