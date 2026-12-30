/* The type guard's stash (s1type.c: what it is for, and where stock's loader, saver and copies call it): the machine each live sound
 * had when stock 1.12 loaded it. Host test: conformance/tests/test_s1stash_c.py.
 *
 * One place for each of the project's own sounds, the 129 kits' 16 and the pool's 128, always the same one: however many of them
 * are on wide machines, and whatever else is loaded, none loses its machine to another. (Until 2026-12-30 the links were 255 for
 * all of them, and the pool shared 128 places with every clipboard: past either, a machine was lost, silently.) Any other live
 * sound (a clipboard, an undo copy, a task's own) gets one of OTHERS places when it is on such a machine, the oldest given up.
 *
 * (2026-12-30) A sound stock copies takes its machine along: what its place says goes to the place of the copy, and says nothing
 * there when the sound copied had none; so does the place of a sound stock clears. A clipboard whose place was given up is pasted
 * as FM TONE, never as another's machine.
 *
 * Loads, saves and copies run in different tasks and may come in the middle of each other: a place is only read or written with
 * interrupts masked, one sound at a time (the hash is taken outside). */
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

u32 s1t_mask(void);                                       /* s1type.c: interrupts masked -> the SR before */
void s1t_unmask(u32 sr);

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

struct was {                                              /* what a place says */
    u32 hash;
    u8 type, link[2u * WL_WORDS];
};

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

/* (interrupts masked) */
static void get(u32 live, struct was *w)
{
    int k = place(live);
    w->type = k < 0 ? 0 : p_type[k];
    if (!w->type)
        return;
    w->hash = p_hash[k];
    for (u32 n = 0; n < 2u * WL_WORDS; n++)
        w->link[n] = p_link[k][n];
}

/* (interrupts masked) */
static void put(u32 live, const struct was *w)
{
    int k = place(live);
    if (k < 0) {
        if (!w->type)
            return;
        k = (int)(HOMES + o_next);
        o_addr[o_next] = live;
        o_next = (o_next + 1u) % OTHERS;
    }
    p_type[k] = w->type;
    if (!w->type)
        return;
    p_hash[k] = w->hash;
    for (u32 n = 0; n < 2u * WL_WORDS; n++)
        p_link[k][n] = w->link[n];
}

/* s1type.S at the loader's site: LIVE is being filled from STORED (its type not yet tested) */
void s1t_load(u32 live, const u8 *stored)
{
    struct was w;
    u32 sr, type = stored[TYPE_STORED];
    w.type = mapped(type) ? (u8)type : 0;                 /* (0: a sound stock keeps as it is) */
    if (w.type) {
        w.link[0] = 0;
        if (type >= 0x80u && stored[WL(0)] == WL_HEAD)
            for (u32 n = 0; n < WL_WORDS; n++) {
                w.link[2u * n] = stored[WL(n)];
                w.link[2u * n + 1u] = stored[WL(n) + 1u];
            }
        w.hash = hash(stored);
        s1t_mapped++;
    }
    sr = s1t_mask();
    put(live, &w);
    s1t_unmask(sr);
}

/* s1type.S at stock's copies of whole sounds and kits: N bytes are about to go from SRC to DST */
void s1t_copy(u32 dst, u32 src, u32 n)
{
    u32 count = n == SOUND_BYTES ? 1u : n == KIT_BYTES ? TRACKS : 0;
    if (count == TRACKS) {
        dst += KIT_SOUND0;
        src += KIT_SOUND0;
    }
    for (; count; count--) {
        struct was w;
        u32 sr = s1t_mask();
        get(src, &w);
        put(dst, &w);
        s1t_unmask(sr);
        dst += SOUND_BYTES;
        src += SOUND_BYTES;
    }
}

/* s1type.S at stock's initialiser: LIVE is about to be cleared */
void s1t_clear(u32 live)
{
    static const struct was none;
    u32 sr = s1t_mask();
    put(live, &none);
    s1t_unmask(sr);
}

/* STORED was just written by stock's saver from LIVE, whose type is TYPE_LIVE: the machine it was loaded with put back, if it is
 * still that sound */
void s1t_back(u8 *stored, u32 live, u32 type_live)
{
    struct was w;
    u32 sr = s1t_mask();
    get(live, &w);
    s1t_unmask(sr);
    if (!w.type)
        return;
    if (type_live || stored[TYPE_STORED] || hash(stored) != w.hash) {
        s1t_mismatch++;
        return;
    }
    stored[TYPE_STORED] = w.type;
    s1t_restored++;
    if (!w.link[0])
        return;
    for (u32 n = 0; n < WL_WORDS; n++) {
        stored[WL(n)] = w.link[2u * n];
        stored[WL(n) + 1u] = w.link[2u * n + 1u];
    }
    s1t_links++;
}
