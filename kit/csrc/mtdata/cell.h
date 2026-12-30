/* The records' cells on the +Drive (format DN2W, spec/envelope.md 4), for a member that files records of its own: read by a link,
 * written once under the record's hash. Whole sectors through struct mt_io; the caller's task, the caller's buffers (512 bytes,
 * where its driver can fill them by DMA). No data of its own, no stock address. Wishes (csrc/wishes/store.c) and stage 1
 * (multitone/s1member.c) have their own copies, spread over their UI passes: the cells are the same, byte for byte. */
#ifndef MTDATA_CELL_H
#define MTDATA_CELL_H

#include "boot.h"

#define MT_CELL0        0x5D8000u
#define MT_CELLS        92160u
#define MT_CELL_PROBE   64u             /* cells one look walks at most */
#define MT_CELL_REC     20u             /* the record in its cell */

enum { MT_CELL_SOUND = 1, MT_CELL_KIT = 2, MT_CELL_PATTERN = 3, MT_CELL_SONG = 4, MT_CELL_PROJECT = 5 };

/* what is no cell this version reads was one all the same: a damaged one (its magic but for two bits), or a later version's. It is not
 * free: nothing is written there, and a look goes on past it. W: the cell's first word */
static inline int mt_cell_was(mt_u32 w)
{
    w ^= 0x444E3257u;
    w &= w - 1u;
    return !(w & (w - 1u));
}

/* the record K names into BUF: it is BUF + MT_CELL_REC, K->len bytes -> 1; 0: no cell of this +Drive has it whole; -1: a read
 * failed (ask again: it is not known, so the link stays as it is) */
int mt_cell_read(const struct mt_io *io, const struct mt_link *k, mt_u8 *buf);

/* a record filed: REC (LEN bytes, spelled as VERSION 1 or 2 says) in CELL, then on the +Drive -> 1 filed or there already, K its
 * link; 0 refused (not a valid record) or no room (64 full cells in a row); -1 a read or a write failed (try again later, the
 * same call). Write the link that names it before or after: a link without its cell is a record not found, never a wrong one.
 * Not while a firmware's erase runs, and only for a +Drive of MT_CELL0 + MT_CELLS sectors or more */
int mt_cell_write(const struct mt_io *io, mt_u32 kind, const mt_u8 *rec, mt_u32 len, mt_u32 version, mt_u8 *cell, mt_u8 *buf,
                  struct mt_link *k);
#endif
