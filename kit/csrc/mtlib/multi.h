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
    mt_u32 at;                                  /* the next place mt_ms_step looks at */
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

/* the places looked at, N at a time from the first (a firmware's MIDI task must not wait for all 384) -> the state: _UNREAD
 * until the last. SEC: 512 bytes. mt_ms_scan: all at once, from the start; once a boot, and after another writer */
int mt_ms_step(struct mt_ms *m, const struct mt_lib_io *io, void *sec, mt_u32 n);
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

void mt_ms_parse(const mt_u8 *raw, struct mt_ms_zone *z);                   /* a zone's 48 bytes */

int mt_sx_get(const struct mt_lib_io *io, mt_u32 hash, mt_u32 size, struct mt_sx *x, void *sec);      /* 0, _BAD: none, _DRIVE */
int mt_sx_put(const struct mt_lib_io *io, mt_u32 hash, mt_u32 size, const struct mt_sx *x, void *sec); /* X 0: taken out */

/* A host's commands 105 MULTI and 106 SAMPLE DATA (multirx.c; spec/multi-samples.md 7). RAM of the firmware's own, zero at start */
struct mt_ms_rx {
    mt_u8 buf[MT_MS_BYTES], sec[512];           /* on a page: the +Drive's DMA */
    struct mt_ms m;
    int put;                                    /* 1: BUF is a multi-sample being sent */
};
/* RQ (N bytes: u16 seq, u8 cmd, args), the answer from RP + R, at most ROOM bytes of RP -> its new length; *ST 0 done, 1 refused,
 * 2 no such command, 3 the +Drive refused, 4 not ready yet: ask again, 5 no room. MAY_WRITE 0: what writes answers 4 */
mt_u32 mt_ms_answer(struct mt_ms_rx *x, const struct mt_lib_io *io, int may_write, const mt_u8 *rq, mt_u32 n, mt_u8 *rp, mt_u32 r,
                    mt_u32 room, mt_u8 *st);
#endif
