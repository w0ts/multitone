/* The debug monitor's shared definitions (monitor.c: the primitives and the command; dumps.c: DUMP). 2026-11-28. */
#ifndef MONITOR_H
#define MONITOR_H
#include "devtest.h"

#ifndef PROF_RAM
#define PROF_RAM 0x47700000
#endif
#ifndef PROF_BYTES
#define PROF_BYTES 0x100000
#endif
#ifndef MBX_ON
#define MBX_ON 1u                               /* the DSP peek (mbx.asm, the sample link's MBX_MAGIC packet): 0: this build has none */
#endif
#define MBX_WORDS 7u
/* 2026-12-12 (stage 2 M6 on the DN2: the DSP peek answered status 5 every time): wr_ld's page (dnfw.waverider.loader, OUT_TAG
 * seqs, bit 15 set) rides the same MBX_MAGIC packet every 4th DSP block (~2.7 ms at 1,500 blocks a second) and replaced the
 * peek's answer long before the host's READ came. The answer is now held until READ takes it, a new REQUEST, or MBX_HOLD
 * other packets (~2 s of pages) went by; the peek's seqs stay below 0x8000, so a page is never taken for an answer. */
#define MBX_HOLD 750u
#define MBX_SEQ_MASK 0x7FFFu


#define FRAMES (*(volatile u32 *)0x4058F8D4u)
#define KIT_POINTER (*(u8 *volatile *)0x800052A0u)
#define DTCN0 (*(volatile u32 *)0xFC07000Cu)
#define CUR_TCB (*(volatile u32 *)0x4664BCDCu)   /* the running task's TCB (OS 1.12) */

/* statuses (the reply's fourth byte), as devtest.c */
#define ST_OK 0
#define ST_ARGS 2
#define ST_UNARMED 3
#define ST_REFUSED 4
#define ST_BUSY 5
#define ST_RANGE 6

/* trace kinds (devtest.c has 1..9) */
#define TR_POKE 10                               /* a: bytes, b: the address's low 16 bits */
#define TR_CALL 11                               /* a: arguments, b: the function's low 16 bits */
#define TR_CALLEND 12                            /* a: 0 returned, 1 refused or cancelled, b: d0's low 16 bits */
#define TR_SELECT 14                             /* a: the region id selected (0 cleared) */
#define ST_NOSEL 8                               /* POKE: no region selected (or it expired) */
#define TR_MONREF 13                             /* a: sub-command, b: why (1 range, 2 not armed, 3 not destructive, 4 sensitive) */

extern const u8 __image_start[], __image_end[], __text_end[];

#define FAULT_AT 0xC0200u                        /* the fault record (fault.c): 88 words, between the profiler's ring and the monitor's state */
#define FAULT_MAGIC 0x464C5431u                  /* 'FLT1' */
#define MON_AT 0xC1000u                          /* past the profiler's ring (prof.c: 64 words + 65,536 x 12 bytes) */
#define MON_BYTES 0x4000u
#define SCRATCH_BYTES 256u                       /* the last 256 bytes of the monitor's RAM: region SCRATCH, the one place POKE may write there */
#define SCRATCH_LO (PROF_RAM + MON_AT + MON_BYTES - SCRATCH_BYTES)
_Static_assert(0xC1000u >= 64u * 4u + 65536u * 12u, "the monitor's RAM starts past the profiler's ring");
_Static_assert(FAULT_AT >= 64u * 4u + 65536u * 12u && FAULT_AT + 24u * 4u + 64u * 4u <= MON_AT, "the fault record is past the ring and below the monitor");
_Static_assert((u32)PROF_BYTES >= MON_AT + MON_BYTES, "the monitor's RAM is inside the profiler's extent");

#define SEL_SECONDS 60u                          /* a selected region expires this long after the select or the last poke */
#define MON_MAGIC 0x4D4F4E31u                    /* 'MON1' */
#define PEEK_MAX 148u                            /* 1 + 2 + 148 = 151 <= the reply's 156 data bytes */
#define PEEK_RANGES 8u
#define POKE_MAX 16u
#define LOG_N 32u
#define DUMP_FIELDS 40u
#define DUMP_VALS 640u
#define ENTRY 18u                                /* a field table entry: name[8] type width count[2] addr[4] stride[2] */
#define DUMP_CHUNK 128u

/* ---- what may be read and written ------------------------------------------------------------------------ */

#define SDRAM_LO 0x40000000u
#define SDRAM_HI 0x48000000u
#define STOCK_LO 0x40000400u                     /* the stock image: code, rodata, tables (loaded from the flash) */
#define STOCK_HI 0x402FC000u                     /* ... its end; stock's BSS and heap follow (memory-map.md) */
#define BSS_HI 0x466B74D0u                       /* stock's BSS end (OS 1.12, the emulator's CODE range): the mods' RAM above */
#define SRAM_LO 0x80000000u
#define SRAM_HI 0x80010000u
#define TDM_LO 0x4E6E7100u                       /* the TDM receive window (whitelist.c) */
#define TDM_HI 0x4E6E8100u
#define MBAR_LO 0xFC000000u
#define MBAR_HI 0xFC100000u
#define SDHC_LO 0xFC0CC000u                      /* eSDHC (the +Drive's controller); its data port is DATPORT at +0x20 */
#define SDHC_HI 0xFC0CD000u
#define SDHC_DATA 0xFC0CC020u
#define INTC0_IACK 0xFC0480E0u                   /* INTC0 / INTC1's SWIACK and L1..L7IACK: a read acknowledges an interrupt */
#define INTC1_IACK 0xFC04C0E0u
#define IACK_LEN 0x20u

enum { RD_OK, RD_SENS, RD_NEVER, RD_OUT };       /* rd_class(): readable, readable with the flag, never, not mapped / not known */


int within(u32 a, u32 n, u32 lo, u32 hi);
int overlaps(u32 a, u32 n, u32 lo, u32 hi);
u32 rd_class(u32 a, u32 n);                     /* RD_OK / RD_SENS / RD_NEVER / RD_OUT for [a, a + n): the one list of what may be read */
u32 dt_arm_gen(void);                           /* devtest.c: counts every transition to armed (never reset) */
u32 dt_tps(void);                               /* devtest.c: panel ticks a second */
u32 mon_ndumps(void);                            /* dumps.c: how many dumps this build has */
u32 mon_do_dump(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st);   /* dumps.c */

/* ---- the state ------------------------------------------------------------------------------------------- */
enum { CS_IDLE, CS_QUEUED, CS_RUNNING, CS_DONE, CS_CANCELLED };

struct logent { u32 tick, kind, addr, val; };

struct mon {
    u32 magic;
    u32 call_state, call_seq, call_fn, call_n, call_args[4], call_d0, call_a0, call_ticks, call_at;
    u32 log_n;
    struct logent log[LOG_N];
    u32 sel_id, sel_gen, sel_at;                 /* POKE's selected region, the arm it belongs to, when */
    u32 mbx_req[2], mbx_new;                    /* the DSP peek's request, waiting for link.c to send it */
    u32 rep_seq, rep[MBX_WORDS];                /* its answer, as the last MBX_MAGIC packet brought it */
    u32 dsp_seq;
    u32 dump_valid, dump_id, dump_arg, dump_len, dump_hash;
    u32 dump_nf, dump_tl, dump_vl, dump_bad;
    u8 dtab[DUMP_FIELDS * ENTRY];
    u8 dval[DUMP_VALS];
    u8 dbuf[12 + DUMP_FIELDS * ENTRY + DUMP_VALS];
    u32 rep_hold;                               /* (last: the fields above keep their offsets) the packets the answer may still hold off */
};
_Static_assert(sizeof(struct mon) <= MON_BYTES - SCRATCH_BYTES, "the monitor's state fits its RAM below the scratch");
#define M ((struct mon *)(PROF_RAM + MON_AT))


void put32(u8 *p, u32 v);                       /* one copy in the chunk (room, 2026-12-05): sampler/link.c */
u32 get32(const u8 *p);

static inline void put16(u8 *p, u32 v)
{
    p[0] = v >> 8; p[1] = v;
}


/* a byte-wise volatile read of a range already checked by rd_class */
static inline u8 rd8(u32 a)
{
    return *(const volatile u8 *)a;
}

#endif
