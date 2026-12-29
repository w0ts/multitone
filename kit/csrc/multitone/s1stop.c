/* STOP held at power-on with an erase scheduled (s1erase.c mt1_erase_stop), in the debug chunk (head version 5, 1.3.0): the
 * kernel has no room for it. A request that has not begun is called off: cleared, then its result (MTEZ) written, outcome 8
 * STOPPED. One that has begun (a checkpoint with its serial and its id) has already erased something and is left to go on at
 * the next power-on without STOP; so is one where that cannot be read. Called once, at the decision point, before stock
 * starts; docs/design/multitone/erase-split2.md 9, Q-B. */
#include "../mtdata/mtdata.h"

#define MT_READ  ((int (*)(mt_u32, mt_u32, void *))0x4012C87Au)
#define MT_WRITE ((int (*)(mt_u32, mt_u32, const void *))0x4012CA60u)
#define REQ      0x4D80F0u                           /* MTER; the checkpoints MTEC A and B; the result MTEZ */
#define RES      (REQ + 3u)
#define STOPPED  8u

static mt_u32 be(const mt_u8 *p) { return (mt_u32)p[0] << 24 | (mt_u32)p[1] << 16 | (mt_u32)p[2] << 8 | p[3]; }

static void put(mt_u8 *p, mt_u32 v)
{
    p[0] = (mt_u8)(v >> 24);
    p[1] = (mt_u8)(v >> 16);
    p[2] = (mt_u8)(v >> 8);
    p[3] = (mt_u8)v;
}

/* the record at SECTOR (guestrx.c er_rec): 1 valid, 0 not, -1 not read */
static int rec(mt_u32 sector, mt_u32 magic, mt_u32 size, mt_u8 *b)
{
    if (MT_READ(sector, 512u, b))
        return -1;
    return be(b) == magic && be(b + 4) == (0x10000u | size) && be(b + size - 4u) == mt_crc32(b, size - 4u);
}

const char *s1_stop(mt_u8 *b);
const char *s1_stop(mt_u8 *b)                        /* B: 512 bytes stock's driver may fill by DMA */
{
    static const char left[] = "ERASE NOT FINISHED", off[] = "ERASE CANCELLED";
    mt_u32 op, target, id, serial;
    if (rec(REQ, 0x4D544552u, 32u, b) != 1)
        return 0;
    op = be(b + 8);
    target = be(b + 12);
    id = be(b + 16);
    serial = be(b + 24);
    for (mt_u32 k = 1; k < 3u; k++) {
        int r = rec(REQ + k, 0x4D544543u, 40u, b);
        if (r < 0 || (r && be(b + 8) == serial && be(b + 12) == id))
            return left;
    }
    for (mt_u32 k = 0; k < 512u; k++)
        b[k] = 0;
    if (MT_WRITE(REQ, 512u, b))
        return left;
    put(b, 0x4D54455Au);
    put(b + 4, 0x10000u | 68u);
    b[8] = STOPPED;
    b[10] = (mt_u8)op;
    put(b + 12, target);
    put(b + 16, id);
    put(b + 20, serial);
    put(b + 64, mt_crc32(b, 64u));
    (void)MT_WRITE(RES, 512u, b);                    /* (refused: called off all the same) */
    return off;
}
