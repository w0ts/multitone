/* The stored sample analysis (format DN2Y, spec/sample-analysis.md): each sample's waveform and transients, kept on the +Drive
 * by the sample's identity (sample-identity.md), made once and used by every firmware that joins it.
 *
 * A firmware brings the +Drive and what it knows of its samples (struct mt_peaks_host), a block of MT_PEAKS_BYTES of its own
 * RAM on a page (stock's driver fills it by DMA) and a zeroed struct mt_peaks. It calls mt_peaks_poll from its UI loop,
 * mt_peaks_get before it analyses a sample and mt_peaks_put after. One task. Nothing outside the store is written. */
#ifndef MTDATA_PEAKS_H
#define MTDATA_PEAKS_H
#include "mtdata.h"

#define MT_PK_AT      0x5F0000u
#define MT_PK_BUCKETS 16384u
#define MT_PK_SECTORS 3u
#define MT_PK_END     (MT_PK_AT + 1u + MT_PK_BUCKETS * MT_PK_SECTORS)      /* the last sector + 1 */
#define MT_PK_OVW     100u                      /* the overview's columns */
#define MT_PK_HIRES   1024u                     /* the waveform's */
#define MT_PK_ONS     128u                      /* transients at most */
#define MT_PEAKS_BYTES 0x31600u

struct mt_peaks_host {
    int (*read)(mt_u32 sector, mt_u32 bytes, void *buf);            /* whole sectors; 0: done */
    int (*write)(mt_u32 sector, mt_u32 bytes, const void *buf);
    int (*up)(void);                            /* the +Drive is there and may be written (no erase runs) */
    int (*free_range)(void);                    /* nothing older of this firmware's lies in the store's sectors */
    int (*idle)(void);                          /* time for background work */
    /* the sweep, which erases the records of samples that are gone: every identity still in use, all lists as one,
     * I = 0..: 1 *HASH is one, -1 no sample or no identity there, 0 not known yet (the sweep starts again later),
     * 2 past the end. A firmware that cannot name EVERY sample on the unit leaves LIVE 0: it never sweeps */
    int (*live)(mt_u32 i, mt_u32 *hash);
    int (*live_rev)(mt_u32 *rev);               /* 1: REV changes when a sample is added or goes; 0: not known yet */
};

struct mt_peaks {
    int state;                                  /* 0 not started, 1 the directory is read, 2 ready, -1 absent this boot */
    mt_u32 hits, misses, puts, bad, swept, sweeps, fails;
    int fresh, tries, sw;
    mt_u32 at, sw_at, sw_rev, sw_done, sw_wait;
};

void mt_peaks_poll(const struct mt_peaks_host *h, struct mt_peaks *s, void *blk);
/* HASH and BYTES: the sample's identity and its frames' bytes; FMT: 1 mono, 2 stereo int16. -> its transients, 1..128, with
 * OVW (100), HIRES (1,024) and ONS (128, energy steps) filled; 0: no record, analyse it */
mt_u32 mt_peaks_get(const struct mt_peaks_host *h, struct mt_peaks *s, void *blk, mt_u32 hash, mt_u32 fmt, mt_u32 bytes,
                    mt_u8 *ovw, int *ovw_ok, mt_u8 *hires, mt_u16 *ons);
/* a sample just analysed; OVW 0: no whole overview */
void mt_peaks_put(const struct mt_peaks_host *h, struct mt_peaks *s, void *blk, mt_u32 hash, mt_u32 fmt, mt_u32 bytes,
                  const mt_u8 *ovw, const mt_u8 *hires, const mt_u16 *ons, mt_u32 n);
#endif
