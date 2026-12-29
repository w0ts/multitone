/* The sample sidecar, format MTSP (sidecar.h). */
#include "sidecar.h"

static mt_u32 be32(const mt_u8 *p)
{
    return (mt_u32)p[0] << 24 | (mt_u32)p[1] << 16 | (mt_u32)p[2] << 8 | p[3];
}

static mt_u32 be16(const mt_u8 *p)
{
    return (mt_u32)p[0] << 8 | p[1];
}

static void put32(mt_u8 *p, mt_u32 v)
{
    p[0] = (mt_u8)(v >> 24);
    p[1] = (mt_u8)(v >> 16);
    p[2] = (mt_u8)(v >> 8);
    p[3] = (mt_u8)v;
}

static void put16(mt_u8 *p, mt_u32 v)
{
    p[0] = (mt_u8)(v >> 8);
    p[1] = (mt_u8)v;
}

void mt_sp_head_put(mt_u8 *o, const struct mt_sp_head *h)
{
    mt_u32 i;

    for (i = 0; i < MT_SP_H; i++)
        o[i] = 0;
    put32(o, MT_SP_MAGIC);
    put16(o + 4, 1u);
    put16(o + 6, MT_SP_H);
    put32(o + 8, MT_SP_LEN(h->n));
    put32(o + 12, h->tie);
    put16(o + 16, h->writer);
    put16(o + 18, h->flags);
    put32(o + 20, h->version);
    for (i = 0; h->pid && i < 8u; i++)
        o[24 + i] = h->pid[i];
    put32(o + 32, h->saves);
    put16(o + 36, h->n);
    put16(o + 38, MT_SP_E);
    o[40] = (mt_u8)h->place;
}

void mt_sp_entry_put(mt_u8 *sc, mt_u32 i, mt_u32 hash, mt_u32 size, mt_u32 flags, mt_u32 channels, mt_u32 where,
                     const char *name)
{
    mt_u8 *o = sc + MT_SP_H + i * MT_SP_E;
    mt_u32 j;

    put32(o, hash);
    put32(o + 4, size);
    o[8] = (mt_u8)flags;
    o[9] = (mt_u8)channels;
    put16(o + 10, where);
    for (j = 0; j < 20u && name[j]; j++)
        o[12 + j] = (mt_u8)name[j];
    for (; j < 20u; j++)
        o[12 + j] = 0;
}

int mt_sp_store(const struct mt_io *io, mt_u8 *sc)
{
    mt_u32 len = be32(sc + 8), place = sc[40], k, nsec;

    if (len < MT_SP_H + 4u || len > MT_SP_LMAX || place >= MT_SP_PLACES)
        return -1;
    put32(sc + len - 4u, mt_crc32(sc, len - 4u));
    nsec = (len + 511u) / 512u;
    for (k = 1; k <= nsec; k++)                 /* sectors 1 .. nsec - 1, then sector 0 (rule 3) */
        if (io->write(MT_SP_PLACE(place) + k % nsec, sc + 512u * (k % nsec)))
            return -1;
    return 0;
}

mt_u32 mt_sp_state(const struct mt_io *io, mt_u32 place, mt_u8 *buf, mt_u32 *len)
{
    mt_u32 tie, h, e, n, l;

    *len = 0;
    if (io->read(mt_slot_sector(place), buf))
        return MT_SP_IOFAIL;
    if (!mt_slot_used(buf))
        return MT_SP_EMPTY;
    tie = mt_slot_tie(buf);
    if (io->read(MT_SP_PLACE(place), buf))
        return MT_SP_IOFAIL;
    if (be32(buf) != MT_SP_MAGIC)
        return MT_SP_NONE;
    h = be16(buf + 6);
    e = be16(buf + 38);
    n = be16(buf + 36);
    l = be32(buf + 8);
    if (!be16(buf + 4) || h < MT_SP_H || e < MT_SP_E || n > MT_SP_NMAX || l != h + n * e + 4u || l > MT_SP_LMAX
        || buf[40] != place)
        return MT_SP_BAD;
    *len = l;
    return be32(buf + 12) == tie ? MT_SP_CURRENT : MT_SP_STALE;
}

int mt_sp_bytes(const struct mt_io *io, mt_u32 place, mt_u32 len, mt_u32 off, mt_u8 *buf, mt_u8 *out, mt_u32 max)
{
    mt_u32 got = 0;

    while (got < max && off < len) {
        mt_u32 i;
        if (io->read(MT_SP_PLACE(place) + off / 512u, buf))
            return -1;
        for (i = off % 512u; i < 512u && got < max && off < len; i++, off++)
            out[got++] = buf[i];
    }
    return (int)got;
}

int mt_sp_lists(const struct mt_io *io, mt_u32 place, mt_u8 *sc, mt_u32 hash, mt_u32 size)
{
    mt_u32 len, st = mt_sp_state(io, place, sc, &len), h, e, at, k;

    if (st == MT_SP_IOFAIL)
        return -2;
    if (st != MT_SP_CURRENT)
        return -1;
    for (k = 1; 512u * k < len; k++)
        if (io->read(MT_SP_PLACE(place) + k, sc + 512u * k))
            return -2;
    if (be32(sc + len - 4u) != mt_crc32(sc, len - 4u))
        return -1;
    h = be16(sc + 6);
    e = be16(sc + 38);
    for (at = h; at + e <= len - 4u; at += e)
        if (be32(sc + at) == hash && be32(sc + at + 4u) == size)
            return 1;
    return (be16(sc + 18) & (MT_SP_PENDING | MT_SP_MORE)) ? -1 : 0;
}

mt_u32 mt_sp_cmd(const struct mt_io *io, const mt_u8 *args, mt_u32 n, mt_u8 *out, mt_u8 *buf, mt_u8 *st)
{
    mt_u32 len = 0, state;
    int got = 0;

    *st = 0;
    if (n < 3u || args[0] > 128u) {
        *st = 1;
        return 0;
    }
    state = mt_sp_state(io, args[0], buf, &len);
    if (state == MT_SP_IOFAIL) {
        *st = 3;
        return 0;
    }
    out[0] = (mt_u8)state;
    put32(out + 1, len);
    if (state == MT_SP_CURRENT || state == MT_SP_STALE) {
        got = mt_sp_bytes(io, args[0], len, (mt_u32)args[1] << 8 | args[2], buf, out + 5, MT_SP_CHUNK);
        if (got < 0) {
            *st = 3;
            return 0;
        }
    }
    return 5u + (mt_u32)got;
}
