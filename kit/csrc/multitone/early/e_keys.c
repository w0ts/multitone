/* Early driver 2: keys in (docs/design/multitone/nobs2.md 2.3). UART8's receiver, polled: while RxRDY (USR bit 0), read
 * URB. The last 32 bytes are kept (a ring; B1 logged every byte with its DTCN0 time), each byte then parsed as stock parses the panel's messages [R display-path.md, digikit emu/panelin.py]: a header
 * `(tag << 4) | channel`; tag 2 a button state bitmask of the channel (1 byte), tag 3 an encoder delta (1 byte), tag 7
 * 8 bytes; any other tag is counted and its one data byte skipped, as stock's own parser does (0x4011ffbc: one data
 * byte after every tag but 7). Each tag-2 report also latches the keys that went down in it (down[]); the encoders'
 * deltas are not kept (the menu does not use them). The channel is the header's low nibble, as stock's: reports of
 * channels 8..15 are counted (rep[]) and never kept. Touches URB (reads pop
 * bytes), USR (reads) and, only when USR flags an error, UCR's "reset error status" (0x40). The interrupt mask (UIMR)
 * and the receiver's set-up are never written.
 *
 * Stage B2: the panel reports nothing unasked after a reset (B1 on the DN2), so e_keys_ask sends the 1.12 bootstrap's
 * own request, `60 01` (0x80001276 [R]: the table cleared, `60 01`, then a tag-2 message read from each channel 0..6),
 * through e_panel's transmitter, and waits for the seven reports; e_keys_mode sends `60 MODE` (00: changes reported,
 * the bootstrap's start-up menu; 02: the bootstrap's hand-over state). Those are the only bytes sent from here. */

#include "early.h"

typedef uint32_t u32;
typedef uint8_t u8;

struct e_keys e_keys_st __attribute__((section(".data"))) = {0};

#define POLL_MAX 8u                                     /* bytes taken per call (the FIFO holds a few) */

void e_keys_start(void)
{
    struct e_keys *k = &e_keys_st;
    k->t0 = E_DTCN0;
    k->usr_in = E_R8(E_U8_USR);
    e_keys_poll();
}

static void parse(struct e_keys *k, u32 b, u32 t)
{
    if (!k->need) {
        u32 tag = b >> 4;
        k->hdr = b;
        k->msgs[tag]++;
        k->need = tag == 7u ? 8u : 1u;                  /* as stock's parser (0x4011ffbc): 8 after tag 7, else 1 */
        return;
    }
    k->need--;
    u32 tag = k->hdr >> 4, ch = k->hdr & 15u;           /* (stock: the channel is the low nibble, 0..15) */
    if (tag != 2u)
        return;
    k->rep[ch]++;
    if (ch >= 8u)                                       /* channels 8..15 (the DN2 sends them, 2026-11-29): before, */
        return;                                         /* `& 7` laid them over 0..7 (PLAY, the arrows) */
    k->down[ch] |= (u8)(b & ~k->chan[ch]);
    k->chan[ch] = b;
    if (!k->t_chan[ch])
        k->t_chan[ch] = t ? t : 1u;
}

void e_keys_poll(void)
{
    struct e_keys *k = &e_keys_st;
    k->polls++;
    for (u32 n = 0; n < POLL_MAX; n++) {
        u32 usr = E_R8(E_U8_USR);
        if (usr & E_USR_ERR) {                          /* overrun, parity, framing, break: logged, then cleared */
            k->errs++;
            E_R8(E_U8_UCR) = E_UCR_RESET_ERR;
        }
        if (!(usr & E_USR_RXRDY))
            break;
        u32 b = E_R8(E_U8_DATA), t = E_DTCN0;
        k->tail[k->n++ & (E_KEYS_LOG - 1u)] = (u8)b;      /* the last 32 bytes (n: all bytes read) */
        parse(k, b, t);
    }
    k->usr_out = E_R8(E_U8_USR);
}

#define STALE_MAX 64u                                   /* bytes waiting from before the request: read and dropped */

static u32 reported(const struct e_keys *k)
{
    u32 m = 0;
    for (u32 ch = 0; ch < 7u; ch++)
        if (k->t_chan[ch])
            m |= 1u << ch;
    return m;
}

int e_keys_ask(u32 ms)
{
    struct e_keys *k = &e_keys_st;
    for (u32 n = 0; n < STALE_MAX && (E_R8(E_U8_USR) & E_USR_RXRDY); n++)
        e_keys_poll();                                  /* (logged and parsed: a half message ends here) */
    k->need = 0;
    for (u32 ch = 0; ch < 8u; ch++)
        k->t_chan[ch] = 0;
    k->t_ask = E_DTCN0;
    e_panel_byte(0x60u);
    e_panel_byte(E_KEYS_ASK);
    u32 t0 = E_DTCN0, spins = 0;
    while (reported(k) != E_KEYS_ALL) {
        e_keys_poll();
        if (e_elapsed(t0, &spins, ms))
            return 0;
    }
    k->t_all = E_DTCN0;
    return 1;
}

void e_keys_mode(u32 mode)
{
    e_keys_st.mode = mode;
    e_panel_byte(0x60u);
    e_panel_byte(mode & 0xFFu);
}

u32 e_keys_take(u32 ch)
{
    struct e_keys *k = &e_keys_st;
    u32 m = k->down[ch & 7u];
    k->down[ch & 7u] = 0;
    return m;
}
