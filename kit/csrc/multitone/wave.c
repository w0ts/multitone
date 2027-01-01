/* The boot wave's shape (wave.h). Integer only; -3..3 rows round the centre for any argument. Stage 1 runs it from its
 * services chunk (scripts/gen_multitone_code.py), a guest from its own image. */

#include "wave.h"

typedef uint32_t u32;
typedef int32_t s32;
typedef uint8_t u8;

static const u8 quarter[65] = {                         /* 127 sin(pi/2 * i/64), rounded */
    0, 3, 6, 9, 12, 16, 19, 22, 25, 28, 31, 34, 37, 40, 43, 46, 49, 51, 54, 57, 60, 63, 65, 68, 71, 73, 76, 78, 81, 83, 85,
    88, 90, 92, 94, 96, 98, 100, 102, 104, 106, 107, 109, 111, 112, 113, 115, 116, 117, 118, 120, 121, 122, 122, 123, 124,
    125, 125, 126, 126, 126, 127, 127, 127, 127};

static s32 sine(u32 p)
{
    u32 h = p & 127u;
    s32 v = quarter[h > 64u ? 128u - h : h];
    return p & 128u ? -v : v;
}

u32 mt_wave_col(u32 x, u32 shape, u32 morph, u32 phase)
{
    u32 p = 8u * x + phase;
    s32 v;
    if (x < MT_WAVE_X0 || x >= MT_WAVE_X1)
        return 0;
    if (morph > 255u)
        morph = 255u;
    if (shape == MT_WAVE_PM) {
        v = sine(p + (u32)((s32)(morph * 102u / 255u) * sine(2u * p) / 127));
    } else if (morph == 255u) {                         /* the full square: nothing between its two levels */
        v = p & 128u ? -127 : 127;
    } else {                                            /* driven harder and cut off: the flanks steepen */
        v = sine(p) * 256 / (s32)(256u - morph);
        v = v > 127 ? 127 : v < -127 ? -127 : v;
    }
    return 1u << (u32)(8 + (3 * v + (v >= 0 ? 63 : -63)) / 127);
}

u32 mt_wave_morph(u32 shape, u32 pct)
{
    u32 d = pct < 20u ? 0u : pct > 100u ? 80u : pct - 20u;
    if (shape == MT_WAVE_PM)
        return d >= 10u ? 255u : d * 255u / 10u;
    return d * 255u / 80u;
}

void mt_wave_draw(mt_wave_group send, volatile u8 *fb, struct mt_wave *w, u32 pct, u32 whole)
{
    u32 shape = w->shape, phase = w->phase, morph = mt_wave_morph(shape, pct);
    if (!fb)
        return;
    w->drawn++;
    for (u32 page = 0; page < 2u; page++) {             /* page 1: rows 48..55, page 0: 56..63 */
        u32 sh = page ? 0u : 8u, keep = MT_WAVE_KEEP >> sh & 0xFFu;
        for (u32 col = whole ? 0u : MT_WAVE_X0; col < (whole ? 128u : MT_WAVE_X1); col += 8u) {
            u8 b[8];
            for (u32 k = 0; k < 8u; k++) {
                volatile u8 *at = fb + page + 8u * (col + k);
                b[k] = (u8)((*at & keep) | mt_wave_col(col + k, shape, morph, phase) >> sh);
                *at = b[k];
            }
            send(col, page, b);
        }
    }
}

static u32 bar_byte(u32 x, u32 pct)
{
    if (x < BAR_X0 || x > BAR_X1)
        return 0;
    if (x == BAR_X0 || x == BAR_X1)
        return BAR_END;
    return x - BAR_X0 - 1u < pct ? BAR_FULL : BAR_EMPTY;
}

void mt_wave_bar(mt_wave_group send, volatile u8 *fb, u32 pct, u32 c0, u32 c1)
{
    for (u32 col = c0 & ~7u; col <= c1 && col < 128u; col += 8u) {
        u8 b[8];
        for (u32 k = 0; k < 8u; k++) {
            b[k] = (u8)bar_byte(col + k, pct);
            if (fb)
                fb[BAR_PAGE + 8u * (col + k)] = b[k];
        }
        send(col, BAR_PAGE, b);
    }
}

u32 mt_wave_due(struct mt_wave *w, u32 now, u32 least)
{
    u32 units = (now - w->t) / MT_WAVE_TICKS;
    if (units < least)
        return 0;
    w->phase += units;
    w->t += units * MT_WAVE_TICKS;
    return 1;
}

static u32 be32(const u8 *p)
{
    return (u32)p[0] << 24 | (u32)p[1] << 16 | (u32)p[2] << 8 | p[3];
}

u32 mt_wave_of(const u8 *sector, u32 named)
{
    static const char digiwerk[16] = "Digiwerk";
    if (!sector)
        return MT_WAVE_SQUARE;
    if (!named) {                                       /* {the tunnel, 175 frames} on stock */
        const u8 *site = sector + MT_WAVE_SITE % 512u;
        return be32(site) != 0x400D39EAu && be32(site + 4) == 175u ? MT_WAVE_PM : MT_WAVE_SQUARE;
    }
    const u8 *rec = sector + 128;                       /* its body at 8: number, flags (10, 11), ... the name at 32 */
    if (rec[11])
        return rec[11] < MT_WAVE_SHAPES ? rec[11] : MT_WAVE_SQUARE;
    for (u32 i = 0; i < 16u; i++)
        if (rec[32 + i] != (u8)digiwerk[i])
            return MT_WAVE_SQUARE;
    return MT_WAVE_PM;
}
