/* The type guard's stash (s1type.c: what it is for, and where stock's loader and saver call it): the machine each live sound had
 * when stock 1.12 loaded it. Host test: conformance/tests/test_s1stash_c.py.
 *
 * One place for each of the project's own sounds, the 129 kits' 16 and the pool's 128, always the same one: however many of them
 * are on wide machines, and whatever else is loaded, none loses its machine to another. (Until 2026-12-30 the links were 255 for
 * all of them, and the pool shared 128 places with every clipboard: past either, a machine was lost, silently.) Any other live
 * sound (a clipboard, a task's own copy) gets one of OTHERS places, the oldest given up.
 *
 * Loads and saves run in different tasks, and either may come in the middle of the other: a place says nothing (type 0) from before
 * the first of its words changes until all of them are there, and a save that a load came into reads its place again. */
#include "../devtest/devtest.h"

#define TYPE_STORED 244u
#define HASH_LO     94u
#define HASH_HI     242u                                  /* (exclusive) */

#define KIT0        0x4210D08Cu                           /* the live kits (csrc/wishes/item.c) */
#define KIT_BYTES   23921u
#define KITS        129u
#define KIT_SOUND0  52u
#define SOUND_BYTES 1163u
#define TRACKS      16u
#define KIT_SOUNDS  (KITS * TRACKS)
#define POOL0       0x4240DBCBu                           /* the live sound pool (csrc/wishes/wish.h) */
#define POOL_SOUNDS 128u
#define HOMES       (KIT_SOUNDS + POOL_SOUNDS)
#define OTHERS      64u
#define PLACES      (HOMES + OTHERS)

/* a wide sound's link: seven words of the stored sound, at 36, 44 .. 84 (csrc/wishes/wish.h WL_STORED) */
#define WL(n)       (36u + 8u * (n))
#define WL_WORDS    7u
#define WL_HEAD     0x57u                                 /* 'W' */

#define D_ __attribute__((__section__(".data")))
#define ORDER() __asm__ volatile("" ::: "memory")         /* what is written before it is written before what comes after */

/* (PEEK through the debug channel) */
u32 s1t_mapped D_ = 0;          /* loads whose type stock changed */
u32 s1t_restored D_ = 0;        /* saves given back their type */
u32 s1t_mismatch D_ = 0;        /* saves of a stashed sound not restored (its values or type changed) */
u32 s1t_links D_ = 0;           /* saves given back their link */

static u8 p_type[PLACES] D_;                              /* 0: nothing stashed */
static u32 p_hash[PLACES] D_;
static u8 p_link[PLACES][2u * WL_WORDS] D_;               /* its first byte 0: no link */
static u32 o_addr[OTHERS] D_;
static u32 o_next D_ = 0;
static u32 loads D_ = 0;                                 /* counted as each begins to change a place */

static u32 hash(const u8 *stored)
{
    u32 h = 2166136261u;                                  /* FNV-1a */
    for (u32 k = HASH_LO; k < HASH_HI; k++)
        h = (h ^ stored[k]) * 16777619u;
    return h;
}

/* -> LIVE's place, or -1: not one of the project's own, and none of the others' is its */
static int place(u32 live)
{
    u32 off = live - POOL0;
    if (off < POOL_SOUNDS * SOUND_BYTES && off % SOUND_BYTES == 0)
        return (int)(KIT_SOUNDS + off / SOUND_BYTES);
    off = live - KIT0;
    if (off < KITS * KIT_BYTES && off % KIT_BYTES >= KIT_SOUND0) {
        u32 in = off % KIT_BYTES - KIT_SOUND0;
        if (in % SOUND_BYTES == 0 && in / SOUND_BYTES < TRACKS)
            return (int)(off / KIT_BYTES * TRACKS + in / SOUND_BYTES);
    }
    for (u32 k = 0; k < OTHERS; k++)
        if (o_addr[k] == live)
            return (int)(HOMES + k);
    return -1;
}

static int mapped(u32 type)
{
    return ((type + 1u) & 0xFFu) >= 6u;                   /* stock's test, 0x400dd416..0x400dd41e */
}

/* s1type.S at the loader's site: LIVE is being filled from STORED (its type not yet tested) */
void s1t_load(u32 live, const u8 *stored)
{
    u32 type = stored[TYPE_STORED];
    int k = place(live);
    if (!mapped(type)) {                                  /* a sound stock keeps as it is: no stash */
        if (k >= 0)
            p_type[k] = 0;
        return;
    }
    int its = k >= 0;
    if (!its)
        k = (int)(HOMES + o_next);
    loads++;
    p_type[k] = 0;
    ORDER();
    if (!its) {
        o_addr[o_next] = live;
        o_next = (o_next + 1u) % OTHERS;
    }
    p_link[k][0] = 0;
    if (type >= 0x80u && stored[WL(0)] == WL_HEAD)
        for (u32 n = 0; n < WL_WORDS; n++) {
            p_link[k][2u * n] = stored[WL(n)];
            p_link[k][2u * n + 1u] = stored[WL(n) + 1u];
        }
    p_hash[k] = hash(stored);
    ORDER();
    p_type[k] = (u8)type;
    s1t_mapped++;
}

/* STORED was just written by stock's saver from LIVE, whose type is TYPE_LIVE: the machine it was loaded with put back, if it is
 * still that sound */
void s1t_back(u8 *stored, u32 live, u32 type_live)
{
    u8 link[2u * WL_WORDS], type;
    u32 h = hash(stored), was, at;
    do {                                                  /* its place as one load left it */
        was = loads;
        ORDER();
        int k = place(live);
        if (k < 0 || !p_type[k])
            return;
        type = p_type[k];
        at = p_hash[k];
        for (u32 n = 0; n < 2u * WL_WORDS; n++)
            link[n] = p_link[k][n];
        ORDER();
    } while (was != loads);
    if (type_live || stored[TYPE_STORED] || h != at) {
        s1t_mismatch++;
        return;
    }
    stored[TYPE_STORED] = type;
    s1t_restored++;
    if (!link[0])
        return;
    for (u32 n = 0; n < WL_WORDS; n++) {
        stored[WL(n)] = link[2u * n];
        stored[WL(n) + 1u] = link[2u * n + 1u];
    }
    s1t_links++;
}
