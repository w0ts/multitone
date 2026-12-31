/* USB TRANSFER (usbxfer.c) and the mode switch it is asked with (usbtmp.c): what a firmware built on stock 1.12 gives them.
 *
 * On the compiler line, or in a file of the firmware's own that defines them and then includes the kit's .c (dn2-wishes'
 * csrc/usbfs/usbxfer.c does that):
 *   MT_XF_BUF0, MT_XF_BUF1  two 64 KB buffers in the DDR, page aligned, the firmware's own while a transfer runs
 *   MT_XF_WORK              0x2680 bytes in the DDR, page aligned: the task's stack, then the block headers and descriptors
 *   MT_XF_OPEN(u32 *bytes)  a send may start -> 1 and the bytes to come (its library's BEGIN was accepted); 0: refused
 *   MT_XF_PUT(at, n, buf)   N bytes at byte AT of that sample to the +Drive, BUF filled with zeros to a whole sector -> 0 ok.
 *                           It must keep to the sample's own sectors: nothing here checks them
 *   MT_XF_DROP()            the send ended early: nothing stays open. Interrupts may be off
 *   MT_XF_MAY(sector, n)    the host may read these sectors -> 0, or the status it is refused with
 *   MT_USB_BYTES            defined: le32, put_le32 and put32 (big-endian) are made here; else the firmware's own are linked
 *
 * The firmware's receiver hands command 87 to ut_rx and 101 to xf_rx, calls ut_sent(cmd) after each reply went out and
 * ut_poll() once a UI pass. The USB hooks: usbhook.S (a firmware without USB modes of its own), or its own. */
#ifndef MTUSB_USBXFER_H
#define MTUSB_USBXFER_H

typedef unsigned int u32;
typedef unsigned short u16;
typedef unsigned char u8;

#ifdef MT_USB_BYTES
static inline u32 le32(const u8 *p) { return (u32)p[3] << 24 | (u32)p[2] << 16 | (u32)p[1] << 8 | p[0]; }
static inline void put_le32(u8 *p, u32 v) { p[0] = (u8)v; p[1] = (u8)(v >> 8); p[2] = (u8)(v >> 16); p[3] = (u8)(v >> 24); }
static inline void put32(u8 *p, u32 v) { p[0] = (u8)(v >> 24); p[1] = (u8)(v >> 16); p[2] = (u8)(v >> 8); p[3] = (u8)v; }
#else
extern u32 le32(const u8 *p);
extern void put_le32(u8 *p, u32 v);
void put32(u8 *p, u32 v);
#endif

extern u32 xf_on;                                           /* the mode is on */
extern u32 xf_entry[10];                                    /* stock's mode table entry while it is */
void xf_ready(void);
unsigned mt_usb_leave(unsigned ep);                         /* usbtmp.c: an endpoint flushed, bounded, then off (usbleave.S) */
unsigned mt_usb_bus_flush(void);                             /* ... and for stock's bus reset */
void mt_usb_ctl_reset(void);
void mt_usb_held(void);                                    /* a transfer the controller did not let go of: a new enumeration follows */
void mt_usb_letgo(void);                                    /* usbtmp.c: USB left without stock's endless wait, before its detach */
void mt_usb_select(u32 to);                                 /* stock's mode switch after it */
void mt_usb_again(void);                                    /* the host enumerates again, the same mode */
void mt_usb_row(u32 setting);                               /* a USB CONFIG row's YES (0 MIDI, 1 OVERBRIDGE, 2 AUDIO/MIDI) */
void xf_poll(void);
int xf_busy(void);                                          /* a transfer runs, or EP2 is stuck: the library is not to be written */
int xf_request(void);
u32 xf_status(u8 *b);
u32 xf_rx(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st);      /* command 101 */

extern u32 ut_mode;
u32 ut_rx(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st);      /* command 87 */
void ut_sent(u32 cmd);
void ut_poll(void);
void ut_unplug(void);
void ut_hand(void);

/* why a switch is refused (command 87's reason byte) */
enum { R_NONE = 0, R_MODE = 1, R_ARGS = 2, R_FULLSPEED = 4, R_LINK = 5, R_INSTALL = 6, R_ELEKTRON = 7, R_PAUSE = 8,
       R_OB_STREAM = 9, R_AUDIO_STREAM = 10, R_USB_BUSY = 11, R_UNSENT = 12, R_HAND = 13, R_UNPLUG = 14, R_LEASE = 15,
       R_ERASE = 17 };
#endif
