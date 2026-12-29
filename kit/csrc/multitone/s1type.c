/* The type guard (the User, 2026-12-01: B2; B1 removed 2026-12-04), in stage 1's debug chunk: a Wishes sound opened by
 * stock 1.12 keeps its machine when it is saved untouched.
 *
 * Measured (worktrees/typeguard-scratch rt.py, rp.py): stock 1.12's sound loader 0x400dd34e keeps a stored machine type
 * only when (type + 1) & 0xff < 6 (0..4 and 255; `moveq #6,%d2` at 0x400dd3ea, the test at 0x400dd41c); any other
 * becomes 0 (FM TONE) with every value kept. A stock load + save of a Wishes ANALOG 2 / PLAITS / TB-303 sound changes
 * exactly the stored type (byte 244 -> 0) and Wishes' link (zeroed); every other byte is the same, and the same file
 * with byte 244 put back loads in Wishes as the original, byte for byte. So:
 *
 *   B2  at every load (S1T_LOAD_SITE, the loader just past its value loop), the stored type stock is about to change is
 *       stashed for that live sound with a hash of its values (stored bytes 94..241: the bytes a stock round trip keeps;
 *       242/243 it does not); a load of any other sound clears its stash. At every save (S1T_SAVE_SITE, the saver's copy
 *       of the type, live 222 -> stored 244), a sound whose live type is still 0, whose stored type is 0 and whose
 *       values still hash the same is saved with its stashed type. An edited sound (any value of 94..241 changed), a
 *       machine change (its values reset) or a pasted sound (another sound's values) is saved as stock saves it.
 *
 *   (1.3.0) a wide type (0x80 up, spec/envelope.md 3.1) is only half of its machine: the other half, WTYPE, is in the sound's
 *       record, which stock's round trip loses with the link (the seven words WL below, zeroed). The link is stashed with
 *       the type, once for each record (LINKS of them, freed when no stash names them), and put back with it. No place left:
 *       the byte alone, as 1.2 did (the machine shows as unknown, its values kept).
 *
 * No question of its own (the User, 2026-12-04: "we had a perfectly okay notice before"). v1.0's B1 (every slot
 * write-protected, the power-off bank deferred, its own window "WISHES MACHINES / SAVING LOSES THEM") is gone: a
 * project Wishes stamped is asked about by the slot check before it loads (csrc/mtdata/slotchk112.c: "MADE WITH
 * WISHES 1.0" / "OPEN READ-ONLY? Y/N"; YES: that slot read-only for the session, SAVE refused with stock's "WRITE
 * PROTECTED", SAVE AS to another slot works; NO: nothing loads), and the working project by boot112.c's check at
 * power-on. B1 asked a second time after slotchk's YES, over the loaded page. What only B1 caught opens silently now
 * (the User's choice, 2026-12-04): a project with no stamp (saved by Wishes before its stamps, ~v0.76, or not saved
 * since), a working project whose stamp is missing or not tied to it, one Wishes sound loaded into a stock project.
 * B2 still keeps every untouched sound's machine when such a project is saved.
 *
 * The kernel's LOAD / NEW question (boot112.c via s1quest.c) is kept the top view here (keep_top, 6a0ab218: the
 * kernel has no room left): a view pushed over it gets it closed and asked again on a quiet page.
 *
 * STOP held at power-on stays stock byte for byte: the two sites are written only from mt1_member_late (a member boot:
 * s1dbg_poll with a 0 screen), into the RAM copy of MAIN OS (0x40000400.., code in the DDR, writable: ACR0 0x4007E020 has
 * no write protect), through the DDR's uncached alias (+0x08000000: the write reaches the DDR whatever the copyback data
 * cache holds), interrupts masked, the jump's address first and its opcode last; then CACR = stock's own value
 * (0xA50CE100, its start-up's one write, 0x4000055a) less DCINVA: the instruction and branch caches invalidated, the
 * data cache left as it is. A site whose bytes are not stock's is left alone (nothing patched, s1t_state 3). */

#include "../devtest/devtest.h"

#ifndef S1T_MEMBER
#error "S1T_MEMBER and the kernel's other addresses: scripts/gen_multitone_code.py"
#endif
#define MEMBER      (*(volatile u32 *)S1T_MEMBER)        /* mt1_mem.member */
#define BOOT_ASKED  (*(volatile u32 *)S1T_ASKED)         /* mt112_asked: 1 while the kernel's window is up */

#define ALIAS       0x08000000u
#define LOAD_SITE   0x400DD3E6u                           /* mvs.b 28(%a2),%d0 ; moveq #6,%d2 */
#define SAVE_SITE   0x400DD8B2u                           /* move.b 222(%a3),244(%a2) */
#define CACR_STOCK_NODCINVA 0xA40CE100u                   /* 0xA50CE100 less bit 24 (DCINVA) */

#define TYPE_LIVE   222u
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
#define OTHERS      128u                                  /* any other live sound (the pool, a clipboard): a ring */

#define Q_CLASS      (S1T_QVT + 8u)                      /* the question's vtable (boot112.c mt112_q_vt + 2) */
#define Q_CLOSE      ((void (*)(u32))0x4011CB3Eu)        /* View::close: +48 = 1, the screen told; it drops the view */
#define Q_CLOSING    48u
#define LIST_WALK    32u

#define D_ __attribute__((section(".data")))

extern void s1t_load_stub(void), s1t_save_stub(void);   /* s1type.S */

/* the state (PEEK through the debug channel) */
u32 s1t_state D_ = 0;           /* 0 not patched, 1 patched, 3 a site not stock's (nothing patched) */
u32 s1t_mapped D_ = 0;          /* loads whose type stock changed */
u32 s1t_restored D_ = 0;        /* saves given back their type */
u32 s1t_mismatch D_ = 0;        /* saves of a stashed sound not restored (its values or type changed) */
u32 s1t_boot_closed D_ = 0;     /* the kernel's LOAD / NEW question closed because a view was pushed over it */

/* the stash: a type (0 none) and its values' hash per live sound */
static u8 k_type[KIT_SOUNDS] D_;
static u32 k_hash[KIT_SOUNDS] D_;
static u32 o_addr[OTHERS] D_, o_hash[OTHERS] D_;
static u8 o_type[OTHERS] D_;
static u32 o_next D_ = 0;

/* a wide sound's link: seven words of the stored sound, at 36, 44 .. 84 (csrc/wishes/wish.h WL_STORED) */
#define LINKS   256u                                      /* place 0: none */
#define WL(k)   (36u + 8u * (k))
#define WL_HEAD 0x57u                                     /* 'W' */
static u8 links[LINKS][14] D_;
static u8 k_link[KIT_SOUNDS] D_;
static u8 o_link[OTHERS] D_;
static u8 named[LINKS / 8u] D_;
u32 s1t_links D_ = 0;           /* saves given back their link */

static u8 link_keep(const u8 *stored)
{
    u32 k, n, room = 0;
    if (stored[TYPE_STORED] < 0x80u || stored[WL(0)] != WL_HEAD)
        return 0;
    for (k = 1; k < LINKS; k++) {
        for (n = 0; n < 7u && links[k][2u * n] == stored[WL(n)] && links[k][2u * n + 1u] == stored[WL(n) + 1u]; n++)
            ;
        if (n == 7u)
            return (u8)k;
        if (!links[k][0] && !room)
            room = k;
    }
    if (!room) {                                          /* those no stash names any more are free */
        for (k = 0; k < LINKS / 8u; k++)
            named[k] = 0;
        for (k = 0; k < KIT_SOUNDS + OTHERS; k++) {
            n = k < KIT_SOUNDS ? (k_type[k] ? k_link[k] : 0u) : o_type[k - KIT_SOUNDS] ? o_link[k - KIT_SOUNDS] : 0u;
            named[n >> 3] |= (u8)(1u << (n & 7u));
        }
        for (k = LINKS - 1u; k; k--)
            if (!(named[k >> 3] >> (k & 7u) & 1u)) {
                links[k][0] = 0;
                room = k;
            }
        if (!room)
            return 0;
    }
    for (n = 0; n < 7u; n++) {
        links[room][2u * n] = stored[WL(n)];
        links[room][2u * n + 1u] = stored[WL(n) + 1u];
    }
    return (u8)room;
}

static u32 hash(const u8 *stored)
{
    u32 h = 2166136261u;                                  /* FNV-1a */
    for (u32 k = HASH_LO; k < HASH_HI; k++)
        h = (h ^ stored[k]) * 16777619u;
    return h;
}

/* -> the kit index of LIVE, or -1 when it is not a kit's sound */
static int kit_index(u32 live)
{
    if (live < KIT0 + KIT_SOUND0 || live >= KIT0 + KITS * KIT_BYTES)
        return -1;
    u32 off = live - KIT0, n = off / KIT_BYTES, in = off % KIT_BYTES;
    if (in < KIT_SOUND0 || (in - KIT_SOUND0) % SOUND_BYTES || (in - KIT_SOUND0) / SOUND_BYTES >= TRACKS)
        return -1;
    return (int)(n * TRACKS + (in - KIT_SOUND0) / SOUND_BYTES);
}

static int other_index(u32 live)
{
    for (u32 k = 0; k < OTHERS; k++)
        if (o_addr[k] == live)
            return (int)k;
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
    int k = kit_index(live);
    if (!mapped(type)) {                                  /* a sound stock keeps as it is: no stash */
        if (k >= 0)
            k_type[k] = 0;
        else if ((k = other_index(live)) >= 0)
            o_type[k] = 0;
        return;
    }
    u32 h = hash(stored);
    if (k >= 0) {
        k_type[k] = 0;                                    /* (what it named before is free for the look) */
        k_link[k] = link_keep(stored);
        k_type[k] = (u8)type;
        k_hash[k] = h;
    } else {
        if ((k = other_index(live)) < 0) {
            k = (int)o_next;
            o_next = (o_next + 1u) % OTHERS;
        }
        o_type[k] = 0;
        o_link[k] = link_keep(stored);
        o_addr[k] = live;
        o_type[k] = (u8)type;
        o_hash[k] = h;
    }
    s1t_mapped++;
}

/* s1type.S at the saver's site: STORED[244] has just been written from LIVE[222] */
void s1t_save(u8 *stored, u32 live)
{
    int k = kit_index(live);
    u32 type, h, wl;
    if (k >= 0) {
        wl = k_link[k];
        type = k_type[k];
        h = k_hash[k];
    } else if ((k = other_index(live)) >= 0) {
        type = o_type[k];
        wl = o_link[k];
        h = o_hash[k];
    } else
        return;
    if (!type)
        return;
    if (((const u8 *)live)[TYPE_LIVE] != 0u || stored[TYPE_STORED] != 0u || hash(stored) != h) {
        s1t_mismatch++;
        return;
    }
    stored[TYPE_STORED] = (u8)type;
    s1t_restored++;
    if (wl) {
        for (u32 n = 0; n < 7u; n++) {
            stored[WL(n)] = links[wl][2u * n];
            stored[WL(n) + 1u] = links[wl][2u * n + 1u];
        }
        s1t_links++;
    }
}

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

static int stock_at(u32 site, u16 w0, u16 w1, u16 w2)
{
    const volatile u16 *p = (const volatile u16 *)site;
    return p[0] == w0 && p[1] == w1 && p[2] == w2;
}

static void jmp_at(u32 site, u32 to)
{
    volatile u16 *p = (volatile u16 *)(site + ALIAS);
    p[1] = (u16)(to >> 16);
    p[2] = (u16)to;
    p[0] = 0x4EF9u;                                       /* jmp (xxx).l, written last */
}

/* mt1_member_late (a member boot), before stock reads the working project */
void s1t_boot(void)
{
    if (s1t_state || !MEMBER)
        return;
    if (!stock_at(LOAD_SITE, 0x712Au, 0x001Cu, 0x7406u) || !stock_at(SAVE_SITE, 0x156Bu, 0x00DEu, 0x00F4u)) {
        s1t_state = 3;
        return;
    }
    u32 sr = mask();
    jmp_at(LOAD_SITE, (u32)s1t_load_stub);
    jmp_at(SAVE_SITE, (u32)s1t_save_stub);
    __asm__ volatile("nop\n\tmovec %0,%%cacr\n\tnop" :: "d"(CACR_STOCK_NODCINVA) : "memory");
    unmask(sr);
    s1t_state = 1;
}

/* -- the kernel's LOAD / NEW question kept on top ----------------------------------------------------------------- */

static int ram_ok(u32 a)
{
    return a >= 0x40000000u && a < 0x48000000u && !(a & 3u);
}

/* the last question window (its vtable boot112.c's copy) on SCREEN's list still its top view -> 1. Anything after it (stock draws views in list order:
 * that view would be drawn over the window; 2026-12-04, the DN2's broken picture) -> the window closed (stock's
 * View::close: no answer; the screen drops it and draws again) and 0: s1quest.c asks again once the page is quiet.
 * No question window on the list -> 1, nothing to do. */
static int keep_top(void *screen)
{
    u32 s = (u32)screen, end = s + 20u, n = *(volatile u32 *)end, v = 0, w = 0, k;

    for (k = 0; k < LIST_WALK && n != end && ram_ok(n); k++) {
        v = *(volatile u32 *)(n + 8u);
        if (ram_ok(v) && *(volatile u32 *)v == Q_CLASS)
            w = v;
        n = *(volatile u32 *)n;
    }
    if (n != end || !w || w == v)
        return 1;                                         /* on top, none, or a list not walked to its end */
    if (!*(volatile u8 *)(w + Q_CLOSING))
        Q_CLOSE(w);
    return 0;
}

/* the UI loop, every pass (STOP boots too: then the kernel asks nothing and nothing happens) */
void s1t_poll(void *screen)
{
    if (!MEMBER)
        return;
    if (BOOT_ASKED == 1u && !keep_top(screen)) {         /* the kernel's question: asked again by s1quest.c */
        BOOT_ASKED = 0;
        s1t_boot_closed++;
    }
}
