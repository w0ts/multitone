/* Early driver 3: the +Drive, READ ONLY (docs/design/multitone/nobs2.md 2.4; the User, 2026-11-28, option D: the early
 * path never writes the +Drive). The eSDHC by polling: no interrupt, no eDMA channel, no semaphore. Stock's own
 * bring-up (0x4012be52..0x4012c3b4 [R]), step by step, with its own register values, minus: the pin check (stock's own
 * runs later, on the pins we put back), the IRQ3 pin (0xEC09404D: never written), the interrupt set-up, the bus test
 * (CMD19 sends data to the card's test buffer, CMD14), the erase-group switch (CMD6 0x03AF0100). Reads are stock's
 * CMD18 with its auto CMD12 (XFERTYP 0x123A0036, 0x4012c9ec [R]), the data taken from DATPORT four words at a time
 * on BREN, as the eDMA takes them for stock (WML 4, 16 bytes a request): the words land in RAM exactly as stock's
 * buffers hold them.
 *
 * THE GUARD (allowed()): every command goes through cmd(), which writes XFERTYP only with one of the exact words
 * below; CMD6 only with the two volatile switches stock makes at every boot (HS_TIMING 185 = 1, BUS_WIDTH 183 = 1;
 * both reset by CMD0 and at power-off). No write (CMD24/25), erase (CMD35/36/38), program (CMD26/27/42/49), GEN_CMD
 * (CMD56), bus test (CMD19) or other switch can be issued; DATPORT is only read. scripts/check_early_readonly.py holds
 * these sources to it (the gate's code-fresh step).
 *
 * The park (e_mmc_park): the card back to IDLE (CMD13 = TRAN first, then CMD0), the eSDHC reset (RSTA), its clock off
 * (PPMSR0, only once PPMHR0 was seen to follow PPMCR0); e_restore then puts the bus pins and port E back. Every wait
 * is bounded and polls the panel's receiver (e_idle). */

#include "early.h"

typedef uint32_t u32;
typedef uint8_t u8;

struct e_mmc e_mmc_st __attribute__((section(".data"))) = {0};

/* XFERTYP: stock's command table 0x40208d4c (index << 24 | its word) and its two data commands [R] */
#define X_CMD0    0x00000000u            /* GO_IDLE_STATE */
#define X_CMD1    0x01020000u            /* SEND_OP_COND */
#define X_CMD2    0x02090000u            /* ALL_SEND_CID */
#define X_CMD3    0x031A0000u            /* SET_RELATIVE_ADDR */
#define X_CMD6    0x061B0000u            /* SWITCH (R1b): ARG_HS and ARG_BW only */
#define X_CMD7    0x071B0000u            /* SELECT_CARD (R1b) */
#define X_CMD8    0x083A0010u            /* SEND_EXT_CSD: one block, read (0x4012c2f4) */
#define X_CMD9    0x09090000u            /* SEND_CSD */
#define X_CMD10   0x0A090000u            /* SEND_CID */
#define X_CMD13   0x0D1A0000u            /* SEND_STATUS */
#define X_CMD16   0x101A0000u            /* SET_BLOCKLEN */
#define X_CMD18   0x123A0036u            /* READ_MULTIPLE_BLOCK, block count, auto CMD12, read (0x4012c9ec) */
#define ARG_HS    0x03B90100u            /* write byte: HS_TIMING (185) = 1 (0x4012c0d4) */
#define ARG_BW    0x03B70100u            /* write byte: BUS_WIDTH (183) = 1, 4-bit (0x4012c128) */
#define RCA       0x00020000u            /* RCA 2, as stock */
#define OCR_ARG   0x40FF8000u
#define BLK       0x200u

#define DPSEL     (1u << 21)
#define RSP_BUSY  0x00030000u            /* RSPTYP 11: 48 bits, busy */
/* PRSSTAT */
#define CIHB      (1u << 0)
#define CDIHB     (1u << 1)
#define DLA       (1u << 2)
#define SDSTB     (1u << 3)
#define BREN      (1u << 11)
#define DLSL0     (1u << 24)             /* DAT0 high: the card not busy */
/* IRQSTAT */
#define I_CC      (1u << 0)
#define I_TC      (1u << 1)
#define I_CMD_ERR 0x000F0000u            /* CTOE, CCE, CEBE, CIE */
#define I_DAT_ERR 0x11700000u            /* DTOE, DCE, DEBE, AC12E, DMAE */
/* SYSCTL */
#define SDCLKEN   (1u << 3)
#define RSTA      (1u << 24)
#define RSTC      (1u << 25)
#define RSTD      (1u << 26)
#define INITA     (1u << 27)

/* the reset values (the MCF5441x eSDHC's, as digikit's emu/esdhc.py RESET holds them; SYSCTL's as stock reads it at a
 * cold boot, 0x4012bf62 in the emulator) */
#define SYSCTL_RESET  0x00008008u
#define PROCTL_RESET  0x00000020u
#define WML_RESET     0x08100810u
#define BLKATTR_RESET 0x00010000u

#define CMD_MS    100u
#define BUSY_MS   500u
#define OCR_MS    1000u
#define DATA_MS   100u

/* the only command words this driver ever writes to XFERTYP */
static int allowed(u32 x, u32 arg)
{
    switch (x) {
    case X_CMD0: case X_CMD1: case X_CMD2: case X_CMD3: case X_CMD7: case X_CMD8: case X_CMD9: case X_CMD10:
    case X_CMD13: case X_CMD16: case X_CMD18:
        return 1;
    case X_CMD6:
        return arg == ARG_HS || arg == ARG_BW;
    default:
        return 0;
    }
}

static int fail(int why, u32 step, u32 x)
{
    struct e_mmc *m = &e_mmc_st;
    if (!m->err) {
        m->err = (u32)why;
        m->err_step = step;
        m->err_irq = E_R32(E_SD_IRQSTAT);
        m->err_cmd = x;
    }
    return why;
}

static void stamp(u32 step)
{
    if (step < E_MMC_STEPS) {
        e_mmc_st.t[step] = E_DTCN0;
        e_mmc_st.reached |= 1u << step;
    }
}

/* until (REG & MASK) == WANT, MS at most -> 0, or 1 when it timed out */
static int wait_reg(u32 reg, u32 mask, u32 want, u32 ms)
{
    u32 t0 = E_DTCN0, spins = 0;
    while ((E_R32(reg) & mask) != want) {
        e_idle();
        if (e_elapsed(t0, &spins, ms))
            return 1;
    }
    return 0;
}

static void delay_ms(u32 ms)
{
    u32 t0 = E_DTCN0, spins = 0;
    while (!e_elapsed(t0, &spins, ms))
        e_idle();
}

/* one command: the guard, the inhibits, the command, its completion -> 0 or E_MMC_* */
static int cmd(u32 step, u32 x, u32 arg, u32 *rsp)
{
    struct e_mmc *m = &e_mmc_st;
    if (!allowed(x, arg)) {
        m->refused++;
        return fail(E_MMC_REFUSED, step, x);
    }
    u32 inhibit = ((x & DPSEL) || (x & RSP_BUSY) == RSP_BUSY) ? (CIHB | CDIHB) : CIHB;
    if (wait_reg(E_SD_PRSSTAT, inhibit, 0, CMD_MS))
        return fail(E_MMC_INHIBIT, step, x);
    E_R32(E_SD_IRQSTAT) = E_R32(E_SD_IRQSTAT);          /* write 1 to clear: every flag that is set */
    E_R32(E_SD_CMDARG) = arg;
    E_R32(E_SD_XFERTYP) = x;
    m->cmds++;
    u32 t0 = E_DTCN0, spins = 0, st;
    while (!((st = E_R32(E_SD_IRQSTAT)) & (I_CC | I_CMD_ERR))) {
        e_idle();
        if (e_elapsed(t0, &spins, CMD_MS))
            return fail(E_MMC_CMD_TIMEOUT, step, x);
    }
    if (st & I_CMD_ERR)
        return fail(E_MMC_CMD_ERR, step, x);
    E_R32(E_SD_IRQSTAT) = I_CC;
    if (rsp)
        for (u32 k = 0; k < 4u; k++)
            rsp[k] = E_R32(E_SD_RSP(k));
    return 0;
}

static int not_busy(u32 step, u32 ms)
{
    return wait_reg(E_SD_PRSSTAT, DLSL0, DLSL0, ms) ? fail(E_MMC_BUSY, step, 0) : 0;
}

u32 e_crc32_word(u32 c, u32 w)
{
    for (int s = 24; s >= 0; s -= 8) {
        c ^= (w >> s) & 0xFFu;
        for (u32 k = 0; k < 8u; k++)
            c = (c >> 1) ^ (0xEDB88320u & (0u - (c & 1u)));
    }
    return c;
}

/* the data of a read command just issued: BLOCKS x 128 words, four at a time on BREN -> 0 or E_MMC_* */
static int data_in(u32 step, u32 x, u32 blocks, u32 *dst, u32 *crc)
{
    u32 words = blocks * (BLK / 4u);
    while (words) {
        u32 t0 = E_DTCN0, spins = 0;
        while (!(E_R32(E_SD_PRSSTAT) & BREN)) {
            if (E_R32(E_SD_IRQSTAT) & I_DAT_ERR)
                return fail(E_MMC_DATA_ERR, step, x);
            e_idle();
            mt1_pump();
            if (e_elapsed(t0, &spins, DATA_MS))
                return fail(E_MMC_DATA_TIMEOUT, step, x);
        }
        for (u32 k = 0; k < 4u && words; k++, words--) {
            u32 w = E_R32(E_SD_DATPORT);
            if (dst)
                *dst++ = w;
            if (crc)
                *crc = e_crc32_word(*crc, w);
        }
        if (!(words & 63u))                             /* (a card quicker than this loop: no wait above) */
            mt1_pump();
    }
    u32 t0 = E_DTCN0, spins = 0, st;
    while (!((st = E_R32(E_SD_IRQSTAT)) & (I_TC | I_DAT_ERR))) {
        e_idle();
        if (e_elapsed(t0, &spins, DATA_MS))
            return fail(E_MMC_DATA_TIMEOUT, step, x);
    }
    if (st & I_DAT_ERR)
        return fail(E_MMC_DATA_ERR, step, x);
    E_R32(E_SD_IRQSTAT) = st;                           /* write 1 to clear: what this transfer set */
    if (wait_reg(E_SD_PRSSTAT, CIHB | CDIHB | DLA, 0, DATA_MS))
        return fail(E_MMC_INHIBIT, step, x);
    return not_busy(step, BUSY_MS);
}

/* the EXT_CSD byte I of the block as RAM holds it (DATPORT little-endian: byte 4k in a word's low bits) */
static u32 ext_byte(const u32 *ext, u32 i)
{
    return (ext[i >> 2] >> (8u * (i & 3u))) & 0xFFu;
}

static void sd_regs(u32 *out)
{
    extern uint8_t e_sd_offs[E_SD_NREGS];
    for (u32 k = 0; k < E_SD_NREGS; k++)
        out[k] = E_R32(E_SD + e_sd_offs[k]);
}

/* the bus to the eMMC side and the eSDHC's pins, as 0x401328c4(0) and 0x4012be7a..0x4012bef4 [R] (not 0x4D) */
static void pins_to_emmc(void)
{
    E_R8(E_PAR_51) = (u8)(E_R8(E_PAR_51) & 0xF3u);     /* port E bit 4: GPIO */
    E_R8(E_PDDR_E) = (u8)(E_R8(E_PDDR_E) | E_BUS_BIT); /* an output */
    E_R8(E_PCLRR_E) = (u8)~E_BUS_BIT;                   /* low: the eMMC side */
    E_R8(E_PAR_4E) = (u8)((E_R8(E_PAR_4E) & 0x03u) | 0x54u);
    E_R8(E_PAR_4E) = 0;
    E_R8(E_PAR_4E) = (u8)(E_R8(E_PAR_4E) | 0x55u);
    E_R8(E_PAR_50) = (u8)((E_R8(E_PAR_50) & 0xF3u) | 0x04u);
    E_R8(E_PAR_54) = (u8)((E_R8(E_PAR_54) & 0xCFu) | 0x30u);
}

static int clock_up(void)
{
    struct e_mmc *m = &e_mmc_st;
    u32 h = E_R32(E_PPMHR0);
    m->gated_at_entry = (h & E_SD_GATE_BIT) ? 1u : 0u;
    E_R8(E_PPMCR0) = E_SD_MODULE;                       /* the eSDHC's clock on, as 0x4012bf10 */
    m->gate_ok = m->gated_at_entry && !(E_R32(E_PPMHR0) & E_SD_GATE_BIT);
    sd_regs(m->sd_entry);
    stamp(E_ST_CLOCK);
    E_R32(E_SD_SYSCTL) = E_R32(E_SD_SYSCTL) | RSTA;    /* 0x4012bf62.. as stock: no wait between */
    E_R32(E_SD_SYSCTL) = 0x00001058u;                   /* SDCLKFS 0x10, DVS 5, SDCLKEN: the identification clock */
    E_R32(E_SD_WML) = 0x00040004u;
    if (wait_reg(E_SD_PRSSTAT, CIHB | CDIHB, 0, CMD_MS))
        return fail(E_MMC_RESET, E_ST_CLOCK, 0);
    E_R32(E_SD_SYSCTL) = E_R32(E_SD_SYSCTL) | INITA;   /* the 80 clocks */
    if (wait_reg(E_SD_SYSCTL, INITA, 0, CMD_MS))
        return fail(E_MMC_RESET, E_ST_INITA, 0);
    E_R32(E_SD_SYSCTL) = E_R32(E_SD_SYSCTL) | 0x000E0004u;
    stamp(E_ST_INITA);
    return 0;
}

static int identify(void)
{
    struct e_mmc *m = &e_mmc_st;
    u32 r[4];
    int e;
    if ((e = cmd(E_ST_CMD0, X_CMD0, 0, 0)))
        return e;
    stamp(E_ST_CMD0);
    u32 t0 = E_DTCN0, spins = 0;
    for (;;) {
        if ((e = cmd(E_ST_CMD1, X_CMD1, OCR_ARG, r)))
            return e;
        m->cmd1_tries++;
        m->ocr = r[0];
        if (r[0] & 0x80000000u)
            break;
        delay_ms(1);
        if (e_elapsed(t0, &spins, OCR_MS))
            return fail(E_MMC_OCR, E_ST_CMD1, X_CMD1);
    }
    m->mult = (m->ocr & 0x60000000u) == 0x40000000u ? 1u : BLK;
    stamp(E_ST_CMD1);
    if ((e = cmd(E_ST_CID, X_CMD2, 0, r)))
        return e;
    stamp(E_ST_CID);
    if ((e = cmd(E_ST_RCA, X_CMD3, RCA, r)))
        return e;
    stamp(E_ST_RCA);
    if ((e = cmd(E_ST_CSD, X_CMD10, RCA, m->cid)) || (e = cmd(E_ST_CSD, X_CMD9, RCA, m->csd)))
        return e;
    stamp(E_ST_CSD);
    if ((e = cmd(E_ST_SEL, X_CMD7, RCA, r)) || (e = not_busy(E_ST_SEL, BUSY_MS)))
        return e;
    stamp(E_ST_SEL);
    return 0;
}

static int speed_up(void)
{
    struct e_mmc *m = &e_mmc_st;
    u32 r[4];
    int e;
    if ((e = cmd(E_ST_HS, X_CMD6, ARG_HS, r)) || (e = not_busy(E_ST_HS, BUSY_MS)))
        return e;
    E_R32(E_SD_SYSCTL) = E_R32(E_SD_SYSCTL) & ~SDCLKEN;             /* 0x4012c0f0.. as stock */
    E_R32(E_SD_SYSCTL) = (E_R32(E_SD_SYSCTL) & 0xFFFF000Fu) | 0x100u;
    if (wait_reg(E_SD_PRSSTAT, SDSTB, SDSTB, CMD_MS))
        return fail(E_MMC_CLOCK, E_ST_HS, X_CMD6);
    E_R32(E_SD_SYSCTL) = E_R32(E_SD_SYSCTL) | SDCLKEN;
    if ((e = cmd(E_ST_HS, X_CMD13, RCA, r)))
        return e;
    m->st_hs = r[0];
    stamp(E_ST_HS);
    if ((e = cmd(E_ST_BW, X_CMD6, ARG_BW, r)))
        return e;
    E_R32(E_SD_PROCTL) = E_R32(E_SD_PROCTL) | 0x2u;                 /* DTW: 4-bit */
    if ((e = not_busy(E_ST_BW, BUSY_MS)) || (e = cmd(E_ST_BW, X_CMD13, RCA, r)))
        return e;
    m->st_bw = r[0];
    stamp(E_ST_BW);
    if ((e = cmd(E_ST_BLKLEN, X_CMD16, BLK, r)) || (e = not_busy(E_ST_BLKLEN, BUSY_MS)))
        return e;
    stamp(E_ST_BLKLEN);
    return 0;
}

static u32 ext_at[6] __attribute__((section(".data"))) = {179, 183, 185, 192, 196, 226};   /* EXT_CSD bytes kept */

static int ext_csd(void)
{
    struct e_mmc *m = &e_mmc_st;
    u32 ext[BLK / 4u];
    int e;
    E_R32(E_SD_BLKATTR) = 0x00010000u | BLK;
    if ((e = cmd(E_ST_EXTCSD, X_CMD8, 0, 0)) || (e = data_in(E_ST_EXTCSD, X_CMD8, 1, ext, 0)))
        return e;
    for (u32 k = 0; k < 6u; k++)
        m->ext[k] = ext_byte(ext, ext_at[k]);
    m->sec_count = ext[212u / 4u];                      /* as stock reads it (0x4012c366: its buffer + 212) */
    stamp(E_ST_EXTCSD);
    return 0;
}

int e_mmc_init(void)
{
    struct e_mmc *m = &e_mmc_st;
    int e;
    stamp(E_ST_START);
    pins_to_emmc();
    stamp(E_ST_PINS);
    if ((e = clock_up()) || (e = identify()) || (e = speed_up()) || (e = ext_csd()))
        return e;
    m->up = 1;
    stamp(E_ST_UP);
    return 0;
}

int e_mmc_read(u32 sector, u32 count, u32 *dst, u32 *crc)
{
    struct e_mmc *m = &e_mmc_st;
    if (!m->up || m->err)
        return E_MMC_NOT_UP;
    if (!count || count > 0xFFFFu || (m->sec_count && (sector >= m->sec_count || count > m->sec_count - sector))) {
        m->read_err++;
        return E_MMC_RANGE;
    }
    E_R32(E_SD_BLKATTR) = count << 16 | BLK;
    int e = cmd(E_ST_UP, X_CMD18, sector * m->mult, 0);
    if (!e)
        e = data_in(E_ST_UP, X_CMD18, count, dst, crc);
    if (e)
        m->read_err++;
    else {
        m->reads++;
        m->read_blocks += count;
    }
    return e;
}

int e_mmc_park(void)
{
    struct e_mmc *m = &e_mmc_st;
    u32 r[4];
    if (!(m->reached & (1u << E_ST_START)))
        return 0;                                       /* never started: nothing to put back */
    if (m->reached & (1u << E_ST_CLOCK)) {
        if (!m->err && (m->reached & (1u << E_ST_SEL))) {                /* selected: TRAN and not busy before the reset */
            if (wait_reg(E_SD_PRSSTAT, CIHB | CDIHB | DLSL0, DLSL0, BUSY_MS))
                m->park_err = E_MMC_BUSY;
            else if (cmd(E_ST_UP, X_CMD13, RCA, r))
                m->park_err = E_MMC_CMD_ERR;
            else {
                m->st_park = r[0];
                if (((r[0] >> 9) & 0xFu) != 4u)
                    m->park_err = E_MMC_STATE;
            }
        } else {                                        /* an error on the way: the host's lines reset first */
            E_R32(E_SD_SYSCTL) = E_R32(E_SD_SYSCTL) | RSTC | RSTD;
            if (wait_reg(E_SD_SYSCTL, RSTC | RSTD, 0, CMD_MS))
                m->park_err = E_MMC_RESET;
        }
        int e = cmd(E_ST_UP, X_CMD0, 0, 0);             /* the card IDLE, as after a power-on (its supply aside) */
        if (e && !m->park_err)
            m->park_err = (u32)e;
        E_R32(E_SD_SYSCTL) = E_R32(E_SD_SYSCTL) | RSTA;
        if (wait_reg(E_SD_SYSCTL, RSTA, 0, CMD_MS) && !m->park_err)
            m->park_err = E_MMC_RESET;
        /* the registers this driver wrote, at their reset values (the RSTA above resets them on the part; written
         * again so nothing of ours can be left whatever the RSTA kept: stock's init reads SYSCTL before its own RSTA,
         * 0x4012bf62). Constants, never what was read at entry: after a RESTART that could be a running stock's */
        E_R32(E_SD_SYSCTL) = SYSCTL_RESET;
        E_R32(E_SD_PROCTL) = PROCTL_RESET;
        E_R32(E_SD_WML) = WML_RESET;
        E_R32(E_SD_BLKATTR) = BLKATTR_RESET;
        E_R32(E_SD_CMDARG) = 0;
        sd_regs(m->sd_park);
        if (m->gate_ok) {
            E_R8(E_PPMSR0) = E_SD_MODULE;               /* the clock off again, as the bootstrap left it */
            if (!(E_R32(E_PPMHR0) & E_SD_GATE_BIT) && !m->park_err)
                m->park_err = E_MMC_GATE;
        }
    }
    m->up = 0;
    m->parked = m->park_err ? 2u : 1u;
    m->t_park = E_DTCN0;
    return (int)m->park_err;
}
