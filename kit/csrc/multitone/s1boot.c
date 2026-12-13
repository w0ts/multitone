/* The stock 1.12 glue of the boot check, the hold, LOAD / NEW and the stamps (csrc/mtdata/boot112.c, the same file
 * Wishes builds) in stage 1's kernel chunk: its DMA sector is stage 1's own, outside the chunk (MT1_SEC_BOOT112;
 * s1member.c mt1_dma without it); mt112_self and
 * mt112_uses are s1member.c's (both refuse on a STOP boot, so nothing there writes).
 */
#define mt_crc32 mtd_crc32                       /* (kernel.c has its own mt_crc32) */
#ifdef MT1_SEC_BOOT112                              /* stock's block read fills it by DMA: outside the chunk (gen_multitone_code.py S1_SECS, 2026-12-12) */
#define MT112_DMA MT1_SEC_BOOT112
#else
extern unsigned char mt1_dma[];
#define MT112_DMA mt1_dma
#endif
#include "../mtdata/boot112.c"
