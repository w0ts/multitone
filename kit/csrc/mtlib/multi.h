/* Multi-samples (MTMS) and a sample's musical data (MTSX) on the +Drive: spec/multi-samples.md. A PROPOSAL: no unit has them yet.
 *
 * No stock address, no data of its own: the +Drive comes through struct mt_lib_io (library.h). One task. */
#ifndef MTLIB_MULTI_H
#define MTLIB_MULTI_H
#include "library.h"

#define MT_MS_AT      0x4DA141u
#define MT_MS_PLACES  384u
#define MT_MS_ZONES   640u
#define MT_MS_HEAD    128u
#define MT_MS_ZONE    48u
#define MT_MS_BYTES   0x8000u                   /* the most one takes: a buffer for mt_ms_load / _store, on a page */
#define MT_SX_AT      0x4DB942u
#define MT_SX_SECTORS 1024u

struct mt_ms {                                  /* what lies in the places */
    const struct mt_lib_io *io;
    int state;                                  /* MT_LIB_UNREAD, _READY, _FAILED */
    mt_u32 id[MT_MS_PLACES], gen[MT_MS_PLACES]; /* of the place one starts in; id 0: none starts here */
    mt_u8 n[MT_MS_PLACES];                      /* its places */
};

struct mt_ms_zone {
    mt_u32 hash, size;
    mt_u8 key_lo, key_hi, vel_lo, vel_hi;
    mt_u32 loops, root;
    mt_u32 tune, follow, level;                 /* float32 bits */
    mt_u32 start, end, loop;
    mt_u8 turn, turns, rnd_lo, rnd_hi;
};

struct mt_sx {
    mt_u32 beats, root, loops, loop, end;       /* root 0xFF: not known */
};

/* SEC: 512 bytes. Once a boot, and after another writer -> the state */
int mt_ms_scan(struct mt_ms *m, const struct mt_lib_io *io, void *sec);
/* BUF (MT_MS_BYTES) filled -> 0, MT_LIB_BAD (no such one, or it does not check) or MT_LIB_DRIVE */
int mt_ms_load(struct mt_ms *m, mt_u32 id, void *buf);
/* a new one's head in BUF, its zones then put 0, 1, ... with mt_ms_put */
void mt_ms_new(void *buf, mt_u32 id, const char *name, mt_u32 folder);
int mt_ms_put(void *buf, const struct mt_ms_zone *z);                       /* one more zone -> 0 or MT_LIB_BAD */
mt_u32 mt_ms_zones(const void *buf);
void mt_ms_get(const void *buf, mt_u32 i, struct mt_ms_zone *z);
/* BUF written as its id's new version -> 0, MT_LIB_BAD, _ROOM, _DRIVE. BUF's head is brought up to date */
int mt_ms_store(struct mt_ms *m, void *buf, void *sec);
int mt_ms_drop(struct mt_ms *m, mt_u32 id, void *sec);

int mt_sx_get(const struct mt_lib_io *io, mt_u32 hash, mt_u32 size, struct mt_sx *x, void *sec);      /* 0, _BAD: none, _DRIVE */
int mt_sx_put(const struct mt_lib_io *io, mt_u32 hash, mt_u32 size, const struct mt_sx *x, void *sec); /* X 0: taken out */
#endif
