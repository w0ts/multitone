/* A2's slot check on stock 1.12 (csrc/mtdata/slotchk112.c, the same file Wishes builds) in stage 1's kernel chunk:
 * its identity is s1member.c's mt_me (none on a STOP boot: every load goes on as stock's, nothing read).
 */
#define mt_crc32 mtd_crc32                       /* (kernel.c has its own mt_crc32) */
#include "../mtdata/slotchk112.c"
