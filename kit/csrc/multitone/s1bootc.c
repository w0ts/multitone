/* A1's boot check and +Drive stamps (csrc/mtdata/boot.c, the plain part) in stage 1's kernel chunk. */
#define mt_crc32 mtd_crc32                       /* (kernel.c has its own mt_crc32) */
#include "../mtdata/boot.c"
