/* Sample libraries of firmwares that have not joined (foreign.h). The layout facts, big-endian. DWS5's tables, 0x5000 sectors:
 * the superblock and again at +8 ('DWS5', version 5, the number of the DWS4 catalog it took over (0: none), ..., the CRC-32 of
 * bytes 0..507 at +508); from +0x400 the index, 2,048 sectors of 64-byte entries (u16 kind, 0 none; u32 the first sector at +4,
 * u32 frames of 16 bits at +8; the CRC-32 of bytes 0..59 at +60). They lie at 0x888000, or (0.7.1, when that is taken) right
 * below the shared library's ceiling, or in the first free place. DWS4's catalog at 0x7C0000 and again at +48: 'DWS4', a word,
 * its number. */
#include "foreign.h"

#define OLD_AT   MT_FOREIGN_LO
#define NEW_AT   0x888000u
#define NEW_END  0x2E1A000u                     /* Digiwerk uses no sector past it, however large the device */
#define INDEX    0x400u
#define INDEX_N  2048u
#define UNIT     16u                            /* sectors: a sample of its takes whole ones */

typedef int (*read_fn)(mt_u32 sector, mt_u32 bytes, void *buf);

static mt_u32 be(const mt_u8 *p) { return (mt_u32)p[0] << 24 | (mt_u32)p[1] << 16 | (mt_u32)p[2] << 8 | p[3]; }

/* a copy of the superblock at AT -> 0 none, 1 right, 2 damaged, 3 a later version's, -1 not read; *TOOK: the largest number yet */
static int copy_at(read_fn read, mt_u32 at, mt_u8 *buf, mt_u32 *took)
{
    if (read(at, 512u, buf) != 0)
        return -1;
    if (be(buf) != 0x44575335u)
        return 0;
    if (mt_crc32(buf, 508u) != be(buf + 508))
        return 2;
    if (be(buf + 4) != 5u)
        return 3;
    if (be(buf + 8) > *took)
        *took = be(buf + 8);
    return 1;
}

int mt_foreign_tables(read_fn read, mt_u32 at, mt_u8 *buf, mt_u32 *took)
{
    int a, b;
    *took = 0;
    a = copy_at(read, at, buf, took);
    b = copy_at(read, at + 8u, buf, took);
    return a == 1 || b == 1 ? 1 : a < 0 || b < 0 ? -1 : a | b;
}

/* an extent that starts at A and reaches END or past it */
static int covered(const mt_u32 *ext, mt_u32 n, mt_u32 a, mt_u32 end)
{
    mt_u32 lo = 0, hi = 2u * n;
    while (lo < hi) {                           /* LO: twice how many start before A (even: no scaled index of 8) */
        mt_u32 mid = (lo + hi) >> 1 & ~1u;
        if (ext[mid] < a)
            lo = mid + 2u;
        else
            hi = mid;
    }
    for (; lo < 2u * n && ext[lo] == a; lo += 2u)
        if (ext[lo + 1u] >= end)
            return 1;
    return 0;
}

int mt_foreign_entry(const mt_u8 *e)
{
    static const char NAME[] = "DIGIWERK LIBRARY - DO NOT DELETE";
    mt_u32 k = 0;
    if (e[20] || e[21] != (MT_FOREIGN_TABLES >> 8) || e[22] || e[23])
        return 0;
    if (e[16] == 1u && !(e[17] | e[18] | e[19]))
        return 1;
    while (NAME[k] && e[24u + k] == (mt_u8)NAME[k])
        k++;
    return !NAME[k];
}

/* the sectors A..Z - 1 kept out too. No place left: the range that grows least by it takes it in */
static void add(struct mt_foreign_keep *keep, mt_u32 a, mt_u32 z)
{
    mt_u32 *best = keep->r[0], *r = keep->r[0], least = 0xFFFFFFFFu;
    for (mt_u32 i = 0; i < keep->n; i++, r += 2) {  /* (pointers: a scaled index of 8 is no ColdFire instruction) */
        mt_u32 more = a <= r[1] && z >= r[0] ? 0u : (a < r[0] ? r[0] - a : 0u) + (z > r[1] ? z - r[1] : 0u);
        if (more < least) {
            least = more;                       /* (0: it touches this one) */
            best = r;
        }
    }
    if (least && keep->n < MT_FOREIGN_RANGES) {
        keep->n++;
        r[0] = a;
        r[1] = z;
        return;
    }
    if (a < best[0])
        best[0] = a;
    if (z > best[1])
        best[1] = z;
}

/* its tables at T, and an entry for them or for others of its: what of the samples in their index has none in the shared library,
 * 0.7.0's own doing since -> 0, or -1: not read. Each row has a check of its own, so a damaged superblock does not matter */
static int bare(read_fn read, mt_u32 end, const struct mt_foreign_ext *x, mt_u32 t, mt_u8 *buf, struct mt_foreign_keep *keep)
{
    mt_u32 step = x->bytes / 512u < INDEX_N ? x->bytes / 512u : INDEX_N;
    mt_u8 *b = step ? x->big : buf;
    step = step ? step : 1u;
    for (mt_u32 s = 0, n; s < INDEX_N; s += n) {
        n = INDEX_N - s < step ? INDEX_N - s : step;
        if (read(t + INDEX + s, 512u * n, b) != 0)
            return -1;
        for (const mt_u8 *e = b; e < b + 512u * n; e += 64) {
            mt_u32 a = be(e + 4), f = be(e + 8), secs = f / 256u + (f % 256u != 0);
            if (!(e[0] | e[1]) || !secs || f > 0x7FFFFF00u || a >= end || secs > end - a || covered(x->ext, x->n, a, a + secs)
                || mt_crc32(e, 60u) != be(e + 60))
                continue;
            add(keep, a, a + ((secs + UNIT - 1u) & ~(UNIT - 1u)));
        }
    }
    return 0;
}

/* the look with entries -> 1: they, and KEEP, say all of it; 0: no entry of its, or not known (FOUND says why): the ranges as a
 * whole. The entries first, then the two fixed places: 0.7.0 looks only at 0x888000 and makes tables of its own there */
static int entered(read_fn read, mt_u32 sectors, mt_u32 end, mt_u32 top, mt_u8 *buf, const struct mt_foreign_ext *x,
                   struct mt_foreign_keep *keep, mt_u32 *found)
{
    mt_u32 took = 0, seen = 0, whole = 0, any = 0;
    for (mt_u32 i = 0; i < x->n + 2u; i++) {
        mt_u32 fixed = i >= x->n, a = !fixed ? x->ext[2u * i] : i == x->n ? NEW_AT : top, one;
        mt_u32 n = fixed ? MT_FOREIGN_TABLES : x->ext[2u * i + 1u] - a, at = a == NEW_AT ? 1u : a == top ? 2u : 0u;
        int t;
        if (fixed ? !any || (seen & at) || a < NEW_AT || a >= sectors
                  : n != MT_FOREIGN_TABLES && !(n > MT_FOREIGN_TABLES && at))
            continue;
        t = mt_foreign_tables(read, a, buf, &one);
        if (!t && (fixed || a != x->tables))
            continue;
        if (t < 0)
            *found |= MT_FOREIGN_UNREAD;
        if (t < 0 && !fixed && a != x->tables) {
            *found |= MT_FOREIGN_DWS5 | MT_FOREIGN_OLD;     /* perhaps only a sample of that size */
            continue;
        }
        any = 1;
        seen |= at;
        took = one > took ? one : took;
        if (fixed)
            add(keep, a, a + MT_FOREIGN_TABLES);
        if (t == 3)
            whole = 1;                          /* its index is not known here */
        else if (bare(read, end, x, a, buf, keep) != 0) {
            whole = 1;
            *found |= MT_FOREIGN_UNREAD;
        }
    }
    if (!any || whole) {
        *found |= any ? MT_FOREIGN_DWS5 | MT_FOREIGN_OLD : 0u;
        return 0;
    }
    for (mt_u32 k = 0; k < 96u && OLD_AT + k < sectors; k += 48u) {     /* a catalog later than the one taken over: 0.6 ran again */
        int e = read(OLD_AT + k, 512u, buf);
        if (e)
            *found |= MT_FOREIGN_UNREAD;
        if (e || (be(buf) == 0x44575334u && be(buf + 8) > took))
            add(keep, OLD_AT, NEW_AT);
    }
    return 1;
}

mt_u32 mt_foreign_find(read_fn read, mt_u32 sectors, mt_u8 *buf, const struct mt_foreign_ext *x, struct mt_foreign_keep *keep)
{
    mt_u32 found = 0, took, end = sectors < NEW_END ? sectors : NEW_END;
    mt_u32 top = end > NEW_AT + 0x400000u ? ((end - 0x200000u) & ~0x7FFu) - MT_FOREIGN_TABLES : 0u;
    keep->n = 0;
    if (x && entered(read, sectors, end, top, buf, x, keep, &found))
        return MT_FOREIGN_ENTERED | (found & MT_FOREIGN_UNREAD) | (keep->n ? MT_FOREIGN_DWS5 : 0u);
    keep->n = 0;
    for (mt_u32 k = 0; k < 96u && OLD_AT + k < sectors; k += 48u)
        found |= read(OLD_AT + k, 512u, buf) != 0 ? MT_FOREIGN_UNREAD | MT_FOREIGN_OLD : be(buf) == 0x44575334u ? MT_FOREIGN_OLD : 0u;
    for (mt_u32 k = 0; k < 4u; k++) {
        mt_u32 at = (k & 2u ? top : NEW_AT) + 8u * (k & 1u);
        int h;
        if (at < NEW_AT || at >= sectors)
            continue;
        took = 0;
        h = copy_at(read, at, buf, &took);
        if (h)
            found |= MT_FOREIGN_DWS5 | (h == 1 && !took ? 0u : MT_FOREIGN_OLD) | (h < 0 ? MT_FOREIGN_UNREAD : 0u);
    }
    if (found)
        add(keep, found & MT_FOREIGN_OLD ? OLD_AT : NEW_AT, found & MT_FOREIGN_DWS5 ? end : NEW_AT < sectors ? NEW_AT : sectors);
    return found;
}
