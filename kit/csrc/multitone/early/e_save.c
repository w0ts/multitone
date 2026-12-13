/* The early drivers' declared registers (early.h; docs/design/multitone/nobs2.md 2.6): read once before anything is
 * written (e_save), the bus pins and port E written back in a fixed order after the +Drive's park (e_restore), then
 * read again and compared (e_check). The eSDHC itself is read only by e_mmc, once its clock is on (a module whose clock
 * is off is never read), and put back by e_mmc_park (its RSTA, then its clock off): the bootstrap never touches it,
 * so its entry state is its reset state (e_mmc's sd_entry against sd_park). Plus the clock the waits use. */

#include "early.h"

typedef uint32_t u32;

struct e_regs e_before __attribute__((section(".data"))) = {0};
struct e_regs e_after __attribute__((section(".data"))) = {0};
uint8_t e_sd_offs[E_SD_NREGS] __attribute__((section(".data"))) = {
    0x00, 0x04, 0x08, 0x0C, 0x10, 0x14, 0x18, 0x1C,          /* DSADDR, BLKATTR, CMDARG, XFERTYP, CMDRSP0..3 */
    0x24, 0x28, 0x2C, 0x30, 0x34, 0x38, 0x3C, 0x40, 0x44,    /* PRSSTAT .. WML (0x20 DATPORT never: a read pops) */
    0xC0, 0xFC                                               /* VENDOR, HOSTVER */
};
u32 e_clock_ok __attribute__((section(".data"))) = 0;

#define SPINS_PER_MS_CAP  100000u        /* the clock running: a backstop only (a poll reads DTCN0: >= 10 ns) */
#define SPINS_PER_MS_STOP 200u           /* the clock still (an emulator without the bootstrap's timer) */

static uint32_t pars[6] __attribute__((section(".data"))) = {E_PAR_4D, E_PAR_4E, E_PAR_4F, E_PAR_50, E_PAR_51, E_PAR_54};

void e_snap(struct e_regs *r)
{
    r->t = E_DTCN0;
    r->ppmhr0 = E_R32(E_PPMHR0);
    r->ppmlr0 = E_R32(E_PPMLR0);
    for (u32 k = 0; k < 6u; k++)
        r->par[k] = E_R8(pars[k]);
    r->port[0] = E_R8(E_PDDR_C);
    r->port[1] = E_R8(E_PDDR_D);
    r->port[2] = E_R8(E_PODR_D);
    r->port[3] = E_R8(E_PDDR_E);
    r->port[4] = E_R8(E_PODR_E);
    r->port[5] = E_R8(E_PPDSDR_E);
    r->usr8 = E_R8(E_U8_USR);
    r->uisr8 = E_R8(E_U8_UISR);
}

void e_clock_probe(void)
{
    u32 t0 = E_DTCN0;
    e_clock_ok = 0;
    for (u32 n = 0; n < 2000u; n++)
        if (E_DTCN0 != t0) {
            e_clock_ok = 1;
            return;
        }
}

int e_elapsed(u32 t0, u32 *spins, u32 ms)
{
    u32 s = ++*spins;
    if (!e_clock_ok)
        return s > ms * SPINS_PER_MS_STOP;
    return E_DTCN0 - t0 >= ms * E_TICKS_MS || s > ms * SPINS_PER_MS_CAP;
}

void e_idle(void)
{
    e_keys_poll();
}

void e_save(void)
{
    e_snap(&e_before);
}

/* the shared bus' pins, then port E bit 4 (the switch), as e_before holds them; only the bits our drivers change */
void e_restore(void)
{
    E_R8(E_PAR_4E) = (uint8_t)e_before.par[1];
    E_R8(E_PAR_50) = (uint8_t)e_before.par[3];
    E_R8(E_PAR_54) = (uint8_t)e_before.par[5];
    E_R8(E_PAR_51) = (uint8_t)e_before.par[4];
    if (e_before.port[4] & E_BUS_BIT)                   /* stock's own way to move the bit (0x401328c4) */
        E_R8(E_PPDSDR_E) = E_BUS_BIT;
    else
        E_R8(E_PCLRR_E) = (uint8_t)~E_BUS_BIT;
    E_R8(E_PDDR_E) = (uint8_t)((E_R8(E_PDDR_E) & ~E_BUS_BIT) | (e_before.port[3] & E_BUS_BIT));
}

u32 e_check(void)
{
    e_snap(&e_after);
    u32 m = 0;
    for (u32 k = 0; k < 6u; k++)
        if (e_after.par[k] != e_before.par[k])
            m |= 1u << k;                               /* E_DIFF_PAR4D .. E_DIFF_PAR54 */
    for (u32 k = 0; k < 5u; k++)
        if (e_after.port[k] != e_before.port[k])
            m |= 1u << (6u + k);                        /* E_DIFF_PDDR_C .. E_DIFF_PODR_E */
    if ((e_after.ppmhr0 ^ e_before.ppmhr0) & E_SD_GATE_BIT)
        m |= E_DIFF_GATE;
    return m;
}
