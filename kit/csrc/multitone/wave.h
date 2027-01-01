/* The boot wave (spec/boot-screen.md section 5; the User, 2027-01-01): a small wave under the boot frame's text, in the
 * place and with the movement another firmware's own start screen uses, so that a boot from one to the other looks like
 * one picture: rows 53..59 (centre 56), columns 8..119, one pixel a column, 32 pixels a period, 10/256 of a period a
 * 30th of a second. wave.c also draws the bar above it: what it touches it is handed (the frame on the glass, the wave's
 * state, the group sender); no data of its own, every loop's count bounded. */
#ifndef MT_WAVE_H
#define MT_WAVE_H

#include <stdint.h>

#define MT_WAVE_SQUARE  0u                      /* a sine driven to a full square as the bar fills (the default) */
#define MT_WAVE_PM      1u                      /* a sine phase-modulated at twice its rate, the depth growing (Digiwerk) */
#define MT_WAVE_SHAPES  2u
#define MT_WAVE_ROW     53u                     /* its top row; 7 rows */
#define MT_WAVE_X0      8u
#define MT_WAVE_X1      120u                    /* one past its last column */
#define MT_WAVE_STEP    10u                     /* phase a frame, 30 frames a second */
#define MT_WAVE_BYTES   281u                    /* a wave on the wire: 28 groups, a show */
#define MT_WAVE_KEEP    0xF01Fu                 /* of rows 48..63 (bit n = row 48 + n): what is not the wave's */

/* the record's spare[0] (progress.h): the tag 'W', the shape, the phase; 0 from a stage 1 without the wave */
#define MT_WAVE_TAG     0x57u
#define MT_WAVE_WORD(shape, phase) (MT_WAVE_TAG << 24 | ((shape) & 0xFFu) << 16 | ((phase) & 0xFFu))

/* the boot frame's bar (msg.c): page 4 alone, rows 24..31 */
#define BAR_PAGE    4u
#define BAR_END     0xFFu                       /* bit n = row 24 + n */
#define BAR_EMPTY   0x81u                       /* rows 24, 31 */
#define BAR_FULL    0xBDu                       /* rows 24, 26..29, 31 */
#define BAR_X0      13u
#define BAR_X1      114u
#define BAR_BYTES   141u                        /* a bar on the wire: 14 groups, a show */

struct mt_wave {                                /* msg.c: the wave on the glass */
    volatile uint32_t shape, phase;
    volatile uint32_t drawn;                    /* waves sent */
};
extern struct mt_wave mt_wave;

typedef void (*mt_wave_group)(uint32_t col, uint32_t page, const uint8_t *b8);

/* column X: bit n = row 48 + n, one bit in 53..59; 0 outside the wave's columns. MORPH 0..255 (more counts as 255) */
uint32_t mt_wave_col(uint32_t x, uint32_t shape, uint32_t morph, uint32_t phase);
/* the morph at PCT of the bar: the square's over 20..100 %, the other's over stage 1's own 20..30 % */
uint32_t mt_wave_morph(uint32_t shape, uint32_t pct);
/* the wave W at PCT into FB (the frame on the glass, 1,024 B: a byte page + 8 * column), the rest of its two pages kept,
 * and its groups through SEND; WHOLE: both pages from edge to edge (a new frame). FB 0: nothing */
void mt_wave_draw(mt_wave_group send, volatile uint8_t *fb, struct mt_wave *w, uint32_t pct, uint32_t whole);
/* the bar at PCT: the groups that hold columns C0..C1, into FB (0: only sent) and through SEND */
void mt_wave_bar(mt_wave_group send, volatile uint8_t *fb, uint32_t pct, uint32_t c0, uint32_t c1);
/* one group of each: 8 columns from COL, into FB (the bar's: 0 allowed) and B, nothing sent */
void mt_wave_cells(volatile uint8_t *fb, const struct mt_wave *w, uint32_t morph, uint32_t col, uint32_t page, uint8_t *b);
void mt_wave_bar_cells(volatile uint8_t *fb, uint32_t pct, uint32_t col, uint8_t *b);
/* stage 1: the shape of a slot. NAMED: SECTOR is the slot's header sector, its MTID record (at 128) valid: the
 * identity's flags, low byte, when they name a shape; else Digiwerk by its name. Not NAMED: SECTOR is the sector of its
 * image that holds MT_WAVE_SITE, stock's start-animation entry, which points elsewhere in Digiwerk (before it had an
 * identity). SECTOR 0 (not read): the default */
uint32_t mt_wave_of(const uint8_t *sector, uint32_t named);
#define MT_WAVE_SITE    (0x4028C694u - 0x40000400u)

/* guestwave.c (a guest) */
extern volatile uint32_t mt_wave_task, mt_wave_want;   /* 1: its task draws, the bar to WANT percent */
void mt_wave_start(void);                       /* guestbar.c: the guest's first frame is drawn */
void mt_wave_intro(uint32_t skip);              /* in place of stock's (skipped) start of its animation, 0x400d3920 */
void mt_wave_end(void);                         /* guestbar.S mt_wave_wait: the UI task is about to draw */
uint32_t mt1_wave_frame(uint32_t pct);          /* msg.c: one frame from the task, never a wait -> 1 when it was sent */

#endif
