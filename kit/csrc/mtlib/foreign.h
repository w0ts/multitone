/* Sample libraries of firmwares that have not joined Multitone, inside the shared library's range (registry/foreign.txt,
 * spec/sample-library.md 9). Today: Digiwerk's, DWS5 (0.7) from sector 0x888000 and DWS4 (0.6) at 0x7C0000..0x887FFF.
 *
 * Up to 0.7.0 Digiwerk does not look for the shared library and places a new sample in the first free sectors of its own range,
 * so all of that range is kept out, not only what is taken today. From 0.7.1 its samples and its tables have entries in the
 * shared library and it goes round everyone's: the entries say what is taken, and only a sample of its without one (0.7.0 or
 * 0.6 ran again, a power cut while the entries were made) is kept out besides, each by itself. Those entries say it alone:
 * tables whose superblock is damaged or blank are still tables, and block nothing elsewhere. */
#ifndef MTLIB_FOREIGN_H
#define MTLIB_FOREIGN_H

#include "../mtdata/mtdata.h"

#define MT_FOREIGN_LO      0x7C0000u            /* no range of a library without entries starts below it */
#define MT_LIB_MULTI       0x4Du                /* an entry's format: a multi-sample in one piece (multi.h) */
#define MT_LIB_PRIVATE     0x50u                /* ... and a firmware's own tables: not a sample, left alone by every other */
#define MT_FOREIGN_TABLES  0x5000u              /* the sectors of DWS5's tables, and of the entry they have */

#define MT_FOREIGN_RANGES  32u                  /* the ranges kept out; more samples without an entry than that: the nearest
                                                   range grows over the next, so some free sectors less, never one of theirs */

/* what mt_foreign_find answers: bits, 0 for none */
#define MT_FOREIGN_OLD      1u                  /* 0x7C0000..0x887FFF is Digiwerk's: a DWS4 catalog, or a DWS5 that took one
                                                   over (its samples stay where they lie) or cannot be trusted to say so */
#define MT_FOREIGN_DWS5     2u                  /* 0x888000 up is; with ENTERED: something of its has no entry */
#define MT_FOREIGN_UNREAD   4u                  /* a read failed: taken as there */
#define MT_FOREIGN_ENTERED  8u                  /* its tables have an entry (0.7.1): KEEP holds only what has none, or nothing */

/* the shared library's entries as they are in RAM: (first sector, the one after the last), sorted by the first; BIG, BYTES:
 * whole sectors a read may fill by DMA (0: one at a time, 2,048 reads). TABLES: the first sector of the entry that is Digiwerk's
 * tables by itself (mt_foreign_entry), 0 none */
struct mt_foreign_ext {
    const mt_u32 *ext;
    mt_u32 n;
    mt_u8 *big;
    mt_u32 bytes, tables;
};

struct mt_foreign_keep {                        /* the sectors [0], [1) of each to keep out; they may overlap */
    mt_u32 n, r[MT_FOREIGN_RANGES][2];
};

/* READ (whole sectors, 0: done; BUF: 512 bytes it may fill by DMA), the device's SECTORS, X (0: no entries known). Six reads,
 * or, with an entry for the tables, two for each place they can lie at, two more and the index of 1 MB of each found there (0.7.0 run
 * after 0.7.1 may have made its own at 0x888000); nothing written. Without X at most one range is kept. A header with the right
 * magic and anything else wrong, or that cannot be read, counts as there. With UNREAD the answer holds only until the next look. */
mt_u32 mt_foreign_find(int (*read)(mt_u32 sector, mt_u32 bytes, void *buf), mt_u32 sectors, mt_u8 *buf,
                       const struct mt_foreign_ext *x, struct mt_foreign_keep *keep);

/* an entry (64 bytes, its check right) is Digiwerk's tables by what it says alone: their size, and the sum 1 it gives them (no
 * sample of that size has it) or the name. Nothing is read; so also when their superblock is gone */
int mt_foreign_entry(const mt_u8 *e);

/* whether DWS5's tables start at sector AT (an entry of MT_FOREIGN_TABLES sectors): 0 no, 1 yes, 2 damaged, 3 a later
 * version's, -1 it cannot be read. Two reads; *TOOK: the DWS4 catalog it took over. All but 0: not a sample, never deleted,
 * moved or played */
int mt_foreign_tables(int (*read)(mt_u32 sector, mt_u32 bytes, void *buf), mt_u32 at, mt_u8 *buf, mt_u32 *took);
#endif
