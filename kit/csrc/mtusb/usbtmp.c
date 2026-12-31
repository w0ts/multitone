/* USB MODE (command 87): a host switches the DN2's USB mode for a while (2026-12-17; the kit's since 2026-12-29).
 *
 * The User's own Mac app speaks Overbridge over USB itself; the automatic switch (usbfs.c) keys on the host's speed and
 * cannot tell that app from a DAW, so the app asks. On our channel F0 00 20 3C 7D 01 (the firmware's receiver), body
 * u16 seq, u8 87, u8 op, args:
 *   op 0 READ         -> the state (renews the lease)
 *   op 1 SWITCH       u8 mode, u8 flags (bit 0 FORCE: the streaming checks skipped), u16 lease_s (0 none, up to 3600)
 *   op 2 SWITCH BACK  -> the mode saved in USB CONFIG
 * Every answer carries the same 18 bytes (ut_answer). Status 0 accepted, 2 bad arguments or a mode not offered, 4 busy
 * (the reason byte says why). REMOTE CONTROL is not needed (the User, 2026-12-17).
 *
 * The switch is stock's own (0x40006c16: the teardown, the mode word and its entry, the reconnect 30 ticks of 4 ms later),
 * made in the UI pass (ut_poll) and never before the accept went out: the receiver calls ut_sent after its SYSEX_SEND, ut_poll
 * waits UT_DELAY after that, until stock's USB IN ring is empty and no SysEx is open in its receive parser (a SysEx cut
 * by the re-enumeration leaks its blocks for good, docs/research/coldfire/usb-stall.md), and makes the checks again. A
 * reply that could not go out (the host not reading) drops the switch.
 *
 * Temporary: the setting (stock's byte, WSET) is never written. The temporary mode ends on SWITCH BACK, on unplug or
 * suspend (hook U, after stock's teardown), when a USB CONFIG row is chosen by hand (hook S), when its lease runs out (no READ for lease_s seconds: the owner is gone, so the streaming checks
 * are skipped, never the transfer checks), and at power-off or restart (RAM only). What it switched to is said by
 * usbnote.c, with the automatic switch's notes. */
#include "usbxfer.h"

/* what the firmware adds, defined before this file (see dn2-wishes' csrc/usbfs/usbtmp.c):
 *   UT_BUSY()        needed: the reason (R_*) its own work forbids a switch now, or 0: a transfer or an install under way,
 *                    the library being written, the sequencer's pause box ... A switch cuts the USB link
 *   UT_HOST_GONE()   needed: the lease ran out: a send its host began and never fed is dropped
 *   UT_HELD          1 while the firmware itself holds another mode than the saved one (Wishes at full speed)
 *   UT_CUE_ON(), UT_CUE_CHOSEN()   Wishes' USB CUE (mode 5 with 4 channels) on now, saved
 *   UT_REMOTE        the answer's bit 4: REMOTE CONTROL is on */
#if !defined(UT_BUSY) || !defined(UT_HOST_GONE)
#error "UT_BUSY() and UT_HOST_GONE(): the firmware's own (usbtmp.c)"
#endif
#ifndef UT_HELD
#define UT_HELD 0u
#endif
#ifndef UT_CUE_ON
#define UT_CUE_ON() 0u
#define UT_CUE_CHOSEN() 0u
#endif
#ifndef UT_REMOTE
#define UT_REMOTE 0u
#endif
#ifndef UT_AGAIN
#define UT_AGAIN() mt_usb_again()                           /* the host made to enumerate again, the mode word as it is */
#endif

#define D
#define NOJT __attribute__((optimize("no-jump-tables")))

#define FRAMES     (*(volatile u32 *)0x4058F8D4u)          /* audio frames, 1,500 a second */
#define MODE       (*(volatile u32 *)0x4058F2A8u)          /* stock's USB mode word (getter 0x40006c4a) */
#define PORTSC     (*(volatile u32 *)0xFC0B0184u)          /* bits 27:26 the port speed: 00 full, 10 high */
#define IN_QUEUED  (*(volatile u32 *)0x4058F224u)          /* bytes on stock's USB IN ring not yet given to the controller */
#define SX_STATUS  (*(volatile u8 *)0x445090ACu)           /* stock's USB MIDI parser: 0xF0 while a SysEx is open */
#define COUNTDOWN  (*(volatile u32 *)0x4058F280u)          /* stock's reconnect countdown (4 ms ticks) after a switch */
/* the streams, as stock's SET_INTERFACE handler 0x40006514 starts and stops them (read in the code; confirmed on the DN2 by
 * scripts/usb_stream_probe.py): Overbridge (mode 6) IN 0x40003036 sets / 0x4000307c clears 0x4030628c, OUT posts set the
 * head 0x40306264 / 0x400030e6 clears it; USB AUDIO/MIDI (mode 5) IN 0x40003b32 sets / 0x40003c02 clears 0x4058eedc, OUT
 * 0x40003c38 sets the head 0x4058eeb0 / 0x40003ca8 clears it. The teardowns (0x400035ee, 0x40004054) run the stops. */
#define OB_IN_ON   (*(volatile u32 *)0x4030628Cu)
#define OB_OUT_HD  (*(volatile u32 *)0x40306264u)
#define AM_IN_ON   (*(volatile u32 *)0x4058EEDCu)
#define AM_OUT_HD  (*(volatile u32 *)0x4058EEB0u)
#define SELECT_MODE ((void (*)(u32))0x40006C16u)         /* stock's mode switch (the USB CONFIG rows call it) */
#define SETTING_GET ((u32 (*)(void))0x400BB798u)         /* stock's saved setting: 0 MIDI, 1 OVERBRIDGE, 2 AUDIO/MIDI */

/* -- leaving USB (2026-12-30). Stock's endpoint teardowns (0x4000436e, 0x40004d34) switch the endpoint off while it is primed, then
 * wait for its flush without a bound: on a DN2 one RESTART in five never came back from there. Here an endpoint is flushed first,
 * while it is on, bounded, then switched off. usbleave.S puts mt_usb_leave in place of stock's waits, for every way into a teardown
 * (a suspend, a cable pull, SET_CONFIGURATION, a switch); a switch of ours also goes through mt_usb_letgo before stock takes the
 * pull-up off. A controller that does not let go then is reset, and what stock sets only once, at its start (0x40006c52), is
 * set again (its attach 0x40005cde sets the rest). */
#define USB_STATE  (*(volatile u32 *)0x4058F220u)          /* 0: stock's MIDI sender drops, its waits end */
#define USB_CMD    (*(volatile u32 *)0xFC0B0140u)          /* bit 0 RS (the pull-up), bit 1 RST, cleared by the controller */
#define USB_INTR   (*(volatile u32 *)0xFC0B0148u)
#define USB_GPTLD  (*(volatile u32 *)0xFC0B0080u)          /* the controller's timer: stock's USB watchdog runs on it */
#define USB_GPTCTL (*(volatile u32 *)0xFC0B0084u)
#define USB_OTGSC  (*(volatile u32 *)0xFC0B01A4u)
#define USB_DEVMODE (*(volatile u32 *)0xFC0B01A8u)
#define EP_PRIME   (*(volatile u32 *)0xFC0B01B0u)
#define EP_FLUSH   (*(volatile u32 *)0xFC0B01B4u)
#define EP_STAT    (*(volatile u32 *)0xFC0B01B8u)
#define EP_CTRL(n) (((volatile u32 *)0xFC0B01C0u)[n])
#define EP_ALL     0x000F000Fu                              /* endpoints 0 to 3, both ways */
#define LETGO_NOW  (*(volatile u32 *)0xFC07000Cu)           /* 132 MHz */
#define LETGO_TICKS 132000u                                 /* 1 ms: a flush ends within a packet's time */
#define QUIET_TICKS 33000u                                  /* 250 us */
#define RST_TICKS   33000000u                               /* 250 ms: a controller reset waits for the PHY's clock */
#define RST_POLLS   4000000u
#define LETGO_POLLS 50000u                                  /* (a counter that stands still) */

volatile u32 ut_resets D = 0;                              /* how often the controller had to be reset */
volatile u32 ut_stuck D = 0;                               /* teardowns and bus resets whose flush did not end */
volatile u32 ut_redo D = 0;                                /* FRAMES | 1 at such a teardown: its descriptors are not given back */
u32 ut_redos D = 0;                                        /* new enumerations made for it, less than a minute apart */
u32 ut_held_at D = 0;                                      /* FRAMES | 1 at the last one */
#define REDO_CALM 90000                                    /* a minute */
#define REDO_AFTER 450                                     /* 0.3 s: the host's own bus reset may come first */
#define REDO_MAX 3u

static u32 ut_irq_off(void)
{
    u32 sr;
    __asm__ volatile("move.w %%sr, %0\n\tmove.w #0x2700, %%sr" : "=d"(sr) : : "cc", "memory");
    return sr;
}

static void ut_irq_back(u32 sr) { __asm__ volatile("move.w %0, %%sr" : : "d"(sr) : "cc", "memory"); }

/* BITS' endpoints flushed (interrupts off) -> the bits the controller still holds after 1 ms. Nothing primed: nothing asked for (a
 * flush of an endpoint that is off may never end), unless ALWAYS */
static u32 ut_flush(u32 bits, u32 always)
{
    u32 t0 = LETGO_NOW, n = 0;
    do {
        if (always || ((EP_PRIME | EP_STAT) & bits))
            EP_FLUSH = bits;
        while ((EP_FLUSH & bits) && ++n < LETGO_POLLS && LETGO_NOW - t0 < LETGO_TICKS)
            ;
    } while (((EP_PRIME | EP_STAT) & bits) && ++n < LETGO_POLLS && LETGO_NOW - t0 < LETGO_TICKS);
    return (EP_FLUSH | EP_PRIME | EP_STAT) & bits;
}

/* the controller did not let go of a transfer: a new enumeration is due; the count starts again after a minute without one */
void mt_usb_held(void)
{
    ut_stuck++;
    if ((int)(FRAMES - ut_held_at) >= REDO_CALM)
        ut_redos = 0u;
    ut_redo = ut_held_at = FRAMES | 1u;
}

/* endpoint EP emptied both ways, then off -> what the controller did not let go of (usbleave.S) */
u32 mt_usb_leave(u32 ep)
{
    u32 sr = ut_irq_off(), held = ut_flush(0x00010001u << ep, 0u);
    EP_CTRL(ep) = 0;
    if (held)
        mt_usb_held();
    ut_irq_back(sr);
    return held;
}

/* stock's bus reset: nothing being primed, every endpoint flushed -> 1: the controller did not let go, reset it */
u32 mt_usb_bus_flush(void)
{
    for (u32 t0 = LETGO_NOW, n = 0; EP_PRIME && n < LETGO_POLLS && LETGO_NOW - t0 < LETGO_TICKS; n++)
        ;
    u32 held = ut_flush(EP_ALL, 1u);
    if (held)
        mt_usb_held();
    ut_redo = 0u;                                           /* the pool is built again here */
    if (!held || ut_redos >= REDO_MAX)                      /* (a controller nothing helps: stock goes on without it) */
        return 0u;
    ut_redos++;
    return held;
}

/* the controller's own reset (USBCMD bit 1) has ended, or 250 ms: what is written before its end is lost */
static void ut_rst_wait(void)
{
    for (u32 t0 = LETGO_NOW, n = 0; (USB_CMD & 2u) && n < RST_POLLS && LETGO_NOW - t0 < RST_TICKS; n++)
        ;
}

/* before the pull-up goes off, always: endpoints 1 to 3 off (stock's senders look at the first too), then a rest, so nothing is left for
 * the chip to send (guest.h mt_usb_quiet: why). The flush, while they are on, is the caller's */
static void ut_quiet(void)
{
    for (u32 ep = 1; ep < 4u; ep++)
        EP_CTRL(ep) = 0;
    for (u32 t0 = LETGO_NOW, n = 0; n < LETGO_POLLS && LETGO_NOW - t0 < QUIET_TICKS; n++)
        ;
}

/* the controller reset, off the bus; what stock sets only once, at its start (0x40006c52), set again */
void mt_usb_ctl_reset(void)
{
    ut_resets++;
    if (USB_CMD & 1u)                                       /* (a bus reset whose flush was held: usbleave.S) */
        ut_quiet();
    USB_CMD &= ~1u;
    USB_CMD |= 2u;
    ut_rst_wait();
    USB_DEVMODE = 30u;
    PORTSC = (PORTSC & 0x3FFFFFFFu) | 0x80000000u;
    USB_GPTLD = 9999u;
    USB_GPTCTL = 0x81000000u;
    USB_OTGSC = 0x08000000u;
}

void mt_usb_letgo(void)
{
    u32 sr = ut_irq_off();
    if (USB_CMD & 1u) {                                     /* (the pull-up off already: stock's detach has run) */
        USB_INTR = 0;
        USB_STATE = 0;
        u32 held = ut_flush(EP_ALL, 0u);
        ut_quiet();
        USB_CMD &= ~1u;
        if (held)
            mt_usb_ctl_reset();
    }
    ut_irq_back(sr);
}

/* stock's mode switch; the mode it is in: nothing, as stock */
void mt_usb_select(u32 to)
{
    if (to == MODE)
        return;
    mt_usb_letgo();
    SELECT_MODE(to);
}

/* the host made to enumerate again, stock's mode word as it is: stock's switch's two halves, the teardown (detach) and the
 * deferred attach (0x40006c16 calls them around the mode word) */
void mt_usb_again(void)
{
    mt_usb_letgo();
    ((void (*)(void))0x40006BACu)();
    ((void (*)(void))0x40006BC6u)();
}

/* the entry of stock's setter 0x400bb7ba: a USB CONFIG row's YES calls it and then jumps into stock's switch, for this mode */
void mt_usb_row(u32 setting)
{
    if ((setting == 0u ? 2u : setting == 1u ? 6u : 5u) != MODE)
        mt_usb_letgo();
}

#define UT_VERSION 1u
#define UT_DELAY   300u                                     /* frames (200 ms) after the accept went out */
#define UT_DELAY_MS 200u
#define UT_UNSENT  150u                                     /* frames (100 ms): an accept not sent by then is dropped */
#define UT_GIVE_UP 3000u                                    /* frames (2 s) past UT_DELAY: a switch that cannot be made */
#define UT_LEASE_MAX 3600u
#define UT_OFFERED ((1u << 2) | (1u << 5) | (1u << 6) | (1u << 18))   /* USB MIDI, USB AUDIO/MIDI, OVERBRIDGE, TRANSFER */
#define CODE_CUE   16u
#define CODE_XFER  18u                                      /* 2026-12-25: USB TRANSFER (usbxfer.c), stock's word 2 with our entry */

u32 ut_mode D = 0;                                          /* the temporary mode's stock word (0: none) */
u32 ut_back D = 0;                                          /* the word the temporary mode went back to (usbnote.c) */
u32 ut_pend D = 0;                                          /* a switch accepted: the word it goes to (0: none) */
u32 ut_pend_xf D = 0;                                       /* ... 1: with USB TRANSFER's entry */
u32 ut_pend_temp D = 0;                                     /* ... 1: it becomes the temporary mode, 0: it goes back */
u32 ut_pend_force D = 0;                                    /* ... the streaming checks skipped */
u32 ut_pend_why D = 0;                                      /* ... the result it records when made (0, or R_LEASE) */
u32 ut_pend_at D = 0;                                       /* FRAMES | 1 when accepted */
u32 ut_sent_at D = 0;                                       /* FRAMES | 1 when its accept went out (0: not yet) */
u32 ut_lease D = 0;                                         /* seconds (0: none) */
u32 ut_lease_at D = 0;                                      /* FRAMES | 1 at the last renewal */
u32 ut_last D = 0;                                          /* the last switch's result (a reason) */
u32 ut_reqs D = 0, ut_switches D = 0, ut_backs D = 0, ut_refused D = 0, ut_dropped D = 0, ut_ends D = 0;   /* (the checks) */

static int age(u32 stamp)                                  /* frames since a FRAMES | 1 stamp (signed: the | 1) */
{
    return (int)(FRAMES - stamp);
}

static u32 code_of(u32 word)                                /* the stock word now -> the wire's mode code */
{
    return word == 5u && UT_CUE_ON() ? CODE_CUE : word == 2u && xf_on ? CODE_XFER : word;
}

static u32 saved_word(void)                                 /* the mode USB CONFIG holds (USB CUE is mode 5) */
{
    u32 s = SETTING_GET() & 0xFFu;
    return s == 1u ? 6u : s == 2u ? 5u : 2u;
}

static u32 saved_code(void)
{
    u32 w = saved_word();
    return w == 5u && UT_CUE_CHOSEN() ? CODE_CUE : w;
}

/* what a switch away from the mode now would break -> its reason (0: none). STREAMS 0: the streaming checks skipped */
NOJT static u32 busy(int streams)
{
    if (UT_HELD || ((PORTSC >> 26) & 3u) == 0u)
        return R_FULLSPEED;
    u32 own = UT_BUSY();
    if (own)
        return own;
    if (COUNTDOWN)
        return R_USB_BUSY;
    if (streams && MODE == 6u && (OB_IN_ON || OB_OUT_HD))
        return R_OB_STREAM;
    if (streams && MODE == 5u && (AM_IN_ON || AM_OUT_HD))
        return R_AUDIO_STREAM;
    return R_NONE;
}

static u32 put16(u8 *rp, u32 r, u32 v)
{
    rp[r++] = (u8)(v >> 8);
    rp[r++] = (u8)v;
    return r;
}

static u32 lease_left(void)
{
    if (!ut_mode || !ut_lease)
        return 0u;
    int a = age(ut_lease_at);                               /* (the stamp's | 1 may be a frame ahead: -1) */
    int left = (int)(ut_lease * 1500u) - (a < 0 ? 0 : a);
    return left <= 0 ? 0u : ((u32)left + 1499u) / 1500u;
}

/* the 18 bytes every answer carries */
static u32 ut_answer(u8 *rp, u32 r, u32 op, u32 why, u32 action)
{
    u32 sc = PORTSC;
    rp[r++] = UT_VERSION;
    rp[r++] = (u8)op;
    rp[r++] = (u8)why;
    rp[r++] = (u8)action;
    r = put16(rp, r, action ? UT_DELAY_MS : 0u);
    rp[r++] = (u8)code_of(MODE);
    rp[r++] = (u8)((ut_mode ? 1u : 0u) | (UT_HELD ? 2u : 0u) | (ut_pend ? 4u : 0u)
                   | (((sc >> 26) & 3u) == 0u ? 8u : 0u) | (UT_REMOTE ? 16u : 0u));
    rp[r++] = (u8)saved_code();
    rp[r++] = (u8)MODE;
    rp[r++] = (u8)busy(1);
    rp[r++] = (u8)ut_last;
    r = put16(rp, r, lease_left());
    put32(rp + r, UT_OFFERED);
    return r + 4u;
}

static void pend(u32 code, u32 temp, u32 force, u32 why)
{
    u32 word = code == CODE_XFER ? 2u : code;
    ut_pend_xf = code == CODE_XFER;
    ut_pend_temp = temp;
    ut_pend_force = force;
    ut_pend_why = why;
    ut_pend_at = FRAMES | 1u;
    ut_sent_at = 0u;
    ut_pend = word;
}

/* SWITCH: -> the reason (0 taken), *ACTION 1 when a re-enumeration follows */
NOJT static u32 req_switch(u32 code, u32 flags, u32 lease, u32 *action)
{
    u32 now = code_of(MODE), saved = saved_word();
    *action = 0u;
    if (!(code < 32u && (UT_OFFERED >> code & 1u)))
        return R_MODE;
    if (flags & ~1u || lease > UT_LEASE_MAX)
        return R_ARGS;
    if (code == 5u && UT_CUE_CHOSEN())                     /* USB CUE saved: mode 5 is USB CUE here, not USB AUDIO/MIDI */
        return R_MODE;
    if (ut_pend)
        return R_USB_BUSY;
    if (UT_HELD)
        return R_FULLSPEED;                                 /* the automatic switch holds the mode (a full-speed host) */
    if (code == now) {                                      /* already there: nothing to switch, the lease updated */
        if (ut_mode) {
            ut_lease = lease;
            ut_lease_at = FRAMES | 1u;
        }
        return R_NONE;
    }
    u32 why = busy(!(flags & 1u));
    if (why)
        return why;
    if (code == saved) {                                    /* the saved mode: a switch back */
        pend(code, 0u, flags & 1u, R_NONE);
        *action = 1u;
        return R_NONE;
    }
    ut_lease = lease;
    pend(code, 1u, flags & 1u, R_NONE);
    *action = 1u;
    return R_NONE;
}

/* SWITCH BACK */
static u32 req_back(u32 *action)
{
    u32 saved = saved_word();
    *action = 0u;
    if (ut_pend)
        return R_USB_BUSY;
    if (MODE == saved && !ut_mode && !UT_HELD)
        return R_NONE;                                      /* nothing temporary: already the saved mode */
    u32 why = busy(1);
    if (why)
        return why;
    pend(saved, 0u, 0u, R_NONE);
    *action = 1u;
    return R_NONE;
}

/* the firmware's receiver (the MIDI task), command 87: the request RQ (N bytes: u16 seq, u8 87, u8 op, args) -> the answer at RP + R */
NOJT u32 ut_rx(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st)
{
    u32 op = n >= 4u ? rq[3] : 0xFFu, why = R_NONE, action = 0u;
    ut_reqs++;
    if (op == 0u && n == 4u) {
        if (ut_mode)
            ut_lease_at = FRAMES | 1u;                      /* READ renews the lease */
    } else if (op == 1u && n == 8u) {
        why = req_switch(rq[4], rq[5], (u32)rq[6] << 8 | rq[7], &action);
    } else if (op == 2u && n == 4u) {
        why = req_back(&action);
    } else {
        why = R_ARGS;
    }
    *st = why == R_NONE ? 0u : (why == R_MODE || why == R_ARGS) ? 2u : 4u;
    if (*st)
        ut_refused++;
    return ut_answer(rp, r, op <= 2u ? op : 0xFFu, why, action);
}

/* the firmware's receiver, after its reply went out (CMD the command answered) */
void ut_sent(u32 cmd)
{
    if (cmd == 87u && ut_pend && !ut_sent_at)
        ut_sent_at = FRAMES | 1u;
}

static void ut_drop(u32 why)
{
    ut_pend = 0u;
    ut_last = why;
    ut_dropped++;
}

/* the switch, made: the temporary mode set, or gone */
static void ut_make(void)
{
    u32 to = ut_pend, temp = ut_pend_temp;
    ut_pend = 0u;
    if (temp) {
        ut_mode = to;
        ut_back = 0u;
        ut_lease_at = FRAMES | 1u;
        ut_switches++;
    } else {
        ut_mode = 0u;
        ut_back = to;
        ut_lease = 0u;
        ut_backs++;
    }
    ut_last = ut_pend_why;
    u32 was = xf_on;
    if (ut_pend_xf)
        xf_ready();
    if (to != MODE) {                                       /* the teardown runs first, with the entry that is on */
        mt_usb_select(to);
        xf_on = ut_pend_xf;
    } else if (was != ut_pend_xf) {                         /* USB MIDI <-> USB TRANSFER: stock's word stays 2 */
        xf_on = ut_pend_xf;
        UT_AGAIN();
    }
}

/* the UI task, once a pass */
/* a teardown the controller did not let go of left its descriptors out of stock's pool of 32: the controller is reset and the host
 * enumerates again (its bus reset builds the pool), at most three times in a row */
static void ut_redo_poll(void)
{
    if (!ut_redo || ut_pend || age(ut_redo) < REDO_AFTER || (PORTSC & 0x80u))     /* (suspended: the host sleeps, not now) */
        return;
    if ((USB_CMD & 1u) && ut_redos < REDO_MAX) {            /* (the pull-up off: the next attach resets the bus anyway) */
        ut_redos++;
        mt_usb_again();
    }
    ut_redo = 0u;
}

NOJT void ut_poll(void)
{
    ut_redo_poll();
    xf_poll();                                              /* (2026-12-28) a raw send whose host went away ends (usbxfer.c) */
    if (!ut_pend && ut_mode && ut_lease && age(ut_lease_at) >= (int)(ut_lease * 1500u)) {
        UT_HOST_GONE();                                /* (2026-12-28) a BEGIN its host left unstarted holds nothing */
        pend(saved_word(), 0u, 1u, R_LEASE);                /* the lease ran out: back, the streams not asked (no owner) */
        ut_sent_at = FRAMES | 1u;                           /* (no reply to wait for) */
        ut_ends++;
    }
    if (!ut_pend)
        return;
    if (!ut_sent_at) {
        if (age(ut_pend_at) >= (int)UT_UNSENT)
            ut_drop(R_UNSENT);                              /* the accept never went out: no switch */
        return;
    }
    int a = age(ut_sent_at);
    if (a < (int)UT_DELAY)
        return;
    u32 why = busy(!ut_pend_force);
    if (!why && (IN_QUEUED || SX_STATUS == 0xF0u))
        why = R_USB_BUSY;
    if (!why) {
        ut_make();
        return;
    }
    if (a >= (int)(UT_DELAY + UT_GIVE_UP))
        ut_drop(why);
}

/* hook U ( the USB bottom half): the host went away (suspend / disconnect), stock's teardown has run */
void ut_unplug(void)
{
    if (ut_pend) {
        ut_pend = 0u;
        ut_last = R_UNPLUG;
    }
    if (!ut_mode)
        return;
    u32 back = saved_word();
    ut_mode = 0u;
    xf_on = 0u;
    ut_lease = 0u;
    ut_back = back;
    ut_last = R_UNPLUG;
    ut_ends++;
    mt_usb_select(back);
}

/* hook S: a USB CONFIG row chosen by hand wins; nothing is switched back over it */
void ut_hand(void)
{
    if (xf_on) {                                            /* (USB MIDI chosen: stock's switch sees no change) */
        xf_on = 0u;
        UT_AGAIN();
    }
    if (ut_mode || ut_pend)
        ut_last = R_HAND;
    ut_mode = 0u;
    ut_pend = 0u;
    ut_lease = 0u;
    ut_back = 0u;
}
