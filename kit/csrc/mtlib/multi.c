/* A multi-sample in one piece (multi.h; the format: spec/multi-samples.md) */
#include "multi.h"

#define HEAD 64u
#define ZONE 32u

static mt_u32 w(const mt_u8 *p) { return p[0] | (mt_u32)p[1] << 8 | (mt_u32)p[2] << 16 | (mt_u32)p[3] << 24; }

/* the size of the float32 F is a normal number up to MAX (bits), or 0 */
static int sane(mt_u32 f, mt_u32 max)
{
    mt_u32 size = f & 0x7FFFFFFFu;
    return !size || (size >= 0x00800000u && size <= max);
}

mt_u32 mt_multi_check(const mt_u8 *table, mt_u32 have, mt_u32 bytes)
{
    mt_u32 n, end, map, low = 0;
    if (have < HEAD + ZONE || w(table) != MT_MULTI_MAGIC)
        return 0;
    n = w(table + 8);
    end = w(table + 12);
    if (!n || n > MT_MULTI_ZONES || end > bytes)
        return 0;
    map = HEAD + ZONE * n;
    if (map > have || map > end)
        return 0;
    for (const mt_u8 *z = table + HEAD; z < table + map; z += ZONE) {
        mt_u32 at = w(z + 4), frames = w(z + 8), rate = w(z + 12), level = w(z + 20);
        mt_u8 top = z[1] & 0x7Fu;
        if (z[0] < low || z[0] > top || z[2] > z[3] || z[3] > 127u)     /* (in the order of their lowest keys) */
            return 0;
        if ((at & 3u) || at < map || at > end || frames < 2u || frames > (end - at) / 2u)
            return 0;
        if (!rate || rate >> 31 || !sane(rate, 0x47800000u) || (level >> 31 && level << 1) || !sane(level, 0x41800000u)
            || !sane(w(z + 28), 0x41800000u))   /* 65536, 16, 16 */
            return 0;
        low = z[0];
    }
    return n;
}

void mt_multi_zone(const mt_u8 *table, mt_u32 i, struct mt_multi_zone *z)
{
    const mt_u8 *p = table + HEAD + ZONE * i;
    z->key_lo = p[0];
    z->key_hi = p[1] & 0x7Fu;
    z->vel_lo = p[2];
    z->vel_hi = p[3];
    z->loops = p[1] >> 7;
    z->at = w(p + 4);
    z->frames = w(p + 8);
    z->rate = w(p + 12);
    z->turn = p[16];
    z->turns = p[17];
    z->rnd_lo = p[18];
    z->rnd_hi = p[19];
    z->level = w(p + 20);
    z->loop = w(p + 24);
    if (z->loop > z->frames - 2u)
        z->loop = z->frames - 2u;
    z->track = w(p + 28);
}

int mt_multi_pick(const mt_u8 *table, mt_u32 key, mt_u32 velocity, mt_u32 turn, mt_u32 random, int *round)
{
    mt_u32 n = w(table + 8), i = 0, tries = 0;
    int first = -1, rounds = 0, hit = -1;
    const mt_u8 *p = table + HEAD;
    while (i < n && (p[ZONE * i] > key || (p[ZONE * i + 1u] & 0x7Fu) < key))
        i++;
    for (; hit < 0 && i < n && tries < MT_MULTI_TRIES; i++, tries++) {
        const mt_u8 *z = p + ZONE * i;
        if (z[0] > key || (z[1] & 0x7Fu) < key || z[2] > velocity || z[3] < velocity)
            continue;
        if (first < 0)
            first = (int)i;
        if (z[17] > 1u) {
            rounds = 1;
            if (turn % z[17] + 1u != z[16])
                continue;
        }
        if ((z[18] || z[19]) && (random < z[18] || random >= z[19]))
            continue;
        hit = (int)i;
    }
    if (round)
        *round = rounds;
    return hit < 0 ? first : hit;
}
