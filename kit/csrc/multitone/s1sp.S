| The empty sidecar's detour (s1sp.c): stock's slot write's one exit, 0x40040282, jumps here instead of the kernel's
| mt112_slot_tail on a member boot (s1sp_boot). The same frame as mt112_slot_tail (csrc/mtdata/boot112.S): stock's
| `lea 52(%sp),%sp` replayed, then s1sp_written(slot, result) (which runs the kernel's mt112_slot_written first),
| stock's result in d0, `rts` to the slot write's caller. d1, a0, a1 are scratch for its callers (a C function's return).
        .text
        .globl  s1sp_tail
s1sp_tail:
        lea     52(%sp), %sp
        move.l  %d0, -(%sp)
        move.l  %d0, -(%sp)
        move.l  16(%sp), -(%sp)         | the slot (8(%sp) at the rts: the return, the project, the slot)
        jsr     s1sp_written
        addq.l  #8, %sp
        move.l  (%sp)+, %d0
        rts
