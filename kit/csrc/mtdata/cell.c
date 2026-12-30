/* The records' cells (cell.h; the layout: spec/envelope.md 4). */
#include "cell.h"

#define MAGIC     0x444E3257u           /* 'DN2W' */
#define AT_CHECK  508u

static mt_u32 get32(const mt_u8 *p) { return (mt_u32)p[0] << 24 | (mt_u32)p[1] << 16 | (mt_u32)p[2] << 8 | p[3]; }

static void put32(mt_u8 *p, mt_u32 v)
{
    p[0] = (mt_u8)(v >> 24);
    p[1] = (mt_u8)(v >> 16);
    p[2] = (mt_u8)(v >> 8);
    p[3] = (mt_u8)v;
}

static mt_u32 check(const mt_u8 *p)
{
    mt_u32 a = 1u, b = 0;
    for (mt_u32 k = 0; k < AT_CHECK; k++) {
        a += p[k];
        b += a;
    }
    return (b << 16 ^ a) ^ 0x57495348u;
}

static mt_u32 bytes_of(const mt_u8 *p) { return (mt_u32)p[6] << 8 | p[7]; }

static int whole(const mt_u8 *p)
{
    return get32(p) == MAGIC && p[4] == 1u && bytes_of(p) <= MT_REC_MAX && get32(p + AT_CHECK) == check(p);
}

static mt_u32 place(mt_u32 h0, mt_u32 i) { return MT_CELL0 + (h0 % MT_CELLS + i) % MT_CELLS; }

int mt_cell_read(const struct mt_io *io, const struct mt_link *k, mt_u8 *buf)
{
    for (mt_u32 i = 0; i < MT_CELL_PROBE; i++) {
        mt_u32 h0, h1;
        if (io->read(place(k->h0, i), buf) != 0)
            return -1;
        if (!whole(buf)) {
            if (mt_cell_was(get32(buf)))
                continue;
            return 0;                   /* the end of its stretch */
        }
        if (get32(buf + 8) != k->h0 || get32(buf + 12) != k->h1 || bytes_of(buf) != k->len)
            continue;
        mt_hash(buf + MT_CELL_REC, k->len, &h0, &h1);
        if (h0 == k->h0 && h1 == k->h1 && mt_rec_valid(buf + MT_CELL_REC, k->len, k->version))
            return 1;
    }
    return 0;
}

int mt_cell_write(const struct mt_io *io, mt_u32 kind, const mt_u8 *rec, mt_u32 len, mt_u32 version, mt_u8 *cell, mt_u8 *buf,
                  struct mt_link *k)
{
    if (!len || len > MT_REC_MAX || kind - 1u > 4u || !mt_rec_valid(rec, len, version))
        return 0;
    k->len = len;
    k->version = version;
    mt_hash(rec, len, &k->h0, &k->h1);
    for (mt_u32 i = 0; i < 512u; i++)
        cell[i] = i - MT_CELL_REC < len ? rec[i - MT_CELL_REC] : 0u;
    put32(cell, MAGIC);
    cell[4] = 1u;
    cell[5] = (mt_u8)kind;
    cell[6] = (mt_u8)(len >> 8);
    cell[7] = (mt_u8)len;
    put32(cell + 8, k->h0);
    put32(cell + 12, k->h1);
    cell[19] = version == 2u ? 2u : 0u;
    put32(cell + AT_CHECK, check(cell));
    for (mt_u32 i = 0; i < MT_CELL_PROBE; i++) {
        mt_u32 s = place(k->h0, i);
        if (io->read(s, buf) != 0)
            return -1;
        if (!whole(buf) && mt_cell_was(get32(buf)))
            continue;
        if (!whole(buf))                /* free */
            return io->write(s, cell) == 0 ? 1 : -1;
        if (get32(buf + 8) == k->h0 && get32(buf + 12) == k->h1)
            return 1;
    }
    return 0;
}
