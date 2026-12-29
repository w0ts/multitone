/* The stored sample analysis (DN2Y): peaks.h, spec/sample-analysis.md. Little-endian on the +Drive. */
#include "peaks.h"

#define PK_PROBE 8u
#define PK_VERSION 1u
#define PK_REC_BYTES (512u * MT_PK_SECTORS)
#define PK_CHUNK 42u                            /* buckets a read: 126 sectors */

struct pk {                                     /* the caller's block (MT_PEAKS_BYTES) */
    mt_u32 dh[MT_PK_BUCKETS];                   /* bucket B's identity, and (two arrays: no 8-byte stride) */
    mt_u32 db[MT_PK_BUCKETS];                   /* its frames' bytes */
    mt_u8 buf[0x10000];
    mt_u32 live[MT_PK_BUCKETS / 32u];
    mt_u8 gap[0x800];
    mt_u8 rec[PK_REC_BYTES];
};
_Static_assert(sizeof(struct pk) == MT_PEAKS_BYTES && PK_REC_BYTES * PK_CHUNK <= 0x10000u, "the block");

/* the record's fields (load-speed.md 14.2) */
#define R_MAGIC 0u
#define R_VERSION 4u
#define R_SECTORS 6u
#define R_HASH 8u
#define R_BYTES 12u
#define R_FMT 16u
#define R_NONS 20u
#define R_OVWOK 22u
#define R_CRC 24u
#define R_OVW 32u
#define R_ONS 132u
#define R_HIRES 512u
_Static_assert(R_ONS + 2u * MT_PK_ONS <= R_HIRES && R_HIRES + MT_PK_HIRES == PK_REC_BYTES, "a record's fields");

static mt_u32 rd32(const mt_u8 *p) { return (mt_u32)p[0] | (mt_u32)p[1] << 8 | (mt_u32)p[2] << 16 | (mt_u32)p[3] << 24; }
static mt_u32 rd16(const mt_u8 *p) { return (mt_u32)p[0] | (mt_u32)p[1] << 8; }
static void wr32(mt_u8 *p, mt_u32 v) { p[0] = (mt_u8)v; p[1] = (mt_u8)(v >> 8); p[2] = (mt_u8)(v >> 16); p[3] = (mt_u8)(v >> 24); }
static void wr16(mt_u8 *p, mt_u32 v) { p[0] = (mt_u8)v; p[1] = (mt_u8)(v >> 8); }

static mt_u32 crc32(const mt_u8 *p, mt_u32 n, mt_u32 skip)      /* CRC-32 (zlib's), a nibble at a time; the 4 bytes at SKIP as 0 */
{
    static const mt_u32 t[16] = {0x00000000u, 0x1DB71064u, 0x3B6E20C8u, 0x26D930ACu, 0x76DC4190u, 0x6B6B51F4u,
                              0x4DB26158u, 0x5005713Cu, 0xEDB88320u, 0xF00F9344u, 0xD6D6A3E8u, 0xCB61B38Cu,
                              0x9B64C2B0u, 0x86D3D2D4u, 0xA00AE278u, 0xBDBDF21Cu};
    mt_u32 c = 0xFFFFFFFFu;
    for (mt_u32 i = 0; i < n; i++) {
        mt_u32 b = i - skip < 4u ? 0u : p[i];
        c ^= b;
        c = c >> 4 ^ t[c & 15u];
        c = c >> 4 ^ t[c & 15u];
    }
    return ~c;
}

static mt_u32 home(mt_u32 h) { return (h >> 1) & (MT_PK_BUCKETS - 1u); }
static mt_u32 bucket_sector(mt_u32 b) { return MT_PK_AT + 1u + MT_PK_SECTORS * b; }

/* the header sector at P: 1 ours, 0 never written (all 0x00 or all 0xFF), -1 another's */
static int header_is(const mt_u8 *p)
{
    mt_u32 z = 0, f = 0;
    for (mt_u32 i = 0; i < 512u; i++) {
        z += p[i] == 0u;
        f += p[i] == 0xFFu;
    }
    if (z == 512u || f == 512u)
        return 0;
    if (p[0] != 'D' || p[1] != 'N' || p[2] != '2' || p[3] != 'Y' || rd16(p + 4) != PK_VERSION
        || rd16(p + 6) != MT_PK_SECTORS || rd32(p + 8) != MT_PK_BUCKETS || rd32(p + 12) != crc32(p, 512u, 12u))
        return -1;
    for (mt_u32 i = 16; i < 512u; i++)
        if (p[i])
            return -1;
    return 1;
}

static void header_make(mt_u8 *p)
{
    for (mt_u32 i = 0; i < 512u; i++)
        p[i] = 0;
    p[0] = 'D'; p[1] = 'N'; p[2] = '2'; p[3] = 'Y';
    wr16(p + 4, PK_VERSION);
    wr16(p + 6, MT_PK_SECTORS);
    wr32(p + 8, MT_PK_BUCKETS);
    wr32(p + 12, crc32(p, 512u, 12u));
}

/* the record at P (PK_REC_BYTES), checked whole -> its transients (1..128), else 0 */
static mt_u32 record_ok(const mt_u8 *p)
{
    if (p[0] != 'D' || p[1] != 'N' || p[2] != '2' || p[3] != 'Y' || rd16(p + R_VERSION) != PK_VERSION
        || rd16(p + R_SECTORS) != MT_PK_SECTORS || !(rd32(p + R_HASH) & 1u) || !rd32(p + R_BYTES)
        || rd16(p + R_OVWOK) > 1u || rd32(p + 28) || rd32(p + R_CRC) != crc32(p, PK_REC_BYTES, R_CRC))
        return 0;
    mt_u32 n = rd16(p + R_NONS);
    if (n < 1u || n > MT_PK_ONS || rd16(p + R_ONS))
        return 0;                                           /* (the first transient is the sample's start) */
    for (mt_u32 j = 1; j < n; j++)
        if (rd16(p + R_ONS + 2u * j) <= rd16(p + R_ONS + 2u * (j - 1u)))
            return 0;                                       /* rising, each under 65,536 */
    for (mt_u32 j = n; j < MT_PK_ONS; j++)
        if (rd16(p + R_ONS + 2u * j))
            return 0;
    return n;
}

/* the one write: [S, S + N) inside the store, the store ours */
static int pk_wr(const struct mt_peaks_host *h, const struct mt_peaks *s, mt_u32 at, mt_u32 n, const mt_u8 *buf)
{
    if (s->state != 2 || !h->up() || !h->free_range() || n == 0 || at < MT_PK_AT || at >= MT_PK_END || n > MT_PK_END - at)
        return -1;
    return h->write(at, 512u * n, buf);
}

static void dir_poll(const struct mt_peaks_host *h, struct mt_peaks *s, struct pk *p)
{
    if (s->state == 0) {
        if (!h->free_range())
            return;
        if (h->read(MT_PK_AT, 512u, p->buf) != 0) {
            if (++s->tries >= 8)
                s->state = -1;
            return;
        }
        int is = header_is(p->buf);
        if (is < 0) {
            s->state = -1;                                  /* another's: left alone */
            return;
        }
        s->fresh = is == 0;
        for (mt_u32 i = 0; i < MT_PK_BUCKETS; i++)
            p->dh[i] = p->db[i] = 0;
        s->at = 0;
        s->tries = 0;
        s->state = 1;
        return;
    }
    mt_u32 nb = MT_PK_BUCKETS - s->at < PK_CHUNK ? MT_PK_BUCKETS - s->at : PK_CHUNK;
    if (h->read(bucket_sector(s->at), PK_REC_BYTES * nb, p->buf) != 0) {
        if (++s->tries >= 8)
            s->state = -1;
        return;
    }
    s->tries = 0;
    for (mt_u32 j = 0; j < nb; j++) {
        const mt_u8 *r = p->buf + PK_REC_BYTES * j;
        mt_u32 b = s->at + j, ok = record_ok(r);
        p->dh[b] = ok ? rd32(r + R_HASH) : 0u;
        p->db[b] = ok ? rd32(r + R_BYTES) : 0u;
    }
    s->at += nb;
    if (s->at >= MT_PK_BUCKETS) {
        s->state = 2;
        s->sw_done = 0xFFFFFFFFu;
    }
}

/* the bucket holding the key (HASH, BYTES) -> it, else -1 */
static int find(const struct pk *p, mt_u32 hash, mt_u32 bytes)
{
    for (mt_u32 i = 0; i < PK_PROBE; i++) {
        mt_u32 b = (home(hash) + i) & (MT_PK_BUCKETS - 1u);
        if (p->dh[b] == hash && p->db[b] == bytes)
            return (int)b;
    }
    return -1;
}

mt_u32 mt_peaks_get(const struct mt_peaks_host *h, struct mt_peaks *s, void *blk, mt_u32 hash, mt_u32 fmt, mt_u32 bytes,
                    mt_u8 *ovw, int *ovw_ok, mt_u8 *hires, mt_u16 *ons)
{
    struct pk *p = blk;
    if (s->state != 2 || !(hash & 1u) || !h->up())
        return 0;
    int b = find(p, hash, bytes);
    if (b < 0) {
        s->misses++;
        return 0;
    }
    const mt_u8 *r = p->rec;
    mt_u32 n;
    if (h->read(bucket_sector((mt_u32)b), PK_REC_BYTES, p->rec) != 0 || !(n = record_ok(r))
        || rd32(r + R_HASH) != hash || rd32(r + R_BYTES) != bytes || rd32(r + R_FMT) != fmt) {
        p->dh[(mt_u32)b] = p->db[(mt_u32)b] = 0;            /* not this key's after all: made again at the end */
        s->bad++;
        return 0;
    }
    for (mt_u32 j = 0; j < MT_PK_OVW; j++)
        ovw[j] = r[R_OVW + j];
    *ovw_ok = rd16(r + R_OVWOK) == 1u;
    for (mt_u32 j = 0; j < MT_PK_HIRES; j++)
        hires[j] = r[R_HIRES + j];
    for (mt_u32 j = 0; j < n; j++)
        ons[j] = (mt_u16)rd16(r + R_ONS + 2u * j);
    s->hits++;
    return n;
}

void mt_peaks_put(const struct mt_peaks_host *h, struct mt_peaks *s, void *blk, mt_u32 hash, mt_u32 fmt, mt_u32 bytes,
                  const mt_u8 *ovw, const mt_u8 *hires, const mt_u16 *ons, mt_u32 n)
{
    struct pk *p = blk;
    mt_u8 *r = p->rec;
    if (s->state != 2 || !(hash & 1u) || n < 1u || n > MT_PK_ONS || !bytes || !h->up() || !h->free_range())
        return;
    int b = find(p, hash, bytes);
    for (mt_u32 i = 0; b < 0 && i < PK_PROBE; i++) {
        mt_u32 c = (home(hash) + i) & (MT_PK_BUCKETS - 1u);
        if (!p->dh[c])
            b = (int)c;                                     /* an empty one */
    }
    if (b < 0)
        b = (int)home(hash);                                /* all 8 taken: the first, made again when asked */
    if (s->fresh) {
        header_make(r);
        if (pk_wr(h, s, MT_PK_AT, 1u, r) != 0) {
            s->fails++;
            return;
        }
        s->fresh = 0;
    }
    for (mt_u32 i = 0; i < PK_REC_BYTES; i++)
        r[i] = 0;
    r[0] = 'D'; r[1] = 'N'; r[2] = '2'; r[3] = 'Y';
    wr16(r + R_VERSION, PK_VERSION);
    wr16(r + R_SECTORS, MT_PK_SECTORS);
    wr32(r + R_HASH, hash);
    wr32(r + R_BYTES, bytes);
    wr32(r + R_FMT, fmt);
    wr16(r + R_NONS, n);
    wr16(r + R_OVWOK, ovw ? 1u : 0u);
    for (mt_u32 j = 0; ovw && j < MT_PK_OVW; j++)
        r[R_OVW + j] = ovw[j];
    for (mt_u32 j = 0; j < n; j++)
        wr16(r + R_ONS + 2u * j, ons[j]);
    for (mt_u32 j = 0; j < MT_PK_HIRES; j++)
        r[R_HIRES + j] = hires[j];
    wr32(r + R_CRC, crc32(r, PK_REC_BYTES, R_CRC));
    p->dh[(mt_u32)b] = p->db[(mt_u32)b] = 0;
    if (pk_wr(h, s, bucket_sector((mt_u32)b), MT_PK_SECTORS, r) != 0) {
        s->fails++;
        return;
    }
    p->dh[(mt_u32)b] = hash;
    p->db[(mt_u32)b] = bytes;
    p->live[(mt_u32)b >> 5] |= 1u << ((mt_u32)b & 31u);     /* (a sweep under way keeps it) */
    s->puts++;
}

#define SW_PASS 1024u
#define SW_RETRY 200u                           /* passes before an identity not known yet is asked again */
static void sweep_poll(const struct mt_peaks_host *h, struct mt_peaks *s, struct pk *p)
{
    if (s->sw == 0) {
        mt_u32 rev;
        if (s->sw_wait) {
            s->sw_wait--;
            return;
        }
        if (!h->live || !h->live_rev(&rev) || rev == s->sw_done)
            return;
        for (mt_u32 i = 0; i < MT_PK_BUCKETS / 32u; i++)
            p->live[i] = 0;
        s->sw_rev = rev;
        s->sw_at = 0;
        s->sw = 1;
        return;
    }
    if (s->sw == 1) {                                       /* what is in use, marked */
        for (mt_u32 end = s->sw_at + SW_PASS; s->sw_at < end; s->sw_at++) {
            mt_u32 hash = 0;
            int r = h->live(s->sw_at, &hash);
            if (r == 0) {
                s->sw = 0;
                s->sw_wait = SW_RETRY;
                return;
            }
            if (r == 2) {
                s->sw = 2;
                s->sw_at = 0;
                return;
            }
            for (mt_u32 i = 0; r == 1 && (hash & 1u) && i < PK_PROBE; i++) {
                mt_u32 b = (home(hash) + i) & (MT_PK_BUCKETS - 1u);
                if (p->dh[b] == hash)
                    p->live[b >> 5] |= 1u << (b & 31u);
            }
        }
        return;
    }
    for (; s->sw_at < MT_PK_BUCKETS; s->sw_at++) {          /* 2: one record erased a pass */
        mt_u32 b = s->sw_at;
        if (p->dh[b] && !(p->live[b >> 5] >> (b & 31u) & 1u)) {
            for (mt_u32 i = 0; i < 512u; i++)
                p->rec[i] = 0;
            if (pk_wr(h, s, bucket_sector(b), 1u, p->rec) != 0) {
                s->fails++;
                s->sw = 0;
                s->sw_wait = SW_RETRY;
                return;
            }
            p->dh[b] = p->db[b] = 0;
            s->swept++;
            s->sw_at++;
            return;
        }
    }
    s->sw = 0;
    s->sw_done = s->sw_rev;
    s->sweeps++;
}

void mt_peaks_poll(const struct mt_peaks_host *h, struct mt_peaks *s, void *blk)
{
    if (s->state < 0 || !h->up() || !h->idle())
        return;
    if (s->state < 2)
        dir_poll(h, s, blk);
    else if (h->free_range())
        sweep_poll(h, s, blk);
}
