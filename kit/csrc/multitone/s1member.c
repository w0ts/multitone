/* Multitone stage 1's stock 1.12 as a member of the shared data rule (the shared-data plan's section 14: "a full
 * member, the reference implementation": it stamps, checks and asks; STOP held at power-on is plain stock).
 *
 * What it does, the same shared C Wishes runs (csrc/mtdata/: record.c, stamp.c, built into this chunk by s1rec.c and
 * s1stp.c) with stage 1's own glue:
 *   - its identity is its MTFW descriptor (registry line 0, STOK: Elektron . DN2 . 1.12, opens Elektron . DN2 .
 *     1.0 . 1.12, runs types 0..4; dnfw.multitone.mtfw.stock_descriptor, passed as MT_FW_DESC by
 *     scripts/gen_multitone_code.py);
 *   - the project settings' record: its 14-byte link in the settings' stored tail (stored + 544, the bytes stock's
 *     saver 0x400df6de zeroes and its loader 0x400df050 never reads; csrc/wishes/item.c PS_LANE), its record in a
 *     cell DN2W (0x5D8000.., the kernel's format, csrc/wishes/store.c's layout and placement);
 *       LOAD (0x400df58c, s1hook.S mt1_ps_load_stub): the link remembered; the UI loop reads its cell;
 *       SAVE (0x400df89e, mt1_ps_save_stub): the kernel's section brought up to date (mt_stamp: PID and MADE at the
 *       first stamped save, LAST = stock 1.12, USES = the live kits' sounds' machine types and the record's
 *       sections), the record's link written into the stored settings, the cell queued for the UI loop. Every other
 *       section (Wishes' 3, a foreign one) is kept byte for byte. A record not read yet (its cell not found, a read
 *       failed) is never guessed: the link is written back as it was loaded, unstamped this once;
 *   - mt1_member is 0 on a STOP boot: every hook then returns at once and the saver's tail stays as stock writes it
 *     (zeros). Nothing is read or written on the +Drive, no question is asked.
 * The saver and the loader run in stock's tasks: they touch RAM only (the record is edited on a copy and handed over
 * with interrupts masked for the copy). The +Drive is read and written by the UI loop alone (mt1_poll ->
 * mt1_member_poll), through stock's block driver, which takes its own lock. */

#define mt_crc32 mtd_crc32                       /* (kernel.c has its own mt_crc32: mtdata's is renamed here) */
#include "../mtdata/cell.h"
#include "../mtdata/mtdata.h"
#include "../mtdata/boot.h"
#include "s1.h"

typedef uint32_t u32;
typedef uint8_t u8;

#ifndef MT_FW_DESC
#error "MT_FW_DESC: dnfw.multitone.mtfw.stock_descriptor()'s bytes, passed by scripts/gen_multitone_code.py"
#endif

#define DRV_READ    ((int (*)(u32, u32, void *))0x4012C87Au)
#define DRV_WRITE   ((int (*)(u32, u32, const void *))0x4012CA60u)
#define DRV_READY   (*(volatile u32 *)0x4461C68Cu)
#define DRV_SECTORS (*(volatile u32 *)0x4461C6B0u)
#define FRAMES      (*(volatile u32 *)0x4058F8D4u)  /* stock's frame clock, 1,500 a second */
#define KEY_STOP    0x10u

#define PS_LANE     544u                         /* the settings' link (csrc/wishes/item.c) */
#define KIT0        0x4210D08Cu                  /* the live kits (csrc/wishes/stampw.c) */
#define KIT_BYTES   23921u
#define KITS        129u
#define KIT_SOUND0  52u
#define SOUND_BYTES 1163u
#define SOUND_TYPE  0xDEu

#define CELL0       0x5D8000u                    /* csrc/wishes/store.c: the cells, their layout and placement */
#define CELLS       92160u
#define CELL_END    (CELL0 + CELLS)
#define CELL_MAGIC  0x444E3257u                  /* 'DN2W' */
#define CELL_VER    1u
#define KIND_PROJECT 5u                          /* wish.h WI_PROJECT */
#define CHECK_XOR   0x57495348u
#define HEAD        20u
#define AT_CHECK    508u
#define PROBE       64u

const u8 mt1_desc[] = MT_FW_DESC;
struct mt1_mem mt1_mem __attribute__((section(".data"), aligned(4))) = {0};
static u8 rec[MT_REC_MAX] __attribute__((section(".data"), aligned(4))) = {0};     /* the record (HAVE) */
static u8 link_in[MT_LINK_BYTES] __attribute__((section(".data"))) = {0};          /* as LOADed or last SAVEd */
static struct mt_link want __attribute__((section(".data"), aligned(4))) = {0};    /* the link to read (WANT) */
static u8 pend[MT_REC_MAX] __attribute__((section(".data"), aligned(4))) = {0};    /* the record to file */
static u32 pend_len __attribute__((section(".data"))) = 0, pend_ver __attribute__((section(".data"))) = 0;
#ifdef MT1_SEC_MEMBER                                  /* stock's block read fills it by DMA: outside the chunk (gen_multitone_code.py S1_SECS, 2026-12-12) */
static u8 *const csec = (u8 *)MT1_SEC_MEMBER;
#else
static u8 csec[512] __attribute__((section(".data"), aligned(16))) = {0};          /* the UI loop's sector */
#endif
static u8 cwork[512] __attribute__((section(".data"), aligned(16))) = {0};         /* the cell being filed */
static u32 pid_count __attribute__((section(".data"))) = 0;
#ifndef MT1_SEC_BOOT112                              /* boot112.c's sector: s1boot.c's MT112_DMA (S1_SECS, 2026-12-12) */
u8 mt1_dma[512] __attribute__((section(".data"), aligned(16))) = {0};           /* boot112.c's sector (MT112_DMA) */
#endif

static u32 get32(const u8 *p)
{
    return (u32)p[0] << 24 | (u32)p[1] << 16 | (u32)p[2] << 8 | p[3];
}

static void put32(u8 *p, u32 v)
{
    p[0] = (u8)(v >> 24);
    p[1] = (u8)(v >> 16);
    p[2] = (u8)(v >> 8);
    p[3] = (u8)v;
}

static void copy(u8 *d, const u8 *s, u32 n)
{
    while (n--)
        *d++ = *s++;
}

/* interrupts masked around a short copy (the hand-over between stock's saver task and the UI loop) */
static u32 mask(void)
{
    u32 sr;
    __asm__ volatile("move.w %%sr,%0\n\tmove.w #0x2700,%%sr" : "=d"(sr) :: "memory");
    return sr;
}

static void unmask(u32 sr)
{
    __asm__ volatile("move.w %0,%%sr" :: "d"(sr) : "memory");
}

static int drive_ok(void)
{
    return DRV_READY && DRV_SECTORS >= CELL_END;
}

static u32 check(const u8 *p)                    /* store.c's */
{
    u32 a = 1, b = 0, k;
    for (k = 0; k < AT_CHECK; k++) {
        a += p[k];
        b += a;
    }
    return (b << 16 ^ a) ^ CHECK_XOR;
}

static int cell_valid(const u8 *p)               /* 1: a whole cell; -1: one, but damaged or a later version's; 0: free */
{
    if (get32(p) == CELL_MAGIC && p[4] == CELL_VER && (u32)(p[6] << 8 | p[7]) <= MT_REC_MAX
        && get32(p + AT_CHECK) == check(p))
        return 1;
    return -mt_cell_was(get32(p));
}

static u32 cell_of(u32 h0, u32 i)
{
    return CELL0 + (h0 % CELLS + i) % CELLS;
}

/* -- boot ------------------------------------------------------------------------------------------------------ */

void mt1_member_boot(u32 keys)
{
    struct mt_self me;
    mt1_mem.desc_ok = mt_desc_self(mt1_desc, sizeof mt1_desc, &me) == 0;
    mt1_mem.member = (keys & KEY_STOP) || !mt1_mem.desc_ok ? 0u : 1u;
}

/* after mt1_late, when stock goes on (s1hook.S mt1_hook): the boot check of the working project (A1's boot112.c),
 * before stock reads it; never on a STOP boot */
int mt1_dbg_poll(void *screen);                   /* (s1rx.c: the debug channel, s1dbg.c) */

void mt1_member_late(void)
{
    if (mt1_mem.member) {
        mt112_boot();
        mt1_dbg_poll(0);                          /* (2026-12-01) screen 0: the debug chunk's boot work, the type guard's
                                                   * two sites (s1type.c), before stock reads the working project */
    }
}

/* boot112.c's view of this build: its identity (none on a STOP boot: nothing there stamps or writes) */
int mt112_self(struct mt_self *s)
{
    if (!mt1_mem.member)
        return -1;
    return mt_desc_self(mt1_desc, sizeof mt1_desc, s);
}

/* stock's project LOADs and NEWs that succeeded (s1hook.S mt1_pj_loaded_stub, mt1_pj_new_stub): boot112.c releases a
 * held working project when this count moves */
u32 mt1_switches __attribute__((section(".data"))) = 0;

u32 mt112_switched(void)
{
    return mt1_switches;
}

/* slotchk112.c's view of this build (A2's slot check): the same identity, none on a STOP boot */
int mt_me(struct mt_self *s)
{
    return mt112_self(s);
}

static void project_uses(struct mt_uses *u, const u8 *r, u32 len, u32 ver);

/* what the live project uses: its kits' sounds and the settings record's sections (the only record stock keeps) */
void mt112_uses(struct mt_uses *u)
{
    static u8 copy_rec[MT_REC_MAX] __attribute__((section(".data"), aligned(4)));
    u32 sr = mask(), len = 0, ver = 1;
    if (mt1_mem.rec_state == MT1_R_HAVE) {
        len = mt1_mem.rec_len;
        ver = mt1_mem.rec_ver;
        copy(copy_rec, rec, len);
    }
    unmask(sr);
    project_uses(u, copy_rec, len, ver);
}

/* -- the settings' LOAD and SAVE (stock's tasks: RAM only) ----------------------------------------------------- */

void mt1_ps_load(u32 live, const u8 *stored)
{
    struct mt_link k;
    (void)live;
    if (!mt1_mem.member)
        return;
    mt1_mem.loads++;
    u32 sr = mask();
    mt1_mem.gen++;
    copy(link_in, stored + PS_LANE, MT_LINK_BYTES);
    if (mt_link_decode(link_in, &k)) {
        want.h0 = k.h0;                          /* (field by field: no memcpy in this chunk) */
        want.h1 = k.h1;
        want.len = k.len;
        want.version = k.version;
        mt1_mem.rec_state = MT1_R_WANT;
    } else {
        mt1_mem.rec_state = MT1_R_NONE;          /* no record: the first save makes one */
        mt1_mem.rec_len = 0;
        mt1_mem.rec_ver = 1;
    }
    unmask(sr);
}

/* what the live project uses: the live kits' sounds' machine types, and the settings record's sections */
static void project_uses(struct mt_uses *u, const u8 *r, u32 len, u32 ver)
{
    mt_uses_clear(u);
    for (u32 n = 0; n < KITS; n++)
        for (u32 t = 0; t < 16u; t++) {
            u32 ty = *(volatile const u8 *)(KIT0 + KIT_BYTES * n + KIT_SOUND0 + SOUND_BYTES * t + SOUND_TYPE);
            if (ty < 0x80u)
                mt_uses_type(u, ty);             /* (a negative type is none) */
        }
    mt_uses_record(u, r, len, ver);
}

static void new_pid(u8 *pid, u32 live)
{
    u8 s[64];
    for (u32 k = 0; k < sizeof s; k++)
        s[k] = *(volatile const u8 *)(live + k);
    u32 a = mt_xxh32(s, sizeof s, FRAMES ^ ++pid_count);
    u32 b = mt_xxh32(s, sizeof s, a ^ 0x9E3779B9u ^ FRAMES);
    put32(pid, a);
    put32(pid + 4, b);
}

void mt1_ps_save(u8 *stored, u32 live)
{
    static u8 work[MT_REC_MAX] __attribute__((section(".data"), aligned(4)));
    struct mt_self me;
    struct mt_uses u;
    struct mt_link k;
    u8 pid[8], link[MT_LINK_BYTES];
    u32 len, ver, sr;
    int r;

    if (!mt1_mem.member)
        return;
    mt1_mem.saves++;
    sr = mask();
    u32 state = mt1_mem.rec_state;
    len = mt1_mem.rec_len;
    ver = mt1_mem.rec_ver;
    if (state == MT1_R_HAVE)
        copy(work, rec, len);
    copy(link, link_in, MT_LINK_BYTES);
    unmask(sr);
    if (state == MT1_R_WANT || state == MT1_R_BAD) {
        copy(stored + PS_LANE, link, MT_LINK_BYTES);   /* not read: kept as loaded (another firmware's record) */
        mt1_mem.kept++;
        return;
    }
    if (state == MT1_R_NONE) {
        len = 0;
        ver = 1;
    }
    if (mt_desc_self(mt1_desc, sizeof mt1_desc, &me)) {
        mt1_mem.skips++;
        return;
    }
    project_uses(&u, work, len, ver);
    new_pid(pid, live);
    r = mt_stamp(work, len, &ver, MT_REC_MAX, me.id, &u, pid);
    if (r <= 0) {                                /* no room, or a record that does not read: never cut a field */
        if (state == MT1_R_HAVE)
            copy(stored + PS_LANE, link, MT_LINK_BYTES);
        mt1_mem.skips++;
        return;
    }
    mt_hash(work, (u32)r, &k.h0, &k.h1);
    k.len = (u32)r;
    k.version = ver;
    mt_link_encode(link, &k);
    copy(stored + PS_LANE, link, MT_LINK_BYTES);
    mt1_mem.stamps++;
    sr = mask();
    int changed = state != MT1_R_HAVE || (u32)r != len || mt1_mem.rec_ver != ver;
    for (u32 i = 0; !changed && i < (u32)r; i++)
        changed = rec[i] != work[i];
    copy(rec, work, (u32)r);
    mt1_mem.rec_len = (u32)r;
    mt1_mem.rec_ver = ver;
    mt1_mem.rec_state = MT1_R_HAVE;
    copy(link_in, link, MT_LINK_BYTES);
    if (changed) {
        copy(pend, work, (u32)r);
        pend_len = (u32)r;
        pend_ver = ver;
        mt1_mem.pend_seq++;
    }
    unmask(sr);
}

/* -- the UI loop: the cells ------------------------------------------------------------------------------------ */

/* the record the last LOAD's link names, read from its cell -> HAVE, or BAD (not on this +Drive, or a bad cell) */
static void read_want(void)
{
    struct mt_link k;
    u32 sr = mask();
    k.h0 = want.h0;
    k.h1 = want.h1;
    k.len = want.len;
    k.version = want.version;
    u32 gen = mt1_mem.gen;
    unmask(sr);
    u32 found = 0;
    for (u32 i = 0; i < PROBE; i++) {
        if (DRV_READ(cell_of(k.h0, i), 512u, csec)) {
            mt1_mem.io_fails++;
            return;                              /* tried again next pass */
        }
        mt1_mem.cells_read++;
        int v = cell_valid(csec);
        if (!v)
            break;                               /* the end of its stretch */
        if (v < 0)
            continue;                            /* damaged, or a later version's: past it */
        u32 n = (u32)(csec[6] << 8 | csec[7]), h0, h1;
        if (get32(csec + 8) != k.h0 || get32(csec + 12) != k.h1 || n != k.len)
            continue;
        mt_hash(csec + HEAD, n, &h0, &h1);
        if (h0 == k.h0 && h1 == k.h1 && mt_rec_valid(csec + HEAD, n, k.version)) {
            found = 1;
            break;
        }
    }
    sr = mask();
    if (gen == mt1_mem.gen && mt1_mem.rec_state == MT1_R_WANT) {
        if (found) {
            copy(rec, csec + HEAD, k.len);
            mt1_mem.rec_len = k.len;
            mt1_mem.rec_ver = k.version;
            mt1_mem.rec_state = MT1_R_HAVE;
        } else {
            mt1_mem.rec_state = MT1_R_BAD;
        }
    }
    unmask(sr);
}

/* the record the last changed SAVE queued, filed as store.c files a cell -> 1 done, 0 tried again next pass */
static int write_pend(void)
{
    u32 sr = mask();
    u32 seq = mt1_mem.pend_seq, len = pend_len, ver = pend_ver, h0, h1;
    for (u32 k = 0; k < 512u; k++)
        cwork[k] = 0;
    copy(cwork + HEAD, pend, len);
    unmask(sr);
    mt_hash(cwork + HEAD, len, &h0, &h1);        /* (hashed again from the copy: a copy is filed as what it is) */
    put32(cwork, CELL_MAGIC);
    cwork[4] = CELL_VER;
    cwork[5] = KIND_PROJECT;
    cwork[6] = (u8)(len >> 8);
    cwork[7] = (u8)len;
    put32(cwork + 8, h0);
    put32(cwork + 12, h1);
    cwork[19] = ver == 2u ? 2u : 0u;
    put32(cwork + AT_CHECK, check(cwork));
    for (u32 i = 0; i < PROBE; i++) {
        u32 s = cell_of(h0, i);
        if (DRV_READ(s, 512u, csec)) {
            mt1_mem.io_fails++;
            return 0;
        }
        mt1_mem.cells_read++;
        int v = cell_valid(csec);
        if (v < 0)
            continue;                            /* (not free) */
        if (v) {
            if (get32(csec + 8) == h0 && get32(csec + 12) == h1) {
                mt1_mem.cells_found++;
                mt1_mem.done_seq = seq;
                return 1;
            }
            continue;
        }
        if (DRV_WRITE(s, 512u, cwork)) {
            mt1_mem.io_fails++;
            return 0;
        }
        mt1_mem.cells_written++;
        mt1_mem.done_seq = seq;
        return 1;
    }
    mt1_mem.lost++;                              /* PROBE full cells in a row */
    mt1_mem.done_seq = seq;
    return 1;
}

void mt1_member_poll(void)
{
    if (!mt1_mem.member || !drive_ok())
        return;
    if (mt1_mem.rec_state == MT1_R_WANT)
        read_want();
    else if (mt1_mem.pend_seq != mt1_mem.done_seq)
        write_pend();
}

#define S1_ISDIRTY ((int (*)(void *))0x4011D5D4u)  /* stock's isDirty, the call 0x4002e464 replaces */
void mt_slotchk_poll(void);                       /* (A2's slotchk112.c) */
void mt_rx_poll(void);                            /* (guestrx.c via s1rx.c) */

/* the UI loop's redraw test in a stage-1 build (0x4002e464, `jsr 0x4011d5d4` -> `jsr mt1_poll`): stock's isDirty,
 * then the member's UI work: A1's LOAD / NEW question and the stamps (boot112.c), A2's slot LOAD after its YES
 * (slotchk112.c), the cells. A STOP boot (member 0) answers as stock. The firmware list is not here: the PLAY menu
 * runs at the decision point (menu.c; until 2026-11-26 this edit also opened a list on stock's UI). */
int mt1_poll(void *screen)
{
    int r = S1_ISDIRTY(screen);
    mt_rx_poll();                                 /* RESTART (10): the reset 200 ms after it (guestrx.c) */
    mt1_dbg_poll(screen);                         /* the debug channel's keys, the type guard's question (s1dbg.c via
                                                   * s1rx.c; never a redraw) */
    if (!mt1_mem.member)
        return r;
    r = mt1_quest_poll(screen, r);                /* the LOAD / NEW question: on a quiet main page, one redraw when it
                                                   * opens and one when it closes (s1quest.c) */
    if (mt112_armed)
        return r;                                 /* (its question first) */
    mt_slotchk_poll();
    mt1_member_poll();
    return r;
}
