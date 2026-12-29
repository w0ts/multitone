/* ERASE SAMPLES' look for the sample library of a firmware that has not joined (s1erase.c er_samples; mtlib/foreign.c), in
 * the debug chunk (head version 4, 1.3.0): the kernel has no room for it. Called once, at the decision point, before the
 * first TRIM; four sectors read through stock's driver, each tried five times, nothing written. */
#include "../mtlib/foreign.h"

#define MT_READ ((int (*)(mt_u32, mt_u32, void *))0x4012C87Au)

static int look(mt_u32 sector, mt_u32 bytes, void *buf)
{
    for (mt_u32 t = 0; t < 5u; t++)
        if (!MT_READ(sector, bytes, buf))
            return 0;
    return -1;
}

mt_u32 s1_theirs(mt_u32 sectors, mt_u8 *buf, mt_u32 *range) { return mt_foreign_find(look, sectors, buf, range); }
