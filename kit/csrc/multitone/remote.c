/* REMOTE CONTROL, one setting for every firmware in Multitone's slots: remote.h says what, spec/remote-control.md why. Plain C of
 * the UI task; no interrupt, no wait of its own. Not the kernel's: stage 1 only reads the sector (guestrx.c rx_remote). */
#include "remote.h"

#ifndef MT_RC_HOST
#include "guest.h"
#define MT_RC_READ(b)  (((int (*)(uint32_t, uint32_t, void *))0x4012C87Au)(MT_RC_SECTOR, 512u, b))
#define MT_RC_WRITE(b) (((int (*)(uint32_t, uint32_t, const void *))0x4012CA60u)(MT_RC_SECTOR, 512u, b))
#define MT_RC_DRIVE()  (*(volatile uint32_t *)0x4461C68Cu && *(volatile uint32_t *)0x4461C6B0u >= 0x5D8000u)
#define MT_RC_GUEST()  mt_guest_booted(0)
#endif
#define D_ __attribute__((section(".data")))
#define WANT_RESET 3u                                    /* (MT_RC_ON, MT_RC_OFF: those values) */

uint32_t mt_remote_state D_ = 0, mt_remote_want D_ = 0;

static uint32_t sum(const uint32_t *w)                   /* CRC-32 of the sector's bytes 0..507, high byte of a word first */
{
    uint32_t c = 0xFFFFFFFFu;
    for (uint32_t i = 0; i < MT_RC_CRC_AT; i++) {
        c ^= w[i / 4u] >> (24u - 8u * (i & 3u)) & 0xFFu;
        for (uint32_t k = 0; k < 8u; k++)
            c = c >> 1 ^ (0xEDB88320u & (0u - (c & 1u)));
    }
    return ~c;
}

/* -> -1 cannot be read; 0 none, or broken; else its version (a check that holds is the same in every version) */
static int look(uint32_t *w)
{
    uint32_t tries = 3;                                  /* (one failed read must not turn a shared OFF into the firmware's own ON) */
    if (!MT_RC_DRIVE())
        return -1;
    while (MT_RC_READ(w))
        if (!--tries)
            return -1;
    if (w[0] != MT_RC_MAGIC || w[MT_RC_CRC_AT / 4u] != sum(w))
        return 0;
    return w[1] == MT_RC_VERSION ? 1 : 2;
}

uint32_t mt_remote_get(void *buf)
{
    const uint32_t *w = buf;
    return look(buf) == 1 && (w[2] == MT_RC_ON || w[2] == MT_RC_OFF) ? w[2] : MT_RC_NEVER;
}

int mt_remote_put(uint32_t value, void *buf)
{
    uint32_t *w = buf;
    int v = look(w);
    if (v < 0 || v > 1)
        return -1;
    if (v == 0) {
        if (value == MT_RC_NEVER)
            return 0;
        for (uint32_t i = 0; i < 128u; i++)
            w[i] = 0;
        w[0] = MT_RC_MAGIC;
        w[1] = MT_RC_VERSION;
    } else if (w[2] == value) {
        return 0;
    }
    w[2] = value;
    w[MT_RC_CRC_AT / 4u] = sum(w);
    return MT_RC_WRITE(w) ? -1 : 0;
}

uint32_t mt_remote_load(void *buf, uint32_t own)
{
    if (!mt_remote_want)                                 /* (the row turned before this: that counts) */
        mt_remote_state = MT_RC_GUEST() ? mt_remote_get(buf) : MT_RC_NEVER;
    return mt_remote_state == MT_RC_NEVER ? own != 0u : mt_remote_state == MT_RC_ON;
}

uint32_t mt_remote_turn(uint32_t on, uint32_t shown)
{
    uint32_t same = !on == !shown;
    if (!MT_RC_GUEST())
        return same ? MT_RC_NOTHING : MT_RC_OWN;
    if (same && mt_remote_state != MT_RC_NEVER)
        return MT_RC_NOTHING;
    mt_remote_state = mt_remote_want = on ? MT_RC_ON : MT_RC_OFF;
    return MT_RC_SHARED;
}

void mt_remote_reset(void)
{
    if (!MT_RC_GUEST())
        return;
    mt_remote_state = MT_RC_NEVER;
    mt_remote_want = WANT_RESET;
}

uint32_t mt_remote_poll(void *buf)
{
    uint32_t want = mt_remote_want;
    if (!want || !MT_RC_DRIVE())
        return 0;
    mt_remote_want = 0;
    if (!mt_remote_put(want == WANT_RESET ? MT_RC_NEVER : want, buf))
        return 0;
    mt_remote_state = MT_RC_NEVER;                       /* (what a start would find: the firmware's own counts) */
    return want != WANT_RESET;
}
