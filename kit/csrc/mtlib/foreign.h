/* Sample libraries of firmwares that have not joined Multitone, inside the shared library's range (registry/foreign.txt,
 * spec/sample-library.md 9). Today: Digiwerk's, DWS5 (0.7) from sector 0x888000 and DWS4 (0.6) at 0x7C0000..0x887FFF.
 *
 * Digiwerk does not look for the shared library either and places a new sample in the first free sectors of its own range, so
 * all of that range is kept out, not only what is taken today. */
#ifndef MTLIB_FOREIGN_H
#define MTLIB_FOREIGN_H

#include "../mtdata/mtdata.h"

#define MT_FOREIGN_LO  0x7C0000u                /* no range starts below it */

/* what mt_foreign_find answers: bits, 0 for none */
#define MT_FOREIGN_OLD     1u                   /* 0x7C0000..0x887FFF is Digiwerk's: a DWS4 catalog, or a DWS5 that took one
                                                   over (its samples stay where they lie) or cannot be trusted to say so */
#define MT_FOREIGN_DWS5    2u                   /* 0x888000 up is */
#define MT_FOREIGN_UNREAD  4u                   /* a read failed: taken as there */

/* READ (whole sectors, 0: done; BUF: 512 bytes it may fill by DMA), the device's SECTORS. Four reads, nothing written.
 * RANGE: the sectors [0], [1) to keep out (0, 0: none). A header with the right magic and anything else wrong, or that cannot
 * be read, counts as there. */
mt_u32 mt_foreign_find(int (*read)(mt_u32 sector, mt_u32 bytes, void *buf), mt_u32 sectors, mt_u8 *buf, mt_u32 range[2]);
#endif
