| Stock 1.12's endpoint teardowns and bus reset without their endless waits (2026-12-30; usbtmp.c mt_usb_leave). Both switch the endpoint
| off, ask for a flush and wait for the controller with no bound, and they run inside the USB interrupt's bottom half: on a
| suspend, a cable pull and at every SET_CONFIGURATION, besides a mode switch. A flush that does not end there stops the whole
| instrument. Each first instruction becomes a jsr to its hook; stock's part up to the end of the waits is done here, then stock goes on.
|
|   site        was (bytes)                        now
|   0x4000436e  clr.l 0xfc0b01c4  42b9fc0b01c4     jsr mt_usb_ep1_hook   USB MIDI's endpoint 1
|   0x40004d34  clr.l 0xfc0b01c8  42b9fc0b01c8     jsr mt_usb_ep2_hook   Overbridge's endpoint 2
|
|   0x40004054  clr.l 0xfc0b01cc  42b9fc0b01cc     jsr mt_usb_ep3_off    USB AUDIO/MIDI's teardown: off before its flush, no wait
|   0x4000405a  clr.l 0xfc0b01c8  42b9fc0b01c8     jsr mt_usb_ep2_off
|   0x400035ee  clr.l 0xfc0b01cc  42b9fc0b01cc     jsr mt_usb_ep3_off    Overbridge's, the same
|   0x400050fc  clr.l 0xfc0b01c8  42b9fc0b01c8     jsr mt_usb_ep2_off    the same, one endpoint
|   0x40006dda  move.l 0xfc0b01b0,d0  2039fc0b01b0  jsr mt_usb_bus_hook   the bus reset's waits for prime and flush
| Stock's three waits for the controller's own reset (0x40006b6c, 0x40006e1e in a bus reset seen too late, 0x40007114) stay stock's, with
| the init after them: they belong to its start-up. A build with a limit of 1 ms there came up without USB after a restart (2026-12-30:
| the likely cause; the chip's real reset time is not measured).
|
| A flush that is still pending when the bus is reset would hold stock there for ever; such a reset now resets the controller and
| attaches again, without stock's init (it would take the tick list's lock inside the interrupt).
|
| The two teardowns: stock goes on with a2 saved: at the two calls that give the endpoint's descriptors back, or past them when the controller did
| not let go (they are its own until the next bus reset, which rebuilds the pool). d0 is free, as in stock's; the others come back.
        .text
        .globl  mt_usb_ep1_hook
mt_usb_ep1_hook:
        clr.l   0x4058f220                      | first the state words: stock's senders look at them
        clr.l   0x4058f20c
        lea     -12(%sp), %sp
        movem.l %d1/%a0-%a1, (%sp)
        pea     1
        jsr     mt_usb_leave
        addq.l  #4, %sp
        movem.l (%sp), %d1/%a0-%a1
        lea     12(%sp), %sp
        move.l  %a2, (%sp)                      | in place of our return address: stock's own push
        tst.l   %d0
        bne.s   1f
        jmp     0x400043ac
1:      jmp     0x400043c0

        .globl  mt_usb_ep2_hook
mt_usb_ep2_hook:
        clr.l   0x402fd194
        clr.l   0x402fd198
        clr.l   0x402fd188
        lea     -12(%sp), %sp
        movem.l %d1/%a0-%a1, (%sp)
        pea     2
        jsr     mt_usb_leave
        addq.l  #4, %sp
        movem.l (%sp), %d1/%a0-%a1
        lea     12(%sp), %sp
        move.l  %a2, (%sp)
        tst.l   %d0
        bne.s   1f
        jmp     0x40004d76
1:      jmp     0x40004d8a

| an endpoint emptied, then off; every register comes back
        .globl  mt_usb_ep2_off
mt_usb_ep2_off:
        lea     -16(%sp), %sp
        movem.l %d0-%d1/%a0-%a1, (%sp)
        pea     2
        bra.s   2f
        .globl  mt_usb_ep3_off
mt_usb_ep3_off:
        lea     -16(%sp), %sp
        movem.l %d0-%d1/%a0-%a1, (%sp)
        pea     3
2:      jsr     mt_usb_leave
        addq.l  #4, %sp
        movem.l (%sp), %d0-%d1/%a0-%a1
        lea     16(%sp), %sp
        rts

        .globl  mt_usb_bus_hook
mt_usb_bus_hook:
        addq.l  #4, %sp                         | (stock goes on elsewhere; it sets d0, a0 and a1 again before it reads them)
        jsr     mt_usb_bus_flush
        moveq   #-1, %d1                        | as stock leaves it
        tst.l   %d0
        bne.s   3f
        jmp     0x40006df2
3:      jsr     mt_usb_ctl_reset
        clr.l   -(%sp)                          | stock's attach, its addq #4, then its bus reset goes on
        jmp     0x40006e34
