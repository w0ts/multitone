/* REMOTE CONTROL in SETTINGS > SYSTEM > USB CONFIG (2026-11-12, the User's ruling in docs/guides/tools/remote-ui.md): the
 * test channel's screen, keys, switches and memory reads answer only while this entry is ON. Default ON (for
 * now); remembered in the mod's settings sector (jump.c, DN2S flags bit 1 set = OFF); a FACTORY RESET from the
 * startup menu turns it OFF (jump.c jmp_poll).
 *
 * Stock's view (measured in the OS 1.12 image): UsbConfigMenuView::rebuild (0x40104f42) adds its three choices
 * (OVERBRIDGE, USB MIDI, USB AUDIO/MIDI), each a MenuItem (0x54 bytes, constructed by 0x401173b8 from four
 * std::function and -1, 8) handed to the view's vtable slot 8, then puts the cursor back (vtable slot 0x1c,
 * at 0x40105220). Our jmp there (usbcfg.S dt_usb_rebuild) adds our items first (since 2026-12-05 two: USB CUE, then
 * REMOTE CONTROL; see below), so the cursor may come back to them. The four functions, in the constructor's order:
 *   label  std::string(MenuItem&)                 usbcfg.S dt_usb_label: "REMOTE CONTROL"
 *   yes    void(MenuItem&)                         dt_usb_yes: toggles
 *   draw   void(MenuItem&, Bitmap&, int x, int y)  dt_usb_draw: stock's box, filled while ON (0x40104c88's draw)
 *   turn   void(MenuItem&, int)                    dt_usb_turn: > 0 ON, < 0 OFF
 * Each std::function is {functor storage (8), manager, invoker}; a functor kept as a heap pointer to the view,
 * managed by stock's own manager for the choices' 4-byte functors (0x401048a8: clone and free; the label's,
 * empty, by 0x40104856), so the item copies and frees them exactly as it does the stock ones.
 *
 * While Outbox 8 handles USB, stock draws "THE USB CONFIG IS CURRENTLY BEING HANDLED BY OUTBOX 8" and rebuild
 * adds nothing: neither does ours (the setting stays as it was). */
#include "devtest.h"
#include "../multitone/remote.h"

#define D __attribute__((section(".data")))

/* operator new: stock returns its pointer in d0, our compiler reads a returned pointer from a0: declared u32, cast
 * (widgets.h, lzma7.c). Declared as a pointer, every functor got a0's leftover and its destruction freed it */
#define OP_NEW ((u32 (*)(u32))0x40120544u)
#define FN_FREE ((void (*)(void *))0x40188366u)                 /* std::function's destructor */
#define MENU_ITEM ((void (*)(void *, void *, void *, void *, void *, int, int))0x401173B8u)
#define MGR_EMPTY ((void *)0x40104856u)                         /* the label lambda's manager (1-byte functor) */
#define MGR_VIEW ((void *)0x401048A8u)                          /* a choice's yes lambda's manager (the view) */
#define BLIT ((void (*)(void *, const void *, int, int, int))0x40115ADCu)
#define BOX_ICONS (*(u8 *volatile *)0x44645D84u)                /* the box: +0 empty, +28 filled */
#define BOX_STRIDE 28
#define REBUILD ((void (*)(void *))0x40104F42u)                 /* UsbConfigMenuView::rebuild: the items again */
#define ITEM_BYTES 0x54u

extern u8 set_remote;                                           /* jump.c: 1 ON, 0 OFF */
extern u8 jmp_dirty;                                            /* jump.c: the settings sector to be written */
extern void dt_usb_label(void);                                 /* usbcfg.S: the label (a std::string by %a0) */
extern void dt_usb_cue_label(void);                             /* usbcfg.S: "USB CUE", or "USB CUE (AUTO)" while switched */

/* USB CUE, the fourth row (2026-12-05, docs/design/sampling/cue-usb.md section 11): mode 5 (USB AUDIO/MIDI) underneath,
 * stock's saved setting 2 and WSET bit 12 (usbfs.c usbcue_chosen); stock 1.12 or an older build reads plain USB AUDIO/MIDI.
 * Every row's box is drawn here: the ACTIVE row ticked; while the automatic switch is on that is USB CUE, labelled
 * "USB CUE (AUTO)" (usbcfg.S dt_usb_cue_label), the saved row empty (it comes back when the host goes) */
#define SETTING_GET ((u32 (*)(void))0x400BB798u)                /* stock's saved setting: 0 MIDI, 1 OVERBRIDGE, 2 AUDIO/MIDI */
#define SETTING_PUT ((void (*)(u32))0x400BB7BAu)                /* (its entry is hook S: usbfs.c usbfs_hand) */
#define ROW_OB 0u
#define ROW_MIDI 1u
#define ROW_AM 2u
#define ROW_CUE 3u
extern u32 usbfs_saved;                                         /* csrc/usbfs/usbfs.c: the automatic switch's saved mode */
extern u32 usbcue_chosen(void);                                 /* usbfs.c: USB CUE is the saved row */
extern void usbcue_choose(void);                                /* usbfs.c: USB CUE chosen by hand */

static u32 active_row(void)
{
    if (usbfs_saved)
        return ROW_CUE;
    if (usbcue_chosen())
        return ROW_CUE;
    u32 s = SETTING_GET() & 0xFFu;
    return s == 2u ? ROW_AM : s == 1u ? ROW_OB : ROW_MIDI;
}

u32 dt_usb_items D = 0;                                         /* items added, for the checks */
u32 dt_usb_changes D = 0;                                       /* the setting changed from the menu */

struct fn { void *store, *pad, *manager, *invoker; };           /* std::function, 16 bytes */

static void *view_of(void **store)                              /* the functor: a heap pointer to the view */
{
    return **(void ***)store;
}

/* a change: written from the UI loop (jmp_poll; booted from a slot: mt_remote_poll), and the view rebuilt as stock's choices do after theirs
 * (0x40105256: their YES tail-calls rebuild), which draws it again with the cursor where it was. Rebuild frees
 * the items, this one too: nothing of the item or its functor is touched after it */
static void set(void *view, int on)
{
    u32 what = mt_remote_turn((u32)on, set_remote);             /* (remote.h: one setting for every firmware in the slots) */
    if (what == MT_RC_NOTHING)
        return;
    set_remote = (u8)on;
    if (what == MT_RC_OWN)
        jmp_dirty = 1;
    dt_usb_changes++;
    REBUILD(view);
}

void dt_usb_yes(void **store, void *item)
{
    (void)item;
    void *view = view_of(store);
    set(view, !set_remote);
}

void dt_usb_turn(void **store, void *item, int delta)
{
    (void)item;
    if (delta)
        set(view_of(store), delta > 0);
}

void dt_usb_draw(void **store, void *item, void *bitmap, int x, int y)
{
    (void)store; (void)item;
    BLIT(bitmap, BOX_ICONS + (set_remote ? BOX_STRIDE : 0), x + 11, y, 0);
}

static void row_box(void *bitmap, int x, int y, u32 row)
{
    BLIT(bitmap, BOX_ICONS + (active_row() == row ? BOX_STRIDE : 0), x + 11, y, 0);
}

/* the three stock rows' draws (coldfire.py puts them in rebuild instead of stock's 0x40104c88 / ce2 / d3a) */
void dt_usb_draw_ob(void **store, void *item, void *bitmap, int x, int y) { (void)store; (void)item; row_box(bitmap, x, y, ROW_OB); }
void dt_usb_draw_midi(void **store, void *item, void *bitmap, int x, int y) { (void)store; (void)item; row_box(bitmap, x, y, ROW_MIDI); }
void dt_usb_draw_am(void **store, void *item, void *bitmap, int x, int y) { (void)store; (void)item; row_box(bitmap, x, y, ROW_AM); }
void dt_usb_cue_draw(void **store, void *item, void *bitmap, int x, int y) { (void)store; (void)item; row_box(bitmap, x, y, ROW_CUE); }

/* USB CUE chosen by hand (usbfs.c usbcue_choose: stock's setting 2 through its own setter, so hook S forgets the automatic
 * switch; bit 12; mode 5), then the list drawn again as stock's rows do */
static void cue_choose(void *view)
{
    usbcue_choose();
    dt_usb_changes++;
    REBUILD(view);
}

void dt_usb_cue_yes(void **store, void *item)
{
    (void)item;
    cue_choose(view_of(store));
}

void dt_usb_cue_turn(void **store, void *item, int delta)
{
    (void)item;
    if (delta > 0)
        cue_choose(view_of(store));
}

static void make(struct fn *f, void *view, void *manager, void *invoker)
{
    f->pad = 0;
    f->manager = manager;
    f->invoker = invoker;
    if (view) {
        void **p = (void **)OP_NEW(4);
        *p = view;
        f->store = p;
    } else {
        f->store = (void *)OP_NEW(1);
    }
}

static void add_item(void *view, void *label, void *yes, void *draw, void *turn)
{
    struct fn f[4];
    make(&f[0], 0, MGR_EMPTY, label);
    make(&f[1], view, MGR_VIEW, yes);
    make(&f[2], view, MGR_VIEW, draw);
    make(&f[3], view, MGR_VIEW, turn);
    void *item = (void *)OP_NEW(ITEM_BYTES);
    MENU_ITEM(item, &f[0], &f[1], &f[2], &f[3], -1, 8);
    void (*add)(void *, void *) = (*(void (***)(void *, void *))view)[2];   /* vtable slot 8 */
    add(view, item);
    for (int k = 3; k >= 0; k--)
        FN_FREE(&f[k]);
    dt_usb_items++;
}

/* usbcfg.S dt_usb_rebuild, from UsbConfigMenuView::rebuild after its three choices: USB CUE, then REMOTE CONTROL */
void dt_usb_item(void *view)
{
    add_item(view, (void *)dt_usb_cue_label, (void *)dt_usb_cue_yes, (void *)dt_usb_cue_draw, (void *)dt_usb_cue_turn);
    add_item(view, (void *)dt_usb_label, (void *)dt_usb_yes, (void *)dt_usb_draw, (void *)dt_usb_turn);
}
