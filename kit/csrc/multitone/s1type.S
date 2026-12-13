| The type guard's two detours (s1type.c), each entered by a `jmp` that s1t_boot writes over stock's 6 bytes on a
| member boot only (the stack as stock left it), each replaying what it replaced. d0, d1, a0, a1 kept (the C clobbers
| them; a0 is the loader's id table, read after the site).
|   0x400DD3E6  mvs.b 28(%a2),%d0 ; moveq #6,%d2     the sound loader past its value loop: a2 live, a3 stored
|   0x400DD8B2  move.b 222(%a3),244(%a2)             the sound saver's copy of the type: a2 stored, a3 live
        .text
        .globl  s1t_load_stub
s1t_load_stub:
        lea     -16(%sp), %sp
        movem.l %d0-%d1/%a0-%a1, (%sp)
        move.l  %a3, -(%sp)             | stored
        move.l  %a2, -(%sp)             | live
        jsr     s1t_load
        addq.l  #8, %sp
        movem.l (%sp), %d0-%d1/%a0-%a1
        lea     16(%sp), %sp
        mvs.b   28(%a2), %d0
        moveq   #6, %d2
        jmp     0x400DD3EC

        .globl  s1t_save_stub
s1t_save_stub:
        move.b  222(%a3), 244(%a2)
        lea     -16(%sp), %sp
        movem.l %d0-%d1/%a0-%a1, (%sp)
        move.l  %a3, -(%sp)             | live
        move.l  %a2, -(%sp)             | stored
        jsr     s1t_save
        addq.l  #8, %sp
        movem.l (%sp), %d0-%d1/%a0-%a1
        lea     16(%sp), %sp
        jmp     0x400DD8B8
