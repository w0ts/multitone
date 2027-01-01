/* wavepump.h: the boot wave sent a byte at a time from inside the loading */

#include "wavepump.h"
#include "early/early.h"

typedef uint32_t u32;
typedef uint8_t u8;

#define WAVE_GROUPS 28u                                 /* page 1 (rows 48..55), then page 0, 14 each */
#define STOP_SPINS  200000u                             /* polls, where the clock does not move */

static u32 free_now(void)
{
    return E_R8(E_U8_USR) & E_USR_TXRDY;
}

static void next_frame(struct mt_pump *p, struct mt_wave *w)
{
    p->group = p->byte = 0;
    p->col = 1u;                                         /* no bar group yet (past the last one: END) */
    p->end = 0;
    p->pct = p->want;
    w->phase += MT_WAVE_STEP;
}

void mt_pump_start(struct mt_pump *p, struct mt_wave *w, u32 bar)
{
    p->want = p->bar = bar;
    p->t_show = E_DTCN0;
    p->due = p->t_show + MT_PUMP_TICKS;
    p->frames = p->longest = 0;
    p->shortest = 0xFFFFFFFFu;
    next_frame(p, w);
    p->on = 1;
}

/* the column and page of the group under way: the wave's 28, then the bar's changed ones */
static u32 where(const struct mt_pump *p, u32 *page)
{
    if (p->group < WAVE_GROUPS) {
        *page = p->group < WAVE_GROUPS / 2u;
        return MT_WAVE_X0 + 8u * (p->group % (WAVE_GROUPS / 2u));
    }
    *page = BAR_PAGE;
    return p->col;
}

/* the group's 8 columns into the frame on the glass */
static void make(const struct mt_pump *p, volatile u8 *fb, const struct mt_wave *w, u32 col, u32 page)
{
    u8 b[8];
    if (p->group < WAVE_GROUPS)
        mt_wave_cells(fb, w, mt_wave_morph(w->shape, p->pct), col, page, b);
    else
        mt_wave_bar_cells(fb, p->bar, col, b);
}

static u32 show(struct mt_pump *p, struct mt_wave *w, u32 at_once)
{
    u32 t = E_DTCN0;
    if (!at_once && (int32_t)(t - p->due) < 0)
        return 0;
    E_R8(E_U8_DATA) = 0xB8u;
    u32 gap = t - p->t_show;
    if (!at_once) {                                     /* (the last one comes early: not one of the grid's) */
        if (gap > p->longest)
            p->longest = gap;
        if (gap < p->shortest)
            p->shortest = gap;
    }
    p->frames++;
    p->t_show = t;
    w->drawn++;
    p->due += MT_PUMP_TICKS;
    if ((int32_t)(t - p->due) >= 0)                      /* a frame or more behind: the grid from here */
        p->due = t + MT_PUMP_TICKS;
    next_frame(p, w);
    return 1;
}

/* one byte, or the show -> 1 when the show went out */
static u32 one(struct mt_pump *p, volatile u8 *fb, struct mt_wave *w, u32 at_once)
{
    if (!p->byte && p->group >= WAVE_GROUPS && p->col > p->end) {
        if (p->want <= p->bar)
            return show(p, w, at_once);
        p->col = (BAR_X0 + 1u + p->bar) & ~7u;           /* the bar grew: the groups that changed */
        p->bar = p->want;
        p->end = BAR_X0 + p->bar;
    }
    u32 page, col = where(p, &page);
    if (!p->byte)
        make(p, fb, w, col, page);
    E_R8(E_U8_DATA) = (u8)(p->byte == 0u ? 0x10u | page : p->byte == 1u ? col : fb[page + 8u * (col + p->byte - 2u)]);
    if (++p->byte == 10u) {
        p->byte = 0;
        if (p->group >= WAVE_GROUPS)
            p->col += 8u;
        p->group++;
    }
    return 0;
}

u32 mt_pump_step(struct mt_pump *p, volatile u8 *fb, struct mt_wave *w, u32 at_once)
{
    for (u32 k = 0; k < 2u; k++) {                       /* (the transmitter holds one byte and shifts another) */
        if (!free_now())
            return 0;
        if (one(p, fb, w, at_once))
            return 1;
    }
    return 0;
}

void mt_pump_stop(struct mt_pump *p, volatile u8 *fb, struct mt_wave *w)
{
    u32 t0 = E_DTCN0;
    if (!p->on)
        return;
    if (p->group || p->byte || p->want > p->bar) {
        for (u32 k = 0; k < STOP_SPINS && E_DTCN0 - t0 < MT_PUMP_STOP_MS * E_TICKS_MS; k++)
            if (mt_pump_step(p, fb, w, 1))
                break;
    }
    p->on = 0;
}

static u32 cap12(u32 ticks)
{
    u32 v = ticks / (E_TICKS_MS / 100u);
    return v > 0xFFFu ? 0xFFFu : v;
}

u32 mt_pump_word(const struct mt_pump *p)
{
    return (p->frames > 255u ? 255u : p->frames) << 24 | cap12(p->longest) << 12 | cap12(p->shortest);
}
