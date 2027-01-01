| Multitone stage 1's depacker (stage1.c; docs/design/multitone/multiboot.md, "Stage 1 speed"): Elektron's aPLib variant
| (digikit dt2/elz.py, which matches the device's own depacker byte for byte), bounded. ColdFire V4e (ISA_B).
|
|   u32 mt1_depack(const u8 *in, u32 in_len, u8 *out, u32 out_max, void (*pump)(void))
|   -> the output's length, or 0 when the stream breaks a bound or does not end exactly at in + in_len.
|
| It never reads past in + in_len, never writes past out + out_max, never copies from before out. Every bound of the
| first (C) version is kept, each at the same step, and each returns 0 at once:
|   a byte fetched (a control byte, a literal, an offset's low byte) with p >= end;
|   a literal with o >= oend;
|   a gamma over 0x02000000 after a 0 stop bit;
|   a match with off == 0, off > o - out (before the output) or len > oend - o (past its end);
|   the end marker (raw 767) with p != end.
| PUMP (0: none) is called every DEPACK_EVERY control bytes (wavepump.h: the boot wave goes on while this runs), where a new
| one has just been fetched: the codes are set again after it, and d0, d1 hold nothing there.
| In stage 1's services chunk since 2027-01-01 (scripts/gen_multitone_code.py SV_SRC).
| The format: control bits MSB first from bytes fetched on demand; 1 = a literal byte; 0 = a match: an interlaced
| Elias gamma g (a data bit, then a stop bit, 1 stops); g == 2 reuses the last offset, else raw = (g << 8) + a
| byte, raw == 767 ends the stream, off = raw - 767 (32-bit) becomes the last offset; two bits give a length 1..3,
| 00 = gamma + 2 follows; past offset 3328 the length gains 1; the copy is length + 1 bytes from o - off.
|
| Registers: a0 p, a1 end, a2 o, a3 out, a4 oend, a5 the copy's source; d2 the tag, d3 the last offset, d4 the
| gamma / length, d5 the offset, d6 the sentinel 0x00800000, d7 the control bytes to the next pump call, d0/d1 scratch.
| The tag holds the control bits not yet used, MSB first, then a 1 (the sentinel), then zeros. GETBIT shifts it left
| once (add.l: the bit leaves in C and X); a result of 0 means the bit that left was the sentinel, so the next byte
| is fetched (bound-checked) into bits 31..24 with the sentinel at bit 23 and shifted again. The bit is in C and X
| after GETBIT (branches leave the condition codes alone).

        .text
        .globl  mt1_depack

        .equ    DEPACK_EVERY, 32

        .macro  GETBIT
        add.l   %d2,%d2
        bne.s   .Lbit\@
        cmpa.l  %a1,%a0
        bcc.w   .Lfail                  | p >= end
        mvz.b   (%a0)+,%d2
        swap    %d2
        lsl.l   #8,%d2
        or.l    %d6,%d2
        subq.l  #1,%d7
        bne.s   .Lgo\@
        bsr.w   .Lpump
.Lgo\@:
        add.l   %d2,%d2
.Lbit\@:
        .endm

        .macro  GAMMA reg
        moveq   #1,\reg
.Lgam\@:
        GETBIT
        addx.l  \reg,\reg               | reg = reg * 2 + the data bit
        GETBIT
        bcs.s   .Lgdone\@               | stop bit 1
        cmpi.l  #0x02000000,\reg
        bls.s   .Lgam\@
        bra.w   .Lfail                  | over 0x02000000
.Lgdone\@:
        .endm

mt1_depack:
        lea     -40(%sp),%sp
        movem.l %d2-%d7/%a2-%a5,(%sp)
        movea.l 44(%sp),%a0             | p = in
        movea.l %a0,%a1
        adda.l  48(%sp),%a1             | end = in + in_len
        movea.l 52(%sp),%a2             | o = out
        movea.l %a2,%a3
        movea.l %a2,%a4
        adda.l  56(%sp),%a4             | oend = out + out_max
        move.l  #0x80000000,%d2         | the tag: the sentinel alone (the first GETBIT fetches)
        moveq   #1,%d3                  | last = 1
        move.l  #0x00800000,%d6
        moveq   #DEPACK_EVERY,%d7

.Lloop:
        GETBIT
        bcc.w   .Lmatch
        cmpa.l  %a1,%a0                 | a literal
        bcc.w   .Lfail                  | p >= end
        cmpa.l  %a4,%a2
        bcc.w   .Lfail                  | o >= oend
        move.b  (%a0)+,(%a2)+
        bra.s   .Lloop

.Lmatch:
        GAMMA   %d4
        moveq   #2,%d0
        cmp.l   %d0,%d4
        bne.s   .Lnewoff
        move.l  %d3,%d5                 | g == 2: off = last
        bra.s   .Llen
.Lnewoff:
        cmpa.l  %a1,%a0
        bcc.w   .Lfail                  | p >= end
        lsl.l   #8,%d4
        mvz.b   (%a0)+,%d0
        add.l   %d0,%d4                 | raw = (g << 8) + byte
        cmpi.l  #767,%d4
        beq.w   .Lend
        move.l  %d4,%d5
        subi.l  #767,%d5                | off = raw - 767
        move.l  %d5,%d3                 | last = off
.Llen:
        moveq   #0,%d4
        GETBIT
        addx.l  %d4,%d4                 | the high bit
        GETBIT
        addx.l  %d4,%d4                 | len = 2 * b1 + b2
        tst.l   %d4
        bne.s   .Lshort
        GAMMA   %d4
        addq.l  #2,%d4                  | 00: len = gamma + 2
.Lshort:
        cmpi.l  #3328,%d5
        bls.s   .Lnear
        addq.l  #1,%d4                  | off > 3328: len + 1
.Lnear:
        addq.l  #1,%d4                  | the copy: len + 1 bytes
        tst.l   %d5
        beq.w   .Lfail                  | off == 0
        move.l  %a2,%d0
        sub.l   %a3,%d0                 | the output so far
        cmp.l   %d5,%d0
        bcs.w   .Lfail                  | off > o - out
        move.l  %a4,%d0
        sub.l   %a2,%d0                 | room left
        cmp.l   %d4,%d0
        bcs.w   .Lfail                  | len > oend - o
        movea.l %a2,%a5
        suba.l  %d5,%a5                 | from o - off (overlapping copies run forward, byte by byte)
        btst    #0,%d4
        beq.s   .Lcopy2
        move.b  (%a5)+,(%a2)+           | an odd length: one byte first
        subq.l  #1,%d4
        beq.w   .Lloop
.Lcopy2:
        move.b  (%a5)+,(%a2)+           | then two at a time (len >= 2 and even here)
        move.b  (%a5)+,(%a2)+
        subq.l  #2,%d4
        bne.s   .Lcopy2
        bra.w   .Lloop

.Lend:
        cmpa.l  %a1,%a0
        bne.s   .Lfail                  | the end marker is not the stream's last byte
        move.l  %a2,%d0
        sub.l   %a3,%d0                 | -> the output's length
        bra.s   .Lret
.Lfail:
        moveq   #0,%d0
.Lret:
        movem.l (%sp),%d2-%d7/%a2-%a5
        lea     40(%sp),%sp
        rts

.Lpump:
        moveq   #DEPACK_EVERY,%d7
        move.l  64(%sp),%d0             | PUMP: 40 saved, the return, 4 arguments, this call's return
        beq.s   .Lnone
        move.l  %a0,-(%sp)
        move.l  %a1,-(%sp)
        movea.l %d0,%a0
        jsr     (%a0)
        movea.l (%sp)+,%a1
        movea.l (%sp)+,%a0
.Lnone:
        rts
