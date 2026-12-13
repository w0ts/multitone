/* A sample's identity, the Multitone standard: the Digitakt II's own (lookup3_dt2.h). */
#include "lookup3_dt2.h"

#define ROT(x, k) (((x) << (k)) | ((x) >> (32u - (k))))

static mt_u32 be32(const mt_u8 *p)
{
    return (mt_u32)p[0] << 24 | (mt_u32)p[1] << 16 | (mt_u32)p[2] << 8 | p[3];
}

static void put32(mt_u8 *p, mt_u32 v)
{
    p[0] = (mt_u8)(v >> 24);
    p[1] = (mt_u8)(v >> 16);
    p[2] = (mt_u8)(v >> 8);
    p[3] = (mt_u8)v;
}

/* a += k0, b += k1, c += k2, then lookup3's mix() */
static void block(struct mt_l3 *s, const mt_u8 *k)
{
    mt_u32 a = s->a + be32(k), b = s->b + be32(k + 4), c = s->c + be32(k + 8);

    a -= c; a ^= ROT(c, 4);  c += b;
    b -= a; b ^= ROT(a, 6);  a += c;
    c -= b; c ^= ROT(b, 8);  b += a;
    a -= c; a ^= ROT(c, 16); c += b;
    b -= a; b ^= ROT(a, 19); a += c;
    c -= b; c ^= ROT(b, 4);  b += a;
    s->a = a;
    s->b = b;
    s->c = c;
}

void mt_l3_init(struct mt_l3 *s)
{
    s->a = s->b = s->c = MT_SID_STATE;
    s->held = 0;
}

void mt_l3_update(struct mt_l3 *s, const mt_u8 *p, mt_u32 n)
{
    while (n) {
        mt_u32 take;

        if (s->held == 12u) {                   /* more bytes follow a full hold: it is not the tail */
            block(s, s->hold);
            s->held = 0;
        }
        if (s->held == 0) {
            while (n > 12u) {                   /* straight from the caller's buffer, the last 1..12 kept */
                block(s, p);
                p += 12;
                n -= 12u;
            }
        }
        take = 12u - s->held;
        if (take > n)
            take = n;
        for (mt_u32 i = 0; i < take; i++)
            s->hold[s->held + i] = p[i];
        s->held += take;
        p += take;
        n -= take;
    }
}

mt_u32 mt_l3_value(const struct mt_l3 *s)
{
    mt_u8 k[12];
    mt_u32 a, b, c, i;

    if (s->held == 0)
        return s->c;                            /* nothing fed: c unmixed, as lookup3 and the DT2 */
    for (i = 0; i < 12u; i++)
        k[i] = i < s->held ? s->hold[i] : 0;    /* the tail word read big-endian, its missing low bytes zero */
    a = s->a + be32(k);
    b = s->b + be32(k + 4);
    c = s->c + be32(k + 8);
    c ^= b; c -= ROT(b, 14);
    a ^= c; a -= ROT(c, 11);
    b ^= a; b -= ROT(a, 25);
    c ^= b; c -= ROT(b, 16);
    a ^= c; a -= ROT(c, 4);
    b ^= a; b -= ROT(a, 14);
    c ^= b; c -= ROT(b, 24);
    return c;
}

mt_u32 mt_l3(const mt_u8 *p, mt_u32 n)
{
    struct mt_l3 s;

    mt_l3_init(&s);
    mt_l3_update(&s, p, n);
    return mt_l3_value(&s);
}

int mt_sid_header(mt_u8 h[64], mt_u32 channels, mt_u32 pcm_bytes, mt_u32 loop_start, mt_u32 loop_end,
                  mt_u32 loop_type)
{
    mt_u32 i;

    if ((channels != 1u && channels != 2u) || pcm_bytes % (2u * channels))
        return -1;
    for (i = 0; i < 64u; i++)
        h[i] = 0;
    h[1] = (mt_u8)(channels - 1u);
    put32(h + 4, pcm_bytes);
    put32(h + 8, MT_SID_RATE);
    put32(h + 12, loop_start);
    put32(h + 16, loop_end);
    h[20] = (mt_u8)loop_type;
    return 0;
}

int mt_sid_begin(struct mt_l3 *s, mt_u32 channels, mt_u32 pcm_bytes, mt_u32 loop_start, mt_u32 loop_end,
                 mt_u32 loop_type)
{
    mt_u8 h[64];

    if (mt_sid_header(h, channels, pcm_bytes, loop_start, loop_end, loop_type))
        return -1;
    mt_l3_init(s);
    mt_l3_update(s, h, sizeof h);
    return 0;
}

void mt_sid_feed(struct mt_l3 *s, const mt_u8 *pcm_be, mt_u32 n)
{
    mt_l3_update(s, pcm_be, n);
}

mt_u32 mt_sid_end(struct mt_l3 *s)
{
    static const mt_u8 zeros[MT_SID_TRAILER];

    mt_l3_update(s, zeros, sizeof zeros);
    return mt_l3_value(s) | 1u;
}

mt_u32 mt_sid_identity(const mt_u8 *pcm_be, mt_u32 pcm_bytes, mt_u32 channels, mt_u32 *size)
{
    struct mt_l3 s;

    if (mt_sid_begin(&s, channels, pcm_bytes, 0, 0, MT_SID_LOOP_NONE))
        return 0;
    mt_sid_feed(&s, pcm_be, pcm_bytes);
    if (size)
        *size = MT_SID_HEADER + pcm_bytes;
    return mt_sid_end(&s);
}
