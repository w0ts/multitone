/* RESTART's store of stock 1.12's working project (guestrx.c mt_rx_poll, 7D 03 command 10; 2026-12-30). A reset never raises the
 * power-fail interrupt, which is what writes that project, so it is written here first: the image stock keeps in RAM into the bank
 * the power-fail interrupt would fill (mtdata/boot.c says how stock chooses and reads the two banks).
 *
 * Stock has a call that does this for the OS upgrade (0x400dbde4 -> 0x400f1f8a). It looks at no write's answer and clears the old
 * bank's mark all the same: one refused write, and neither bank holds a whole project. Here every answer counts, and at every moment
 * one bank is whole, also when the power goes in the middle of a sector's write. Stock takes bank A when the first 256 bytes of A
 * check, whatever is behind them, so
 *   1  the target's own mark is cleared (its first byte, nothing else), if it has one: until 4 it is no bank;
 *   2  everything but its first sector;
 *   3  its first sector, still without the mark; torn, it has no mark either;
 *   4  the same sector with the mark: one byte differs, so a torn write is the one or the other. Both banks are whole now;
 *   5  the old bank's mark is cleared, as stock does.
 * The power-fail interrupt in the middle: it waits for the transfer that runs, starts the card anew and writes the whole image into
 * the bank named by NEXT, so NEXT stays until 4 is done and nothing is lost. For 5 it is -1 (the interrupt then writes nothing): the
 * new bank must not be written over once the old one has no mark. Only a power failure within that one write of a sector (about a
 * millisecond), with B as the target, can start the older of two whole projects.
 * A refused write: NEXT is as it was, the old bank whole, and power-off writes the project as always. */
#include "../mtdata/boot.h"

#ifndef MT_WS_HOST
#define MT_READ  ((int (*)(mt_u32, mt_u32, void *))0x4012C87Au)
#define MT_WRITE ((int (*)(mt_u32, mt_u32, const void *))0x4012CA60u)
#define IMAGE    ((const mt_u8 *)0x405CE85Cu)
#define BYTES    12890388u
#define NEXT     (*(volatile mt_u32 *)0x40296048u)      /* the bank the next store fills: 0 A, 1 B, else none */
#define CURRENT  (*(volatile mt_u32 *)0x4029604Cu)      /* the one that was read at power-on */
#endif
#define BANK(k)  (0x40000u + 0x8000u * (k))
#define CHUNK    0x8000u                                 /* stock's own */

int mt_ws_store(mt_u8 *b);

/* the mark of the bank at sector AT cleared -> 0 it has none now */
static int unmark(mt_u32 at, mt_u8 *b)
{
    if (MT_READ(at, 512u, b))
        return -1;
    if (!b[0])
        return 0;
    b[0] = 0;
    return MT_WRITE(at, 512u, b);
}

/* B: 512 bytes stock's driver may fill by DMA. -> 0 written, or nothing to write (no project up yet, or one of another firmware held
 * back: mtdata/boot112.c); else refused, and RESTART must not reset */
int mt_ws_store(mt_u8 *b)
{
    mt_u32 to = NEXT, old = CURRENT, at = BANK(to);
    if (to > 1u)
        return 0;
    if (unmark(at, b))
        return -1;
    for (mt_u32 k = 512u, n; k < BYTES; k += n) {
        n = CHUNK - k % CHUNK;
        if (n > BYTES - k)
            n = BYTES - k;
        if (MT_WRITE(at + k / 512u, n, IMAGE + k))
            return -1;
    }
    for (mt_u32 k = 0; k < 512u; k++)
        b[k] = IMAGE[k];
    b[0] = 0;
    if (MT_WRITE(at, 512u, b))
        return -1;
    b[0] = 0x43u;                                        /* 'COKi' */
    if (!mt_ws_header_ok(b) || MT_WRITE(at, 512u, b))
        return -1;
    if (old <= 1u && old != to) {
        NEXT = 0xFFFFFFFFu;
        if (unmark(BANK(old), b)) {
            NEXT = to;
            return -1;
        }
    }
    NEXT = 0xFFFFFFFFu;
    return 0;
}
