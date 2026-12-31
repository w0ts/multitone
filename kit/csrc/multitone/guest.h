/* Multitone around our soft resets (docs/research/coldfire/guest-hang-2026-11-27.md), shared by stage 1, Wishes' page
 * chunk and SAFE MODE's kernel chunk:
 *
 *   mt1_panel_quiet  (msg.c) before EVERY write of RCR SOFTRST (0xEC090000) of ours: the panel link quiet, so the
 *                    reset never cuts a panel command (the panel controller is not reset by SOFTRST and would parse
 *                    the bytes after the cut off by the bytes it lost, until a power cycle). Stock's own reset
 *                    (0x40005608) waits the same way (0x400023f6); ours is bounded. Returns with interrupts masked.
 *                    scripts/check_panel_quiet.py holds every RCR write in csrc/ to it.
 *   mt_guest_booted  the Multitone kernel booted this firmware this boot (its head at MT_LOAD, its state "booted"):
 *                    the test of guestrx.c's booted_as_guest(), with the state pointer held inside the kernel's RAM.
 *                    ALIAS: MT_PROG_UC once the data cache is on (copyback), 0 before (SAFE MODE's kernel init). */
#ifndef MT_GUEST_H
#define MT_GUEST_H

#include <stdint.h>
#include "mt.h"

void mt1_panel_quiet(void);

/* msg.c's record of the last mt1_panel_quiet: calls, polls of the last call, how it ended (1 quiet, 2 timed out) */
struct mt1_quiet {
    volatile uint32_t calls, polls, end;
};
extern struct mt1_quiet mt1_quiet;
enum { MT1_QUIET_NONE = 0, MT1_QUIET_OK = 1, MT1_QUIET_TIMEOUT = 2 };

/* USB off before a soft reset of ours, in a task of stock 1.12's running application (2026-12-30: a reset alone took the
 * DN2 off the bus in the middle of its transfers, and a hub shared with other devices was seen to drop them all 3 s after
 * one). Only what the host sees: USB on (0x4058f28c) and the pending reconnect's kind
 * cleared (the 4 ms tick 0x4000713e connects no more), the controller's interrupts off, OTGSC's too (its session-valid
 * interrupt 0x40005e10 runs stock's detach when the USB power goes, whatever USB on says), RS (the pull-up)
 * off. Then 100 ms, so the hub has the DN2 gone before the reset; bounded by polls too (a timer that stands still). USB off
 * already: no wait.
 * First the endpoints (mt_usb_quiet, 2026-12-31): with RS cleared under live ones, 9 RESTARTs of 71 left the DN2 without USB until
 * its power was cut; with the endpoints down first, none of 39 did, and the next one without that failed again. The USB chip then takes
 * no register access any more and keeps reporting changes on the line; a soft reset does not reset that chip. What holds it there is
 * not known. (Not covered: a control request of the host in the last 250 us, endpoint 0 is always answered.)
 * Interrupts are masked here and NEVER given back: the reset must follow. Nothing completes on USB any more, and stock's
 * senders (0x400053ea, 0x400047a2) spin for room in their queue without a bound or a yield, so a task above the caller's
 * would keep it from its reset for ever. So everything that needs an interrupt or another task (the drive's lock,
 * mt1_panel_quiet) comes before. No watchdog runs (neither MAIN OS nor the bootstrap turns the core's on).
 * NEVER stock's own detach (0x40006bac, 0x40005dcc) here: it runs the mode's teardown (0x4000436e), which waits for the
 * controller's endpoint flush (0xfc0b01b4) without a bound. On the DN2 one RESTART in five left USB and never came back
 * with it (2026-12-30). The reset that follows clears the controller anyway.
 * Never before stock's start-up (its words are not set up yet): the caller's to know. */
#define MT_USB_ON        (*(volatile uint32_t *)0x4058F28Cu)
#define MT_USB_KIND      (*(volatile uint32_t *)0x4058F27Cu)
#define MT_USB_CMD       (*(volatile uint32_t *)0xFC0B0140u)           /* bit 0: RS */
#define MT_USB_INTR      (*(volatile uint32_t *)0xFC0B0148u)
#define MT_USB_OTGSC     (*(volatile uint32_t *)0xFC0B01A4u)           /* 24-30 the enables; 16-22 cleared by a 1 */
#define MT_USB_DTCN0     (*(volatile const uint32_t *)0xFC07000Cu)     /* DMA timer 0, 132 MHz */
#define MT_USB_OFF_WAIT  (132000000u / 10u)
#define MT_USB_OFF_SPINS 4000000u
#define MT_USB_PRIME     (*(volatile uint32_t *)0xFC0B01B0u)
#define MT_USB_FLUSH     (*(volatile uint32_t *)0xFC0B01B4u)
#define MT_USB_STAT      (*(volatile uint32_t *)0xFC0B01B8u)
#define MT_USB_EP(n)     (((volatile uint32_t *)0xFC0B01C0u)[n])
#define MT_USB_EPS       0x000F000Fu                                   /* endpoints 0 to 3, both ways */
#define MT_USB_FLUSH_MAX 132000u                                       /* 1 ms */
#define MT_USB_REST      33000u                                        /* 250 us: two microframes, past any answer under way */
#define MT_USB_POLLS     50000u
/* nothing left for the chip to send: what is primed is flushed while its endpoint is on (the flush of one that is off may never end),
 * 1 ms at most, then endpoints 1 to 3 are switched off, so the host's next question to them gets no answer
 * (not even a NAK; endpoint 0 is always on), then a rest */
static inline void mt_usb_quiet(void)
{
    uint32_t t0 = MT_USB_DTCN0, n = 0, b;
    MT_USB_INTR = 0;
    while ((b = (MT_USB_PRIME | MT_USB_STAT) & MT_USB_EPS) && n++ < MT_USB_POLLS && MT_USB_DTCN0 - t0 < MT_USB_FLUSH_MAX) {
        MT_USB_FLUSH = b;
        while ((MT_USB_FLUSH & b) && n++ < MT_USB_POLLS && MT_USB_DTCN0 - t0 < MT_USB_FLUSH_MAX)
            ;
    }
    for (n = 1; n < 4u; n++)
        MT_USB_EP(n) = 0;
    t0 = MT_USB_DTCN0;
    for (n = 0; n < MT_USB_POLLS && MT_USB_DTCN0 - t0 < MT_USB_REST; n++)
        ;
}

static inline void mt_usb_detach(void)
{
    __asm__ volatile("move.w #0x2700,%%sr" ::: "memory");
    if (!MT_USB_ON && !(MT_USB_CMD & 1u))                  /* (the pull-up itself counts too, whatever stock's word says) */
        return;
    MT_USB_ON = 0;
    MT_USB_KIND = 0;
    MT_USB_INTR = 0;
    MT_USB_OTGSC = 0;
    mt_usb_quiet();
    MT_USB_CMD &= ~1u;
    uint32_t t0 = MT_USB_DTCN0;
    for (uint32_t n = 0; n < MT_USB_OFF_SPINS && MT_USB_DTCN0 - t0 < MT_USB_OFF_WAIT; n++)
        ;
}

static inline int mt_guest_booted(uint32_t alias)
{
    const volatile struct mt_head *hd = (const volatile struct mt_head *)(MT_LOAD + alias);
    uint32_t st = (uint32_t)hd->state;
    return hd->magic == MT_MAGIC_HEAD && st >= MT_LOAD && st < MT_MARK
        && ((const volatile struct mt_state *)(st + alias))->why == MT_WHY_BOOTED;
}

#endif
