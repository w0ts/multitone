/* The boot wave while stage 1's early part loads a firmware (spec/boot-screen.md section 5; the User, 2027-01-01: "the
 * multitone waveform on boot is laggy", "should be at least 25" frames a second). No interrupt, no new register: every
 * loop of the loading (the +Drive's words, the two checksums, the unpacker) calls mt_pump_step about every 20..60 us. A
 * call puts at most two bytes into UART8's transmitter when it is free and never waits for it. A frame's groups go out
 * as soon as the last frame is shown, its show on a grid of 1/30 s: the shows are even however the loading steps fall.
 * In stage 1's services chunk (no data there: the state is the kernel's, s1early.c). */
#ifndef MT_WAVEPUMP_H
#define MT_WAVEPUMP_H

#include "wave.h"

#define MT_PUMP_TICKS   4400000u                /* DMA timer 0 (132 MHz): 1/30 s */
#define MT_PUMP_STOP_MS 40u                     /* mt_pump_stop's bound: a whole frame is 18..27 ms on the wire */

struct mt_pump {
    volatile uint32_t on;                       /* 1: the glass and the transmitter are the pump's */
    volatile uint32_t want;                     /* the bar's percent asked for (msg.c mt1_bar) */
    uint32_t bar;                               /* ... on the glass */
    uint32_t pct;                               /* ... of the wave under way */
    uint32_t group, byte;                       /* the group under way (28 of the wave, then the bar's), its next byte */
    uint32_t col, end;                          /* the bar's groups: the next column, the last */
    uint32_t due;                               /* the clock of the next show */
    uint32_t t_show, frames, longest, shortest; /* measured: the last show's clock, shows, the gaps between them */
};

/* the whole frame just shown at BAR percent: from here the pump draws into FB (1,024 B, never 0) and sends */
void mt_pump_start(struct mt_pump *p, struct mt_wave *w, uint32_t bar);
/* at most two bytes; NOW: the show as soon as its groups are out. -> 1 when this call sent the show */
uint32_t mt_pump_step(struct mt_pump *p, volatile uint8_t *fb, struct mt_wave *w, uint32_t now);
/* the frame under way finished at once (its bar the last one asked for) and the pump off: bounded, 40 ms */
void mt_pump_stop(struct mt_pump *p, volatile uint8_t *fb, struct mt_wave *w);
/* the measurement in a word: shows (8 bits), longest, shortest gap (12 bits each, 1/100 ms; the most: 40.95 ms or more) */
uint32_t mt_pump_word(const struct mt_pump *p);

/* s1early.c (the kernel's half) */
extern struct mt_pump mt1_pump_st;
void mt1_pump_start(uint32_t bar);

#endif
