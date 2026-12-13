| Multitone stage 1's hook at the decision point (stage1.c; the same edit as csrc/waverider/lzma7late.S's dn7_late,
| proven on the DN2 since v0.6x). Stock 1.12's boot routine called the DSP uploader 0x400cf4b0 at 0x400cf086 (nops
| now), then set up the eMMC driver; all its paths meet at 0x400cf0f2, `move.l %d0,0x4243989c` (the driver's result),
| which becomes `jsr mt1_hook`. The instruction is replayed, mt1_late decides (it returns only when stock goes on),
| then the uploader runs from here and returns to 0x400cf0f8. Stock reads none of d0, d1, a0 or a1 there before
| writing it (0x400cf0f8 moveq #64,%d0; d1 at 0x400cf13c); mt1_late and the uploader are C and keep the others.
        .text
        .globl  mt1_hook
mt1_hook:
        move.l  %d0, 0x4243989c
        jsr     mt1_late
        jsr     mt1_member_late         | (s1member.c: the working project's boot check; none on STOP)
        jmp     0x400cf4b0

| Stage 1 as a member (s1member.c): the project settings' LOAD and SAVE, the same two sites and replays as Wishes'
| own (csrc/wishes/items.S wish_ps_load_stub, wish_ps_save_stub; dnfw.waverider.coldfire WISH_PS_*), a jmp each:
|   0x400df58c  move.w 236(%a3),%d1 ; mvs.w %d1,%d0      a2 live, a3 stored (a branch target: the jmp replaces it)
|   0x400df89e  moveq #2,%d0 ; move.l %d0,(%a2) ; moveq #1,%d0   a2 stored, a3 live (after stock zeroed the tail)
| d0-d1/a0-a1 kept (the C clobbers them); mt1_ps_load / mt1_ps_save return at once on a STOP boot.
        .globl  mt1_ps_load_stub
mt1_ps_load_stub:
        lea     -16(%sp), %sp
        movem.l %d0-%d1/%a0-%a1, (%sp)
        move.l  %a3, -(%sp)
        move.l  %a2, -(%sp)
        jsr     mt1_ps_load
        addq.l  #8, %sp
        movem.l (%sp), %d0-%d1/%a0-%a1
        lea     16(%sp), %sp
        move.w  236(%a3), %d1
        mvs.w   %d1, %d0
        jmp     0x400df592

        .globl  mt1_ps_save_stub
mt1_ps_save_stub:
        lea     -16(%sp), %sp
        movem.l %d0-%d1/%a0-%a1, (%sp)
        move.l  %a3, -(%sp)
        move.l  %a2, -(%sp)
        jsr     mt1_ps_save
        addq.l  #8, %sp
        movem.l (%sp), %d0-%d1/%a0-%a1
        lea     16(%sp), %sp
        moveq   #2, %d0
        move.l  %d0, (%a2)
        moveq   #1, %d0
        jmp     0x400df8a4

| Stock's project switches, counted for A1's hold (boot112.c mt112_switched: a held working project is released the
| moment stock's own LOAD or NEW succeeds); Wishes' own sites and replays (csrc/sampler/hooks.S smp_pj_loaded_hook,
| smp_pj_new_hook; dnfw.waverider.coldfire PJ_LOADED_SITE, PJ_NEW_SITE):
|   0x40042ED2  move.l %d5,-(%sp) ; move.l %d3,-(%sp) ; jsr 0x4003EB62     (a LOAD and its temp slot's write succeeded)
|   0x40042AF0  move.l 12(%fp),(%sp) ; move.l %a2,-(%sp) ; jsr 0x4003EB62  (NEW sets its slot)
| d0 is dead after both (stock overwrites it before reading it); the pushes stay for stock's own pops.
        .globl  mt1_pj_loaded_stub
mt1_pj_loaded_stub:
        move.l  %d5, -(%sp)
        move.l  %d3, -(%sp)
        jsr     0x4003EB62
        addq.l  #1, mt1_switches
        jmp     0x40042EDA

        .globl  mt1_pj_new_stub
mt1_pj_new_stub:
        move.l  12(%fp), (%sp)
        move.l  %a2, -(%sp)
        jsr     0x4003EB62
        addq.l  #1, mt1_switches
        jmp     0x40042AFA
