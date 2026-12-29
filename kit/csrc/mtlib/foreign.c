/* Sample libraries of firmwares that have not joined (foreign.h). The layout facts, big-endian: DWS5's superblock at
 * 0x888000 and again at +8: 'DWS5', version 5, the number of the DWS4 catalog it took over (0: none), ..., the CRC-32 of
 * bytes 0..507 at +508. DWS4's catalog at 0x7C0000 and again at +48: 'DWS4' first. */
#include "foreign.h"

#define OLD_AT   MT_FOREIGN_LO
#define NEW_AT   0x888000u
#define NEW_END  0x2E1A000u                     /* Digiwerk uses no sector past it, however large the device */

static mt_u32 be(const mt_u8 *p) { return (mt_u32)p[0] << 24 | (mt_u32)p[1] << 16 | (mt_u32)p[2] << 8 | p[3]; }

mt_u32 mt_foreign_find(int (*read)(mt_u32 sector, mt_u32 bytes, void *buf), mt_u32 sectors, mt_u8 *buf, mt_u32 range[2])
{
    static const mt_u32 at[4] = {OLD_AT, OLD_AT + 48u, NEW_AT, NEW_AT + 8u};
    mt_u32 found = 0;
    for (mt_u32 k = 0; k < 4u; k++) {
        mt_u32 new = k >> 1;
        if (at[k] >= sectors)
            continue;
        if (read(at[k], 512u, buf) != 0)
            found |= MT_FOREIGN_UNREAD | MT_FOREIGN_OLD | new << 1;
        else if (be(buf) == 0x44575334u + new)
            found |= !new ? MT_FOREIGN_OLD
                     : be(buf + 4) == 5u && !be(buf + 8) && mt_crc32(buf, 508u) == be(buf + 508) ? MT_FOREIGN_DWS5
                     : MT_FOREIGN_DWS5 | MT_FOREIGN_OLD;
    }
    range[0] = found & MT_FOREIGN_OLD ? OLD_AT : found ? NEW_AT : 0u;
    range[1] = !found ? 0u : !(found & MT_FOREIGN_DWS5) ? NEW_AT : sectors < NEW_END ? sectors : NEW_END;
    if (range[1] > sectors)
        range[1] = sectors;
    return found;
}
