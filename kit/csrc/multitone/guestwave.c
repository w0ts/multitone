/* The boot wave while a guest starts (wave.h; spec/boot-screen.md section 5): 30 frames a second, as stock's own
 * start-up animation runs. Wishes skips that animation (the skip flag forced: dnfw.waverider.coldfire NOINTRO), so its
 * task's memory, its timer and its tick semaphore stand unused from there until the UI task starts. On a boot whose
 * decision point drew the guest's frame, and on no other, this runs a task of ours in their place:
 *
 *   mt_wave_start   the boot routine, right after stock's skipped animation start (guestbar.S mt_wave_intro): the task
 *                   created and started as 0x400d3920 creates stock's (priority 7, over the boot task's 1: the higher
 *                   number runs first; the stack 0x42c42624, 16 KiB), PIT3 at 30 Hz with stock's own interrupt
 *                   (0x400d2ca4: it posts the tick semaphore, nothing else)
 *   the task        a tick, a frame (msg.c mt1_wave_frame: the bar when it grew, the wave): a task, so stock's panel
 *                   mutex is used as stock uses it; no frame when stock's UART ring is not nearly empty: it never waits
 *                   for the panel. While it runs, mt1_bar only says how far the bar is
 *   mt_wave_end     the UI task, before stock's own wait for the animation (0x4002ed50, guestbar.S mt_wave_wait): the
 *                   task woken at once, its timer off, its end awaited: from there the screen is the UI's alone
 *
 * At most MT_WAVE_FRAMES frames (30 s): a start that hangs leaves the bar's own steps. */

#include "s1.h"
#include "progress.h"
#include "wave.h"

typedef uint32_t u32;
typedef uint8_t u8;

#define MT_WAVE_FRAMES 900u
#define SEM_INIT    ((void (*)(void *, u32))0x40001398u)
#define SEM_POST    ((void (*)(void *))0x4000155Cu)
#define SEM_PEND    ((void (*)(void *))0x4000141Au)                  /* as 0x400d39da's own wait */
#define TASK_MAKE   ((void (*)(void *, void (*)(void), u32, void *, u32))0x400012C8u)
#define TASK_START  ((void (*)(void *))0x40001314u)
#define TICK        ((void *)0x42C42614u)                            /* stock's: made by 0x400d3920 just before */
#define TCB         ((void *)0x42C46624u)
#define STACK       ((void *)0x42C42624u)
#define STACK_SIZE  0x4000u
#define TICK_ISR    0x400D2CA4u
#define VECTOR_208  (*(volatile u32 *)0x40000340u)
#define ICR3        (*(volatile u8 *)0xFC050050u)                    /* INTC2: PIT3's level, its mask cleared / set */
#define CIMR2       (*(volatile u8 *)0xFC05001Du)
#define SIMR2       (*(volatile u8 *)0xFC05001Cu)
#define PPMCR0      (*(volatile u8 *)0xFC04002Du)                    /* PIT3's clock on */
#define PCSR3       (*(volatile uint16_t *)0xFC08C000u)
#define PMR3        (*(volatile uint16_t *)0xFC08C002u)

extern struct mt1_msg mt1_msg;

u32 mt_wave_done[4] __attribute__((section(".data"))) = {0};        /* a semaphore of stock's kernel (8 B used) */
u32 mt_wave_stop __attribute__((section(".data"))) = 0;
u32 mt_wave_ran __attribute__((section(".data"))) = 0;              /* 1: the task was started this boot */
u32 mt_wave_frames __attribute__((section(".data"))) = 0;

static void wave_task(void)
{
    while (mt_wave_frames < MT_WAVE_FRAMES) {
        SEM_PEND(TICK);
        if (mt_wave_stop)
            break;
        mt_wave_frames++;
        mt1_wave_frame(mt_wave_want);
    }
    if (VECTOR_208 == TICK_ISR) {                        /* (the UI's display start sets its own later) */
        PCSR3 = 0;
        SIMR2 = 16u;
    }
    mt_wave_task = 0;
    SEM_POST(mt_wave_done);
    for (;;)                                            /* a task never returns (as stock's) */
        SEM_PEND(TICK);
}

void mt_wave_start(void)
{
    if (!mt_guest_drew() || mt_wave_ran)
        return;
    SEM_INIT(mt_wave_done, 0);
    mt_wave_want = mt1_msg.bar;
    mt_wave_task = 1;
    mt_wave_ran = 1;
    TASK_MAKE(TCB, wave_task, 7u, STACK, STACK_SIZE);
    TASK_START(TCB);
    VECTOR_208 = TICK_ISR;                               /* as 0x400d398c..0x400d39d2 */
    ICR3 = 3u;
    CIMR2 = 16u;
    PPMCR0 = 35u;
    PCSR3 = 0x0936u;
    PMR3 = 0x2191u;
    PCSR3 = PCSR3 | 9u;
}

void mt_wave_end(void)
{
    if (!mt_wave_ran || mt_wave_stop)
        return;
    mt_wave_stop = 1;
    SEM_POST(TICK);
    SEM_PEND(mt_wave_done);
}
