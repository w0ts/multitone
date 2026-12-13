/* Multitone: the chain without the reset (docs/design/multitone/multitone-nobs.md). Stage 1 calls mt_nobs at the end of a chain,
 * after the root write, instead of going straight to our soft reset. When the root asks for it (MT1_ROOT_NOBS) and the
 * staged guest allows it, it puts back what the host started before the decision point (the inventory, the design's
 * 2.3), turns the data cache off as the bootstrap leaves it, and hands over to the kernel's boot (kernel.c
 * mt_boot_staged: copy, patch, jump), as mt_init does after the reset. The bootstrap's second pass and the kernel's two
 * CRCs are not run. It returns only when it did not jump (MT_NOBS_*): stage 1 then takes the reset route as before.
 *
 * Which guests: only one whose start-up is stock 1.12's byte for byte (nobs_ref.h: the entry through the return after
 * main's call and the routines it runs before main), the platform loader's call at 0x4000053e the only difference
 * allowed. That start-up rewrites every register the host wrote before the decision point before it uses it (the
 * design's 3; the emulator's P-N1/P-N3 check it on every build).
 *
 * The order (the design's 3): interrupts off at the CPU, EPORT IRQ2 (level 7: the SR cannot hold it off), every
 * interrupt source masked, the eDMA stopped and idle (bounded), UART8's transmitter empty (bounded), the UARTs reset
 * and set up again exactly as the 1.12 bootstrap leaves them (0x80000926.., 0x8000098e..: stock's start-up writes four
 * bytes to the panel through UART8 before it sets UART8 up itself), the timers, DSPI1 and the eSDHC's interrupts
 * stopped. Then, on a stack reached through the DDR's uncached alias, CACR = the bootstrap's value with the three
 * "invalidate" bits (the dirty lines are dropped, not pushed: everything kept is already in RAM, written through the
 * uncached alias), ACR0 = ACR1 = 0, and the kernel's boot runs with the data cache off. MCF5441x register names: the
 * design's 2.1. */

#include "s1.h"
#include "nobs_ref.h"

typedef uint32_t u32;
typedef uint16_t u16;
typedef uint8_t u8;

uint32_t mt_check_staged(const struct mt_mark *m);                /* kernel.c */
void mt_boot_staged(const struct mt_mark *m) __attribute__((noreturn));
void mt1_keep(void);                                              /* stage1.c: the stamps, through the alias */
extern struct mt1_state mt1_state;

#define R8(a)        (*(volatile u8 *)(a))
#define R16(a)       (*(volatile u16 *)(a))
#define R32(a)       (*(volatile u32 *)(a))
#define DTCN0        R32(0xFC07000Cu)

#define EPORT        0xFC090000u            /* EPPAR (16 bit) +0, EPIER +3, EPFR +6 (stock's IRQ2 handler clears it) */
#define INTC_INTFRCH 0x10u
#define INTC_INTFRCL 0x14u
#define INTC_SIMR    0x1Cu
#define SIMR_ALL     0x40u                  /* "mask all": the bootstrap's own write (0x80003d7e) */
#define EDMA         0xFC044000u            /* CERQ +0x19, CEEI +0x1B, CINT +0x1C, CERR +0x1D, CDNE +0x1F */
#define EDMA_ALL     0x40u
#define TCD_CSR(ch)  (0xFC045000u + (u32)(ch) * 0x20u + 0x1Eu)
#define CSR_ACTIVE   0x40u
#define UMR          0x00u
#define UCSR         0x04u                  /* USR when read: TxEMP bit 3 */
#define UCR          0x08u
#define UIMR         0x14u
#define UBG2         0x1Cu
#define USR_TXEMP    0x08u
#define DSPI1        0xFC03C000u            /* MCR +0, SR +0x2C, RSER +0x30 */
#define ESDHC        0xFC0CC000u            /* IRQSTAT +0x30, IRQSIGEN +0x38 */
#define SPINS        200000u                /* a bounded wait: about 1.5 ms at the core's clock [I]; then the reset */

/* CACR as the 1.12 bootstrap hands over (0x0008C000, docs/design/multitone/multiboot.md U1) + invalidate the data cache (bit 24),
 * the branch cache (bit 18) and the instruction cache (bit 8), the bits stock's own 0xa50ce100 sets [I: the bit
 * names are the MCF5441x manual's as recalled, not in the repo] */
#define CACR_BOOT_INV 0x0104C100u

static const u32 intc[3] = {0xFC048000u, 0xFC04C000u, 0xFC050000u};
static const u8 dma_ch[5] = {34u, 35u, 36u, 37u, 59u};              /* the TCDs the host set up (UART8/9, eSDHC) */
static const u32 pits[2] = {0xFC080000u, 0xFC088000u};             /* PIT0 (the RTOS tick), PIT2 */
static const u32 dtims[2] = {0xFC074000u, 0xFC078000u};            /* DTIM1, DTIM2 (DTIM0: the bootstrap's counter) */
/* the UARTs as the 1.12 bootstrap leaves them: base, UIMR, UBG2 (UMR1 0x13, UMR2 0x07, UCSR 0xDD for both; UBG1 is
 * never written, by the bootstrap or stock) */
static const u32 uarts[2][3] = {{0xEC070000u, 0x02u, 0x1Au}, {0xEC074000u, 0x00u, 0x84u}};

struct mt_mark nobs_mark __attribute__((section(".data"), aligned(4))) = {0};
static u32 nobs_stack[256] __attribute__((section(".data"), aligned(16))) = {0};

/* the guest's start-up against stock 1.12's, byte for byte (the platform loader's call allowed) -> 1 equal */
static int startup_is_stock(const u8 *img, u32 len)
{
    for (u32 k = 0; k < sizeof nobs_ranges / sizeof nobs_ranges[0]; k++) {
        const struct nobs_range *r = &nobs_ranges[k];
        u32 off = r->va - MT_IMAGE;
        if (off > len || r->len > len - off)
            return 0;
        for (u32 i = 0; i < r->len; i++) {
            u32 va = r->va + i;
            if (va >= NOBS_CALLS_VA && va < NOBS_CALLS_VA + NOBS_CALLS_LEN)
                continue;
            if (img[off + i] != nobs_ref[r->off + i])
                return 0;
        }
    }
    const u8 *c = img + (NOBS_CALLS_VA - MT_IMAGE);
    int st = 1, ld = 1;
    for (u32 i = 0; i < NOBS_CALLS_LEN; i++) {
        st &= c[i] == nobs_calls_stock[i];
        ld &= c[i] == nobs_calls_loader[i];
    }
    return st || ld;
}

static void uart_as_bootstrap(const u32 *u)
{
    u32 b = u[0];
    R8(b + UIMR) = 0;
    R8(b + UCR) = 0x20;                     /* reset the receiver, the transmitter, the error status, the mode pointer */
    R8(b + UCR) = 0x30;
    R8(b + UCR) = 0x40;
    R8(b + UCR) = 0x10;
    R8(b + UIMR) = (u8)u[1];
    R8(b + UCSR) = 0xDD;
    R8(b + UMR) = 0x13;
    R8(b + UMR) = 0x07;
    R8(b + UBG2) = (u8)u[2];
    R8(b + UCR) = 0x01;                     /* the receiver on, then the transmitter */
    R8(b + UCR) = 0x04;
}

/* -> 0, or why it stopped (then the reset route) */
static u32 quiesce(void)
{
    R8(EPORT + 3) = 0;                      /* IRQ2 (level 7) first */
    R8(EPORT + 6) = 0xFF;
    R16(EPORT) = 0;
    for (u32 k = 0; k < 3u; k++) {
        R8(intc[k] + INTC_SIMR) = SIMR_ALL;
        R32(intc[k] + INTC_INTFRCH) = 0;
        R32(intc[k] + INTC_INTFRCL) = 0;
    }
    R8(EDMA + 0x19) = EDMA_ALL;             /* no channel takes a request any more */
    for (u32 k = 0; k < sizeof dma_ch; k++) {
        u32 n = SPINS;
        while (R16(TCD_CSR(dma_ch[k])) & CSR_ACTIVE)
            if (!--n)
                return MT_NOBS_EDMA;
    }
    R8(EDMA + 0x1B) = EDMA_ALL;
    R8(EDMA + 0x1C) = EDMA_ALL;
    R8(EDMA + 0x1D) = EDMA_ALL;
    R8(EDMA + 0x1F) = EDMA_ALL;
    for (u32 n = SPINS; !(R8(uarts[0][0] + UCSR) & USR_TXEMP);)      /* UART8: the panel's last bytes out */
        if (!--n)
            return MT_NOBS_UART;
    uart_as_bootstrap(uarts[0]);
    uart_as_bootstrap(uarts[1]);
    for (u32 k = 0; k < 2u; k++) {
        R16(pits[k]) = 0x0004;              /* EN, PIE off; PIF cleared */
        R16(dtims[k]) = 0;                  /* stopped, the counter reset */
        R8(dtims[k] + 3) = 0x03;            /* DTER: CAP, REF cleared */
    }
    R32(DSPI1) = 0x80030C01u;               /* stock's MCR + HALT: FIFOs cleared, chip selects kept inactive */
    R32(DSPI1 + 0x30) = 0;
    R32(DSPI1 + 0x2C) = 0xDA0A0000u;        /* the status flags (write 1 to clear) */
    R32(ESDHC + 0x38) = 0;
    R32(ESDHC + 0x30) = 0xFFFFFFFFu;
    return 0;
}

/* the data cache off and dropped, on a stack reached uncached, then the kernel's boot: nothing written before this
 * through the cache is read after it */
static void __attribute__((noreturn, noinline)) tail(void)
{
    u32 sp = (u32)&nobs_stack[sizeof nobs_stack / 4u] + MT1_UC;
    __asm__ volatile("move.l %0,%%sp\n\t"
                     "move.l %1,%%d0\n\t"
                     "movec %%d0,%%cacr\n\t"
                     "nop\n\t"
                     "moveq #0,%%d0\n\t"
                     "movec %%d0,%%acr0\n\t"
                     "movec %%d0,%%acr1\n\t"
                     "nop\n\t"
                     "move.l %2,-(%%sp)\n\t"
                     "jsr mt_boot_staged\n"
                     "1:\tbra.s 1b\n"
                     :: "a"(sp), "i"(CACR_BOOT_INV), "a"(&nobs_mark) : "d0", "memory");
    __builtin_unreachable();
}

u32 mt_nobs(const struct mt_mark *m, u32 root_flags)
{
    if (!(root_flags & MT1_ROOT_NOBS))
        return MT_NOBS_OFF;
    if (m->base != 0x0112u)
        return MT_NOBS_BASE;
    if (!startup_is_stock((const u8 *)m->img_addr, m->img_len))
        return MT_NOBS_STARTUP;
    if (mt_check_staged(m))
        return MT_NOBS_CHECK;
    mt1_state.t_nobs = DTCN0;
    volatile u32 *d = (volatile u32 *)((u32)&nobs_mark + MT1_UC);
    for (u32 i = 0; i < sizeof *m / 4u; i++)
        d[i] = ((const u32 *)m)[i];
    __asm__ volatile("move.w #0x2700,%%sr" ::: "memory");
    u32 why = quiesce();
    if (why)
        return why;
    mt1_state.route = MT_ROUTE_NOBS;
    mt1_state.route_why = MT_NOBS_TAKEN;
    mt1_keep();
    tail();
}
