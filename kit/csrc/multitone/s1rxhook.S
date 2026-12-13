| Multitone stage 1's receiver hook (s1rx.c): the edit Wishes makes for its sample link (csrc/sampler/hooks.S,
| smp_rx_hook; dnfw.waverider.coldfire LINK_RX_SITE), the same site and the same replay. Stock 1.12's SysEx router
| 0x4012194e at 0x4012197a (was: lea 0x40207f9e,%a3), once per F0 message other than F0 7E, in the MIDI input task:
| a0 = a1 = the message, d1 its length, d2 its source; those must survive, and d0, d3, a2 are free.
| mt_rx(msg, len, source) only reads the message (it answers F0 00 20 3C 7D 03 from USB alone).
        .text
        .globl  mt1_rx_hook
mt1_rx_hook:
        lea     -20(%sp), %sp
        movem.l %d0-%d2/%a0-%a1, (%sp)
        move.l  %d2, -(%sp)
        move.l  %d1, -(%sp)
        move.l  %a0, -(%sp)
        jsr     mt1_rx_any              | (s1rx.c: the receiver, then the debug channel)
        lea     12(%sp), %sp
        movem.l (%sp), %d0-%d2/%a0-%a1
        lea     20(%sp), %sp
        lea     0x40207f9e, %a3
        rts
