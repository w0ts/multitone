| 2026-12-02 (the User: "the progress bar in wishes stops at about 70%, and then we go to the UI after a pause"):
| Multitone's bar through stock's boot after the DSP upload (csrc/multitone/guestbar.c, progress.h). Stock 1.12's boot
| routine then depacks its default project (0x400cf160 jsr 0x40136820, 45 M instructions in the emulator) and loads it
| (0x400cf16e jsr 0x400bb3c0); the load runs it through five format steps (0x400e2830), each opened by a jsr abs.l to a
| small helper (the first at 0x400e28a6, then 0x400e295a, 0x400e29fa, 0x400e2a9a, 0x400e2b3a), before its items. Five
| of those calls are made to these stubs instead (dnfw.waverider.coldfire BAR_SITES): each calls mt_prog_at(K) with
| d0, d1, a0, a1 kept (the scratch registers a C call may change), then jumps on into stock's routine with the stack
| as the caller left it (its return address, then its arguments). mt_prog_at returns at its first test on every call
| but a guest's boot before its first UI pass (a project loaded later, or any other boot, costs 8 instructions more).

        .macro  BARSTEP k, target
        .globl  mt_bar_s\k
mt_bar_s\k:
        lea     -16(%sp), %sp
        movem.l %d0-%d1/%a0-%a1, (%sp)
        move.l  #\k, -(%sp)
        jsr     mt_prog_at
        addq.l  #4, %sp
        movem.l (%sp), %d0-%d1/%a0-%a1
        lea     16(%sp), %sp
        jmp     \target
        .endm

        .text
        BARSTEP 1, 0x400BB3C0           | the boot routine's project load: the default project is depacked
        BARSTEP 2, 0x401B04CC           | its format step 2 begins
        BARSTEP 3, 0x401B0520           | ... 3
        BARSTEP 4, 0x401B0574           | ... 4
        BARSTEP 5, 0x401B05C8           | ... 5

| 2027-01-01 (the boot wave, guestwave.c). Two more of stock's calls made to stubs (dnfw.waverider.coldfire WAVE_SITES):
| the boot routine's start of the start-up animation (0x400cf126, the skip flag on the stack: always 1 in Wishes), run
| as it is, then our task's start; and the UI task's wait for the animation's end (0x4002ed50), our task ended first.
| Both are C calls in stock too: the scratch registers are free, the stack is as the caller left it.
        .globl  mt_wave_intro
mt_wave_intro:
        move.l  4(%sp), -(%sp)
        jsr     0x400D3920
        addq.l  #4, %sp
        jmp     mt_wave_start

        .globl  mt_wave_wait
mt_wave_wait:
        jsr     mt_wave_end
        jmp     0x400D39DA
