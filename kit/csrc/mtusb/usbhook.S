| (With usbleave.S: stock's two teardowns bounded, needed by every firmware that takes this folder.)
| USB TRANSFER's four hooks in stock 1.12, for a firmware that has no USB modes of its own (usbhook.c). Each replaces whole
| stock instructions by a jsr (the last by a jmp) and replays them; every register stock still needs comes back as it was.
|
|   site        was (bytes)                                    now
|   0x40006f94  move.l #1000,%d0           203c000003e8        jsr mt_usb_speed_hook    the USB bottom half, a SETUP packet
|   0x40006efe  clr.l 0x4058f288           42b94058f288        jsr mt_usb_unplug_hook   suspend or disconnect, after the teardown
|   0x40005ff6  movea.w 0x4664bf16,%a0     30794664bf16        jsr mt_usb_request_hook  a control request, before stock's handler
|   0x400bb7ba  link.w %fp,#-4 ; move.l 8(%fp),%d0             jmp mt_usb_hand_hook ; nop   USB CONFIG's setter
|               4e56fffc202e0008
        .text
        .globl  mt_usb_speed_hook
mt_usb_speed_hook:
        lea     -12(%sp), %sp
        movem.l %d1/%a0-%a1, (%sp)
        jsr     mt_usb_speed
        movem.l (%sp), %d1/%a0-%a1
        lea     12(%sp), %sp
        move.l  #1000, %d0
        rts

        .globl  mt_usb_unplug_hook
mt_usb_unplug_hook:
        lea     -16(%sp), %sp
        movem.l %d0-%d1/%a0-%a1, (%sp)
        jsr     ut_unplug
        movem.l (%sp), %d0-%d1/%a0-%a1
        lea     16(%sp), %sp
        clr.l   0x4058f288
        rts

| nothing is saved yet there, d0, d1, a0, a1 are free: answered here, or stock's first instruction replayed
        .globl  mt_usb_request_hook
mt_usb_request_hook:
        jsr     xf_request
        tst.l   %d0
        bne.s   1f
        movea.w 0x4664bf16, %a0
        rts
1:      addq.l  #4, %sp
        rts

| its only callers are USB CONFIG's rows: a mode chosen by hand wins over the temporary one
        .globl  mt_usb_hand_hook
mt_usb_hand_hook:
        lea     -16(%sp), %sp
        movem.l %d0-%d1/%a0-%a1, (%sp)
        jsr     ut_hand
        move.l  20(%sp), -(%sp)
        jsr     mt_usb_row
        addq.l  #4, %sp
        movem.l (%sp), %d0-%d1/%a0-%a1
        lea     16(%sp), %sp
        link.w  %fp, #-4
        move.l  8(%fp), %d0
        jmp     0x400BB7C2
