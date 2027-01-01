/* Multitone stage 1, the half before the reset (s1.h; docs/design/multitone/multiboot.md, "Stage 1 = stock 1.12 + the Multitone
 * kernel only"). Stage 1 is stock Digitone II OS 1.12 with only this kernel chunk (at MT_LOAD) and two edits of the
 * boot routine (dnfw.mods.multitone): the DSP upload's call at 0x400cf086 becomes nops, and the store at 0x400cf0f2
 * (the decision point: the eMMC set up, no DSP program, no UI) becomes `jsr mt1_hook` (s1hook.S), which replays the
 * store, runs mt1_late, then the upload, which returns to 0x400cf0f8: Wishes' own order since v0.6x.
 *
 * mt1_late first runs the format guard (fmtguard.c, docs/design/multitone/format-guard.md): when stock is about to
 * format the +Drive or write its factory content over the User's slots, the question is asked there and then, and
 * whatever the answer, this boot goes on as stock (YES: stock formats; NO: without its +Drive), nothing chained.
 * Otherwise mt1_late decides from the keys held since power-on (stock's button state, read at the decision point on the DN2,
 * 2026-11-25) and the root record on the +Drive:
 *   STOP held           -> nothing: stock 1.12 goes on (recovery);
 *   PLAY held           -> the fast menu (menu.c): the slots' headers read into the list's table (list.c) and
 *                          shown there and then; a firmware picked is chained at once (the root written first:
 *                          pick, pending 0, tries 0), anything else lets stock go on;
 *   no key, a pick      -> the pick's slot read and checked: v1 (its container: its MAIN OS unpacked by our own
 *                          bounded unpacker) or v2 (the MAIN OS stored unpacked and the container's other bytes:
 *                          read and CRC-checked only, s1.h struct mt1_slot2); the root written (pending, tries + 1),
 *                          the MBHO mark written, our soft reset; the kernel's init (kernel.c mt_init) boots the
 *                          guest from the window after the reset;
 *   a pick that was chained MT1_TRIES_MAX times without reporting healthy -> nothing (recovery) until a new pick.
 * The chain without the reset (nobs.c, MT1_ROOT_NOBS) is off for good since 2026-11-27: it wiped the +Drive. Every chain
 * goes through our soft reset (route_why MT_NOBS_OFF in the mark's spare[0] and the stamps). Before: a root with
 * MT1_ROOT_NOBS went through nobs.c first (docs/research/storage/drive-wipe-2026-11-27.md).
 * Anything not as expected (no +Drive, no root, a bad slot, a read error, a CRC, a stream that does not unpack
 * inside the window) -> nothing: stock goes on. Nothing is written but the root (just before a chain; a pick in the
 * PLAY menu writes it once more, first), the window and the mark.
 *
 * What it does goes on the screen (msg.c, the User 2026-11-25; the layout 2026-11-28: "MULTITONE" and its version
 * and date above the bar, "BOOTING SLOT n" and the slot's name under it): before a chain that frame (once the slot's
 * header, v1 or v2, is read, before its container or its image and ranges; the guest then shows its own name and
 * version over the bar, which goes on from where stage 1 left it); pick 0 (the root's, or 1.12 + MULTITONE in the
 * PLAY menu) "MULTITONE", its version, "BOOTING", "1.12 + MULTITONE", no bar (show_self); STOP held (2026-11-28, one
 * frame, no bar) "1.12 + MULTITONE", "0.0.1 YYYY-MM-DD", "RECOVERY MODE"; before: "1.12 + MULTITONE" alone (the
 * User: no "(STOP)"; 2026-11-26, the name replaces "STOCK 1.12": "it is stock 1.12 + multitone support"); a pick that
 * failed twice "MULTITONE", its version, "SLOT n NAME FAILED TWICE" (or on two lines), "BOOTING", "1.12 +
 * MULTITONE", no bar (show_failed); PLAY held the FIRMWARE list (menu.c), then a chain's
 * screen, stage 1's own frame (1.12 + MULTITONE picked), or a blank one as stock goes on (NO, the timeouts). The
 * other paths (no +Drive, no root, a bad slot or image) leave stock's logo as it is. */

#include "s1.h"
#include "progress.h"
#include "wavepump.h"
#include "guest.h"
#include "wave.h"
#ifdef MT1_EARLY
#include "early/early.h"
#endif

typedef uint32_t u32;
typedef uint8_t u8;

#define DRV_READ    ((int (*)(u32, u32, void *))0x4012C87Au)       /* the stock block driver: (sector, bytes, buf) -> 0 ok */
#define DRV_WRITE   ((int (*)(u32, u32, const void *))0x4012CA60u)
#define DRV_READY   (*(volatile u32 *)0x4461C68Cu)
#define DRV_SECTORS (*(volatile u32 *)0x4461C6B0u)
#define KEYS        ((volatile const u8 *)0x445A2E30u)              /* stock's button state, one byte a channel */
#define KEY_PLAY    0x08u                                          /* channel 2 bit 3 */
#define KEY_STOP    0x10u                                          /* channel 2 bit 4 */
#define DTCN0       (*(volatile u32 *)0xFC07000Cu)                 /* DMA timer 0, 132 MHz, free running */
#define CHUNK       0x10000u                                       /* 64 KiB a read call, as SAFE MODE reads */

/* the container (dt2/container.py): ELE3 magic, the section count at +0x1C, 16-byte entries (id, offset, stored
 * length, dest) from +0x20; a section is [u32 stream length][u32 byte sum] + the stream */
#define ELE3        0x454C4533u
#define CONT_COUNT  0x1Cu
#define CONT_TABLE  0x20u

uint32_t mt_crc32(const void *p, uint32_t n);                      /* kernel.c */
uint32_t mt_crc32_copy(const void *p, uint32_t n, void *to);       /* the CRC, each word also stored at TO */
void mt1_pump(void);                                               /* s1early.c: the boot wave's next byte (wavepump.h) */
/* depack.S, in the services chunk: the bounded depacker of Elektron's aPLib variant -> the output's length, or 0 */
#define mt1_depack  ((uint32_t (*)(const uint8_t *, uint32_t, uint8_t *, uint32_t, void (*)(void)))MT1_DEPACK)
void mt_crc_init(void);
extern const volatile struct mt_head mt_head;

struct mt1_state mt1_state __attribute__((section(".data"), aligned(4))) = {0};
#ifdef MT1_SEC_STAGE1                                  /* stock's block read fills it by DMA: outside the chunk (gen_multitone_code.py S1_SECS, 2026-12-12) */
static u8 *const sector = (u8 *)MT1_SEC_STAGE1;
#else
static u8 sector[512] __attribute__((section(".data"), aligned(16))) = {0};   /* (aligned as guestrx.c's) */
#endif

static u32 be32(const u8 *p)
{
    return (u32)p[0] << 24 | (u32)p[1] << 16 | (u32)p[2] << 8 | p[3];
}

int mt1_root_read(struct mt1_root *r)
{
    if (mt1_rd(MT1_DRV_BASE, 512u, sector))
        return -1;
    const u32 *w = (const u32 *)sector;
    for (u32 i = 0; i < sizeof *r / 4u; i++)
        ((u32 *)r)[i] = w[i];
    return r->magic == MT1_MAGIC_ROOT && r->version == MT1_VERSION && r->crc == mt_crc32(r, sizeof *r - 4u)
        && r->pick < MT_SLOTS && r->pending <= 1u ? 0 : -1;
}

int mt1_root_write(struct mt1_root *r)
{
    r->crc = mt_crc32(r, sizeof *r - 4u);
#ifdef MT1_EARLY
    if (mt1_io_early) {                          /* option D: never written early; the value travels on (s1.h) */
        mt1_early_st.root_word = mt1_root_pack(r);
        return 0;
    }
#endif
    u32 *w = (u32 *)sector;
    for (u32 i = 0; i < 512u / 4u; i++)
        w[i] = 0;
    for (u32 i = 0; i < sizeof *r / 4u; i++)
        w[i] = ((const u32 *)r)[i];
    return DRV_WRITE(MT1_DRV_BASE, 512u, sector);
}

/* slot N's header, v1 (its 64 B, the rest of H as the sector holds it) or v2 (128 B) -> its format, or 0 when the
 * sector holds no valid header of either */
u32 mt1_slot_check(const struct mt1_slot2 *h)    /* (s1rx.c's receiver calls it too: PICK takes what boots) */
{
    if (h->magic != MT1_MAGIC_SLOT)
        return 0;
    if (h->version == MT1_VERSION) {
        const struct mt1_slot *v1 = (const struct mt1_slot *)h;
        return v1->crc == mt_crc32(v1, sizeof *v1 - 4u) && v1->base == 0x0112u && v1->cont_len >= CONT_TABLE
            && v1->cont_len <= MT1_CONT_MAX - 512u ? 1u : 0u;
        /* (the last read call rounds up to a whole sector: one sector of room below the kernel) */
    }
    if (h->version == MT1_VERSION2)
        return h->crc2 == mt_crc32(h, sizeof *h - 4u) && mt1_slot2_room(h) ? 2u : 0u;
    return 0;
}

/* the slot's label in H's name (RAM only; 2026-11-28: the stored free-text name is gone): from its MTID record (the
 * header sector's bytes 128..191, guestrx.c) "<name> <version> <MM-DD>", else empty (the screens then say SLOT n).
 * The record (multitone spec/identity.md 3.2): the body at 8 (3.1: number 8, flags 10, version 12, brand 16, name 32),
 * the date at 48; the twin: scripts/mt_label.py */
static void slot_label(struct mt1_slot2 *h, const u8 *rec)
{
    u32 j = 0;
    for (u32 i = 0; i < 32u; i++)
        h->name[i] = 0;
    if (be32(rec) != 0x4D544944u || rec[4] != 0 || rec[5] != 1u || rec[6] != 0 || rec[7] != 64u
        || be32(rec + 60) != mt_crc32(rec, 60u))
        return;
    for (u32 i = 0; i < 16u && rec[32 + i] && j < 16u; i++)
        h->name[j++] = (char)rec[32 + i];
    u32 parts = rec[15] ? 4u : rec[14] ? 3u : 2u;
    for (u32 p = 0; p < parts; p++) {
        u32 x = rec[12 + p];
        h->name[j++] = p ? '.' : ' ';
        if (x >= 100u)
            h->name[j++] = (char)('0' + x / 100u);
        if (x >= 10u)
            h->name[j++] = (char)('0' + x / 10u % 10u);
        h->name[j++] = (char)('0' + x % 10u);
    }
    if (rec[48] && j + 6u < 32u) {                       /* the date: MM-DD */
        h->name[j++] = ' ';
        for (u32 i = 5; i < 10u; i++)
            h->name[j++] = (char)rec[48 + i];
    }
}

u32 mt1_slot_get(u32 n, struct mt1_slot2 *h)
{
    if (mt1_rd(MT1_SLOT_SECTOR(n), 512u, sector))
        return 0;
    const u32 *w = (const u32 *)sector;
    for (u32 i = 0; i < sizeof *h / 4u; i++)
        ((u32 *)h)[i] = w[i];
    u32 f = mt1_slot_check(h);
    if (f)
        slot_label(h, sector + 128);
    return f;
}

/* the header sector mt1_slot_get read last (list.c: its note record at 192, guestrx.c's MTNT) */
const uint8_t *mt1_slot_sector(void)
{
    return sector;
}

/* LEN bytes from sector FIRST on, to TO: 64 KiB a call, the last call rounded up to a whole sector -> 0 ok */
/* stage 1's steps in units of 0..25, mapped onto its share of the bar (progress.h: MT_PROG_START..MT_PROG_S1_END) */
#define S1P(u) (MT_PROG_START + (MT_PROG_S1_END - MT_PROG_START) * (u) / 25u)

/* LEN bytes from sector FIRST to TO, 64 KiB a call; the bar from P0 to P1 % as it goes (msg.c, progress.h) */
static int read_to(u32 first, u32 len, u8 *to, u32 p0, u32 p1)
{
    for (u32 off = 0; off < len; off += CHUNK) {
        u32 n = len - off < CHUNK ? (len - off + 511u) & ~511u : CHUNK;
        if (mt1_rd(first + off / 512u, n, to + off))
            return -1;
        u32 done = off + n < len ? off + n : len;
        mt1_bar(p0 + (p1 - p0) * (done >> 9) / ((len + 511u) >> 9));
    }
    return 0;
}

/* the sum of N bytes at P, mod 2^32 (the section's byte sum): a word at a time, its four bytes added in two 16-bit
 * lanes of two accumulators (0x00FF00FF masks), folded every 128 words, before a lane could carry (128 x 255 <
 * 65,536) */
static u32 __attribute__((noinline)) byte_sum(const u8 *p, u32 n)
{
    u32 s = 0;
    for (; n && ((u32)p & 3u); n--)
        s += *p++;
    const u32 *w = (const u32 *)p;
    for (u32 nw = n >> 2; nw;) {
        u32 k = nw < 128u ? nw : 128u, lo = 0, hi = 0;
        nw -= k;
        while (k--) {
            u32 v = *w++;
            lo += v & 0x00FF00FFu;
            hi += (v >> 8) & 0x00FF00FFu;
        }
        s += (lo & 0xFFFFu) + (lo >> 16) + (hi & 0xFFFFu) + (hi >> 16);
        if (!(nw & 0x380u))                             /* every 1,024 words */
            mt1_pump();
    }
    p = (const u8 *)w;
    for (n &= 3u; n; n--)
        s += *p++;
    return s;
}

/* section 3 of the container at C (LEN bytes): -> its stream (after the 8-byte header) and length, or 0 */
static const u8 *main_os(const u8 *c, u32 len, u32 *stream_len)
{
    if (be32(c) != ELE3)
        return 0;
    u32 count = be32(c + CONT_COUNT);
    if (count == 0 || count > 16u || CONT_TABLE + 16u * count > len)
        return 0;
    for (u32 k = 0; k < count; k++) {
        const u8 *e = c + CONT_TABLE + 16u * k;
        u32 id = be32(e), off = be32(e + 4), stored = be32(e + 8), dest = be32(e + 12);
        if (id != 3u)
            continue;
        if (dest != MT_IMAGE || stored < 8u || off > len || stored > len - off)
            return 0;
        u32 n = be32(c + off), sum = be32(c + off + 4);
        if (n > stored - 8u)
            return 0;
        if (byte_sum(c + off + 8u, n) != sum)
            return 0;
        *stream_len = n;
        return c + off + 8u;
    }
    return 0;
}

static u32 nothing(u32 why)
{
    mt1_state.why = why;
    return why;
}

/* our soft reset, as stock's (0x40005608): the panel link quiet (guest.h; returns with interrupts masked), the
 * bootstrap's reboot marker word cleared, RCR SOFTRST; the mark through the uncached alias first */
static void __attribute__((noreturn)) reset_with(const struct mt_mark *m)
{
    volatile u32 *dst = (volatile u32 *)(MT_MARK + MT1_UC);
    mt1_panel_quiet();
    __asm__ volatile("move.w #0x2700,%%sr" ::: "memory");
    for (u32 i = 0; i < sizeof *m / 4u; i++)
        dst[i] = ((const u32 *)m)[i];
    *(volatile u32 *)0x48000000u = 0;
    *(volatile u8 *)0xEC090000u = 0x80;
    for (;;)
        ;
}

int mt1_drive_ok(void)
{
#ifdef MT1_EARLY
    if (mt1_io_early)                            /* the early driver up, and the card as large as stock needs it */
        return e_mmc_st.up && e_mmc_st.sec_count >= MT1_DRV_END;
#endif
    return DRV_READY && DRV_SECTORS >= MT1_DRV_END;
}

/* a v1 slot (the OS container as the .syx holds it): read, its CRC (with its copy through the uncached alias in the
 * same pass: the window only, a container that fails is never used), section 3 found and its byte sum checked, the
 * MAIN OS unpacked (depack.S), the image's CRC (with its copy). -> 0 with M's image and range filled, or a why */
static u32 stage_v1(const struct mt1_slot *h, u32 first, struct mt_mark *m)
{
    u8 *c = (u8 *)MT1_CONT_AT;
    if (read_to(first, h->cont_len, c, S1P(0), S1P(8)))
        return MT1_WHY_READ;
    mt1_state.t_read = DTCN0;
    mt1_state.cont_len = h->cont_len;
    if (mt_crc32_copy(c, h->cont_len, c + MT1_UC) != h->cont_crc)
        return MT1_WHY_CONT_CRC;
    mt1_bar(S1P(11));
    u32 stream_len = 0;
    const u8 *stream = main_os(c, h->cont_len, &stream_len);
    if (!stream)
        return MT1_WHY_CONT;
    u32 img_len = mt1_depack(stream, stream_len, (u8 *)MT1_IMG_AT, MT1_IMG_MAX, mt1_pump);
    if (img_len < MT_IMG_MIN)
        return MT1_WHY_DEPACK;
    mt1_bar(S1P(21));
    mt1_state.t_depack = DTCN0;
    mt1_state.img_len = img_len;
    m->img_len = img_len;
    m->img_crc = mt_crc32_copy((const void *)MT1_IMG_AT, img_len, (void *)(MT1_IMG_AT + MT1_UC)); /* + its copy */
    m->nranges = 1;
    m->r[0].nor_off = MT_CONT_LO;              /* the whole container, where the SPI NOR keeps it */
    m->r[0].len = h->cont_len;
    m->r[0].addr = MT1_CONT_AT;
    m->r[0].crc = h->cont_crc;
    return 0;
}

/* a v2 slot (the MAIN OS stored unpacked, s1.h): the image read to the window's image part, the ranges to its
 * container part one after the other (each at a multiple of 4); each one's CRC with its copy through the uncached
 * alias in the same pass (as v1's); the first range must start with the container's ELE3 magic. Nothing is unpacked:
 * the image's bytes are the ones its CRC was taken on when the slot was written. -> 0 with M filled, or a why */
static u32 stage_v2(const struct mt1_slot2 *h, u32 first, struct mt_mark *m)
{
    u32 room = mt1_slot2_room(h);              /* (mt1_slot_get checked it: not 0) */
    u8 *c = (u8 *)MT1_CONT_AT;
    if (read_to(first, h->img_len, (u8 *)MT1_IMG_AT, S1P(0), S1P(12))
        || read_to(first + MT1_V2_RNG(h->img_len) / 512u, room, c, S1P(12), S1P(16)))
        return MT1_WHY_READ;
    mt1_state.t_read = DTCN0;
    mt1_state.cont_len = room;
    mt1_state.img_len = h->img_len;
    if (mt_crc32_copy((const void *)MT1_IMG_AT, h->img_len, (void *)(MT1_IMG_AT + MT1_UC)) != h->img_crc)
        return MT1_WHY_IMG_CRC;
    mt1_bar(S1P(21));
    for (u32 k = 0; k < h->nranges; k++) {
        const struct mt1_rng *r = &h->r[k];
        if (mt_crc32_copy(c, r->len, c + MT1_UC) != r->crc)
            return MT1_WHY_CONT_CRC;
        m->r[k].nor_off = MT_CONT_LO + r->off;
        m->r[k].len = r->len;
        m->r[k].addr = (u32)c;
        m->r[k].crc = r->crc;
        c += (r->len + 3u) & ~3u;
    }
    if (be32((const u8 *)MT1_CONT_AT) != ELE3)
        return MT1_WHY_CONT;
    mt1_state.t_depack = DTCN0;
    m->img_len = h->img_len;
    m->img_crc = h->img_crc;
    m->nranges = h->nranges;
    return 0;
}

/* Multitone's own name, version and date (s1.h MT1_RELEASE, MT1_DATE), in .data as msg.c's texts */
#ifndef MT1_DATE
#error "MT1_DATE (YYYY-MM-DD, the source commit's date) is set by scripts/gen_multitone_code.py"
#endif
char mt1_txt_self[] __attribute__((section(".data"))) = "MULTITONE";
char mt1_txt_self_ver[] __attribute__((section(".data"))) = MT1_RELEASE " " MT1_DATE;

/* stage 1's boot frame (the User, 2026-11-28): "MULTITONE" and its version and date above the bar at PCT, L3 and L4
 * under it */
static void show_s1(const char *l3, const char *l4, u32 pct)
{
    const char *lines[4];                                /* (set one by one: an initialiser list calls memcpy) */
    lines[0] = mt1_txt_self;
    lines[1] = mt1_txt_self_ver;
    lines[2] = l3;
    lines[3] = l4;
    mt1_show_bar(lines, 4, pct);
}

static char txt_booting[] __attribute__((section(".data"))) = "BOOTING";

/* stage 1 booting as itself by pick 0 (the root's, or 1.12 + MULTITONE in the PLAY menu; the User, 2026-11-28): no
 * bar (stock's own start-up has no step to move it: it would look stuck), "MULTITONE", its version and date,
 * "BOOTING", "1.12 + MULTITONE", centred */
static void show_self(void)
{
    const char *lines[4];
    lines[0] = mt1_txt_self;
    lines[1] = mt1_txt_self_ver;
    lines[2] = txt_booting;
    lines[3] = mt1_txt_stock;
    mt1_show(lines, 4);
}

/* a pick that failed twice (the User, 2026-11-28): no bar, "MULTITONE", its version and date, "SLOT n NAME FAILED
 * TWICE" (the name trimmed as on the booting screen, msg.c mt1_slot_lines) or, when that is over a line's width,
 * "SLOT n NAME" / "FAILED TWICE", then "BOOTING" / "1.12 + MULTITONE", centred */
static void show_failed(const char *head_name, u32 slot)
{
    char l3[MT1_MSG_COLS + 1u], nm[MT1_MSG_COLS + 1u], sl[MT1_MSG_COLS + 1u];
    mt1_slot_lines(l3, nm, head_name, slot);            /* l3 "BOOTING SLOT n" (the slot from its 8th character) */
    u32 j = 0, f = 0;
    for (u32 k = 8u; l3[k]; k++)
        sl[j++] = l3[k];
    if (nm[0] && j < MT1_MSG_COLS)
        sl[j++] = ' ';
    for (u32 k = 0; nm[k] && j < MT1_MSG_COLS; k++)
        sl[j++] = nm[k];
    while (mt1_txt_failed[f])
        f++;
    u32 one = j + 1u + f <= MT1_MSG_COLS;               /* "SLOT n NAME FAILED TWICE" fits on one line */
    if (one) {
        sl[j++] = ' ';
        for (u32 k = 0; k < f; k++)
            sl[j++] = mt1_txt_failed[k];
    }
    sl[j] = 0;
    const char *lines[6];
    u32 n = 0;
    lines[n++] = mt1_txt_self;
    lines[n++] = mt1_txt_self_ver;
    lines[n++] = sl;
    if (!one)
        lines[n++] = mt1_txt_failed;
    lines[n++] = txt_booting;
    lines[n++] = mt1_txt_stock;
    mt1_show(lines, n);
}

#ifdef MT1_EARLY
uint32_t mt_check_staged(const struct mt_mark *m);                 /* kernel.c: the mark's checks, no CRC */
void __attribute__((noreturn)) mt_boot_staged(const struct mt_mark *m);   /* kernel.c: copy, patch, jump */
void mt_cache(int on);                                              /* kernel.c */
int mt1_early_leave(void);                                          /* s1early.c: -> 0 everything put back */
void mt1_early_replay(void);                                        /* s1early.c */
void mt1_early_stamp(void);                                         /* s1early.c: the 4 words at MT1_EARLY_STAMP_AT */
uint32_t mt1_early_defer(uint32_t why);                             /* s1early.c: -> 0 (the late hook decides) */

/* an early chain, M staged and checked, R the root as it must now be written (by the guest: option D). The jump
 * when the root says so (MT1_ROOT_NOBS) and the kernel's checks pass on the staged guest and every driver put its
 * registers back: the glass cleared (a stock guest diffs its first frames against a blank BACK), the card IDLE, the
 * kernel's boot without the reset. Else our soft reset, decided earlier: the card IDLE and the bus back first.
 * -> only a why when the kernel refuses the staged guest (the late hook then decides, as before) */
static u32 chain_early(struct mt_mark *m, const struct mt1_root *r, const char *name)
{
    struct mt1_early *e = &mt1_early_st;
    if (mt_check_staged(m))
        return mt1_early_defer(MT1_ED_CHECK);
    m->spare[1] = mt1_root_pack(r);              /* the root the guest writes (fgstate.c mt1_dfr) */
    mt1_bar(MT_PROG_S1_END);
    mt_prog_put(MT_PROG_AT + MT1_UC, name, MT_PROG_S1_END);    /* the guest goes on from here */
    mt1_state.why = MT1_WHY_CHAINED;
    mt1_state.t_reset = DTCN0;
    u32 nobs = MT_NOBS_OFF;
    if (r->spare & MT1_ROOT_NOBS) {
        const char *none = 0;
        mt1_show(&none, 0);                       /* the glass blank (0 lines) */
        nobs = mt1_early_leave() ? MT_NOBS_CHECK : MT_NOBS_TAKEN;   /* a park or a read-back wrong: the reset */
    } else {
        (void)mt1_early_leave();
    }
    e->verdict = nobs == MT_NOBS_TAKEN ? MT1_EV_JUMP : MT1_EV_RESET;
    e->why = MT1_WHY_CHAINED;
    mt1_state.route = nobs == MT_NOBS_TAKEN ? MT_ROUTE_NOBS : MT_ROUTE_RESET;
    mt1_state.route_why = nobs;
    m->spare[0] = nobs;
    m->crc = mt_crc32(m, sizeof *m - 4u);
    mt1_keep();
    mt1_early_stamp();
    mt_cache(0);
    if (nobs == MT_NOBS_TAKEN) {
        mt1_state.t_nobs = DTCN0;
        mt1_keep();
        mt_boot_staged(m);
    }
    reset_with(m);
}
#endif

/* the chain of the root R's pick (its header read and checked, its image and ranges staged, the root written: pending 1,
 * tries + 1, the mark, our soft reset): -> a why only when stock goes on. The same code for a pick at power-on and a
 * pick in the PLAY menu (menu.c). */
static u32 chain(struct mt1_root *r)
{
    mt1_state.pick = r->pick;
    mt1_state.tries = r->tries;
    struct mt1_slot2 h;                          /* (v1 or v2: the name at the same place) */
    u32 fmt = mt1_slot_get(r->pick, &h);
    if (!fmt)
        return nothing(MT1_WHY_SLOT);
    mt1_state.fmt = fmt;
    /* the wave's shape (wave.c mt_wave_of): by the header's MTID record (slot_label: a name only from a valid one), else
     * by one sector of a v2 slot's image; not read: the default's */
    u32 got = h.name[0] || (fmt == 2u && h.base == 0x0112u
                            && !mt1_rd(MT1_SLOT_SECTOR(r->pick) + 1u + MT_WAVE_SITE / 512u, 512u, sector));
    mt_wave.shape = ((u32 (*)(const u8 *, u32))MT1_WAVE_OF)(got ? sector : 0, h.name[0]);
    char name[MT1_MSG_COLS + 1u], l3[MT1_MSG_COLS + 1u], l4[MT1_MSG_COLS + 1u];
    mt1_name(name, h.name, r->pick);                     /* (the record's name, as before) */
    mt1_slot_lines(l3, l4, h.name, r->pick);
    show_s1(l3, l4, S1P(0));                             /* the bar: MT_PROG_START .. MT_PROG_S1_END here */
    struct mt_mark m;
    for (u32 i = 0; i < sizeof m / 4u; i++)
        ((u32 *)&m)[i] = 0;
    u32 first = MT1_SLOT_SECTOR(r->pick) + 1u;
    u32 why = fmt == 1u ? stage_v1((const struct mt1_slot *)&h, first, &m) : stage_v2(&h, first, &m);
    if (why)
        return nothing(why);
    m.magic = MT_MAGIC_MARK;
    m.version = MT_VERSION;
    m.build = mt_head.build;
    m.slot = r->pick;
    m.base = h.base;
    m.img_addr = MT1_IMG_AT;
    m.crc = mt_crc32(&m, sizeof m - 4u);

    r->pending = 1;
    r->tries = r->tries + 1u;
    r->last_why = MT1_WHY_CHAINED;
    if (mt1_root_write(r))
        return nothing(MT1_WHY_ROOT_WRITE);
#ifdef MT1_EARLY
    if (mt1_io_early)
        return chain_early(&m, r, name);
#endif
    mt1_bar(MT_PROG_S1_END);
    mt_prog_put(MT_PROG_AT + MT1_UC, name, MT_PROG_S1_END);    /* the guest goes on from here */
    mt1_state.why = MT1_WHY_CHAINED;
    mt1_state.t_reset = DTCN0;
    /* the bar's last bytes go out in reset_with (mt1_panel_quiet: stock's ring idle, then UART8 empty) */
    /* the chain without the reset is OFF for good (2026-11-27, proven on the DN2: the guest's +Drive start-up fails
     * on it and stock then formats the +Drive at the next boot; docs/research/storage/drive-wipe-2026-11-27.md):
     * the root's MT1_ROOT_NOBS is ignored, every chain goes through our soft reset */
    u32 nobs = MT_NOBS_OFF;
    mt1_state.route = MT_ROUTE_RESET;
    mt1_state.route_why = nobs;
    m.spare[0] = nobs;                                   /* the kernel's init records it (mt_state.route_why) */
    m.crc = mt_crc32(&m, sizeof m - 4u);
    mt1_keep();
    reset_with(&m);
}

/* the stamps outlive the reset in the mark's spare half (MT_MARK + 0x80; the kernel's init wipes the mark's first
 * 112 B only, the loader rewrites the chunk's .data): a Wishes guest reads them with PEEK */
void mt1_keep(void)
{
    volatile u32 *keep = (volatile u32 *)(MT_MARK + 0x80u + MT1_UC);
    for (u32 i = 0; i < sizeof mt1_state / 4u; i++)
        keep[i] = ((const volatile u32 *)&mt1_state)[i];
    keep[sizeof mt1_state / 4u] = 0x4D545331u;           /* 'MTS1': the stamps are there */
#ifdef MT1_KERNEL                                        /* ... and how the boot wave ran (wavepump.h mt_pump_word) */
    keep[sizeof mt1_state / 4u + 1u] = ((u32 (*)(const struct mt_pump *))MT1_PUMP_WORD)(&mt1_pump_st);
#endif
}

void mt1_erase(void);                                    /* s1erase.c (via s1rx.c) */
const char *mt1_erase_stop(void);

/* the root's pick was removed (MT1_ROOT_GONE, erase-split2.md 3.3): "SLOT EMPTY" / "PICK WHAT TO BOOT" for about 2 s,
 * then the PLAY list titled PICK WHAT TO BOOT; any end clears the bit (menu.c): a firmware picked is chained now, else
 * (1.12 + MULTITONE, NO, the 60 s time-out) stage 1 goes on as itself */
static char txt_empty[] __attribute__((section(".data"))) = "SLOT EMPTY";
static char txt_pick[] __attribute__((section(".data"))) = "PICK WHAT TO BOOT";
static u32 gone(void)
{
    const char *lines[4];
    lines[0] = mt1_txt_self;
    lines[1] = mt1_txt_self_ver;
    lines[2] = txt_empty;
    lines[3] = txt_pick;
    mt1_show(lines, 4);
    for (u32 t0 = DTCN0; DTCN0 - t0 < 2000u * 132000u;)
        ;
    mt1_list_scan();
    mt1_fm_gone = 1;
    struct mt1_root r;
    if (!mt1_menu(&r)) {
        show_self();
        return nothing(MT1_WHY_PLAY);
    }
    return chain(&r);
}

u32 mt1_late(void)
{
    mt1_state.t_start = DTCN0;
    u32 keys = KEYS[2];
#ifdef MT1_EARLY
    keys |= mt1_early_st.keys2 & KEY_STOP;      /* STOP seen by the early decision counts: recovery either way */
#endif
    mt1_state.keys = keys;
#ifdef MT1_EARLY
    mt1_early_replay();                          /* s1early.c: what the early decision drew, into stock's BACK too */
#endif
    mt1_member_boot(keys);                       /* s1member.c: a member on every boot but STOP held (plain stock) */
    u32 fg = mt1_fg_guard(keys);                 /* fmtguard.c: stock about to format or install its factory content:
                                                    asked first; either answer, this boot chains nothing */
    if (fg)
        return nothing(fg);
#ifdef MT1_EARLY
    if (mt1_early_st.verdict == MT1_EV_STOCK) {  /* decided early: stock goes on; the root it chose written now */
        struct mt1_root w;
        mt_crc_init();
        if (mt1_early_st.root_word && !mt1_root_unpack(mt1_early_st.root_word, &w)
            && (!mt1_drive_ok() || mt1_root_write(&w)))
            mt1_fm.end = MT1_FM_END_WRITE_FAIL;
        return nothing(mt1_early_st.why);
    }
#endif
    if (keys & KEY_STOP) {
        static char recovery[] __attribute__((section(".data"))) = "RECOVERY MODE";
        const char *stop[4];                             /* (the User, 2026-11-28; one frame, no bar: stock boots
                                                            by itself) */
        stop[0] = mt1_txt_stock;
        stop[1] = mt1_txt_self_ver;
        stop[2] = recovery;
        stop[3] = mt1_erase_stop();                      /* s1erase.c: a scheduled erase that has not begun is called off */
        mt1_show(stop, stop[3] ? 4u : 3u);
        return nothing(MT1_WHY_STOP);
    }
    mt_crc_init();
    mt1_erase();                                         /* s1erase.c: a request scheduled by a receiver (ERASE 12),
                                                            run now, before anything boots */
    return mt1_decide(keys);
}

/* the decision from the keys held at power-on (KEYS: channel 2; STOP and the format guard already handled), shared by
 * the late hook (stock's driver and panel) and the early decision (s1early.c: the early drivers, read only): -> the
 * why when stock goes on; a chain returns only when it did not chain */
u32 mt1_decide(u32 keys)
{
    if (keys & KEY_PLAY) {                               /* the fast menu: a pick is chained now */
        mt1_list_scan();
        struct mt1_root r;
        if (!mt1_menu(&r)) {
            if (mt1_fm.end == MT1_FM_END_STOCK)          /* 1.12 + MULTITONE picked (pick 0): stage 1 shows itself */
                show_self();
            return nothing(MT1_WHY_PLAY);
        }
        return chain(&r);
    }
    if (!mt1_drive_ok())
        return nothing(MT1_WHY_NO_DRIVE);
    mt_crc_init();
    struct mt1_root r;
    if (mt1_root_read(&r))
        return nothing(MT1_WHY_NO_ROOT);
    mt1_state.pick = r.pick;
    mt1_state.tries = r.tries;
    if (r.spare & MT1_ROOT_GONE)                         /* the pick was removed (FORGET): the list, its own title */
        return gone();
    if (r.pick == 0) {
        show_self();
        return nothing(MT1_WHY_NO_PICK);
    }
    if (r.pending && r.tries >= MT1_TRIES_MAX) {
        /* its name from its header (v1 or v2, the header's checks as a chain's; "SLOT nn" if it does not read) */
        struct mt1_slot2 h;
        if (!mt1_slot_get(r.pick, &h))
            h.name[0] = 0;
        show_failed(h.name, r.pick);
        return nothing(MT1_WHY_FALLBACK);
    }
    return chain(&r);
}
