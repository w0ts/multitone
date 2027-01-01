/* Early driver 1: panel out (docs/design/multitone/nobs2.md 2.2). UART8's transmitter, polled: wait for TxRDY (USR bit
 * 2), write UTB, as the bootstrap and stock's own early sender (0x400dba28) do. Frames as stock's UI sends them
 * (0x40131F04 [R]): a group `0x10 | page`, the column, 8 column bytes; a show `0xB8` (0x40131EEC [R]). The panel's
 * layout (msg.c): page 0 the bottom 8 rows, a byte a column, bit 0 the top row of the page; the glyphs are msg.c's
 * 5x7 font. Touches UTB (writes) and USR (reads) only: never UMR, UCSR, UBG, UIMR or UCR. Leaves TxEMP set
 * (e_panel_drain, bounded 150 ms as msg.c's mt1_panel_quiet): every byte on the wire, no frame cut. Every wait polls
 * the receiver (e_idle), so no panel byte is lost while we send. */

#include "early.h"

typedef uint32_t u32;
typedef uint8_t u8;

extern u8 mt1_font[64][5];                              /* msg.c: 0x20..0x5F, bit 0 the top row */

struct e_panel e_panel_st __attribute__((section(".data"))) = {0};

#define W        128u
#define ADV      6u                                     /* a glyph and its gap */
#define BYTE_MS  2u                                     /* TxRDY within a byte's time (64 us at 15,625 B/s): margin */
#define DRAIN_MS 150u

void e_panel_byte(u32 b)
{
    struct e_panel *p = &e_panel_st;
    mt1_pump_stop();                                    /* (the transmitter is its while it runs) */
    u32 t0 = E_DTCN0, spins = 0;
    if (!p->bytes && !p->timeouts)
        p->usr_in = E_R8(E_U8_USR);
    e_idle();                                           /* the receiver polled once a byte even when TxRDY is set */
    while (!(E_R8(E_U8_USR) & E_USR_TXRDY)) {
        e_idle();
        if (e_elapsed(t0, &spins, BYTE_MS)) {
            p->timeouts++;
            return;
        }
    }
    E_R8(E_U8_DATA) = (u8)b;
    p->t_last = E_DTCN0;
    if (!p->bytes)
        p->t_first = p->t_last;
    p->bytes++;
}

void e_panel_group(u32 col, u32 page, const u8 *b8)
{
    e_panel_byte(0x10u | (page & 0xEFu));                         /* as 0x40131F04: 0x10 | (page & 0xEF) */
    e_panel_byte(col & 0xFFu);
    for (u32 k = 0; k < 8u; k++)
        e_panel_byte(b8[k]);
    e_panel_st.groups++;
}

void e_panel_show(void)
{
    e_panel_byte(0xB8u);
    e_panel_st.shows++;
}

/* the glyph column of S at screen column X, the text centred (0 in a gap or past it) */
static u32 column(const char *s, u32 n, u32 x)
{
    u32 x0 = (W - (n * ADV - 1u)) / 2u;
    if (x < x0 || x >= x0 + n * ADV)
        return 0;
    u32 i = (x - x0) / ADV, c = (x - x0) % ADV;
    if (c == 5u)
        return 0;
    u32 ch = (u8)s[i];
    if (ch >= 'a' && ch <= 'z')
        ch -= 32u;
    if (ch < 0x20u || ch > 0x5Fu)
        ch = '?';
    return mt1_font[ch - 0x20u][c];
}

void e_panel_text(u32 page, const char *s)
{
    u32 n = 0;
    while (s[n] && n < 21u)
        n++;
    if (!n)
        return;
    u32 x0 = (W - (n * ADV - 1u)) / 2u, x1 = x0 + n * ADV - 1u;
    for (u32 col = x0 & ~7u; col < x1; col += 8u) {
        u8 b[8];
        for (u32 k = 0; k < 8u; k++)
            b[k] = (u8)column(s, n, col + k);
        e_panel_group(col, page & 7u, b);
    }
    e_panel_show();
}

u32 e_panel_drain(void)
{
    struct e_panel *p = &e_panel_st;
    u32 t0 = E_DTCN0, spins = 0;
    p->drained = 2u;
    for (;;) {
        p->drain_polls++;
        if (E_R8(E_U8_USR) & E_USR_TXEMP) {
            p->drained = 1u;
            break;
        }
        e_idle();
        if (e_elapsed(t0, &spins, DRAIN_MS))
            break;
    }
    p->t_drained = E_DTCN0;
    p->usr_out = E_R8(E_U8_USR);
    return p->drained;
}
