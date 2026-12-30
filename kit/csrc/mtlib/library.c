/* The shared sample library (library.h; the format: spec/sample-library.md) */
#include "library.h"

#define LIB       0x700000u
#define INDEX     0x700001u
#define FOLD0     0x700101u
#define EXT       0x6F0000u
#define CAP_LO    2048u
#define EXT_SECS  ((MT_LIB_CAP - CAP_LO) / 8u)
#define M_LIB     0x444E324Cu
#define M_EXT     0x444E3258u
#define M_FOLD    0x444E3246u
#define E_KEY     0x4C494245u

/* the RAM */
#define STAGE(l)  ((l)->ram)
#define IDX(l)    ((l)->ram + 0x10000u)
#define RUNS(l)   ((mt_u32 *)(void *)((l)->ram + 0x110000u))    /* (first, end) of what is taken, for find_room */
#define FOLD(l)   ((l)->ram + 0x131000u)
#define SEC(l)    ((l)->ram + 0x132C00u)
typedef char mt_lib_ram_fits[(0x110000u + 8u * (MT_LIB_CAP + MT_LIB_KEEPS + MT_FOREIGN_RANGES) <= 0x131000u
                              && 0x131000u + MT_LIB_FOLDERS * MT_LIB_FNAME <= 0x132C00u && 0x132C00u + 512u <= MT_LIB_BYTES) ? 1 : -1];

#define ENT(l, k) (IDX(l) + 64u * (k))
#define REC(l, f) (FOLD(l) + MT_LIB_FNAME * (f))

#define TORN_LIB  8u                            /* mt_lib.torn: the superblock */

/* the three parts that may be missing: bit P of mt_lib.parts, of mt_lib.torn */
struct part {
    mt_u32 head, cap, magic, key, secs, ram;
};
static const struct part PART[3] = {
    {EXT, MT_LIB_CAP, M_EXT, 0xA55AC33Cu, EXT_SECS, 0x10000u + 64u * CAP_LO},
    {0x6FF800u, 128u, M_FOLD, 0x3CC35AA5u, 4u, 0x131000u + 32u * 64u},
    {0x6FF808u, MT_LIB_FOLDERS, M_FOLD, 0x3CC35AA5u, 6u, 0x131000u + 32u * 128u},
};

static mt_u32 rd32(const mt_u8 *p) { return p[0] | (mt_u32)p[1] << 8 | (mt_u32)p[2] << 16 | (mt_u32)p[3] << 24; }

static void wr32(mt_u8 *p, mt_u32 v)
{
    p[0] = (mt_u8)v;
    p[1] = (mt_u8)(v >> 8);
    p[2] = (mt_u8)(v >> 16);
    p[3] = (mt_u8)(v >> 24);
}

static void zero(mt_u8 *p, mt_u32 n)
{
    while (n--)
        *p++ = 0;
}

static void copy(mt_u8 *d, const mt_u8 *s, mt_u32 n)
{
    while (n--)
        *d++ = *s++;
}

static mt_u32 adler(const mt_u8 *p, mt_u32 n, mt_u32 s)
{
    mt_u32 a = s & 0xFFFFu, b = s >> 16;
    while (n) {
        mt_u32 m = n < 5552u ? n : 5552u;       /* the most that cannot overflow b */
        n -= m;
        while (m--) {
            a += *p++;
            b += a;
        }
        a %= 65521u;
        b %= 65521u;
    }
    return b << 16 | a;
}

/* -- the +Drive ---------------------------------------------------------------------------------------------------------- */

mt_u32 mt_lib_ceil(const struct mt_lib *l)
{
    mt_u32 n = l->io->sectors();
    return n <= MT_LIB_DATA + 0x200000u + 0x800u ? MT_LIB_DATA : (n - 0x200000u) & ~0x7FFu;
}

static int within(mt_u32 at, mt_u32 n, mt_u32 lo, mt_u32 hi) { return at >= lo && at < hi && n <= hi - at; }

static int put_sectors(struct mt_lib *l, mt_u32 at, mt_u32 bytes, const void *p)
{
    mt_u32 n = bytes / 512u, ok = 0;
    if (!n || bytes & 511u)
        return MT_LIB_BAD;
    for (mt_u32 k = 0; k < 3u; k++)
        ok |= (mt_u32)within(at, n, PART[k].head, PART[k].head + 1u + PART[k].secs);
    if (!ok && !within(at, n, LIB, mt_lib_ceil(l)))
        return MT_LIB_BAD;
    for (mt_u32 k = 0; k < l->keeps; k++)
        if (at < l->keep[k][1] && l->keep[k][0] < at + n)
            return MT_LIB_BAD;
    for (mt_u32 k = 0; k < l->theirs.n; k++)
        if (at < l->theirs.r[k][1] && l->theirs.r[k][0] < at + n)
            return MT_LIB_BAD;
    return l->io->write(at, bytes, p) == 0 ? 0 : MT_LIB_DRIVE;
}

static int put_span(struct mt_lib *l, mt_u32 at, mt_u32 secs, const mt_u8 *p)
{
    for (mt_u32 s = 0; s < secs; s += 128u) {
        int e = put_sectors(l, at + s, 512u * (secs - s < 128u ? secs - s : 128u), p + 512u * s);
        if (e)
            return e;
    }
    return 0;
}

static int get_span(struct mt_lib *l, mt_u32 at, mt_u32 secs, mt_u8 *p)
{
    for (mt_u32 s = 0; s < secs; s += 128u)
        if (l->io->read(at + s, 512u * (secs - s < 128u ? secs - s : 128u), p + 512u * s) != 0)
            return MT_LIB_DRIVE;
    return 0;
}

/* a header sector, big-endian */
static void head_make(mt_u8 *b, mt_u32 magic, mt_u32 cap, mt_u32 key)
{
    mt_u32 w[4];
    w[0] = magic;
    w[1] = 1u;
    w[2] = cap;
    w[3] = ~magic ^ 1u ^ cap ^ key;
    zero(b, 512u);
    for (mt_u32 k = 0; k < 16u; k++)
        b[k] = (mt_u8)(w[k >> 2] >> (24u - 8u * (k & 3u)));
}

enum { BLANK = 0, RIGHT = 1, DAMAGED = 2, OTHER = -1 };

/* what a header sector says (sample-library.md 2): blank (all zeros, or all ones), right, damaged, or another version's (its
 * check right) */
static int head_is(const mt_u8 *b, mt_u32 magic, mt_u32 cap, mt_u32 key)
{
    mt_u32 w[4] = {0, 0, 0, 0}, a = 0, o = 0xFFu;
    for (mt_u32 k = 0; k < 16u; k++)
        w[k >> 2] = w[k >> 2] << 8 | b[k];
    for (mt_u32 k = 0; k < 512u; k++) {
        a |= b[k];
        o &= b[k];
    }
    if (!a || o == 0xFFu)
        return BLANK;
    if (w[0] != magic || w[3] != (~w[0] ^ w[1] ^ w[2] ^ key))
        return DAMAGED;
    return w[1] == 1u && w[2] == cap ? RIGHT : OTHER;
}

/* R reads as a folder's record: letters, then zeros to byte 30, where a name of 31 has no parent */
static int is_folder(const mt_u8 *r)
{
    mt_u32 k = 0;
    while (k < 31u && r[k] >= 0x20u && r[k] != 0xFFu)
        k++;
    if (!k || (k == 31u && r[31]))
        return 0;
    for (; k < 31u; k++)
        if (r[k])
            return 0;
    return 1;
}

/* part P as the RAM has it, then the header that makes it count */
static int part_make(struct mt_lib *l, mt_u32 p)
{
    const struct part *q = &PART[p];
    int e = put_span(l, q->head + 1u, q->secs, l->ram + q->ram);
    if (e)
        return e;
    head_make(SEC(l), q->magic, q->cap, q->key);
    e = put_sectors(l, q->head, 512u, SEC(l));
    if (!e)
        l->parts |= 1u << p;
    return e;
}

/* sector S of part P (made whole the first time) */
static int part_put(struct mt_lib *l, mt_u32 p, mt_u32 s)
{
    if (!(l->parts >> p & 1u))
        return part_make(l, p);
    return put_sectors(l, PART[p].head + 1u + s, 512u, l->ram + PART[p].ram + 512u * s);
}

static int entry_put(struct mt_lib *l, mt_u32 k)
{
    if (k >= CAP_LO) {
        if (!(l->parts & 1u)) {                 /* the first one: its half is made empty, so no entry is ever behind a blank header */
            mt_u8 new[64];
            int e;
            copy(new, ENT(l, k), 64u);
            zero(ENT(l, k), 64u);
            e = part_make(l, 0u);
            copy(ENT(l, k), new, 64u);
            if (e)
                return e;
        }
        return part_put(l, 0u, (k - CAP_LO) / 8u);
    }
    return put_sectors(l, INDEX + k / 8u, 512u, ENT(l, k & ~7u));
}

static int folder_put(struct mt_lib *l, mt_u32 f)
{
    if (f >= 64u)
        return part_put(l, f < 128u ? 1u : 2u, (f < 128u ? f - 64u : f - 128u) / 16u);
    return put_sectors(l, FOLD0 + f / 16u, 512u, REC(l, f & ~15u));
}

/* -- what the RAM says --------------------------------------------------------------------------------------------------- */

static int named(const struct mt_lib *l, mt_u32 f) { return f < MT_LIB_FOLDERS && REC(l, f)[0]; }

static mt_u32 folder_of(const struct mt_lib *l, const mt_u8 *e)
{
    return !e[13] && e[14] >= 128u && named(l, e[14]) ? e[14] : e[13];
}

static mt_u32 levels(const struct mt_lib *l, mt_u32 f)      /* its depth, or more than MT_LIB_DEPTH: no way to the top */
{
    mt_u32 d = 1;
    for (mt_u32 p = l->parent[f]; p != MT_LIB_TOP && d <= MT_LIB_DEPTH; p = l->parent[p])
        d++;
    return d;
}

static void tree(struct mt_lib *l)
{
    for (mt_u32 f = 0; f < MT_LIB_FOLDERS; f++) {
        const mt_u8 *r = REC(l, f);
        mt_u32 t = r[31], p = !t || r[30] ? MT_LIB_TOP : t & 0x80u ? t & 0x7Fu : t + 127u;
        l->parent[f] = (mt_u8)(p != f && named(l, f) && named(l, p) ? p : MT_LIB_TOP);
    }
    for (mt_u32 f = 0; f < MT_LIB_FOLDERS; f++)
        if (levels(l, f) > MT_LIB_DEPTH)
            l->parent[f] = MT_LIB_TOP;
    for (mt_u32 f = 0; f < MT_LIB_FOLDERS; f++)
        l->depth[f] = (mt_u8)levels(l, f);
    l->rev++;
}

static int is_taken(const struct mt_lib *l, mt_u32 k) { return k < MT_LIB_CAP && (l->taken[k >> 5] >> (k & 31u) & 1u); }
/* listed: a sample, or an entry of a format not known here (mt_lib_other); not a lamp's file, not a firmware's own tables */
static int is_sample(const struct mt_lib *l, mt_u32 k)
{
    return is_taken(l, k) && ENT(l, k)[12] != 0x4Cu && ENT(l, k)[12] != MT_LIB_PRIVATE && k + 1u != l->tables
           && !mt_foreign_entry(ENT(l, k));
}

static int good(const mt_u8 *e) { return rd32(e) >= MT_LIB_DATA && e[13] < 128u && rd32(e + 60) == (adler(e, 60u, 1u) ^ E_KEY); }

/* entry K looked at again (its bytes changed) */
static void look(struct mt_lib *l, mt_u32 k)
{
    const mt_u8 *e = ENT(l, k);
    mt_u32 bit = 1u << (k & 31u);
    l->samples -= (mt_u32)is_sample(l, k);
    l->taken[k >> 5] &= ~bit;
    if (good(e)) {
        l->taken[k >> 5] |= bit;
        l->samples += (mt_u32)is_sample(l, k);
    }
}

static void theirs_find(struct mt_lib *l);

/* the entry of Digiwerk's tables (0.7.1): by what it says itself, else by its size and what lies there (two reads for each entry of
 * that size) */
static void tables_find(struct mt_lib *l)
{
    mt_u32 took;
    l->tables = 0;
    for (mt_u32 k = 0; k < MT_LIB_CAP && !l->tables; k++)
        if (good(ENT(l, k)) && mt_foreign_entry(ENT(l, k)))
            l->tables = k + 1u;
    for (mt_u32 k = 0; k < MT_LIB_CAP && !l->tables; k++)
        if (rd32(ENT(l, k) + 20) == MT_FOREIGN_TABLES && good(ENT(l, k)) && mt_foreign_tables(l->io->read, rd32(ENT(l, k)), SEC(l), &took))
            l->tables = k + 1u;
}

static void look_all(struct mt_lib *l)
{
    tables_find(l);
    l->samples = 0;
    for (mt_u32 k = 0; k < MT_LIB_CAP / 32u; k++)
        l->taken[k] = 0;
    for (mt_u32 k = 0; k < MT_LIB_CAP; k++)
        look(l, k);
    theirs_find(l);
    tree(l);
}

/* -- runs of sectors ------------------------------------------------------------------------------------------------------ */

static mt_u32 end_of(mt_u32 at, mt_u32 n) { return n > 0xFFFFFFFFu - at ? 0xFFFFFFFFu : at + n; }

static void sift(mt_u32 *r, mt_u32 at, mt_u32 n)            /* a heap of (first, end) by its first, the largest on top */
{
    for (;;) {
        mt_u32 c = 2u * at + 1u, a, b;
        if (c >= n)
            return;
        if (c + 1u < n && r[2u * c + 2u] > r[2u * c])
            c++;
        if (r[2u * at] >= r[2u * c])
            return;
        a = r[2u * at];
        b = r[2u * at + 1u];
        r[2u * at] = r[2u * c];
        r[2u * at + 1u] = r[2u * c + 1u];
        r[2u * c] = a;
        r[2u * c + 1u] = b;
        at = c;
    }
}

static void sort(mt_u32 *r, mt_u32 n)
{
    for (mt_u32 k = n / 2u; k--;)
        sift(r, k, n);
    for (mt_u32 k = n; k > 1u; k--) {
        mt_u32 a = r[0], b = r[1];
        r[0] = r[2u * k - 2u];
        r[1] = r[2u * k - 1u];
        r[2u * k - 2u] = a;
        r[2u * k - 1u] = b;
        sift(r, 0u, k - 1u);
    }
}

/* -- reading ------------------------------------------------------------------------------------------------------------- */

void mt_lib_init(struct mt_lib *l, const struct mt_lib_io *io, void *ram, mt_u32 formats)
{
    zero((mt_u8 *)l, sizeof *l);
    l->io = io;
    l->ram = (mt_u8 *)ram;
    l->formats = formats & 7u;
}

int mt_lib_keep(struct mt_lib *l, mt_u32 lo, mt_u32 hi)
{
    if (l->keeps >= MT_LIB_KEEPS || lo >= hi)
        return MT_LIB_BAD;
    l->keep[l->keeps][0] = lo;
    l->keep[l->keeps][1] = hi;
    l->keeps++;
    return 0;
}

static const mt_u8 FIRST[2][9] = {"INCOMING", "RECORDED"};

/* part P's records -> 0, or it cannot be known. A header that is not right does not make the part empty: it counts when one of
 * its records does */
static int part_get(struct mt_lib *l, mt_u32 p)
{
    const struct part *q = &PART[p];
    mt_u8 *ram = l->ram + q->ram;
    int h, there;
    if (l->io->read(q->head, 512u, SEC(l)) != 0)
        return MT_LIB_DRIVE;
    h = head_is(SEC(l), q->magic, q->cap, q->key);
    if (h == OTHER || get_span(l, q->head + 1u, q->secs, ram) != 0)
        return MT_LIB_DRIVE;
    there = h == RIGHT;
    for (mt_u32 k = 0; k < 512u * q->secs && !there; k += p ? MT_LIB_FNAME : 64u)
        there = p ? is_folder(ram + k) : good(ram + k);
    if (!there) {
        zero(ram, 512u * q->secs);
        return 0;
    }
    l->parts |= 1u << p;
    if (h != RIGHT)
        l->torn |= 1u << p;
    return 0;
}

/* entries past 2,047 under a header that is not right may be an older library's, which a writer before 2026-12-29 made a new one
 * over: one whose sectors an entry of the first half has is, and is dropped (mend writes its sector) */
static void stale(struct mt_lib *l)
{
    mt_u32 *r = RUNS(l), n = 0;
    for (mt_u32 k = 0; k < CAP_LO; k++)
        if (good(ENT(l, k))) {
            r[2u * n] = rd32(ENT(l, k));
            r[2u * n + 1u] = end_of(r[2u * n], rd32(ENT(l, k) + 20));
            n++;
        }
    sort(r, n);
    for (mt_u32 k = 1; k < n; k++)              /* each end: the furthest up to there */
        if (r[2u * k + 1u] < r[2u * k - 1u])
            r[2u * k + 1u] = r[2u * k - 1u];
    for (mt_u32 k = CAP_LO; k < MT_LIB_CAP; k++) {
        mt_u8 *e = ENT(l, k);
        mt_u32 at = rd32(e), end = end_of(at, rd32(e + 20)), lo = 0, hi = 2u * n;
        if (!good(e))
            continue;
        while (lo < hi) {                       /* LO: twice how many start before END (even: no scaled index of 8) */
            mt_u32 mid = (lo + hi) >> 1 & ~1u;
            if (r[mid] < end)
                lo = mid + 2u;
            else
                hi = mid;
        }
        if (lo && r[lo - 1u] > at)
            zero(e, 64u);
    }
}

/* a library is there though its superblock is not right: a good entry before TO, or its first folder */
static int there_is(const struct mt_lib *l, mt_u32 to)
{
    mt_u32 k = 0;
    while (k < 8u && REC(l, 0u)[k] == FIRST[0][k])
        k++;
    if (k == 8u)
        return 1;
    for (k = 0; k < to; k++)
        if (good(ENT(l, k)))
            return 1;
    return 0;
}

static int none(struct mt_lib *l)               /* there is no library */
{
    l->parts = l->torn = 0;
    zero(IDX(l), 64u * MT_LIB_CAP);
    zero(FOLD(l), MT_LIB_FNAME * MT_LIB_FOLDERS);
    look_all(l);
    return l->state = MT_LIB_NONE;
}

int mt_lib_read(struct mt_lib *l)
{
    int h;
    l->parts = 0;
    l->torn = 0;
    l->open = 0;
    zero(IDX(l), 64u * MT_LIB_CAP);
    zero(FOLD(l), MT_LIB_FNAME * MT_LIB_FOLDERS);
    if (!l->io->sectors())
        return l->state = MT_LIB_UNREAD;
    if (l->io->read(LIB, 512u, SEC(l)) != 0)
        return l->state = MT_LIB_FAILED;
    h = head_is(SEC(l), M_LIB, CAP_LO, 0x5AA5C33Cu);
    if (h == OTHER || get_span(l, INDEX, CAP_LO / 8u, IDX(l)) != 0 || get_span(l, FOLD0, 4u, FOLD(l)) != 0)
        return l->state = MT_LIB_FAILED;
    if (h == BLANK && !there_is(l, CAP_LO))     /* never made, or erased */
        return none(l);
    for (mt_u32 p = 0; p < 3u; p++)             /* one that cannot be read is not an empty one: it would be written over */
        if (part_get(l, p) != 0)
            return l->state = MT_LIB_FAILED;
    if (l->torn & 1u)
        stale(l);
    if (h != RIGHT) {
        if (!there_is(l, MT_LIB_CAP))
            return none(l);
        l->torn |= TORN_LIB;
    }
    look_all(l);
    return l->state = MT_LIB_READY;
}

int mt_lib_sample(const struct mt_lib *l, mt_u32 k, struct mt_lib_sample *s)
{
    if (l->state != MT_LIB_READY || !is_sample(l, k))
        return 0;
    const mt_u8 *e = ENT(l, k);
    s->sector = rd32(e);
    s->frames = rd32(e + 4);
    s->rate = rd32(e + 8);
    s->format = e[12];
    s->folder = folder_of(l, e);
    s->sum = rd32(e + 16);
    s->sectors = rd32(e + 20);
    s->name = e + 24;
    return 1;
}

const mt_u8 *mt_lib_folder(const struct mt_lib *l, mt_u32 f)
{
    return l->state == MT_LIB_READY && named(l, f) ? REC(l, f) : 0;
}

int mt_lib_frames(struct mt_lib *l, mt_u32 k, mt_u32 off, mt_u32 bytes, void *buf)
{
    struct mt_lib_sample s;
    if (!mt_lib_sample(l, k, &s) || (off | bytes) & 511u || off / 512u >= s.sectors || bytes / 512u > s.sectors - off / 512u)
        return MT_LIB_BAD;
    return l->io->read(s.sector + off / 512u, bytes, buf) == 0 ? 0 : MT_LIB_DRIVE;
}

/* -- a new library, and room in it --------------------------------------------------------------------------------------- */

/* the headers that are not right written again: before anything new, or an older firmware would not see what is behind them. The
 * entries past 2,047 first, where they are not what the RAM has (stale) */
static int mend(struct mt_lib *l)
{
    int e = 0;
    if (l->torn & TORN_LIB) {
        head_make(SEC(l), M_LIB, CAP_LO, 0x5AA5C33Cu);
        e = put_sectors(l, LIB, 512u, SEC(l));
        if (!e)
            l->torn &= ~TORN_LIB;
    }
    for (mt_u32 s = 0; l->torn & 1u && s < EXT_SECS && !e; s++) {
        const mt_u8 *ram = ENT(l, CAP_LO + 8u * s);
        mt_u32 k = 0;
        if (l->io->read(EXT + 1u + s, 512u, SEC(l)) != 0)
            return MT_LIB_DRIVE;
        while (k < 512u && SEC(l)[k] == ram[k])
            k++;
        if (k < 512u)
            e = put_sectors(l, EXT + 1u + s, 512u, ram);
    }
    for (mt_u32 p = 0; p < 3u && !e; p++)
        if (l->torn >> p & 1u) {
            head_make(SEC(l), PART[p].magic, PART[p].cap, PART[p].key);
            e = put_sectors(l, PART[p].head, 512u, SEC(l));
            if (!e)
                l->torn &= ~(1u << p);
        }
    return e;
}

static int make(struct mt_lib *l)
{
    int e;
    if (l->state == MT_LIB_READY)
        return mend(l);
    if (l->state != MT_LIB_NONE)
        return MT_LIB_DRIVE;
    copy(REC(l, 0u), FIRST[0], 8u);
    copy(REC(l, 1u), FIRST[1], 8u);
    e = put_span(l, INDEX, CAP_LO / 8u, IDX(l));
    if (!e)
        e = part_make(l, 1u);
    if (!e)
        e = part_make(l, 2u);
    if (!e)
        e = part_make(l, 0u);                   /* empty, never blank over an older library's entries */
    if (!e)
        e = put_span(l, FOLD0, 4u, FOLD(l));    /* INCOMING there: a library, so all else is made by then */
    head_make(SEC(l), M_LIB, CAP_LO, 0x5AA5C33Cu);
    if (!e)
        e = put_sectors(l, LIB, 512u, SEC(l));
    if (!e)
        l->state = MT_LIB_READY;
    tree(l);
    return e;
}

/* what is taken, sorted by its first sector, in RUNS -> how many */
static mt_u32 entries(struct mt_lib *l)
{
    mt_u32 *r = RUNS(l), n = 0;
    for (mt_u32 k = 0; k < MT_LIB_CAP; k++)
        if (is_taken(l, k)) {
            r[2u * n] = rd32(ENT(l, k));
            r[2u * n + 1u] = end_of(r[2u * n], rd32(ENT(l, k) + 20));
            n++;
        }
    sort(r, n);
    return n;
}

/* a library of a firmware that has not joined, once the index is known (foreign.h) */
static void theirs_find(struct mt_lib *l)
{
    struct mt_foreign_ext x;
    x.n = entries(l);
    x.ext = RUNS(l);
    x.big = (mt_u8 *)(RUNS(l) + 2u * ((x.n + 63u) & ~63u));     /* what is left of RUNS, in whole sectors */
    x.bytes = (8u * (MT_LIB_CAP - ((x.n + 63u) & ~63u))) & ~511u;
    x.bytes = x.bytes > MT_LIB_CHUNK ? MT_LIB_CHUNK : x.bytes;
    x.tables = l->tables ? rd32(ENT(l, l->tables - 1u)) : 0u;
    l->foreign = mt_foreign_find(l->io->read, l->io->sectors(), SEC(l), &x, &l->theirs);
}

/* what is taken or kept out, the same */
static mt_u32 runs(struct mt_lib *l)
{
    mt_u32 *r = RUNS(l), n = entries(l);
    for (mt_u32 k = 0; k < l->keeps; k++, n++) {
        r[2u * n] = l->keep[k][0];
        r[2u * n + 1u] = l->keep[k][1];
    }
    for (mt_u32 k = 0; k < l->theirs.n; k++, n++) {
        r[2u * n] = l->theirs.r[k][0];
        r[2u * n + 1u] = l->theirs.r[k][1];
    }
    sort(r, n);
    return n;
}

/* the first free run of SECS sectors, or 0 */
static mt_u32 find_room(struct mt_lib *l, mt_u32 secs)
{
    const mt_u32 *r = RUNS(l);
    mt_u32 n = runs(l), at = MT_LIB_DATA, top = mt_lib_ceil(l);
    for (mt_u32 k = 0; k < n; k++) {
        if (r[2u * k] > at && r[2u * k] - at >= secs)
            break;
        if (r[2u * k + 1u] > at)
            at = r[2u * k + 1u];
    }
    return at < top && secs <= top - at ? at : 0u;
}

mt_u32 mt_lib_free(struct mt_lib *l, mt_u32 *most)
{
    const mt_u32 *r = RUNS(l);
    mt_u32 at = MT_LIB_DATA, top = mt_lib_ceil(l), sum = 0, best = 0;
    mt_u32 n = l->state == MT_LIB_READY || l->state == MT_LIB_NONE ? runs(l) : 0u;
    if (l->state != MT_LIB_READY && l->state != MT_LIB_NONE)
        at = top;
    for (mt_u32 k = 0; k <= n && at < top; k++) {
        mt_u32 a = k < n && r[2u * k] < top ? r[2u * k] : top;
        if (a > at) {
            sum += a - at;
            if (a - at > best)
                best = a - at;
        }
        if (k < n && r[2u * k + 1u] > at)
            at = r[2u * k + 1u];
    }
    if (most)
        *most = best;
    return sum;
}

/* -- a new sample -------------------------------------------------------------------------------------------------------- */

static void name_to(mt_u8 *d, mt_u32 room, const mt_u8 *name, mt_u32 len)
{
    mt_u32 k = 0;
    for (; k < room - 1u && k < len && name[k]; k++)
        d[k] = name[k];
    zero(d + k, room - k);
}

static void folder_to(mt_u8 *e, mt_u32 f)
{
    e[13] = (mt_u8)(f < 128u ? f : 0u);
    e[14] = (mt_u8)(f < 128u ? 0u : f);
}

int mt_lib_begin(struct mt_lib *l, mt_u32 frames, mt_u32 format, mt_u32 folder, mt_u32 rate, const mt_u8 *name, mt_u32 len)
{
    mt_u32 per = format == 1u ? 2u : 4u, k = 0;
    int e;
    if (l->open == 2)
        return MT_LIB_BUSY;
    if (format > 2u || !(l->formats >> format & 1u) || folder >= MT_LIB_FOLDERS || !frames || frames > 0xFFFFFE00u / per)
        return MT_LIB_BAD;
    l->open = 0;                                /* one begun and never ended is given up */
    e = make(l);
    if (e)
        return e;
    if (!named(l, folder))
        return MT_LIB_BAD;
    while (k < MT_LIB_CAP && is_taken(l, k))
        k++;
    l->w_bytes = frames * per;
    l->w_start = k < MT_LIB_CAP ? find_room(l, (l->w_bytes + 511u) / 512u) : 0u;
    if (!l->w_start)
        return MT_LIB_ROOM;
    zero(l->w_entry, 64u);
    wr32(l->w_entry, l->w_start);
    wr32(l->w_entry + 4, frames);
    wr32(l->w_entry + 8, rate);
    l->w_entry[12] = (mt_u8)format;
    folder_to(l->w_entry, folder);
    wr32(l->w_entry + 20, (l->w_bytes + 511u) / 512u);
    name_to(l->w_entry + 24, MT_LIB_NAME, name, len);
    l->w_k = k;
    l->w_at = 0;
    l->w_sum = 1u;
    l->open = 1;
    return 0;
}

int mt_lib_put(struct mt_lib *l, const mt_u8 *p, mt_u32 n)
{
    if (l->open != 1 || n > l->w_bytes - l->w_at)
        return MT_LIB_BAD;
    l->w_sum = adler(p, n, l->w_sum);
    while (n) {
        mt_u32 in = l->w_at % MT_LIB_CHUNK, m = MT_LIB_CHUNK - in < n ? MT_LIB_CHUNK - in : n;
        copy(STAGE(l) + in, p, m);
        p += m;
        n -= m;
        l->w_at += m;
        in += m;
        if (in == MT_LIB_CHUNK || l->w_at == l->w_bytes) {
            mt_u32 full = (in + 511u) & ~511u;
            zero(STAGE(l) + in, full - in);
            int e = put_sectors(l, l->w_start + (l->w_at - in) / 512u, full, STAGE(l));
            if (e) {
                l->open = 0;
                return e;
            }
        }
    }
    return 0;
}

int mt_lib_raw_open(struct mt_lib *l, mt_u32 *bytes)
{
    if (l->open != 1 || l->w_at)
        return 0;
    l->open = 2;
    *bytes = l->w_bytes;
    return 1;
}

int mt_lib_raw_put(struct mt_lib *l, mt_u32 at, mt_u32 n, const mt_u8 *buf)
{
    if (l->open != 2 || at != l->w_at || at & 511u || !n || n > l->w_bytes - at)
        return MT_LIB_BAD;
    int e = put_sectors(l, l->w_start + at / 512u, (n + 511u) & ~511u, buf);
    if (!e)
        l->w_at = at + n;
    return e;
}

void mt_lib_drop(struct mt_lib *l) { l->open = 0; }

/* entry K becomes NEW (64 bytes; its check is made here), on the +Drive; as it was when that fails */
static int entry_set(struct mt_lib *l, mt_u32 k, mt_u8 *new)
{
    mt_u8 was[64];
    int e;
    copy(was, ENT(l, k), 64u);
    if (rd32(new))
        wr32(new + 60, adler(new, 60u, 1u) ^ E_KEY);
    copy(ENT(l, k), new, 64u);
    e = entry_put(l, k);
    if (e)
        copy(ENT(l, k), was, 64u);
    look(l, k);
    l->rev++;
    return e;
}

int mt_lib_end(struct mt_lib *l, mt_u32 sum, mt_u32 *k)
{
    int was = l->open;
    l->open = 0;
    if (!was || l->w_at != l->w_bytes || (was == 1 && sum && sum != l->w_sum))
        return MT_LIB_BAD;
    wr32(l->w_entry + 16, was == 2 ? sum : l->w_sum);
    *k = l->w_k;
    return entry_set(l, l->w_k, l->w_entry);
}

/* -- tidying ------------------------------------------------------------------------------------------------------------- */

static int may_change(const struct mt_lib *l) { return l->state != MT_LIB_READY ? MT_LIB_BAD : l->open == 2 ? MT_LIB_BUSY : 0; }

int mt_lib_delete(struct mt_lib *l, mt_u32 k)
{
    mt_u8 none[64];
    int e = may_change(l);
    if (e || !is_sample(l, k))
        return e ? e : MT_LIB_BAD;
    zero(none, 64u);
    return entry_set(l, k, none);
}

int mt_lib_other(struct mt_lib *l, mt_u32 k)
{
    if (l->state != MT_LIB_READY || !is_sample(l, k) || ENT(l, k)[12] > 2u)
        return 1;
    return ENT(l, k)[12] == 1u && (l->io->read(rd32(ENT(l, k)), 512u, SEC(l)) != 0 || rd32(SEC(l)) == MT_MULTI_MAGIC);
}

int mt_lib_move(struct mt_lib *l, mt_u32 k, mt_u32 folder)
{
    mt_u8 b[64];
    int e = may_change(l);
    if (e || mt_lib_other(l, k) || !named(l, folder))
        return e ? e : MT_LIB_BAD;
    copy(b, ENT(l, k), 64u);
    folder_to(b, folder);
    return entry_set(l, k, b);
}

int mt_lib_rename(struct mt_lib *l, mt_u32 k, const mt_u8 *name, mt_u32 len)
{
    mt_u8 b[64];
    int e = may_change(l);
    if (e || mt_lib_other(l, k) || !len || !name[0])
        return e ? e : MT_LIB_BAD;
    copy(b, ENT(l, k), 64u);
    name_to(b + 24, MT_LIB_NAME, name, len);
    return entry_set(l, k, b);
}

static mt_u32 height(const struct mt_lib *l, mt_u32 f)      /* the levels of folders below F, itself one */
{
    mt_u32 most = 1;
    for (mt_u32 g = 0; g < MT_LIB_FOLDERS; g++) {
        mt_u32 d = 1, p = g;
        while (p != f && p != MT_LIB_TOP) {
            p = l->parent[p];
            d++;
        }
        if (p == f && d > most)
            most = d;
    }
    return most;
}

int mt_lib_folder_set(struct mt_lib *l, mt_u32 f, mt_u32 parent, const mt_u8 *name, mt_u32 len)
{
    mt_u8 was[MT_LIB_FNAME], new[MT_LIB_FNAME];
    int e = may_change(l);
    if (e || f >= MT_LIB_FOLDERS || !len || !name[0] || (parent != MT_LIB_TOP && !named(l, parent)))
        return e ? e : MT_LIB_BAD;
    if (parent != MT_LIB_TOP) {
        for (mt_u32 p = parent; p != MT_LIB_TOP; p = l->parent[p])
            if (p == f)
                return MT_LIB_BAD;              /* into itself */
        if (l->depth[parent] + (named(l, f) ? height(l, f) : 1u) > MT_LIB_DEPTH)
            return MT_LIB_BAD;
    }
    zero(new, MT_LIB_FNAME);
    name_to(new, parent == MT_LIB_TOP ? 32u : 31u, name, len);
    if (parent != MT_LIB_TOP)
        new[31] = (mt_u8)(parent < 128u ? 0x80u | parent : parent - 127u);
    copy(was, REC(l, f), MT_LIB_FNAME);
    copy(REC(l, f), new, MT_LIB_FNAME);
    e = folder_put(l, f);
    if (e)
        copy(REC(l, f), was, MT_LIB_FNAME);
    tree(l);
    return e;
}

static int same_name(const mt_u8 *rec, const mt_u8 *name, mt_u32 len, mt_u32 most)
{
    mt_u32 k = 0;
    for (; k < most && k < len && name[k]; k++)
        if (rec[k] != name[k])
            return 0;
    return k == most || !rec[k];
}

mt_u32 mt_lib_folder_in(struct mt_lib *l, mt_u32 parent, const mt_u8 *name, mt_u32 len, int *made)
{
    mt_u32 most = parent == MT_LIB_TOP ? 31u : 30u, f;
    *made = 0;
    if (!len || !name[0] || make(l) || may_change(l) || (parent != MT_LIB_TOP && !named(l, parent)))
        return MT_LIB_TOP;
    for (f = 0; f < MT_LIB_FOLDERS; f++)
        if (named(l, f) && l->parent[f] == parent && same_name(REC(l, f), name, len, most))
            return f;
    for (f = 2; f < MT_LIB_FOLDERS && named(l, f); f++)
        ;
    if (f == MT_LIB_FOLDERS)
        return MT_LIB_TOP;
    /* a record that still names F as its parent (an older build dropped it) is shown at the top: it stays there */
    for (mt_u32 g = 0; g < MT_LIB_FOLDERS; g++)
        if (named(l, g) && REC(l, g)[31] && !REC(l, g)[30]
            && (REC(l, g)[31] & 0x80u ? REC(l, g)[31] & 0x7Fu : REC(l, g)[31] + 127u) == f) {
            mt_u8 t = REC(l, g)[31];
            REC(l, g)[31] = 0;
            if (folder_put(l, g)) {
                REC(l, g)[31] = t;
                return MT_LIB_TOP;
            }
        }
    if (mt_lib_folder_set(l, f, parent, name, len))
        return MT_LIB_TOP;
    *made = 1;
    return f;
}

int mt_lib_folder_drop(struct mt_lib *l, mt_u32 f)
{
    mt_u8 was[MT_LIB_FNAME];
    int e = may_change(l);
    if (e || f < 2u || !named(l, f))
        return e ? e : MT_LIB_BAD;
    if (l->open && folder_of(l, l->w_entry) == f)
        return MT_LIB_BUSY;
    for (mt_u32 g = 0; g < MT_LIB_FOLDERS; g++)
        if (named(l, g) && l->parent[g] == f)
            return MT_LIB_BAD;
    for (mt_u32 k = 0; k < MT_LIB_CAP; k++)
        if (is_taken(l, k) && folder_of(l, ENT(l, k)) == f)
            return MT_LIB_BAD;
    copy(was, REC(l, f), MT_LIB_FNAME);
    zero(REC(l, f), MT_LIB_FNAME);
    e = folder_put(l, f);
    if (e)
        copy(REC(l, f), was, MT_LIB_FNAME);
    tree(l);
    return e;
}

const mt_u8 *mt_lib_sector(struct mt_lib *l, mt_u32 sector) { return l->io->read(sector, 512u, SEC(l)) == 0 ? SEC(l) : 0; }
