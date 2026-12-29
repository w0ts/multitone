/* The identity engine (services.h: what it does), in Multitone's services (stage 1's MTSV chunk; 2026-12-10, moved out
 * of Wishes' csrc/sampler/ident.c so a guest carries forwarders only). Under the services' rules: no data, no BSS, no
 * stock address; the guest's sampler through struct mt_ids_host, the state and buffers in the guest's RAM block
 * (struct mt_ids at its start, the arrays at the MT_IDS_* offsets). */
#include "services.h"

#define IDH(st) ((mt_u32 *)((mt_u8 *)(st) + MT_IDS_IDH))
#define IDT(st) ((mt_u32 *)((mt_u8 *)(st) + MT_IDS_IDT))
#define PH(st) ((mt_u32 *)((mt_u8 *)(st) + MT_IDS_PH))
#define PK(st) ((mt_u32 *)((mt_u8 *)(st) + MT_IDS_PK))
#define BUF(st) ((mt_u8 *)(st) + MT_IDS_BUF)
#define UNAME(st) ((char *)(st) + MT_IDS_UNAME)
#define SC(st) ((mt_u8 *)(st) + MT_IDS_SC)
#define ID_TIES (MT_IDS_SECTOR + 128u)
#define DROP_TICKS 30000u                                   /* 20 s of audio frames */

static int ready(const struct mt_ids_host *h)
{
    return *h->drive_up && *h->drive_sectors >= MT_IDS_SECTOR + 256u && !*h->erasing;
}

static int pool_is(const struct mt_ids_host *h, int slot)
{
    return !h->pl_busy() && (!*h->pl_on || *h->pl_owner == slot) && *h->active == slot;
}

void mt_sid_feed_le(struct mt_l3 *s, const mt_u8 *p, mt_u32 n, mt_u32 *carry)
{
    mt_u8 b[64];
    mt_u32 m = 0;
    for (mt_u32 i = 0; i < n; i++) {
        if (!*carry) {
            *carry = 0x100u | p[i];
            continue;
        }
        b[m++] = p[i];
        b[m++] = (mt_u8)*carry;
        *carry = 0;
        if (m == sizeof b) {
            mt_sid_feed(s, b, m);
            m = 0;
        }
    }
    mt_sid_feed(s, b, m);
}

/* a sample's sides by its format: int16 mono 1; int16 L R, one word a frame, 2, for a host built with MT_IDS_STEREO (else
 * it has no identity here, as float32: 0). The standard hashes L R L R as it lies, the channels in its header */
#ifdef MT_IDS_STEREO
#define SIDES(fmt) ((mt_u32)(fmt) - 1u < 2u ? (mt_u32)(fmt) : 0u)
#define CHANNELS(fmt) ((mt_u32)(fmt) == 2u ? 2u : 1u)        /* (a sample without an identity is listed as mono, as ever) */
#define FMT_ARG(fmt) fmt,
#else
#define SIDES(fmt) ((fmt) == 1)
#define CHANNELS(fmt) 1u
#define FMT_ARG(fmt)
#endif

/* -- the library's table ------------------------------------------------------------------------------------------ */

static mt_u32 lib_tie(const struct mt_ids_host *h, int k)
{
    return h->lib_sum(k) ^ h->lib_first(k) * 0x9E3779B1u ^ h->lib_frames(k) * 0x85EBCA6Bu;
}

/* (2.2.0) an entry whose sum is 0 has none yet (its firmware computes it later: Digiwerk 0.7.1): the tie could not tell its
 * frames from another sample's put in its place, so its identity is not known until the sum is there */
static int lib_hashable(const struct mt_ids_host *h, int k)
{
    return h->lib_used(k) && h->lib_sum(k) && SIDES(h->lib_fmt(k)) && h->lib_frames(k) - 1u < 0x3FFFFFFFu;
}

/* hashable entry K's identity, held (bit 0 set, its tie the entry's now) -> it, else 0. The caller has asked
 * id_state == 1, K < MT_IDS_LIB and lib_hashable(K) (2026-12-22, cfcpu2: lib_next asked lib_hashable twice an entry,
 * once itself and once through lib_id: three host calls an entry for the same answer) */
static mt_u32 lib_held(const struct mt_ids_host *h, const struct mt_ids *st, int k)
{
    mt_u32 v = IDH(st)[k];
    return (v & 1u) && IDT(st)[k] == lib_tie(h, k) ? v : 0u;
}

static mt_u32 lib_id(const struct mt_ids_host *h, struct mt_ids *st, int k)
{
    if (st->id_state != 1 || (mt_u32)k >= MT_IDS_LIB || !lib_hashable(h, k))
        return 0;
    return lib_held(h, st, k);
}

void mt_ids_lib_put(const struct mt_ids_host *h, struct mt_ids *st, int k, mt_u32 hash)
{
    if (st->id_state != 1 || (mt_u32)k >= MT_IDS_LIB)
        return;
    mt_u32 i = (mt_u32)k & ~127u;
    IDH(st)[k] = hash;
    IDT(st)[k] = lib_tie(h, k);
    if (!ready(h) || h->io->write(MT_IDS_SECTOR + (mt_u32)k / 128u, (const mt_u8 *)(IDH(st) + i))
        || h->io->write(ID_TIES + (mt_u32)k / 128u, (const mt_u8 *)(IDT(st) + i))) {
        IDT(st)[k] = 0;                             /* (RAM as the +Drive will read: not held) */
        st->fails++;
        return;
    }
    st->id_writes++;
}

/* -- the pool's identities ---------------------------------------------------------------------------------------- */

static mt_u32 slot_key(mt_u32 addr, mt_u32 frames, mt_u32 fmt, mt_u32 libid)
{
    return (addr * 0x9E3779B1u ^ frames ^ fmt << 30 ^ libid * 0x85EBCA6Bu) | 1u;
}

/* slot K: 0 none yet, 1 known (*hash, 0 for a slot that has none: not int16 (SIDES)), -1 an empty slot */
static int pool_id(const struct mt_ids_host *h, struct mt_ids *st, int k, mt_u32 *hash, mt_u32 *frames, mt_u32 *fmt,
                   mt_u32 *libid)
{
    mt_u32 addr;
    if (h->slot(k, &addr, frames, fmt, libid))
        return -1;
    *hash = PH(st)[k];
    return st->id_state == 1 && PK(st)[k] == slot_key(addr, *frames, *fmt, *libid);
}

/* -- the hasher: a pool slot (KIND 1) or a library entry (2) ------------------------------------------------------- */

static void h_start(struct mt_ids *st, int kind, int k, FMT_ARG(mt_u32 fmt) mt_u32 frames, mt_u32 key, mt_u32 addr)
{
    if (mt_sid_begin(&st->h_s, CHANNELS(fmt), 2u * CHANNELS(fmt) * frames, 0, 0, MT_SID_LOOP_NONE))
        return;
    st->h_kind = kind;
    st->h_k = k;
    st->h_at = st->h_carry = 0;
    st->h_bytes = 2u * CHANNELS(fmt) * frames;
    st->h_key = key;
    st->h_addr = addr;
}

static void h_step(const struct mt_ids_host *h, struct mt_ids *st)
{
    mt_u32 addr, frames, fmt, libid, n = st->h_bytes - st->h_at < MT_IDS_PASS ? st->h_bytes - st->h_at : MT_IDS_PASS;
    const mt_u8 *p = BUF(st);
    if (st->h_kind == 1) {
        if (h->slot(st->h_k, &addr, &frames, &fmt, &libid) || slot_key(addr, frames, fmt, libid) != st->h_key) {
            st->h_kind = 0;                         /* the slot changed */
            return;
        }
        if (!h->quiet())
            return;
        p = h->frames(st->h_addr, st->h_at, n, BUF(st));
    } else if (!lib_hashable(h, st->h_k) || lib_tie(h, st->h_k) != st->h_key || h->lib_busy()) {
        st->h_kind = 0;                             /* deleted or replaced while hashed; a send: later */
        return;
    } else if (h->lib_read(st->h_k, st->h_at, n, BUF(st))) {
        p = 0;
    }
    if (!p) {
        st->fails++;
        st->h_kind = 0;
        return;
    }
    mt_sid_feed_le(&st->h_s, p, n, &st->h_carry);
    st->h_at += n;
    if (st->h_at < st->h_bytes)
        return;
    mt_u32 v = mt_sid_end(&st->h_s);
    if (st->h_kind == 1) {
        PH(st)[st->h_k] = v;
        PK(st)[st->h_k] = st->h_key;
    } else {
        mt_ids_lib_put(h, st, st->h_k, v);
    }
    st->hashed++;
    st->h_kind = 0;
}

/* the next pool slot without its identity: from its library entry, or the hasher started on it -> 1 when one is
 * still open (looked for, or hashed) */
static int pool_next(const struct mt_ids_host *h, struct mt_ids *st, mt_u32 slice)
{
    mt_u32 addr, frames, fmt, libid, key, all = st->pool_n;
    for (mt_u32 n = 0; n < slice; n++) {        /* (2026-12-22) SLICE slots a poll (services.h: the sweeps) */
        int k = (int)(st->pcur % all);
        if (h->slot(k, &addr, &frames, &fmt, &libid) || PK(st)[k] == (key = slot_key(addr, frames, fmt, libid))) {
            if (++st->pcur % all == 0) {
                st->p_complete = !st->p_unknown;
                st->p_unknown = 0;
            }
            continue;
        }
        st->p_unknown++;                            /* (KEY: worked out once, in the test above) */
        if (!SIDES(fmt) || frames - 1u >= 0x3FFFFFFFu) {
            PH(st)[k] = 0;                          /* not int16: no identity, ever */
            PK(st)[k] = key;
            return 1;
        }
        if (libid && libid != addr * 0x9E3779B1u) { /* LOAD TO PROJECT's: its library entry (the LIBID; of a sum 0: none) */
            if (st->x_slot != k) {
                st->x_slot = k;
                st->xk = 0;
            }
            mt_u32 want = libid ^ addr * 0x9E3779B1u;
            for (mt_u32 m = 0; m < 2048u && st->xk < MT_IDS_LIB; m++, st->xk++) {
                int x = (int)st->xk;
                mt_u32 v;
                if (h->lib_sum(x) == want && h->lib_frames(x) == frames && (v = lib_id(h, st, x)) != 0) {
                    PH(st)[k] = v;
                    PK(st)[k] = key;
                    return 1;
                }
            }
            if (st->xk < MT_IDS_LIB)
                return 1;                           /* (on at the next pass) */
        }
        h_start(st, 1, k, FMT_ARG(fmt) frames, key, addr);       /* from the pool's image */
        return 1;
    }
    return 0;
}

static void lib_next(const struct mt_ids_host *h, struct mt_ids *st, mt_u32 slice)
{
    for (mt_u32 n = 0; n < slice; n++) {        /* (2026-12-22) SLICE entries a poll, at most 512 as before */
        int k = (int)(st->lcur++ % MT_IDS_LIB);
        if (lib_hashable(h, k) && !lib_held(h, st, k)) {   /* (lib_id's tests: id_state 1 here, K < MT_IDS_LIB) */
            h_start(st, 2, k, FMT_ARG((mt_u32)h->lib_fmt(k)) h->lib_frames(k), lib_tie(h, k), 0);
            return;
        }
    }
}

/* -- the sidecar -------------------------------------------------------------------------------------------------- */

/* place SLOT written from the pool as it is now */
static void sp_write(const struct mt_ids_host *h, struct mt_ids *st, int slot)
{
    struct mt_sp_head hd;
    mt_u8 *sc = SC(st);
    mt_u32 n = 0, pending = 0, more = 0, hash, frames, fmt, libid;
    int refs_ok = !h->refs(st->refs);
    for (mt_u32 i = 0; i < MT_SP_LMAX / 4u; i++)
        ((mt_u32 *)sc)[i] = 0;
    for (int k = 0; k < (int)st->pool_n; k++) {
        int s = pool_id(h, st, k, &hash, &frames, &fmt, &libid);
        if (s < 0)
            continue;
        if (n == MT_SP_NMAX) {                      /* (the format's most: said, never left out silently) */
            more = MT_SP_MORE;
            break;
        }
        mt_u32 f = MT_SP_POOL | (libid ? MT_SP_LIBRARY : 0u)
                   | (refs_ok && (st->refs[k >> 5] >> (k & 31) & 1u) ? MT_SP_REFERENCED : 0u);
        if (!s)
            hash = 0;
        if (!SIDES(fmt)) {
            f |= MT_SP_NOTPCM16 | MT_SP_NOHASH;
        } else if (!hash) {
            f |= MT_SP_NOHASH;
            pending = MT_SP_PENDING;
        }
        mt_sp_entry_put(sc, n++, hash, 64u + 2u * CHANNELS(fmt) * frames, f, CHANNELS(fmt), (mt_u32)k, h->name(k));
    }
    if (h->io->read(mt_slot_sector((mt_u32)slot), BUF(st)) || !mt_slot_used(BUF(st)))
        return;
    hd.tie = mt_slot_tie(BUF(st));
    hd.writer = st->writer;
    hd.flags = MT_SP_POOLS | MT_SP_ENGINES | (refs_ok ? MT_SP_REFS : 0u) | pending | more;
    hd.version = st->version;
    hd.saves = 1;
    hd.n = n;
    hd.place = (mt_u32)slot;
    hd.pid = 0;
    mt_sp_head_put(sc, &hd);
    if (mt_sp_store(h->io, sc)) {
        st->fails++;
        return;
    }
    st->sp_writes++;
    st->sp_last = slot;
    st->sp_pending_writes += pending ? 1u : 0u;
    st->sp_redo = pending ? slot : -1;
}

static void sp_poll(const struct mt_ids_host *h, struct mt_ids *st)
{
    int note = st->note_slot;
    if (note >= 0) {
        st->note_slot = -1;
        st->sp_slot = note;
        st->sp_since = *h->ticks;
        st->p_complete = 0;                         /* (a PENDING one waits for a whole sweep after it) */
    }
    if (st->sp_slot >= 0) {
        if (st->sp_slot > 127 || *h->ticks - st->sp_since > DROP_TICKS) {
            st->sp_slot = -1;                       /* the temp slot, or a pool that never followed */
            st->sp_dropped++;
        } else if (pool_is(h, st->sp_slot)) {
            sp_write(h, st, st->sp_slot);
            st->sp_slot = -1;
        }
        return;
    }
    mt_u32 len;
    if (st->sp_redo >= 0 && st->p_complete && pool_is(h, st->sp_redo)
        && mt_sp_state(h->io, (mt_u32)st->sp_redo, BUF(st), &len) == MT_SP_CURRENT)   /* the tie still holds */
        sp_write(h, st, st->sp_redo);
}

/* -- USED IN ------------------------------------------------------------------------------------------------------ */

void mt_ids_uin_start(const struct mt_ids_host *h, struct mt_ids *st, int k)
{
    for (int i = 0; i < 4; i++)
        st->uin_used[i] = 0;
    st->uin_at = st->uin_found = st->uin_unknown = 0;
    st->uin_hash = lib_id(h, st, k);
    st->uin_size = 64u + 2u * CHANNELS(h->lib_fmt(k)) * h->lib_frames(k);
    st->uin_state = st->uin_hash ? 1 : 3;
}

int mt_ids_pool_hash(const struct mt_ids_host *h, struct mt_ids *st, int k, mt_u32 *hash)
{
    mt_u32 frames, fmt, libid;
    if ((mt_u32)k >= st->pool_n || (mt_u32)k >= MT_IDS_POOL)
        return -1;
    return pool_id(h, st, k, hash, &frames, &fmt, &libid);
}

int mt_ids_lib_hash(const struct mt_ids_host *h, struct mt_ids *st, int k, mt_u32 *hash)
{
    if ((mt_u32)k >= MT_IDS_LIB || !lib_hashable(h, k))
        return -1;
    if (st->id_state != 1)
        return 0;
    *hash = lib_held(h, st, k);
    return *hash != 0u;
}

int mt_ids_uin_slot(const struct mt_ids *st, int i)
{
    for (int s = 0; s < 128; s++)
        if ((st->uin_used[s >> 5] >> (s & 31) & 1u) && i-- == 0)
            return s;
    return -1;
}

static void ui_poll(const struct mt_ids_host *h, struct mt_ids *st)
{
    mt_u8 *sc = SC(st);
    char *un = UNAME(st);
    if (st->uin_state && !(*h->fb_open && *h->fb_menu == 1))
        st->uin_state = 0;                          /* the menu went: so does USED IN */
    for (int n = 0; n < 2 && st->uin_state == 1; n++) {
        int s = st->uin_at;
        int r = mt_sp_lists(h->io, (mt_u32)s, sc, st->uin_hash, st->uin_size);
        *h->redraw = 1;                             /* (its progress, then its list) */
        if (r == 1) {
            st->uin_used[s >> 5] |= 1u << (s & 31);
            st->uin_found++;
            h->io->read(mt_slot_sector((mt_u32)s), sc);
            for (int j = 0; j < 16; j++)
                un[17 * s + j] = sc[8 + j] >= 0x20 && sc[8 + j] < 0x7F ? (char)sc[8 + j] : 0;
            un[17 * s + 16] = 0;
        } else if (r < 0 && (h->io->read(mt_slot_sector((mt_u32)s), sc) || mt_slot_used(sc))) {
            st->uin_unknown++;                      /* (an empty slot is no project: not unknown) */
        }
        if (++st->uin_at >= 128)
            st->uin_state = 2;
    }
}

/* (2026-12-22) a poll's slice of a sweep of ALL: what keeps a whole sweep within TICKS frames after DT frames, at least
 * LO, at most HI (services.h: the sweeps) */
static mt_u32 slice_of(mt_u32 all, mt_u32 dt, mt_u32 ticks, mt_u32 lo, mt_u32 hi)
{
    mt_u32 n = (all * dt + ticks - 1u) / ticks;
    n = n < lo ? lo : n;
    return n > hi ? hi : n;
}

/* -- the guest's UI loop, every pass ------------------------------------------------------------------------------ */
void mt_ids_poll(const struct mt_ids_host *h, struct mt_ids *st)
{
    if (st->pool_n > MT_IDS_POOL)
        return;                                     /* a pool this build's arrays do not hold: nothing known */
    if (!st->id_state && ready(h)) {
        st->id_state = h->read_n(MT_IDS_SECTOR, 0x10000u, IDH(st)) || h->read_n(ID_TIES, 0x10000u, IDT(st)) ? -1 : 1;
        for (mt_u32 s = 0; s < MT_IDS_POOL; s++)
            PK(st)[s] = 0;
    }
    if (st->id_state != 1 || !ready(h))
        return;
    sp_poll(h, st);
    ui_poll(h, st);
    mt_u32 now = *h->ticks, dt = now - st->scan_at;  /* (2026-12-22) the frames since the last poll: the slices */
    st->scan_at = now;
    if (dt > MT_IDS_LIB_TICKS)
        dt = MT_IDS_LIB_TICKS;
    if (st->h_kind)
        h_step(h, st);
    else if (!pool_next(h, st, slice_of(st->pool_n, dt, MT_IDS_POOL_TICKS, MT_IDS_POOL_MIN, st->pool_n))
             && st->p_complete && *h->lib_state == 2 && !h->lib_busy() && st->uin_state != 1)
        lib_next(h, st, slice_of(MT_IDS_LIB, dt, MT_IDS_LIB_TICKS, MT_IDS_LIB_MIN, MT_IDS_LIB_MAX));
}
