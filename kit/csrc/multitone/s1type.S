| The type guard's two detours (s1type.c; the initialiser's and the copies' are the last two here), each entered by a `jmp` that s1t_boot writes over stock's 6 bytes on a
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

| Stock's copies of whole sounds and kits (s1type.c COPIES: the address in the call, or in the lea before it, is this one's on a
| member boot): the machine goes along (s1stash.c), then stock's memcpy, entered as stock enters it: the same stack, the same
| registers, its own return value. While no sound of ours was loaded since the power-on: two instructions more.
        .globl  s1t_copy_stub
s1t_copy_stub:
        tst.l   s1t_mapped
        beq.s   1f
        lea     -16(%sp), %sp
        movem.l %d0-%d1/%a0-%a1, (%sp)
        move.l  28(%sp), -(%sp)         | n
        move.l  28(%sp), -(%sp)         | src
        move.l  28(%sp), -(%sp)         | dst
        jsr     s1t_copy
        lea     12(%sp), %sp
        movem.l (%sp), %d0-%d1/%a0-%a1
        lea     16(%sp), %sp
1:      jmp     0x40134770

| Stock's sound initialiser 0x400E7EB0(live, ...): a clear, a new project's first kit. What the place said goes, whatever values stock
| writes there; then stock's first two instructions and on behind them. (%d0, %d1, %a0, %a1 kept, as above.)
        .globl  s1t_clear_stub
s1t_clear_stub:
        tst.l   s1t_mapped
        beq.s   1f
        lea     -16(%sp), %sp
        movem.l %d0-%d1/%a0-%a1, (%sp)
        move.l  20(%sp), -(%sp)         | live
        jsr     s1t_clear
        addq.l  #4, %sp
        movem.l (%sp), %d0-%d1/%a0-%a1
        lea     16(%sp), %sp
1:      lea     -40(%sp), %sp
        movem.l %d2-%d3/%a2-%a6, (%sp)
        jmp     0x400E7EB8
