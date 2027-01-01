/* Multitone's early decision (docs/design/multitone/nobs2.md, section 2): three minimal polled drivers of our own, run
 * at the platform loader's call (0x4000053E: before stock's BSS clear and `main`, interrupts masked at the CPU, the
 * data cache off), each touching only its declared registers and leaving them as it found them:
 *
 *   e_panel.c  panel out: UART8 transmit (UTB, polled on USR TxRDY); frames as stock sends them; ends with TxEMP
 *   e_keys.c   keys in:   UART8 receive (URB, polled on USR RxRDY); the panel's messages, a raw log with times
 *   e_mmc.c    +Drive:    the eSDHC by polling, READ ONLY: no write, erase, TRIM or EXT_CSD change but the two
 *                         volatile switches stock makes at every boot (HS_TIMING, BUS_WIDTH); never an eDMA channel
 *   e_save.c   the declared registers read at entry (e_save), the bus pins and port E written back (e_restore), and
 *              read again and compared (e_check)
 *
 * Stage B1 (the User, 2026-11-28): a Wishes TEST guest ran them as a read-only probe at its own loader-time init
 * (branch claude/nobs2, 17/17 on the DN2). Stage B2: the same files in stage 1's kernel, where stage 1 decides
 * (csrc/multitone/s1early.c). MCF5441x register names as the design's 2.1; [R] read in stock 1.12's code
 * (scratch/dup-study/stock112.dis) or the 1.12 bootstrap (scratch/sec112/section_2_bootstrap.aplib.bin, at
 * 0x800003fc), [I] inferred (the RM's layout, not in the repo). */
#ifndef MT_EARLY_H
#define MT_EARLY_H

#include <stdint.h>

#define E_R8(a)       (*(volatile uint8_t *)(a))
#define E_R32(a)      (*(volatile uint32_t *)(a))
#define E_DTCN0       (*(volatile const uint32_t *)0xFC07000Cu)   /* DMA timer 0: 132 MHz, free running (the bootstrap) */
#define E_HZ          132000000u
#define E_TICKS_MS    (E_HZ / 1000u)

/* UART8, the panel link [R stock 0x400dba28, msg.c] */
#define E_U8          0xEC070000u
#define E_U8_USR      (E_U8 + 0x04u)         /* read: USR (bit 0 RxRDY, 2 TxRDY, 3 TxEMP, 4 OE, 5 PE, 6 FE, 7 RB) */
#define E_U8_UCR      (E_U8 + 0x08u)         /* write only: commands */
#define E_U8_DATA     (E_U8 + 0x0Cu)         /* read URB, write UTB */
#define E_U8_UISR     (E_U8 + 0x14u)         /* read: UISR (the write is UIMR: never written here) */
#define E_USR_RXRDY   0x01u
#define E_USR_TXRDY   0x04u
#define E_USR_TXEMP   0x08u
#define E_USR_ERR     0xF0u
#define E_UCR_RESET_ERR 0x40u

/* the eSDHC [R stock 0x4012be52.., digikit emu/esdhc.py] */
#define E_SD          0xFC0CC000u
#define E_SD_BLKATTR  (E_SD + 0x04u)
#define E_SD_CMDARG   (E_SD + 0x08u)
#define E_SD_XFERTYP  (E_SD + 0x0Cu)
#define E_SD_RSP(n)   (E_SD + 0x10u + 4u * (n))
#define E_SD_DATPORT  (E_SD + 0x20u)         /* READ ONLY here: a read pops a word; a write would send data to the card */
#define E_SD_PRSSTAT  (E_SD + 0x24u)
#define E_SD_PROCTL   (E_SD + 0x28u)
#define E_SD_SYSCTL   (E_SD + 0x2Cu)
#define E_SD_IRQSTAT  (E_SD + 0x30u)
#define E_SD_WML      (E_SD + 0x44u)
#define E_SD_NREGS    19u                    /* e_mmc's eSDHC snapshots: e_sd_offs (never DATPORT) */

/* the GPIO module [R stock 0x401328c4, 0x4012bddc, 0x4012be52] */
#define E_GP          0xEC094000u
#define E_PDDR_C      (E_GP + 0x0Eu)
#define E_PDDR_D      (E_GP + 0x0Fu)
#define E_PODR_D      (E_GP + 0x03u)
#define E_PODR_E      (E_GP + 0x04u)         /* [I: the A..K layout stock's 0x0F/0x10/0x1A/0x1B/0x1C/0x27/0x28 follow] */
#define E_PDDR_E      (E_GP + 0x10u)
#define E_PPDSDR_E    (E_GP + 0x1Cu)         /* write: set the bits given; read: the pins */
#define E_PCLRR_E     (E_GP + 0x28u)         /* write: clear the bits given as 0 */
#define E_PAR_4D      (E_GP + 0x4Du)         /* IRQ3 / port C bit 3: NEVER written here (the 11-27 pin, nobs2.md 0) */
#define E_PAR_4E      (E_GP + 0x4Eu)         /* the shared bus' pins: 0x55 eSDHC, 0xFC DSPI0 (the NOR) */
#define E_PAR_4F      (E_GP + 0x4Fu)
#define E_PAR_50      (E_GP + 0x50u)
#define E_PAR_51      (E_GP + 0x51u)         /* bits 2-3: port E bit 4, the bus switch */
#define E_PAR_54      (E_GP + 0x54u)
#define E_BUS_BIT     0x10u                  /* port E bit 4: low = the eMMC side */

/* the SCM's clock gates [R PPMCR0 at 0x4012bf10; I: PPMSR0, PPMHR0 by the RM's layout] */
#define E_PPMSR0      0xFC04002Cu            /* write a module number: its clock off */
#define E_PPMCR0      0xFC04002Du            /* write a module number: its clock on (stock writes 51 here) */
#define E_PPMHR0      0xFC040030u            /* modules 32..63, a bit set = clock off */
#define E_PPMLR0      0xFC040034u
#define E_SD_MODULE   51u
#define E_SD_GATE_BIT (1u << (E_SD_MODULE - 32u))

/* what e_save reads: the drivers' declared write sets and their read-only neighbours (all u32: the reader,
 * scripts/nobs2_probe_read.py, mirrors this layout) */
struct e_regs {
    uint32_t t;                              /* DTCN0 when read */
    uint32_t ppmhr0, ppmlr0;                 /* never the eSDHC here: its clock may be off (e_mmc reads it once on) */
    uint32_t par[6];                         /* 0x4D, 0x4E, 0x4F, 0x50, 0x51, 0x54 */
    uint32_t port[6];                        /* PDDR_C, PDDR_D, PODR_D, PDDR_E, PODR_E, PPDSDR_E (the pins) */
    uint32_t usr8, uisr8;
};
extern uint8_t e_sd_offs[E_SD_NREGS];        /* in .data (a table in .rodata reads as code to the gate's check) */

/* e_check's mask: which declared values did not end as they began */
enum {
    E_DIFF_PAR4D = 1u << 0, E_DIFF_PAR4E = 1u << 1, E_DIFF_PAR4F = 1u << 2, E_DIFF_PAR50 = 1u << 3,
    E_DIFF_PAR51 = 1u << 4, E_DIFF_PAR54 = 1u << 5, E_DIFF_PDDR_C = 1u << 6, E_DIFF_PDDR_D = 1u << 7,
    E_DIFF_PODR_D = 1u << 8, E_DIFF_PDDR_E = 1u << 9, E_DIFF_PODR_E = 1u << 10, E_DIFF_GATE = 1u << 11
};

void e_snap(struct e_regs *r);
void e_save(void);                           /* e_before: before anything is written */
void e_restore(void);                        /* the bus pins and port E back to e_before (after e_mmc_park) */
uint32_t e_check(void);                      /* e_after read; -> E_DIFF_* mask (0: all as found) */
extern struct e_regs e_before, e_after;

/* time: DTCN0, or (where it does not move: an emulator) a count of polls */
void e_clock_probe(void);
int e_elapsed(uint32_t t0, uint32_t *spins, uint32_t ms);   /* 1 once MS passed since T0 (or the spin budget) */
void e_idle(void);                                        /* inside every wait: e_keys_poll */
extern uint32_t e_clock_ok;

/* panel out */
struct e_panel {
    uint32_t bytes, groups, shows, timeouts;    /* sent; bytes dropped because TxRDY never came */
    uint32_t t_first, t_last;                   /* DTCN0 at the first and last byte */
    uint32_t drained, drain_polls, t_drained;   /* 1 TxEMP seen, 2 timed out (150 ms) */
    uint32_t usr_in, usr_out;
};
extern struct e_panel e_panel_st;
void e_panel_byte(uint32_t b);                   /* one byte to the panel (TxRDY polled, bounded); the boot wave ended first */
void mt1_pump(void);                             /* s1early.c: the boot wave's next byte, if it runs and the transmitter is free */
void mt1_pump_stop(void);                        /* ... its frame finished, and no more */
void e_panel_group(uint32_t col, uint32_t page, const uint8_t *b8);
void e_panel_show(void);
void e_panel_text(uint32_t page, const char *s);  /* one 8-row page, the text centred: only the groups under it */
uint32_t e_panel_drain(void);                    /* -> 1 TxEMP (every byte out), 2 timed out */

/* keys in */
#define E_KEYS_LOG 32u                          /* the last bytes kept (a ring: the chunk ends at the mark) */
struct e_keys {
    uint32_t t0, n, errs, polls;                /* bytes read; USR error flags seen (UCR reset) */
    uint32_t usr_in, usr_out;                   /* USR at the start and the end */
    uint32_t msgs[16];                          /* messages by tag (the header's high nibble) */
    uint32_t chan[8];                           /* tag 2: each channel's button mask, last seen (channels 0..7) */
    uint32_t t_chan[8];                         /* DTCN0 of each channel's first tag-2 message (0: none) */
    uint32_t hdr, need;                         /* the parser: the message under way, bytes still due */
    uint32_t t_ask, t_all, mode;                /* DTCN0 of the last `60 01` and of its seventh report; last mode */
    uint16_t rep[16];                           /* tag 2: reports by channel 0..15 (8..15 are counted, never kept) */
    uint8_t down[8];                            /* tag 2: each channel's keys that went down in a report, latched until
                                                 * e_keys_take (a tap shorter than a poll pass is never missed) */
    uint8_t tail[E_KEYS_LOG];                   /* the last 32 bytes read: tail[n % 32] the oldest */
};
extern struct e_keys e_keys_st;
void e_keys_start(void);
void e_keys_poll(void);
#define E_KEY_CHAN    2u                        /* STOP, PLAY: channel 2 (stage1.c KEY_PLAY 0x08, KEY_STOP 0x10) */
/* the panel's key report, as the 1.12 bootstrap asks for it at every boot [R 0x80001276]: `60 01`, then one tag-2
 * message (a channel's button mask) from each of the channels 0..6. The panel reports nothing unasked after a reset
 * (B1 on the DN2, 2026-11-28: 0 bytes in 500 ms, keys held or not). `60 00` makes it report changes (the bootstrap's
 * Early Start-up Menu [R 0x80002b1e, read by 0x800013ac]); `60 02` is the bootstrap's last word before it hands over
 * [R 0x80000c68] and so the state the panel is left in. */
#define E_KEYS_ALL    0x7Fu                     /* channels 0..6 (the bootstrap's mask) */
#define E_KEYS_ASK    0x01u
#define E_KEYS_CHANGES 0x00u
#define E_KEYS_QUIET  0x02u
int e_keys_ask(uint32_t ms);                    /* -> 1: every channel reported within MS; 0: not (nothing decided) */
void e_keys_mode(uint32_t mode);                /* `60 MODE` */
uint32_t e_keys_take(uint32_t ch);              /* -> channel CH's latched presses (down[ch]), cleared */

/* the +Drive, read only */
enum {
    E_MMC_OK = 0, E_MMC_GATE = 1, E_MMC_INHIBIT = 2, E_MMC_CMD_TIMEOUT = 3, E_MMC_CMD_ERR = 4, E_MMC_REFUSED = 5,
    E_MMC_OCR = 6, E_MMC_BUSY = 7, E_MMC_CLOCK = 8, E_MMC_DATA_TIMEOUT = 9, E_MMC_DATA_ERR = 10, E_MMC_RANGE = 11,
    E_MMC_NOT_UP = 12, E_MMC_RESET = 13, E_MMC_STATE = 14
};
#define E_MMC_STEPS 16u
struct e_mmc {
    uint32_t up, err, err_step, err_irq, err_cmd;   /* 1 initialised; why and where it stopped; IRQSTAT, the command */
    uint32_t reached;                             /* bit n: step n (E_ST_*) reached (the times may all be 0: no clock) */
    uint32_t t[E_MMC_STEPS];                      /* DTCN0 at each step of e_mmc_init (E_ST_*) */
    uint32_t cmds, refused;                       /* commands written to XFERTYP; commands the guard refused */
    uint32_t gated_at_entry, gate_ok;             /* the clock was off at entry; PPMHR0 followed PPMCR0/PPMSR0 */
    uint32_t cmd1_tries, ocr, mult;               /* mult: 1 sector addressing, 512 byte addressing */
    uint32_t cid[4], csd[4];
    uint32_t st_hs, st_bw, st_park;               /* CMD13 (R1) after HS_TIMING, after BUS_WIDTH, before the park */
    uint32_t ext[8];                              /* EXT_CSD bytes 179, 183, 185, 192, 196, 226, 0, 0 */
    uint32_t sec_count;                           /* EXT_CSD SEC_COUNT, as stock reads it (its 0x4461c6b0) */
    uint32_t reads, read_blocks, read_err;
    uint32_t parked, park_err, t_park;            /* 1 the card IDLE (CMD0), the eSDHC reset, its clock off */
    uint32_t sd_entry[E_SD_NREGS];                /* the eSDHC once its clock is on, before any write */
    uint32_t sd_park[E_SD_NREGS];                 /* after the park's RSTA, before the clock goes off */
};
enum {
    E_ST_START = 0, E_ST_PINS, E_ST_CLOCK, E_ST_INITA, E_ST_CMD0, E_ST_CMD1, E_ST_CID, E_ST_RCA, E_ST_CSD, E_ST_SEL,
    E_ST_HS, E_ST_BW, E_ST_BLKLEN, E_ST_EXTCSD, E_ST_UP
};
extern struct e_mmc e_mmc_st;
int e_mmc_init(void);                                         /* -> E_MMC_* */
int e_mmc_read(uint32_t sector, uint32_t count, uint32_t *dst, uint32_t *crc);  /* DST and/or CRC; -> E_MMC_* */
int e_mmc_park(void);                                         /* -> E_MMC_*; always ends with the clock off */
uint32_t e_crc32_word(uint32_t crc, uint32_t w);              /* the CRC-32 of the word's 4 bytes, as in RAM */

#endif
