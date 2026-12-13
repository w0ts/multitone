/* A2's slot check (csrc/mtdata/slotchk.c, the plain part) in stage 1's kernel chunk. */
#define mt_crc32 mtd_crc32                       /* (kernel.c has its own mt_crc32) */
#include "../mtdata/slotchk.c"
