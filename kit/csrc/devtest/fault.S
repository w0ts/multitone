| The fault record's hook (csrc/devtest/fault.c, docs/design/system/debug-monitor.md "FAULT"): stock's exception reporter
| (OS 1.12: 0x4011ed4a, formats "EXCEPTION ... V%02x M%x P%08x", prints 12 stack words and halts; 0x4011ea6a is OS 1.11's) is
| entered by a jmp here instead of its first three instructions. On entry SP points at its return address, the frame pointer it
| was handed is at 4(SP), and d2-d7/a2-a6 are the faulting code's own (the default handler 0x40001252 saved only d0, d1, a0, a1,
| below that frame). This saves them with the frame into a RAM record (dt_fault_record), then runs the three stock
| instructions it replaced and goes on at 0x4011ed56. Nothing is written but our RAM block; the reporter itself is as stock.
| The reporter uses SP only on entry (it reloads everything else), so every register may change here but SP.

        .text
        .globl  dt_fault_hook
dt_fault_hook:
        lea     -44(%sp), %sp
        movem.l %d2-%d7/%a2-%a6, (%sp)          | the 11 live registers
        move.l  %sp, -(%sp)                     | arg 2: where they are
        move.l  52(%sp), -(%sp)                 | arg 1: the frame the reporter was handed (4(SP) at entry)
        jsr     dt_fault_record
        addq.l  #8, %sp
        movem.l (%sp), %d2-%d7/%a2-%a6
        lea     44(%sp), %sp
        lea     -56(%sp), %sp                   | stock's first three instructions, replayed
        movem.l %d2-%d3/%a2-%a5, (%sp)
        movea.l 60(%sp), %a2
        jmp     0x4011ED56                      | and on, as stock (clr.l %d3 ...)
