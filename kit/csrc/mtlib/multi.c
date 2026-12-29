/* Multi-samples and a sample's musical data (multi.h; the format: spec/multi-samples.md) */
#include "multi.h"

#define MAGIC 0x4D544D53u                       /* 'MTMS' */
#define PLACE_SECS 16u
#define PLACE_BYTES (512u * PLACE_SECS)

static mt_u32 rd32(const mt_u8 *p) { return (mt_u32)p[0] << 24 | (mt_u32)p[1] << 16 | (mt_u32)p[2] << 8 | p[3]; }
static mt_u32 rd16(const mt_u8 *p) { return (mt_u32)p[0] << 8 | p[1]; }
static void wr16(mt_u8 *p, mt_u32 v) { p[0] = (mt_u8)(v >> 8); p[1] = (mt_u8)v; }
static void wr32(mt_u8 *p, mt_u32 v) { wr16(p, v >> 16); wr16(p + 2, v); }

static void zero(mt_u8 *p, mt_u32 n)
{
    while (n--)
        *p++ = 0;
}

static mt_u32 place_sector(mt_u32 p) { return MT_MS_AT + PLACE_SECS * p; }
static mt_u32 bytes_of(mt_u32 zones) { return MT_MS_HEAD + MT_MS_ZONE * zones; }
static mt_u32 places_of(mt_u32 zones) { return (bytes_of(zones) + PLACE_BYTES - 1u) / PLACE_BYTES; }

static mt_u32 head_crc(mt_u8 *b)
{
    mt_u32 was = rd32(b + 20);
    wr32(b + 20, 0);
    mt_u32 c = mt_crc32(b, MT_MS_HEAD);
    wr32(b + 20, was);
    return c;
}

/* the 128 bytes at B are a multi-sample's head, starting in place P */
static int head_ok(mt_u8 *b, mt_u32 p)
{
    mt_u32 zones = rd16(b + 12);
    return rd32(b) == MAGIC && rd16(b + 4) == 1u && rd16(b + 6) == MT_MS_ZONE && rd32(b + 8) && zones >= 1u && zones <= MT_MS_ZONES
        && rd16(b + 14) == places_of(zones) && p + places_of(zones) <= MT_MS_PLACES && !b[63] && rd32(b + 20) == head_crc(b);
}

int mt_ms_step(struct mt_ms *m, const struct mt_lib_io *io, void *sec, mt_u32 n)
{
    mt_u8 *s = sec;
    if (m->state != MT_LIB_UNREAD)
        return m->state;
    m->io = io;
    for (; n && m->at < MT_MS_PLACES; n--) {
        mt_u32 p = m->at;
        m->id[p] = m->gen[p] = 0;
        m->n[p] = 0;
        if (io->read(place_sector(p), 512u, s) != 0)
            return m->state = MT_LIB_FAILED;
        if (head_ok(s, p)) {
            m->id[p] = rd32(s + 8);
            m->gen[p] = rd32(s + 16);
            m->n[p] = (mt_u8)rd16(s + 14);
        }
        m->at = p + 1u;
    }
    return m->at < MT_MS_PLACES ? m->state : (m->state = MT_LIB_READY);
}

int mt_ms_scan(struct mt_ms *m, const struct mt_lib_io *io, void *sec)
{
    m->state = MT_LIB_UNREAD;
    m->at = 0;
    return mt_ms_step(m, io, sec, MT_MS_PLACES);
}

/* the place ID's newest version starts in, older than the generation BELOW (0: any) -> -1: none */
static int newest(const struct mt_ms *m, mt_u32 id, mt_u32 below)
{
    int at = -1;
    for (mt_u32 p = 0; id && p < MT_MS_PLACES; p++)
        if (m->id[p] == id && (!below || m->gen[p] < below) && (at < 0 || m->gen[p] > m->gen[at]))
            at = (int)p;
    return at;
}

int mt_ms_load(struct mt_ms *m, mt_u32 id, void *buf)
{
    mt_u8 *b = buf;
    if (m->state != MT_LIB_READY)
        return MT_LIB_BUSY;
    for (int p = newest(m, id, 0); p >= 0; p = m->gen[p] ? newest(m, id, m->gen[p]) : -1) {
        if (m->io->read(place_sector((mt_u32)p), PLACE_BYTES * m->n[p], b) != 0)
            return MT_LIB_DRIVE;
        if (head_ok(b, (mt_u32)p) && rd32(b + 8) == id && rd32(b + 24) == mt_crc32(b + MT_MS_HEAD, MT_MS_ZONE * rd16(b + 12)))
            return 0;
    }
    return MT_LIB_BAD;
}

void mt_ms_new(void *buf, mt_u32 id, const char *name, mt_u32 folder)
{
    mt_u8 *b = buf;
    zero(b, MT_MS_BYTES);
    wr32(b, MAGIC);
    wr16(b + 4, 1u);
    wr16(b + 6, MT_MS_ZONE);
    wr32(b + 8, id);
    for (mt_u32 i = 0; i < 35u && name[i]; i++)
        b[28u + i] = (mt_u8)name[i];
    wr16(b + 64, folder);
}

/* the float32 with bits V is finite and at most LIM (a float's bits) from 0; not below 0 when POS */
static int within(mt_u32 v, mt_u32 lim, int pos) { return (v & 0x7FFFFFFFu) <= lim && !(pos && v >> 31 && v << 1); }

static int zone_ok(const struct mt_ms_zone *z)
{
    return (z->hash & 1u) && z->size > 64u && z->key_lo <= z->key_hi && z->key_hi <= 127u && z->vel_lo <= z->vel_hi && z->vel_hi <= 127u
        && z->root <= 127u && within(z->tune, 0x43000000u, 0) && within(z->follow, 0x41800000u, 0) && within(z->level, 0x41800000u, 1)
        && (!z->end || z->start < z->end) && (!z->loops || !z->end || z->loop < z->end) && (z->turns ? z->turn < z->turns : !z->turn)
        && z->rnd_lo <= z->rnd_hi;
}

mt_u32 mt_ms_zones(const void *buf) { return rd16((const mt_u8 *)buf + 12); }

int mt_ms_put(void *buf, const struct mt_ms_zone *z)
{
    mt_u8 *b = buf;
    mt_u32 n = rd16(b + 12);
    if (n >= MT_MS_ZONES || !zone_ok(z))
        return MT_LIB_BAD;
    mt_u8 *r = b + bytes_of(n);
    zero(r, MT_MS_ZONE);
    wr32(r, z->hash);
    wr32(r + 4, z->size);
    r[8] = z->key_lo; r[9] = z->key_hi; r[10] = z->vel_lo; r[11] = z->vel_hi;
    wr16(r + 12, z->loops ? 1u : 0u);
    r[14] = (mt_u8)z->root;
    wr32(r + 16, z->tune);
    wr32(r + 20, z->follow);
    wr32(r + 24, z->level);
    wr32(r + 28, z->start);
    wr32(r + 32, z->end);
    wr32(r + 36, z->loop);
    r[40] = z->turn; r[41] = z->turns; r[42] = z->rnd_lo; r[43] = z->rnd_hi;
    wr16(b + 12, n + 1u);
    return 0;
}

void mt_ms_get(const void *buf, mt_u32 i, struct mt_ms_zone *z) { mt_ms_parse((const mt_u8 *)buf + bytes_of(i), z); }

void mt_ms_parse(const mt_u8 *r, struct mt_ms_zone *z)
{
    z->hash = rd32(r);
    z->size = rd32(r + 4);
    z->key_lo = r[8]; z->key_hi = r[9]; z->vel_lo = r[10]; z->vel_hi = r[11];
    z->loops = rd16(r + 12) & 1u;
    z->root = r[14];
    z->tune = rd32(r + 16);
    z->follow = rd32(r + 20);
    z->level = rd32(r + 24);
    z->start = rd32(r + 28);
    z->end = rd32(r + 32);
    z->loop = rd32(r + 36);
    z->turn = r[40]; z->turns = r[41]; z->rnd_lo = r[42]; z->rnd_hi = r[43];
}

/* the first sector of what starts in place P cleared */
static int clear(struct mt_ms *m, mt_u32 p, mt_u8 *sec)
{
    zero(sec, 512u);
    if (m->io->write(place_sector(p), 512u, sec) != 0)
        return MT_LIB_DRIVE;
    m->id[p] = m->gen[p] = 0;
    m->n[p] = 0;
    return 0;
}

int mt_ms_drop(struct mt_ms *m, mt_u32 id, void *sec)
{
    int found = MT_LIB_BAD;
    if (m->state != MT_LIB_READY)
        return MT_LIB_BUSY;
    for (;;) {                                  /* the oldest first: a power cut never brings an old version back */
        int at = -1;
        for (mt_u32 p = 0; id && p < MT_MS_PLACES; p++)
            if (m->id[p] == id && (at < 0 || m->gen[p] < m->gen[at]))
                at = (int)p;
        if (at < 0)
            return found;
        if (clear(m, (mt_u32)at, sec) != 0)
            return MT_LIB_DRIVE;
        found = 0;
    }
}

int mt_ms_store(struct mt_ms *m, void *buf, void *sec)
{
    mt_u8 *b = buf;
    mt_u32 zones = rd16(b + 12), id = rd32(b + 8), n = places_of(zones), run = 0, at = MT_MS_PLACES;
    if (m->state != MT_LIB_READY)
        return MT_LIB_BUSY;
    if (rd32(b) != MAGIC || rd16(b + 4) != 1u || !id || !zones || zones > MT_MS_ZONES)
        return MT_LIB_BAD;
    for (mt_u32 p = 0; p < MT_MS_PLACES && at == MT_MS_PLACES;) {
        if (m->id[p]) {
            run = 0;
            p += m->n[p];
            continue;
        }
        p++;
        if (++run == n)
            at = p - n;
    }
    if (at == MT_MS_PLACES)
        return MT_LIB_ROOM;
    int was = newest(m, id, 0);
    mt_u32 gen = was < 0 ? 1u : m->gen[was] + 1u;
    if (!gen)
        return MT_LIB_BAD;
    wr16(b + 14, n);
    wr32(b + 16, gen);
    wr32(b + 24, mt_crc32(b + MT_MS_HEAD, MT_MS_ZONE * zones));
    wr32(b + 20, head_crc(b));
    mt_u32 secs = (bytes_of(zones) + 511u) / 512u;
    zero(b + bytes_of(zones), 512u * secs - bytes_of(zones));
    /* what lay here before goes first, then the zones, the first sector last */
    if (clear(m, at, sec) != 0 || (secs > 1u && m->io->write(place_sector(at) + 1u, 512u * (secs - 1u), b + 512) != 0)
        || m->io->write(place_sector(at), 512u, b) != 0)
        return MT_LIB_DRIVE;
    m->id[at] = id;
    m->gen[at] = gen;
    m->n[at] = (mt_u8)n;
    for (int old; (old = newest(m, id, gen)) >= 0;)
        if (clear(m, (mt_u32)old, sec) != 0)
            break;                              /* stored all the same: the higher generation counts */
    return 0;
}

/* -- MTSX ---------------------------------------------------------------------------------------------------------- */

static mt_u32 sx_sector(mt_u32 hash, mt_u32 probe) { return MT_SX_AT + (((hash >> 1) + probe) & (MT_SX_SECTORS - 1u)); }
static int sx_ok(const mt_u8 *r) { return (r[3] & 1u) && rd32(r + 28) == mt_crc32(r, 28u); }

int mt_sx_get(const struct mt_lib_io *io, mt_u32 hash, mt_u32 size, struct mt_sx *x, void *sec)
{
    const mt_u8 *s = sec;
    for (mt_u32 i = 0; i < 4u; i++) {
        if (io->read(sx_sector(hash, i), 512u, sec) != 0)
            return MT_LIB_DRIVE;
        for (const mt_u8 *r = s; r < s + 512; r += 32)
            if (sx_ok(r) && rd32(r) == hash && rd32(r + 4) == size) {
                x->beats = rd16(r + 8);
                x->root = r[10];
                x->loops = r[11] & 1u;
                x->loop = rd32(r + 12);
                x->end = rd32(r + 16);
                return 0;
            }
    }
    return MT_LIB_BAD;
}

int mt_sx_put(const struct mt_lib_io *io, mt_u32 hash, mt_u32 size, const struct mt_sx *x, void *sec)
{
    mt_u8 *s = sec;
    int at = -1, off = 0;
    if (!(hash & 1u) || (x && (x->beats > 0xFFFFu || (x->root > 127u && x->root != 0xFFu) || (x->loops && x->loop >= x->end))))
        return MT_LIB_BAD;
    for (mt_u32 i = 0, there = 0; i < 4u && !there; i++) {          /* its own record, else the first free one */
        if (io->read(sx_sector(hash, i), 512u, sec) != 0)
            return MT_LIB_DRIVE;
        for (int o = 0; o < 512 && !there; o += 32) {
            there = sx_ok(s + o) && rd32(s + o) == hash && rd32(s + o + 4) == size;
            if (there || (at < 0 && !sx_ok(s + o))) {
                at = (int)i;
                off = o;
            }
        }
        if (i == 3u && !there && !x)
            return 0;                           /* nothing to take out */
    }
    if (at < 0)
        return MT_LIB_ROOM;
    if (io->read(sx_sector(hash, (mt_u32)at), 512u, sec) != 0)
        return MT_LIB_DRIVE;
    zero(s + off, 32u);
    if (x) {
        wr32(s + off, hash);
        wr32(s + off + 4, size);
        wr16(s + off + 8, x->beats);
        s[off + 10] = (mt_u8)x->root;
        s[off + 11] = x->loops ? 1u : 0u;
        wr32(s + off + 12, x->loop);
        wr32(s + off + 16, x->end);
        wr32(s + off + 28, mt_crc32(s + off, 28u));
    }
    return io->write(sx_sector(hash, (mt_u32)at), 512u, sec) != 0 ? MT_LIB_DRIVE : 0;
}
