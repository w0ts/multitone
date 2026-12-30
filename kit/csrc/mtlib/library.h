/* The shared sample library on the +Drive (DN2L), for a firmware that joins it: read, filled, tidied, and the commands a host
 * manages it with. Written from spec/sample-library.md, which says what every number here means.
 *
 * No stock address and no data of its own: the +Drive comes through struct mt_lib_io, the RAM from the firmware.
 * Everything runs in the caller's task; one task at a time. Nothing is written outside the library's own sectors, at or
 * above its ceiling, or in a range kept out (mt_lib.keep): the sample library of a firmware that has not joined, which
 * mt_lib_read looks for itself (foreign.h), and what the firmware adds. Links with foreign.c and mtdata/stamp.c, record.c. */
#ifndef MTLIB_LIBRARY_H
#define MTLIB_LIBRARY_H

#include "foreign.h"
#include "multi.h"

#define MT_LIB_CAP      16384u
#define MT_LIB_FOLDERS  224u
#define MT_LIB_DEPTH    6u
#define MT_LIB_NAME     36u                     /* a sample's name with its 0 */
#define MT_LIB_FNAME    32u                     /* a folder's record */
#define MT_LIB_TOP      0xFFu                   /* "no parent" */
#define MT_LIB_DATA     0x700105u
#define MT_LIB_KEEPS    4u                      /* a firmware's own (mt_lib_keep) */
#define MT_LIB_CHUNK    0x10000u

struct mt_lib_io {                              /* whole sectors; 0: done */
    int (*read)(mt_u32 sector, mt_u32 bytes, void *buf);
    int (*write)(mt_u32 sector, mt_u32 bytes, const void *buf);
    mt_u32 (*sectors)(void);                    /* the device's size; 0: not up */
};

/* the firmware's RAM for it: MT_LIB_BYTES, on a page (stock's driver fills it by DMA) */
#define MT_LIB_BYTES    0x133000u

enum { MT_LIB_UNREAD = 0, MT_LIB_NONE = 1, MT_LIB_READY = 2, MT_LIB_FAILED = -1 };
/* what a call answers: 0 done, else */
enum { MT_LIB_BAD = 1, MT_LIB_ROOM = 2, MT_LIB_DRIVE = 3, MT_LIB_BUSY = 4 };

struct mt_lib {
    const struct mt_lib_io *io;
    mt_u8 *ram;
    int state;
    mt_u32 rev;                                 /* changes with the index or the folders */
    mt_u32 formats;                             /* bit F: this firmware takes samples of format F (7: all three) */
    mt_u32 keep[MT_LIB_KEEPS][2], keeps;        /* sectors [lo, hi) never written: what the firmware adds */
    struct mt_foreign_keep theirs;              /* ... and what mt_lib_read found: another firmware's library */
    mt_u32 foreign;                             /* whose that is: MT_FOREIGN_* bits, 0 none */
    mt_u32 parts;                               /* bit 0 the entries past 2,047, 1 folders 64.., 2 folders 128.. */
    mt_u32 torn;                                /* the same bits, 3 the superblock: a damaged header, written again before anything new */
    mt_u32 samples;
    mt_u32 tables;                              /* 1 + the entry that is not a sample but Digiwerk's own tables (foreign.h); 0 none */
    mt_u32 taken[MT_LIB_CAP / 32u];
    mt_u8 parent[MT_LIB_FOLDERS], depth[MT_LIB_FOLDERS];
    /* a sample being written */
    int open;                                   /* 0 no, 1 as bytes, 2 as raw blocks */
    mt_u32 w_k, w_start, w_bytes, w_at, w_sum;
    mt_u8 w_entry[64];
};

struct mt_lib_sample {
    mt_u32 sector, frames, rate, format, folder, sum, sectors;   /* rate: a float32's bits. Of format MT_LIB_MULTI, FRAMES are
                                                    bytes. SUM 0: not known yet; it equals nothing, not even another 0 */
    const mt_u8 *name;
};

/* once a boot. IO, RAM (MT_LIB_BYTES) and FORMATS; a firmware's own keep-out ranges are added after it, before the first
 * write (a firmware that shares its sectors with the library; another firmware's library needs none: foreign.h) */
void mt_lib_init(struct mt_lib *l, const struct mt_lib_io *io, void *ram, mt_u32 formats);
int mt_lib_keep(struct mt_lib *l, mt_u32 lo, mt_u32 hi);
int mt_lib_read(struct mt_lib *l);              /* the index and the folders (once the device is up) -> the state */

mt_u32 mt_lib_ceil(const struct mt_lib *l);     /* the first sector never written */
/* the sectors a new sample may take, what is kept out not counted, and in *MOST (0: not asked) the longest run of them: the
 * largest sample that fits. 0 when the library was not read. It sorts the index: ask once a change, not every pass */
mt_u32 mt_lib_free(struct mt_lib *l, mt_u32 *most);
/* that many sectors in whole seconds at 48 kHz of FORMAT (0 float mono, 1 int16 mono, 2 int16 stereo) */
static inline mt_u32 mt_lib_seconds(mt_u32 sectors, mt_u32 format) { return (format == 1u ? 2u * sectors : sectors) / 375u; }
int mt_lib_sample(const struct mt_lib *l, mt_u32 k, struct mt_lib_sample *s);    /* -> 1: entry K is listed */
/* before entry K is played or loaded: 1 when it is no single sample (a format not known here, or a multi-sample in one piece:
 * multi.h reads that), or cannot be read. It is listed; mt_lib_move and mt_lib_rename refuse it, mt_lib_delete does not: of a
 * format that is neither 0..2 nor MT_LIB_MULTI, the user is told first that nobody here knows what it is. An entry of
 * MT_LIB_PRIVATE is not even listed */
int mt_lib_other(struct mt_lib *l, mt_u32 k);
const mt_u8 *mt_lib_folder(const struct mt_lib *l, mt_u32 f);                    /* its name, or 0 */
const mt_u8 *mt_lib_sector(struct mt_lib *l, mt_u32 sector);   /* any sector, read as it lies -> 512 bytes until the next call, or 0 */
int mt_lib_frames(struct mt_lib *l, mt_u32 k, mt_u32 off, mt_u32 bytes, void *buf);   /* whole sectors of sample K */

/* a new sample: BEGIN finds its entry and its room, PUT takes its bytes in order, END writes the entry, last. SUM: the host's
 * Adler-32 of the frames, compared (0: not given); after raw blocks it is taken as it is */
int mt_lib_begin(struct mt_lib *l, mt_u32 frames, mt_u32 format, mt_u32 folder, mt_u32 rate, const mt_u8 *name, mt_u32 len);
int mt_lib_put(struct mt_lib *l, const mt_u8 *p, mt_u32 n);
int mt_lib_end(struct mt_lib *l, mt_u32 sum, mt_u32 *k);
void mt_lib_drop(struct mt_lib *l);             /* the sample being written is given up: nothing of it stays */
/* for mtusb/usbxfer.h: MT_XF_OPEN, MT_XF_PUT */
int mt_lib_raw_open(struct mt_lib *l, mt_u32 *bytes);
int mt_lib_raw_put(struct mt_lib *l, mt_u32 at, mt_u32 n, const mt_u8 *buf);

int mt_lib_delete(struct mt_lib *l, mt_u32 k);
int mt_lib_move(struct mt_lib *l, mt_u32 k, mt_u32 folder);
int mt_lib_rename(struct mt_lib *l, mt_u32 k, const mt_u8 *name, mt_u32 len);
/* PARENT: a folder or MT_LIB_TOP. -> the folder (the one of that name there, or a new one), or MT_LIB_TOP: no */
mt_u32 mt_lib_folder_in(struct mt_lib *l, mt_u32 parent, const mt_u8 *name, mt_u32 len, int *made);
int mt_lib_folder_set(struct mt_lib *l, mt_u32 f, mt_u32 parent, const mt_u8 *name, mt_u32 len);    /* renamed or moved */
int mt_lib_folder_drop(struct mt_lib *l, mt_u32 f);     /* an empty one, not 0 or 1 */

/* a host's command: RQ (N bytes: u16 seq, u8 cmd, args), the answer from RP + R, at most ROOM bytes of RP -> its new length;
 * *ST 0 ok, 1 refused, 2 no room or no such command, 3 the +Drive refused, 4 busy (spec/sample-library.md 8) */
mt_u32 mt_lib_rx(struct mt_lib *l, const mt_u8 *rq, mt_u32 n, mt_u8 *rp, mt_u32 r, mt_u32 room, mt_u8 *st);
#endif
