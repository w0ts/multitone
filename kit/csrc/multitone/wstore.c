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
 * A refused write: NEXT is as it was, the old bank whole, and power-off writes the project as always.
 *
 * Stock's job queue (2026-12-31). Stock runs its SAVEs as jobs in a task of its own (0x42c6a1d0, below the UI task), each many
 * +Drive writes; the drive's lock only covers one of them, so a reset could fall between two and leave half a project. Read in
 * stock 1.12: the queue's object is [0x44648930], its mutex +4; 0x400f25f8 puts a job in at the end (+60) and the worker's loop
 * 0x400f2498 takes one from the front (+44) only after the job has returned, each with the mutex held. So front == end, looked at
 * with the mutex, says no job waits and none runs; and while the mutex stays ours none is put in or begun. It is taken here
 * before the store and, when the store is done, kept to the reset. Tried, never waited for: this is the UI task, a job may need it.
 * A job at work: MT_RX_LATER, the request is kept and a later pass looks again; JOB_WAIT of that: refused. */
#include "../mtdata/boot.h"
#include "wstore.h"

#ifndef MT_WS_HOST
#define MT_READ  ((int (*)(mt_u32, mt_u32, void *))0x4012C87Au)
#define MT_WRITE ((int (*)(mt_u32, mt_u32, const void *))0x4012CA60u)
#define IMAGE    ((const mt_u8 *)0x405CE85Cu)
#define BYTES    12890388u
#define NEXT     (*(volatile mt_u32 *)0x40296048u)      /* the bank the next store fills: 0 A, 1 B, else none */
#define CURRENT  (*(volatile mt_u32 *)0x4029604Cu)      /* the one that was read at power-on */
#define JOBS     (*(mt_u8 *volatile *)0x44648930u)      /* stock's job queue, 0 until stock has made it */
#define JOB_TRY  ((int (*)(void *))0x4000169Eu)         /* the mutex's take without a wait -> 1 ours */
#define JOB_FREE ((void (*)(void *))0x4000172Au)
#define JOB_AT(q, o) (*(volatile mt_u32 *)((q) + (o)))
#define CLOCK    (*(volatile const mt_u32 *)0xFC07000Cu) /* DMA timer 0, 132 MHz, free running (wraps after 32 s) */
#endif
#define JOB_MUTEX 4u
#define JOB_FRONT 44u
#define JOB_END   60u
#define JOB_S     132000000u
#define JOB_WAIT  (5u * JOB_S)                           /* (+ 0.2 s and the store: the host tools call a DN2 still up after 10 s refused) */
#define BANK(k)  (0x40000u + 0x8000u * (k))
#define CHUNK    0x8000u                                 /* stock's own */

static mt_u32 job_since __attribute__((section(".data"))) = 0, job_seen __attribute__((section(".data"))) = 0;

/* -> 1 the queue Q is empty and its mutex ours; 0 a job waits or runs, or another task has the mutex */
static int jobs_hold(mt_u8 *q)
{
    if (!JOB_TRY(q + JOB_MUTEX))
        return 0;
    if (JOB_AT(q, JOB_FRONT) == JOB_AT(q, JOB_END))
        return 1;
    JOB_FREE(q + JOB_MUTEX);
    return 0;
}

/* a pass that found a job -> MT_RX_LATER, or -1 after JOB_WAIT of such passes (a second without one: a new wait) */
static int jobs_wait(void)
{
    mt_u32 now = CLOCK;

    if (now - job_seen > JOB_S)
        job_since = now;
    job_seen = now;
    if (now - job_since < JOB_WAIT)
        return MT_RX_LATER;
    job_seen = now - 2u * JOB_S;                         /* (a RESTART asked again waits anew) */
    return -1;
}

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

/* -> 0 written, or nothing to write (no project up yet, or one of another firmware held back: mtdata/boot112.c); else refused */
static int store(mt_u8 *b)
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

/* B: 512 bytes stock's driver may fill by DMA. -> 0 the project is written and stock's job queue is held: the caller resets, it
 * never goes on; MT_RX_LATER a job of stock's is at work, nothing done; else refused, and RESTART must not reset */
int mt_ws_store(mt_u8 *b)
{
    mt_u8 *q = JOBS;
    int st;

    if (q && !jobs_hold(q))
        return jobs_wait();
    st = store(b);
    if (st && q)
        JOB_FREE(q + JOB_MUTEX);
    return st;
}
