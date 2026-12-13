/* The fault record (docs/design/system/debug-monitor.md "FAULT"): what stock's exception reporter was handed, kept in RAM for
 * DUMP FAULT. RAM only: no +Drive write, nothing but this block (PROF_RAM + FAULT_AT, inside the profiler's registered
 * extent, below the monitor's state). Called by fault.S from the reporter's entry, in the fault's context: it uses no
 * library, no lock, no allocation, and checks every pointer it follows (a fault inside it would be a fault in a fault
 * handler). The record is overwritten by the next fault (count says how many); it survives a soft reset, a power cycle may
 * clear it (that RAM is not initialised at boot). */
#include "monitor.h"

#define REC ((volatile u32 *)(PROF_RAM + FAULT_AT))
#define STACK_WORDS 64u

/* the record, in words: 0 magic, 1 count, 2 audio frames, 3 running TCB, 4 frame address, 5 SP at the hook's entry,
 * 6 frame long 0 (format, status, vector, SR), 7 PC, 8..11 d0 d1 a0 a1, 12..22 d2..d7 a2..a6, 23 flags (1 stack copied),
 * 24.. the stack words above the frame */
void dt_fault_record(u32 frame, const u32 *regs)
{
    volatile u32 *r = REC;
    u32 n = r[0] == FAULT_MAGIC ? r[1] : 0;
    r[0] = FAULT_MAGIC;
    r[1] = n + 1;
    r[2] = *(volatile u32 *)0x4058F8D4u;
    r[3] = *(volatile u32 *)0x4664BCDCu;
    r[4] = frame;
    r[5] = (u32)regs + 44u;
    r[23] = 0;
    for (u32 k = 0; k < 11; k++)
        r[12 + k] = regs[k];
    u32 ok = (frame & 3u) == 0 && frame >= 0x40000000u + 16u && frame <= 0x48000000u - 8u - 4u * STACK_WORDS;
    if (!ok) {
        for (u32 k = 6; k < 12; k++)
            r[k] = 0;
        return;
    }
    r[6] = *(volatile u32 *)frame;
    r[7] = *(volatile u32 *)(frame + 4);
    for (u32 k = 0; k < 4; k++)                  /* d0 d1 a0 a1, saved below the frame by the default handler */
        r[8 + k] = *(volatile u32 *)(frame - 16 + 4 * k);
    for (u32 k = 0; k < STACK_WORDS; k++)
        r[24 + k] = *(volatile u32 *)(frame + 8 + 4 * k);
    r[23] = 1;
}
