/* cv_fill, shared by Wishes' pages (csrc/waverider/page.c) and stage 1's install box (csrc/multitone/s1ipbox.c).
 * Included once, where u32 is defined. */

/* cv_fill (2026-11-17, the User's CPU with notes held: our pages' clears were one stock SET_PIXEL call a pixel, 6,912 for
 * a page): a rectangle of stock's canvas set (ON bit 0 set) or cleared, a column word at a time. The canvas as stock's
 * SET_PIXEL 0x40113e70 reads it: +4 width, +8 height, +12 longs a column, +16 the bits; pixel (x, y) is bit
 * 31 - (y & 31) of long x * stride + (y >> 5). Clipped exactly as SET_PIXEL clips a pixel (0 <= x < width,
 * 0 <= y < height): the same pixels as calling it for every (x, y) of the rectangle, in any order. */
void cv_fill(void *cv, int x0, int y0, int x1, int y1, int on)
{
    const int *h = (const int *)cv;
    int w = h[1], ht = h[2], stride = h[3];
    u32 *bits = (u32 *)h[4];
    if (x0 < 0)
        x0 = 0;
    if (y0 < 0)
        y0 = 0;
    if (x1 >= w)
        x1 = w - 1;
    if (y1 >= ht)
        y1 = ht - 1;
    if (x0 > x1 || y0 > y1)
        return;
    int k0 = y0 >> 5, k1 = y1 >> 5;
    for (int k = k0; k <= k1; k++) {
        u32 lo = k == k0 ? (u32)(y0 & 31) : 0u, hi = k == k1 ? (u32)(y1 & 31) : 31u;
        u32 m = (0xFFFFFFFFu >> lo) & ~(hi == 31u ? 0u : 0xFFFFFFFFu >> (hi + 1u));
        u32 *p = bits + x0 * stride + k;
        if (on & 1)
            for (int x = x0; x <= x1; x++, p += stride)
                *p |= m;
        else
            for (int x = x0; x <= x1; x++, p += stride)
                *p &= ~m;
    }
}
