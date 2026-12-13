/* Multitone's TEST kernel (mt.h; docs/design/multitone/multiboot.md 1.4 steps 6-7, "Stage 2b"). EMULATOR ONLY, never shipped.
 *
 * mt_init runs where the platform loader calls a kernel chunk's init (the host's start-up, 0x4000053E on stock 1.12:
 * before main, before the BSS clear, the data cache off: mt_init turns it on, write-through, while it works on a
 * mark, and off again before it returns or jumps; see cache_on below). It reads and wipes the MBHO mark; anything
 * wrong in the mark, the staged image or the guest's sites -> it returns and the host boots normally (fail open).
 * Every check is made on
 * the STAGED bytes before one byte of the host's image is written. With everything right it:
 *   1. copies the staged image over 0x40000400 (the host's own code included: this path never returns);
 *   2. patches the guest, by its stock version, over the stock bytes it checked:
 *        R1  the SPI NOR read routine's entry -> jmp mt_read (its first two instructions kept in a trampoline);
 *        U   OsUpgradeStart's job call -> moveq #0,d0: stock's own "Could not initiate OS upgrade" answer;
 *        FG  (1.12) the boot task's state call 0x4002ED5E -> jsr mt_fg_state (fgstate.c, the format guard: a guest
 *            never formats the +Drive nor writes stock's factory content at boot, docs/design/multitone/format-guard.md);
 *        every site and the guard's anchors are checked first (fgsites.h: the bytes stock 1.12 holds there);
 *   3. clears the maintenance bit (bit 5) of the boot-flags word it hands the guest: no MAINTENANCE MODE;
 *   4. clears the RAM listed in MT_CLEARS (bytes a guest reads before anything writes them; empty: see the
 *      design's "Stage 2b" for the measured read-before-write trace, scripts/emu_multitone_p3.py --runs rbw);
 *   5. jumps through the guest's vector at 0x40000400 with that flags word, as the bootstrap does, every register
 *      but SP cleared (go()).
 *
 * The same boot (steps 1-5) runs without the reset from nobs.c (mt_check_staged: the checks without the two CRCs;
 * mt_boot_staged: with the data cache off); mt_state.route and route_why say which route this boot took.
 *
 * mt_read is the guest's NOR read from then on: a read inside the OS container (0x80000..0x400000) is answered from
 * the staged copy when a staged range holds all of it, else refused (0xFF bytes, counted: the host's container is
 * never read for the guest); a read outside the container (the three 4 B COKi probes) reaches the real flash, and a
 * COKi found there is answered as erased flash (counted), so the guest never moves it and never erases the NOR; the
 * host's own next normal boot moves it as stock does. */

#define MT1_KERNEL_DEFS                         /* the kernel chunk's one copy of s1.h mt1_slot2_room and fgsites.h's tables */
#include "mt.h"
#include "progress.h"
#include "s1.h"
#include "fgsites.h"

typedef uint32_t u32;
typedef uint16_t u16;
typedef uint8_t u8;

#define FLAGS_HOST   (*(volatile u32 *)0x40287A60u)  /* stock 1.12's copy of the bootstrap's flags word (the host) */
#define FLAG_MAINT   0x20u

struct mt_state mt_state __attribute__((section(".data"), aligned(4))) = {0};
#ifdef MT1_EARLY
#define HEAD_CAPS MT_HEAD_EARLY                 /* (mt.h) the early decision: a guest may set the jump */
#else
#define HEAD_CAPS 0u
#endif
const volatile struct mt_head mt_head __attribute__((section(".text.entry"), used)) = {
    MT_MAGIC_HEAD, 0, &mt_state, HEAD_CAPS
};

/* the trampoline: the read routine's first 8 bytes (lea -12(sp),sp; movem.l d2-d3/a2,(sp)), then jmp entry+8 */
u16 mt_tramp[7] __attribute__((section(".data"), aligned(4))) = {0};

struct ver {
    u32 base, read_va, upg_va;
    u8 read_stock[8], upg_stock[6];
};
static const struct ver vers[2] = {
    {0x0112u, 0x401353AEu, 0x4012681Cu, {0x4F, 0xEF, 0xFF, 0xF4, 0x48, 0xD7, 0x04, 0x0C},
     {0x4E, 0xB9, 0x40, 0x12, 0x9C, 0x56}},
    {0x0111u, 0x401350CEu, 0x4012653Cu, {0x4F, 0xEF, 0xFF, 0xF4, 0x48, 0xD7, 0x04, 0x0C},
     {0x4E, 0xB9, 0x40, 0x12, 0x99, 0x76}},
};

/* RAM stock reads before it writes it, cleared before the jump (emu_multitone_ramread.py; empty: none needed) */
struct clr { u32 va, len; };
#ifndef MT_CLEARS
#define MT_CLEARS {0, 0}
#endif
static const struct clr clears[] = {MT_CLEARS};

/* CRC-32 (zlib's), four bytes a step ("slicing by 4", docs/design/multitone/multiboot.md "Stage 1 speed"). crc_tab[0..3]
 * are the four slice tables T0..T3 (T0 = the byte table, Tk[i] = Tk-1[i] >> 8 ^ T0[Tk-1[i] & 0xFF]) stored
 * byte-reversed: the CRC is kept byte-reversed too, from the first byte to the last, so a big-endian word read XORs
 * straight into it and the byte that comes first in memory indexes T3 (the same arithmetic as the usual
 * little-endian slicing, with every word byte-reversed). Same value as the byte loop, for any length and alignment.
 * (2026-12-11: the byte loop runs byte-reversed on T0 as well, so no separate byte table: 1 KiB of the chunk, which
 * had no room for the kept stamp.) */
static u32 crc_tab[4][256] __attribute__((section(".data"))) = {{0}};

static u32 rev(u32 v)
{
    return v << 24 | (v & 0xFF00u) << 8 | (v >> 8 & 0xFF00u) | v >> 24;
}

static void crc_init(void)
{
    for (u32 i = 0; i < 256; i++) {
        u32 c = i;
        for (int k = 0; k < 8; k++)
            c = (c >> 1) ^ (0xEDB88320u & (0u - (c & 1u)));
        crc_tab[0][i] = rev(c);
    }
    for (u32 i = 0; i < 256; i++) {
        u32 t = rev(crc_tab[0][i]);
        for (u32 k = 1; k < 4; k++) {
            t = (t >> 8) ^ rev(crc_tab[0][t & 0xFFu]);
            crc_tab[k][i] = rev(t);
        }
    }
}

/* N bytes from B, the CRC byte-reversed in R: c = T0[(c ^ b) & 255] ^ c >> 8, each side byte-reversed */
static u32 crc_bytes(u32 r, const u8 *b, u32 n)
{
    const u32 *t = crc_tab[0];
    while (n--)
        r = t[(r >> 24) ^ *b++] ^ (r << 8);
    return r;
}

/* NW aligned words from W, the CRC byte-reversed in R; with TO set, each word is also stored at TO (the uncached
 * alias copy of stage 1, in the same pass) */
/* one word: x = r ^ the word; r = t0[x & 255] ^ t1[(x >> 8) & 255] ^ t2[(x >> 16) & 255] ^ t3[x >> 24]
 * (17 instructions a word with the loop, GCC's -Os made 24 of it) */
#define CRC_STEP                                                \
    "eor.l   %[r],%[x]\n\t"                                     \
    "mvz.b   %[x],%[i]\n\t"                                     \
    "move.l  (%[t0],%[i].l*4),%[r]\n\t"                         \
    "lsr.l   #8,%[x]\n\t"                                       \
    "mvz.b   %[x],%[i]\n\t"                                     \
    "move.l  (%[t1],%[i].l*4),%[i]\n\t"                         \
    "eor.l   %[i],%[r]\n\t"                                     \
    "lsr.l   #8,%[x]\n\t"                                       \
    "mvz.b   %[x],%[i]\n\t"                                     \
    "move.l  (%[t2],%[i].l*4),%[i]\n\t"                         \
    "eor.l   %[i],%[r]\n\t"                                     \
    "lsr.l   #8,%[x]\n\t"                                       \
    "move.l  (%[t3],%[x].l*4),%[i]\n\t"                         \
    "eor.l   %[i],%[r]\n\t"                                     \
    "subq.l  #1,%[n]\n\t"                                       \
    "bne.s   1b\n"

static u32 crc_words(u32 r, const u32 *w, u32 nw, volatile u32 *to)
{
    const u32 *t0 = crc_tab[0], *t1 = crc_tab[1], *t2 = crc_tab[2], *t3 = crc_tab[3];
    u32 x, i;
    if (!nw)
        return r;
    if (to)
        __asm__ volatile("1:\tmove.l  (%[w])+,%[x]\n\t"
                         "move.l  %[x],(%[to])+\n\t" CRC_STEP
                         : [r] "+d"(r), [w] "+a"(w), [n] "+d"(nw), [to] "+a"(to), [x] "=&d"(x), [i] "=&d"(i)
                         : [t0] "a"(t0), [t1] "a"(t1), [t2] "a"(t2), [t3] "a"(t3)
                         : "cc", "memory");
    else
        __asm__ volatile("1:\tmove.l  (%[w])+,%[x]\n\t" CRC_STEP
                         : [r] "+d"(r), [w] "+a"(w), [n] "+d"(nw), [x] "=&d"(x), [i] "=&d"(i)
                         : [t0] "a"(t0), [t1] "a"(t1), [t2] "a"(t2), [t3] "a"(t3)
                         : "cc", "memory");
    return r;
}

#undef CRC_STEP

static u32 crc32(const void *p, u32 n)
{
    const u8 *b = (const u8 *)p;
    u32 head = (0u - (u32)b) & 3u;
    if (head > n)
        head = n;
    u32 r = crc_bytes(0xFFFFFFFFu, b, head);     /* (byte-reversed throughout: ~0 is its own reverse) */
    b += head;
    n -= head;
    if (n >= 4u) {
        r = crc_words(r, (const u32 *)b, n >> 2, 0);
        b += n & ~3u;
    }
    return ~rev(crc_bytes(r, b, n & 3u));
}

static void copy(void *dst, const void *src, u32 n)
{
    u8 *d = (u8 *)dst;
    const u8 *s = (const u8 *)src;
    if ((((u32)d | (u32)s) & 3u) == 0) {
        for (; n >= 32; n -= 32, d += 32, s += 32)   /* eight words through d0-d7 */
            __asm__ volatile("movem.l (%0),%%d0-%%d7\n\tmovem.l %%d0-%%d7,(%1)"
                             :: "a"(s), "a"(d) : "d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "memory");
        for (; n >= 4; n -= 4, d += 4, s += 4)
            *(u32 *)d = *(const u32 *)s;
    }
    while (n--)
        *d++ = *s++;
}

static void fill(void *dst, u8 v, u32 n)
{
    u8 *d = (u8 *)dst;
    while (n--)
        *d++ = v;
}

static int inside(u32 a, u32 n, u32 lo, u32 hi)
{
    return n <= hi - lo && a >= lo && a - lo <= hi - lo - n;
}

static int same(const u8 *a, const u8 *b, u32 n)
{
    while (n--)
        if (*a++ != *b++)
            return 0;
    return 1;
}

/* N bytes at A against fgsites.h's bytes from AT (decoded: anchors 5 and 6 are stored XOR 0xFF) */
static int same_fg(const u8 *a, u32 at, u32 n)
{
    for (u32 i = 0; i < n; i++)
        if (a[i] != mt_fg_byte(at + i))
            return 0;
    return 1;
}

/* the guest's sites, read in an image whose byte for VA is at img + (VA - MT_IMAGE); base 1.12: every site and anchor
 * of fgsites.h (R1 and U among them), the format guard's included */
static int sites_ok(const u8 *img, u32 len, const struct ver *v)
{
    if (v->read_va + 8u > MT_IMAGE + len || v->upg_va + 6u > MT_IMAGE + len)
        return 0;
    if (!same(img + (v->read_va - MT_IMAGE), v->read_stock, 8) || !same(img + (v->upg_va - MT_IMAGE), v->upg_stock, 6))
        return 0;
    if (v->base != 0x0112u)
        return 1;                               /* (1.11: the guard's site not looked up; R1 and U only) */
    for (u32 k = 0; k < MT_FG_SITES; k++) {
        const struct mt_fgsite *f = &mt_fg_sites[k];
        if (f->va + f->len > MT_IMAGE + len || !same_fg(img + (f->va - MT_IMAGE), f->at, f->len))
            return 0;
    }
    return 1;
}

int mt_read(u32 off, u32 len, u8 *dst);

static void patch(const struct ver *v)
{
    u8 *r = (u8 *)v->read_va;
    u8 *t = (u8 *)mt_tramp;
    u32 back = v->read_va + 8u, to = (u32)mt_read;
    copy(t, r, 8);
    t[8] = 0x4E; t[9] = 0xF9;
    t[10] = back >> 24; t[11] = back >> 16; t[12] = back >> 8; t[13] = back;
    r[0] = 0x4E; r[1] = 0xF9;                   /* jmp mt_read.l; nop */
    r[2] = to >> 24; r[3] = to >> 16; r[4] = to >> 8; r[5] = to;
    r[6] = 0x4E; r[7] = 0x71;
    u8 *u = (u8 *)v->upg_va;                    /* moveq #0,d0; nop; nop */
    u[0] = 0x70; u[1] = 0x00; u[2] = 0x4E; u[3] = 0x71; u[4] = 0x4E; u[5] = 0x71;
    if (v->base == 0x0112u) {                   /* FG: jsr mt_fg_state.l (over jsr 0x4012D484.l) */
        u8 *g = (u8 *)MT_FG_SITE_VA;
        u32 fg = (u32)mt_fg_state;
        g[0] = 0x4E; g[1] = 0xB9;
        g[2] = fg >> 24; g[3] = fg >> 16; g[4] = fg >> 8; g[5] = fg;
    }
}

static const struct ver *ver_of(u32 base)
{
    for (u32 k = 0; k < sizeof vers / sizeof vers[0]; k++)
        if (vers[k].base == base)
            return &vers[k];
    return 0;
}

/* the patches alone, on a guest already in place (the P8 snapshot runs) -> 0 ok */
int mt_patch_live(u32 base)
{
    const struct ver *v = ver_of(base);
    if (!v)
        return MT_WHY_VERSION;
    if (!sites_ok((const u8 *)MT_IMAGE, 0x00400000u, v))
        return MT_WHY_SITE;
    patch(v);
    mt_state.base = base;
    return 0;
}

/* CRCS 0: without the staged ranges' and the image's CRCs (the route without the reset: stage 1 has just computed
 * them on the words it stored, and no reset came between) */
static u32 check(const struct mt_mark *m, int crcs)
{
    if (m->magic != MT_MAGIC_MARK || m->version != MT_VERSION)
        return MT_WHY_MAGIC;
    if (m->crc != crc32(m, sizeof *m - 4u))
        return MT_WHY_CRC;
    if (m->build != mt_head.build)
        return MT_WHY_BUILD;
    if (m->slot >= MT_SLOTS)
        return MT_WHY_SLOT;
    if (m->img_len < MT_IMG_MIN || (m->img_addr & 3u) || !inside(m->img_addr, m->img_len, MT_WIN, MT_WIN_END))
        return MT_WHY_IMG_RANGE;
    if (m->nranges == 0 || m->nranges > MT_RANGES)
        return MT_WHY_RANGES;
    for (u32 k = 0; k < m->nranges; k++) {
        const struct mt_range *r = &m->r[k];
        if (!r->len || !inside(r->addr, r->len, MT_WIN, MT_WIN_END)
            || !inside(r->nor_off, r->len, MT_CONT_LO, MT_CONT_HI)
            || (r->addr < m->img_addr + m->img_len && m->img_addr < r->addr + r->len))
            return MT_WHY_RANGES;
        if (crcs && crc32((const void *)r->addr, r->len) != r->crc)
            return MT_WHY_RANGE_CRC;
    }
    if (crcs && crc32((const void *)m->img_addr, m->img_len) != m->img_crc)
        return MT_WHY_IMG_CRC;
    u32 entry = *(const u32 *)m->img_addr;
    if (entry < MT_IMAGE + 4u || entry >= MT_IMAGE + m->img_len || (entry & 1u))
        return MT_WHY_ENTRY;
    const struct ver *v = ver_of(m->base);
    if (!v)
        return MT_WHY_BASE;
    if (!sites_ok((const u8 *)m->img_addr, m->img_len, v))
        return MT_WHY_SITE;
    return 0;
}

/* the jump, as the bootstrap's `jsr` leaves the stack (a return address, then the flags word at 4(sp)), with every
 * data and address register but SP cleared: the guest's start-up saves registers it never set into its first task
 * context (stock 1.12: the context switch at 0x4000041e), and without the clear the kernel's own leftovers (the
 * window's address, the image length, a kernel address) were what it saved (stage 2b, 2026-11-24). */
static void __attribute__((noreturn)) go(u32 entry, u32 flags)
{
    __asm__ volatile("move.l %1,-(%%sp)\n\t"
                     "pea 1f\n\t"
                     "move.l %0,-(%%sp)\n\t"
                     "moveq #0,%%d0\n\tmoveq #0,%%d1\n\tmoveq #0,%%d2\n\tmoveq #0,%%d3\n\t"
                     "moveq #0,%%d4\n\tmoveq #0,%%d5\n\tmoveq #0,%%d6\n\tmoveq #0,%%d7\n\t"
                     "sub.l %%a0,%%a0\n\tsub.l %%a1,%%a1\n\tsub.l %%a2,%%a2\n\tsub.l %%a3,%%a3\n\t"
                     "sub.l %%a4,%%a4\n\tsub.l %%a5,%%a5\n\tsub.l %%a6,%%a6\n\t"
                     "rts\n"
                     "1:\tbra.s 1b\n" :: "d"(entry), "d"(flags) : "memory");
    __builtin_unreachable();
}

/* The caches while mt_init works on a mark (docs/design/multitone/multiboot.md, "Stage 1 speed, round 2"). The MCF54418
 * reference manual (rev. 5, chapter 6: CACR table 6-3, ACRn table 6-4, 6.4.1.1.1, 6.4.6) and the bootstrap's own
 * code give every value:
 *   at mt_init, as at every MAIN OS entry: CACR = 0x0008C000 (BEC, IEC, SPA: the instruction and branch caches on, the
 *     data cache off), ACR0 = ACR1 = 0: the bootstrap's last writes (0x800001f6..0x80000206, after its own depack;
 *     the start-up before 0x4000055a writes no cache register);
 *   CACHE_ON = 0xA508E000, the bootstrap's own value around its depack (0x8000019e): DEC (data cache on), DESB (store
 *     buffer), DDCM = 10 (cache-inhibited precise outside the ACRs: the registers), DCINVA (invalidate the whole data
 *     cache in the same write: lines the bootstrap's pass left are stale), BEC, IEC, SPA, DNFB;
 *   ACR0_WT = 0x4007E000: stock's own ACR0 range (BA 0x40, ADMSK 0x07: 0x40000000..0x47FFFFFF, the window, the
 *     kernel, the stack and the image) with E = 1, S = 11 (every access) and CM = 00, write-through: a write always
 *     reaches the DDR and never allocates a line (6.4.1.1.1), no line is ever modified, so nothing needs a push
 *     (the bootstrap's own ACR0 around its depack is write-through too, 0x4003E000);
 *   CACHE_OFF = 0x000CC100, the bootstrap's value before it jumps to code it loaded (0x8000763a) and at its start
 *     (0x8000062a): the data cache off again (its lines are valid, unmodified copies of the DDR; the guest's own
 *     start-up sets DCINVA in the write that turns it on, 0x4000055a), the instruction and branch caches invalidated
 *     (ICINVA, BCINVA: the host's start-up code at 0x400004e8.. may sit in the instruction cache, and the copy just
 *     wrote the guest's over it) and left on, as the bootstrap hands them to MAIN OS. A NOP first empties the store
 *     buffer (6.4.4.2.2), and ACR0 goes back to 0.
 * So the guest (or the host, on a failed mark) starts in the bootstrap's own hand-off state, with empty instruction
 * and branch caches. */
#define CACHE_ON   0xA508E000u
#define ACR0_WT    0x4007E000u
#define CACHE_OFF  0x000CC100u

static void cache_on(void)
{
    __asm__ volatile("movec %0,%%cacr\n\tmovec %1,%%acr0" :: "d"(CACHE_ON), "d"(ACR0_WT) : "memory");
}

static void cache_off(void)
{
    __asm__ volatile("nop\n\tmovec %0,%%acr0\n\tmovec %1,%%cacr\n\tnop" :: "d"(0u), "d"(CACHE_OFF) : "memory");
}

static void __attribute__((noreturn)) boot(const struct mt_mark *mk);

/* for s1early.c: the same write-through data cache around its slot staging (its reads, CRCs, depack), off again
 * (the bootstrap's hand-off state, the instruction and branch caches invalidated) before it returns or jumps */
void mt_cache(int on)
{
    if (on)
        cache_on();
    else
        cache_off();
}

/* for nobs.c (the route without the reset): the mark's checks without the two CRCs, and the boot */
uint32_t mt_check_staged(const struct mt_mark *m)
{
    return check(m, 0);
}

void __attribute__((noreturn)) mt_boot_staged(const struct mt_mark *m)
{
    mt_state.route = MT_ROUTE_NOBS;
    mt_state.route_why = MT_NOBS_TAKEN;
    boot(m);
}

void mt_init(void)
{
    volatile u32 *mv = (volatile u32 *)MT_MARK;
    struct mt_mark m;
    for (u32 k = 0; k < sizeof m / 4u; k++)
        ((u32 *)&m)[k] = mv[k];
    for (u32 k = 0; k < sizeof m / 4u; k++)     /* a mark lasts one boot */
        mv[k] = 0;
    mt_state.why = MT_WHY_NONE;
    if (m.magic == 0) {
        mt_prog_kernel(0);                      /* no guest: no progress record (progress.h) */
#ifdef MT1_EARLY
        mt1_early();                            /* stage 1 decides here (s1early.c); returns when stock goes on */
#endif
        return;
    }
    cache_on();
    crc_init();
    u32 why = check(&m, 1);
    if (why) {
        cache_off();
        mt_prog_kernel(0);
        mt_state.why = why;
#ifdef MT1_EARLY
        /* no MBHO magic: the RAM's leftovers (a power-on), not a chain of ours: stage 1 decides here. A mark of ours
         * that failed its checks: the late hook decides (it counts the tries through stock's driver, so a chain the
         * kernel refuses cannot come round again and again) */
        if (why == MT_WHY_MAGIC)
            mt1_early();
#endif
        return;                                 /* the host boots */
    }
    mt_state.route = MT_ROUTE_RESET;
    mt_state.route_why = m.spare[0];            /* why stage 1 did not chain without the reset */
    boot(&m);
}

/* the staged guest booted (mt_init after the reset, the data cache on since cache_on; nobs.c without it, with the
 * data cache off): copy, patch, jump. cache_off before the jump: on nobs.c's route the data cache is off already, and
 * it only invalidates the instruction and branch caches again (the copy wrote the guest's code) */
static void __attribute__((noreturn)) boot(const struct mt_mark *mk)
{
    struct mt_mark m;
    copy(&m, mk, sizeof m);
    const struct ver *v = ver_of(m.base);
    u32 flags = FLAGS_HOST;                     /* read before the copy: it is in the host's image */
    mt_state.flags_in = flags;
    flags &= ~FLAG_MAINT;
    mt_state.flags_out = flags;
    mt_state.base = m.base;
    mt_state.slot = m.slot;
    mt_state.nranges = m.nranges;
    copy((void *)mt_state.r, m.r, sizeof m.r);
    copy((void *)MT_IMAGE, (const void *)m.img_addr, m.img_len);
    patch(v);
    for (u32 k = 0; k < sizeof clears / sizeof clears[0]; k++)
        if (clears[k].len)
            fill((void *)clears[k].va, 0, clears[k].len);
    mt1_fg.answer = MT1_FG_ANS_NONE;            /* a guest never formats at boot (fgstate.c) */
    mt1_fg.guest = 1;
    mt1_dfr.word = m.spare[1];                  /* the root an early chain wants written (0: none; fgstate.c) */
    mt1_dfr.done = 0;
    mt_state.why = MT_WHY_BOOTED;
    mt_prog_kernel(1);                          /* the bar's percent for the guest (the cache is write-through) */
    cache_off();
    go(*(const u32 *)MT_IMAGE, flags);
}

typedef int (*read_fn)(u32 off, u32 len, u8 *dst);

int mt_read(u32 off, u32 len, u8 *dst)
{
    /* the OS container: never the host's (the overlap test without off + len, which a huge len would wrap) */
    if (off < MT_CONT_HI && (off >= MT_CONT_LO || len > MT_CONT_LO - off)) {
        for (u32 k = 0; k < mt_state.nranges; k++) {
            const struct mt_range *r = &mt_state.r[k];
            if (off >= r->nor_off && len <= r->len && off - r->nor_off <= r->len - len) {
                copy(dst, (const u8 *)r->addr + (off - r->nor_off), len);
                mt_state.staged_reads++;
                return 0;
            }
        }
        fill(dst, 0xFF, len);
        mt_state.refused_reads++;
        return 0;
    }
    int rc = ((read_fn)(void *)mt_tramp)(off, len, dst);
    mt_state.pass_reads++;
    if (len == 4 && (off == 0x400000u || off == 0x800000u || off == 0xC00000u)
        && dst[0] == 'C' && dst[1] == 'O' && dst[2] == 'K' && dst[3] == 'i') {
        fill(dst, 0xFF, 4);                     /* the host moves it (its own boot); the guest never erases */
        mt_state.coki_masked++;
    }
    return rc;
}

/* for stage1.c (the half before the reset, in the same chunk): the table CRC above */
void mt_crc_init(void)
{
    crc_init();
}

uint32_t mt_crc32(const void *p, uint32_t n)
{
    return crc32(p, n);
}

/* the CRC-32 of N bytes at P (4-aligned), each of its words also stored at TO (4-aligned), the last one whole (up
 * to 3 bytes past P + N copied, as stage 1's copy through the uncached alias always did) */
uint32_t mt_crc32_copy(const void *p, uint32_t n, void *to)
{
    const u32 *w = (const u32 *)p;
    volatile u32 *d = (volatile u32 *)to;
    u32 r = crc_words(0xFFFFFFFFu, w, n >> 2, d);
    if (n & 3u) {
        d[n >> 2] = w[n >> 2];
        r = crc_bytes(r, (const u8 *)(w + (n >> 2)), n & 3u);
    }
    return ~rev(r);
}
