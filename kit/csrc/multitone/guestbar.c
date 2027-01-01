/* Multitone's progress bar, the guest's steps, and the build's name for the slot list. Wishes only: linked into its
 * page chunk (dnfw.waverider.cpage) beside msg.c; stage 1 never links this file, so its code does not change.
 *
 * The User, 2026-11-26: "progress bar does not progress when lwd3 boots. it just sits at 60% i would say and then
 * the ui appears"; "when booted from multitone bootloader, a multitone firmware should not display the elektron
 * logo, but just the toolbar".
 *
 * The logo. Wishes' MAIN OS draws none: stock's start-up animation (the Elektron logo as a tunnel, started at
 * 0x400cf126) has been skipped on every Wishes boot since 2026-11-10 (dnfw.waverider.coldfire NOINTRO: the skip flag
 * forced to 1, stock's own skip path). The logo a guest boot shows is the BOOTSTRAP's boot screen (section 2, never
 * changed): it draws it at every reset, before MAIN OS starts, so on the reset route it covers stage 1's frame from
 * our soft reset until this guest's decision point redraws the bar (docs/design/multiboot.md, "The guest's bar").
 * The no-reset route has no bootstrap pass, so no logo.
 *
 * The bar. msg.c draws the guest's decision point (sm_late) at the record's `late` (or its percent if more) and its
 * first UI pass (sm_poll) at 100 %. Between them the guest uploads its DSP program (dn7_late: read from the +Drive's
 * copy, or decoded and the copy written; then sent to the SHARC), then stock depacks and loads its default project
 * and starts its tasks and UI. The bar advances through that whole stretch, from the decision point's percent B to
 * 100, in per mille of the stretch (progress.h, measured in the emulator):
 *
 *   the DSP program, as it is read or decoded      0 .. MT_PROG_G_RDSP (read) or MT_PROG_G_DSP (decoded), by bytes
 *                                                  (lzma7.c, lzma7cache.c; lzma7.c says when it decodes)
 *   the upload done (dn7_late, lzma7late.S)        U = MT_PROG_G_RUPLOAD or MT_PROG_G_UPLOAD
 *   then from U to 1000, by MT_PROG_P_* (per mille of what is left after the upload):
 *     stock's default project depacked             MT_PROG_P_DEPACK  (guestbar.S: the boot routine's next call)
 *     its format steps 2..5 begin                  MT_PROG_P_FMT2..5 (guestbar.S: each step's first call)
 *     each item read (pattern, kit, song, settings) MT_PROG_P_LOAD0 .. LOAD1 over MT_PROG_N_ITEMS (wishes/item.c)
 *     each item stored                             MT_PROG_P_SAVE0 .. SAVE1 over MT_PROG_N_ITEMS
 *   the first UI pass (msg.c)                      100 %
 *
 * (2026-12-02, the User: "the progress bar in wishes stops at about 70%, and then we go to the UI after a pause": the
 * bar stopped at the upload, and on a boot that reads the copy the upload ends 12 % into the stretch: the other 88 %,
 * stock's default project, moved nothing.) Each step sends the bar's row and the wave (msg.c mt1_bar: at most 42 groups
 * and a show, only when stock's UART ring has room; never a wait; from the upload on guestwave.c's task draws them),
 * only on a boot whose decision point drew the guest's frame (msg.c: a valid record and the kernel's word that it booted this firmware), never from an interrupt
 * (every caller is the boot task) and never after the first UI pass (msg.c sets the guest's bit 2 there: every step
 * then returns at its first test, as on every boot that is not a guest's and on every later project load). mt_bar_t
 * keeps the DMA timer 0 count (132 MHz, mtprobe.h's clock, as its t_late and t_ui) at four steps, for a PEEK on the
 * unit. */

#include "s1.h"
#include "progress.h"
#include "wave.h"
#include "wr_gen.h"                                   /* MOD_VERSION, MOD_DATE, MOD_MMDD (dnfw.modversion) */

typedef uint32_t u32;

#define DTCN0       (*(volatile const u32 *)0xFC07000Cu)
#define NO_BAR      0xFFFFFFFFu

extern struct mt1_msg mt1_msg;

u32 mt_bar_t[4] __attribute__((section(".data"))) = {0};       /* DTCN0: the DSP program in, the upload done,
                                                                * the project depacked, its last item stored */
u32 mt_bar_base __attribute__((section(".data"))) = 0;         /* the decision point's percent (B) */
u32 mt_bar_steps __attribute__((section(".data"))) = 0;        /* steps asked for (drawn or not: msg.c's bars) */
u32 mt_bar_dec __attribute__((section(".data"))) = 0;          /* 1: the DSP program decoded (no copy read) */
u32 mt_bar_items[2] __attribute__((section(".data"))) = {0};   /* items read, stored */

/* The build's name as Multitone lists it (the User, 2026-11-26: "can you wishes builds always include version and
 * date please ?"): 'MTNM', then "WISHES <version> <MM-DD>" (MOD_MMDD: the date's month and day), NUL-padded.
 * scripts/mt_cli.py install takes it as the
 * slot's default name (the slot list and the progress bar show the slot's name). The date is the source commit's
 * (dnfw.modversion.mod_date), so a rebuild is byte for byte. In .data, as msg.c's texts (text in .rodata decodes as
 * code to the gate's ColdFire check). */
struct mt_name {
    u32 magic;
    char name[28];
};
struct mt_name mt_build_name __attribute__((section(".data"), used, aligned(4))) = {
    MT_NAME_MAGIC, "WISHES " MOD_VERSION " " MOD_MMDD
};

/* The guest's own boot frame (the User, 2026-11-28: "its OWN name on line 1 and <version> <YYYY-MM-DD> on line 2,
 * from its own build"): 'MTGL', then the two lines, NUL-padded (the emulator's checks read them from the image), drawn
 * under the bar at its decision point and its first UI pass (msg.c mt_prog_guest_draw), the bar going on from where
 * stage 1 left it. The date is the source commit's, YYYY-MM-DD (dnfw.modversion.mod_date). */
struct mt_glines {
    u32 magic;
    char name[12];
    char version[24];
};
struct mt_glines mt_guest_lines __attribute__((section(".data"), used, aligned(4))) = {
    MT_GLINES_MAGIC, "WISHES", MOD_VERSION " " MOD_DATE
};

/* the guest's frame (normal.c: 0 at its decision point, 1 at its first UI pass) */
void mt_prog_guest(u32 at_ui)
{
    const char *const lines[] = {mt_guest_lines.name, mt_guest_lines.version};
    mt_prog_guest_draw(lines, at_ui);
    if (!at_ui)
        mt_wave_start();                        /* from here the wave is a task's (guestwave.c) */
}

static int guest_bar(void)                  /* a guest boot, its decision point drawn, its UI pass not yet */
{
    return (mt1_msg.guest & 3u) == 1u;
}

int mt_guest_drew(void)                     /* guestwave.c: the same test */
{
    return guest_bar();
}

/* the bar to M per mille of the guest's stretch (B .. 100), at most 99 %; only after the decision point's frame and
 * before the first UI pass */
void mt_prog_step(u32 m)
{
    if (!guest_bar() || mt1_msg.bar == NO_BAR)
        return;
    mt_bar_steps++;
    if (!mt_bar_base)
        mt_bar_base = mt1_msg.bar;
    u32 b = mt_bar_base > 99u ? 99u : mt_bar_base;
    u32 pct = b + (100u - b) * (m > 1000u ? 1000u : m) / 1000u;
    mt1_bar(pct > 99u ? 99u : pct);
}

/* lzma7.c, before it decodes the DSP program (no copy on the +Drive, or a bad one): the slow way, its own share */
void mt_prog_decode(void)
{
    mt_bar_dec = 1;
}

/* the DSP program: DONE of TOTAL bytes read or decoded (lzma7.c, lzma7cache.c; TOTAL at most 1 MiB) */
void mt_prog_dsp(u32 done, u32 total)
{
    if (!total || !guest_bar())
        return;
    u32 span = mt_bar_dec ? MT_PROG_G_DSP : MT_PROG_G_RDSP;
    if (done >= total)
        mt_bar_t[0] = DTCN0;
    mt_prog_step(done >= total ? span : span * (done >> 8) / ((total >> 8) + 1u));
}

/* P per mille of what is left after the upload */
static void after_upload(u32 p)
{
    u32 u = mt_bar_dec ? MT_PROG_G_UPLOAD : MT_PROG_G_RUPLOAD;
    mt_prog_step(u + (1000u - u) * (p > 1000u ? 1000u : p) / 1000u);
}

/* dn7_late (lzma7late.S), after the uploader returned */
void mt_prog_uploaded(void)
{
    if (!guest_bar())
        return;
    mt_bar_t[1] = DTCN0;
    after_upload(0);
}

/* guestbar.S: stock's boot reached point K: 1 the default project depacked, 2..5 its format steps 2..5 */
void mt_prog_at(u32 k)
{
    if (!guest_bar() || k - 1u >= 5u)
        return;
    if (k == 1u)
        mt_bar_t[2] = DTCN0;
    after_upload(k == 1u ? MT_PROG_P_DEPACK : k == 2u ? MT_PROG_P_FMT2 : k == 3u ? MT_PROG_P_FMT3
                 : k == 4u ? MT_PROG_P_FMT4 : MT_PROG_P_FMT5);           /* (no table: .rodata decodes as code) */
}

/* csrc/wishes/item.c: an item read (SAVED 0) or stored (1); each run of MT_PROG_N_ITEMS spans its share by count. More
 * than that (a boot that loads more) goes on at the same rate, up to 99 % */
void mt_prog_item(u32 saved)
{
    if (!guest_bar())
        return;
    u32 n = ++mt_bar_items[saved & 1u];
    u32 p0 = saved ? MT_PROG_P_SAVE0 : MT_PROG_P_LOAD0, p1 = saved ? MT_PROG_P_SAVE1 : MT_PROG_P_LOAD1;
    if (saved && n == MT_PROG_N_ITEMS)
        mt_bar_t[3] = DTCN0;
    after_upload(p0 + (p1 - p0) * n / MT_PROG_N_ITEMS);
}
