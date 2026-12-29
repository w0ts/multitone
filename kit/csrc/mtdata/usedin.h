/* Which projects use each sample of the +Drive library, for every sample at once (USED IN for one sample: ids.c).
 *
 * From the project slots' sidecars (MTSP, sidecar.h) by the samples' identities and sizes (ids.c). Nothing is written to
 * the +Drive: it is worked out again after a power-on, in the background, a slot a step.
 * A project's column is worked out when: a sweep comes by (the first one; again when library identities were added); its
 * sidecar was written (a SAVE); its slot's first sector is not the one seen last (copied, erased, written by a host: one
 * slot is looked at every half second).
 * NOT KNOWN, never "not used": a sample whose identity is not the one the last whole sweep looked for, and a project
 * without a current, complete sidecar.
 *
 * A firmware that runs the identity engine (mt_ids_poll) adds: a block of MT_USEDIN_BYTES of its own RAM, mt_usedin_init once a
 * boot, mt_usedin_poll after each mt_ids_poll, and mt_usedin_rx where its link answers the question. */
#ifndef MTDATA_USEDIN_H
#define MTDATA_USEDIN_H
#include "services.h"

struct mt_usedin {
    mt_u32 known[4], tie[128], at, left, writes, puts, last, next, row[128];
};
/* the block: a bit a sample for each of 128 projects (2 KB each); the identities the last whole sweep looked for; those the
 * running one looks for; the state */
#define MT_USEDIN_STATE 0x60000u
#define MT_USEDIN_BYTES (MT_USEDIN_STATE + sizeof(struct mt_usedin))

void mt_usedin_init(void *blk);
void mt_usedin_poll(const struct mt_ids_host *h, struct mt_ids *st, void *blk);          /* every UI pass */
/* a host's question: RQ (N bytes) + 3 u8 op,
 *   0 READ, u16 from  -> u8 0, u16 next (0xFFFF: no more), 16 bytes: the projects known (bit S & 7 of byte S >> 3), then u16 k
 *     and 16 bytes, the projects that use sample k; or u16 k | 0x8000: not known (yet). A sample not there: used by none
 *   1 IDENTITY, u16 k, u32 sum, u32 hash -> the identity of a sample the host sent as raw blocks (nothing hashed those here),
 *     refused (1) when the library's sample k has another sum
 * all little-endian. The answer goes to RP from R, never past MAX. IDS 0: the engine is not up. -> the reply's length, *ST
 * its status (left alone: done; 1 refused; 4 not ready) */
mt_u32 mt_usedin_rx(const struct mt_ids_host *h, struct mt_ids *ids, void *blk, const mt_u8 *rq, mt_u32 n, mt_u8 *rp, mt_u32 r,
                  mt_u32 max, mt_u8 *st);
#endif
