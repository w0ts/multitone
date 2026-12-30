/* ERASE SAMPLES' look for the sample library of a firmware that has not joined (s1erase.c er_samples; mtlib/foreign.c), in
 * the debug chunk (head version 4, 1.3.0): the kernel has no room for it. Called once, at the decision point, before the
 * first TRIM; each sector read through stock's driver, tried five times, nothing written.
 *
 * What it answers must be the same when a cut erase goes on, with the library's index already erased: so it says only what
 * the fixed places say (0x888000 and right below the ceiling), and all from 0x7C0000 up is left, wherever in it 0.6's, 0.7.0's
 * and 0.7.1's samples lie. Digiwerk finds them again and enters them anew. What only an entry can find or explain is lost with
 * the index, wherever it lies: then nothing at all is erased (REFUSED). That is
 *   Digiwerk's tables in another place (0.7.1, when both of those were taken), or in one of those with their superblock gone;
 *   any entry of format MT_LIB_PRIVATE: another firmware's own tables, and what else is its is not known here.
 * Behind a blank extension header (0x6F0000) such an entry counts only with DWS5 at its place: an older library's stay there when
 * a new one is made over it (spec/sample-library.md 2), and they would refuse the erase for ever. An index sector that cannot be
 * read says nothing here: the erase reads the index too before its first TRIM of it, and fails there. */
#include "../mtlib/foreign.h"

#define MT_READ ((int (*)(mt_u32, mt_u32, void *))0x4012C87Au)

static int look(mt_u32 sector, mt_u32 bytes, void *buf)
{
    for (mt_u32 t = 0; t < 5u; t++)
        if (!MT_READ(sector, bytes, buf))
            return 0;
    return -1;
}

static mt_u32 le(const mt_u8 *p);

/* an entry's check over its first 60 bytes (spec/sample-library.md 2) */
static int whole(const mt_u8 *e)
{
    mt_u32 a = 1u, b = 0;
    for (mt_u32 k = 0; k < 60u; k++) {
        a = (a + e[k]) % 65521u;
        b = (b + a) % 65521u;
    }
    return le(e + 60) == ((b << 16 | a) ^ 0x4C494245u);
}

static mt_u32 le(const mt_u8 *p) { return p[0] | (mt_u32)p[1] << 8 | (mt_u32)p[2] << 16 | (mt_u32)p[3] << 24; }

/* an index sector: something of another firmware's is known by an entry in it alone; TOP: where Digiwerk's tables may lie besides
 * 0x888000; STALE: behind a blank header */
static int by_entry(mt_u32 sector, mt_u32 top, mt_u32 end, int stale, mt_u8 *buf)
{
    mt_u32 at[8], alone[8], n = 0, took;
    if (look(sector, 512u, buf) != 0)
        return 0;
    for (const mt_u8 *e = buf; e < buf + 512; e += 64) {
        int fixed = le(e) == 0x888000u || le(e) == top, own = whole(e) && !stale;
        if (le(e + 20) == MT_FOREIGN_TABLES && le(e) >= 0x700105u && le(e) < end - MT_FOREIGN_TABLES) {
            own = own && (e[12] == MT_LIB_PRIVATE || mt_foreign_entry(e));
            if (!own && fixed)
                continue;
            alone[n] = (mt_u32)own;
            at[n++] = le(e);
        } else if (own && e[12] == MT_LIB_PRIVATE)
            return 1;
    }
    while (n--) {
        int there = mt_foreign_tables(look, at[n], buf, &took) != 0, fixed = at[n] == 0x888000u || at[n] == top;
        if (fixed ? alone[n] && !there : there || alone[n])
            return 1;
    }
    return 0;
}

static int blank(const mt_u8 *p)
{
    mt_u32 k = 1u;
    while (k < 512u && p[k] == p[0])
        k++;
    return k == 512u && (p[0] == 0u || p[0] == 0xFFu);
}

mt_u32 s1_theirs(mt_u32 sectors, mt_u8 *buf, mt_u32 *range)
{
    struct mt_foreign_keep keep;
    mt_u32 found = mt_foreign_find(look, sectors, buf, 0, &keep), end = sectors < 0x2E1A000u ? sectors : 0x2E1A000u;
    mt_u32 top = ((end - 0x200000u) & ~0x7FFu) - MT_FOREIGN_TABLES;
    int stale = look(0x6F0000u, 512u, buf) == 0 && blank(buf);
    range[0] = keep.n ? keep.r[0][0] : 0u;          /* (without entries at most one) */
    range[1] = keep.n ? keep.r[0][1] : 0u;
    for (mt_u32 k = 0; k < 2048u; k++)              /* the entries' sectors: 256 at 0x700001, 1,792 at 0x6F0001 */
        if (by_entry(k < 256u ? 0x700001u + k : 0x6F0001u + k - 256u, top, end, k >= 256u && stale, buf)) {
            range[0] = 0x6F0000u;
            range[1] = sectors;
            return found | MT_FOREIGN_ENTERED | MT_FOREIGN_DWS5;
        }
    if (found & MT_FOREIGN_DWS5)
        range[0] = MT_FOREIGN_LO;
    return found;
}
