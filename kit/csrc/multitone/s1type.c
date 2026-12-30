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
 *       machine change (its values reset) is saved as stock saves it.
 *   (2026-12-30) A sound copied in 1.12 keeps its machine: stock moves live sounds whole, with its memcpy (0x40134770) and a
 *       sound's or a kit's length, at the call sites COPIES. Their address of the memcpy becomes s1t_copy_stub's (s1type.S),
 *       which has s1stash.c note where the machine goes and then enters stock's memcpy. The memcpy itself is not touched, nor
 *       any other caller of it (the audio interrupt, Overbridge). A sound cleared (INIT_SITE, stock's initialiser) has
 *       none, whatever its values: a new project's first kit is cleared, then copied over the other 128.
 *
 *   (1.3.0) a wide type (0x80 up, spec/envelope.md 3.1) is only half of its machine: the other half, WTYPE, is in the sound's
 *       record, which stock's round trip loses with the link (the seven words WL below, zeroed). The link is stashed with
 *       the type and put back with it. (2026-12-30) The stash is s1stash.c, a place of its own for every sound of the project.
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
 * STOP held at power-on stays stock byte for byte: the sites are written only from mt1_member_late (a member boot:
 * s1dbg_poll with a 0 screen), into the RAM copy of MAIN OS (0x40000400.., code in the DDR, writable: ACR0 0x4007E020 has
 * no write protect), through the DDR's uncached alias (+0x08000000: the write reaches the DDR whatever the copyback data
 * cache holds), interrupts masked, the jump's address first and its opcode last; then CACR = stock's own value
 * (0xA50CE100, its start-up's one write, 0x4000055a) less DCINVA: the instruction and branch caches invalidated, the
 * data cache left as it is. Every site's bytes are looked at before the first is written: one that is
 * not stock's and none is (s1t_state 3). */

#include "../devtest/devtest.h"

#ifndef S1T_MEMBER
#error "S1T_MEMBER and the kernel's other addresses: scripts/gen_multitone_code.py"
#endif
#define MEMBER      (*(volatile u32 *)S1T_MEMBER)        /* mt1_mem.member */
#define BOOT_ASKED  (*(volatile u32 *)S1T_ASKED)         /* mt112_asked: 1 while the kernel's window is up */

#define ALIAS       0x08000000u
#define LOAD_SITE   0x400DD3E6u                           /* mvs.b 28(%a2),%d0 ; moveq #6,%d2 */
#define SAVE_SITE   0x400DD8B2u                           /* move.b 222(%a3),244(%a2) */
#define INIT_SITE   0x400E7EB0u                           /* lea -40(%sp),%sp ; movem.l %d2-%d3/%a2-%a6,(%sp) */
#define MEMCPY      0x40134770u
#define CACR_STOCK_NODCINVA 0xA40CE100u                   /* 0xA50CE100 less bit 24 (DCINVA) */

#define TYPE_LIVE   222u

#define Q_CLASS      (S1T_QVT + 8u)                      /* the question's vtable (boot112.c mt112_q_vt + 2) */
#define Q_CLOSE      ((void (*)(u32))0x4011CB3Eu)        /* View::close: +48 = 1, the screen told; it drops the view */
#define Q_CLOSING    48u
#define LIST_WALK    32u

#define D_ __attribute__((section(".data")))

extern void s1t_load_stub(void), s1t_save_stub(void), s1t_copy_stub(void), s1t_clear_stub(void);   /* s1type.S */
void s1t_back(u8 *stored, u32 live, u32 type_live);     /* s1stash.c */
void mt_ro_boot_poll(void);                             /* mtdata/roboot.c */

/* the state (PEEK through the debug channel) */
u32 s1t_state D_ = 0;           /* 0 not patched, 1 patched, 3 a site not stock's (nothing patched) */
u32 s1t_boot_closed D_ = 0;     /* the kernel's LOAD / NEW question closed because a view was pushed over it */

/* s1type.S at the saver's site: STORED[244] has just been written from LIVE[222] */
void s1t_save(u8 *stored, u32 live)
{
    s1t_back(stored, live, ((const u8 *)live)[TYPE_LIVE]);
}

u32 s1t_mask(void)
{
    u32 sr;
    __asm__ volatile("move.w %%sr,%0\n\tmove.w #0x2700,%%sr" : "=d"(sr) :: "memory");
    return sr;
}

void s1t_unmask(u32 sr)
{
    __asm__ volatile("move.w %0,%%sr" :: "d"(sr) : "memory");
}

/* where stock takes its memcpy's address to copy whole sounds or kits: the instruction (OPS[top byte]) at 0x40000000 + the rest,
 * the address its last four bytes. Not here: 0x400f6c4c, the whole project at once (project LOAD of slot number
 * 255); 0x40031084, a kit's, in a routine nothing in MAIN OS calls. */
static const u16 ops[] = {0x4EB9u, 0x45F9u, 0x47F9u, 0x49F9u, 0x4BF9u, 0x2C3Cu};    /* jsr ; lea ,%a2 .. %a5 ; move.l #,%d6 */
#define JSR(at) ((at) - 0x40000000u)
#define LEA(a, at) (((a) - 1u) << 24 | JSR(at))
#define D6(at)  (5u << 24 | JSR(at))
static const u32 copies[] = {
    JSR(0x40030FE2u), JSR(0x40031C2Eu), JSR(0x40031D14u), JSR(0x40032E08u), LEA(4u, 0x4004074Eu), LEA(3u, 0x40041B24u),
    LEA(3u, 0x40043C44u), JSR(0x40044036u), JSR(0x400447F6u), LEA(5u, 0x40046808u), JSR(0x4004D0DEu), JSR(0x4004D694u),
    JSR(0x4004D850u), JSR(0x4004DE3Au), JSR(0x4004E298u), JSR(0x400717B0u), JSR(0x40071A98u), JSR(0x40071CACu),
    D6(0x4008476Cu), JSR(0x400B0770u), LEA(5u, 0x400D768Eu), LEA(2u, 0x400E7AE0u), LEA(2u, 0x400E802Au), JSR(0x400F7490u),
    JSR(0x400F79E4u), JSR(0x400F7C6Eu), LEA(3u, 0x400F80CEu), JSR(0x4012FD56u), JSR(0x40131802u), JSR(0x401988B0u),
    JSR(0x40198924u), JSR(0x4019A4B8u), JSR(0x401B6656u),
};
#define COPIES (sizeof copies / sizeof copies[0])

static u32 copy_site(u32 k)
{
    return 0x40000000u + (copies[k] & 0xFFFFFFu);
}

static int stock_at(u32 site, u16 w0, u16 w1, u16 w2)
{
    const volatile u16 *p = (const volatile u16 *)site;
    return p[0] == w0 && p[1] == w1 && p[2] == w2;
}

static volatile u16 *address_at(u32 site, u32 to)
{
    volatile u16 *p = (volatile u16 *)(site + ALIAS);
    p[1] = (u16)(to >> 16);
    p[2] = (u16)to;
    return p;
}

static void jmp_at(u32 site, u32 to)
{
    *address_at(site, to) = 0x4EF9u;                      /* jmp (xxx).l, written last */
}

/* mt1_member_late (a member boot), before stock reads the working project */
void s1t_boot(void)
{
    if (s1t_state || !MEMBER)
        return;
    int stock = stock_at(LOAD_SITE, 0x712Au, 0x001Cu, 0x7406u) && stock_at(SAVE_SITE, 0x156Bu, 0x00DEu, 0x00F4u)
                && stock_at(INIT_SITE, 0x4FEFu, 0xFFD8u, 0x48D7u) && stock_at(INIT_SITE + 2u, 0xFFD8u, 0x48D7u, 0x7C0Cu);
    for (u32 k = 0; k < COPIES; k++)
        stock &= stock_at(copy_site(k), ops[copies[k] >> 24], MEMCPY >> 16, MEMCPY & 0xFFFFu);
    if (!stock) {
        s1t_state = 3;
        return;
    }
    u32 sr = s1t_mask();
    jmp_at(LOAD_SITE, (u32)s1t_load_stub);
    jmp_at(SAVE_SITE, (u32)s1t_save_stub);
    jmp_at(INIT_SITE, (u32)s1t_clear_stub);
    for (u32 k = 0; k < COPIES; k++)
        address_at(copy_site(k), (u32)s1t_copy_stub);
    __asm__ volatile("nop\n\tmovec %0,%%cacr\n\tnop" :: "d"(CACR_STOCK_NODCINVA) : "memory");
    s1t_unmask(sr);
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
    mt_ro_boot_poll();                                    /* a slot opened read-only before the power-off: again */
    if (BOOT_ASKED == 1u && !keep_top(screen)) {         /* the kernel's question: asked again by s1quest.c */
        BOOT_ASKED = 0;
        s1t_boot_closed++;
    }
}
