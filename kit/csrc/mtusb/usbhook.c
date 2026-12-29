/* USB TRANSFER's hooks for a firmware that has no USB modes of its own (2026-12-29; usbhook.S). A firmware that has some
 * does this in its own hooks (dn2-wishes' csrc/usbfs/usbfs.c). */
#include "usbxfer.h"

#define MODE  (*(volatile u32 *)0x4058F2A8u)                /* stock's USB mode word: 2 USB MIDI */
#define ENTRY (*(volatile u32 *)0x4058F2A4u)                /* its table entry, read at every SETUP */
#define STOCK_ENTRY2 (0x40287AF0u + 2u * 40u)

/* once a SETUP packet, before its request is dispatched: USB MIDI with our entry while the mode is on */
void mt_usb_speed(void)
{
    u32 cur = ENTRY;
    if (MODE == 2u && (cur == STOCK_ENTRY2 || cur == (u32)xf_entry))
        ENTRY = xf_on ? (u32)xf_entry : STOCK_ENTRY2;
}
