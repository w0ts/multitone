/* Multitone stage 1: the PLAY list's scan (docs/design/multitone/multitone-list.md). The User, 2026-11-25: "PLAY held: it shows
 * the list of firmware", "just always remember", the stock row named "1.12 + MULTITONE" (last; slot 0, the first row since 2026-12-02) since 2026-11-26 (the
 * User: "would not call it stock 1.12 it is not true. it is stock 1.12 + multitone support").
 *
 * At the decision point (mt1_late, PLAY held) mt1_list_scan reads the root and the headers of slots 1..62 (the ones a
 * root may pick) into the table at the window's start; the fast menu (menu.c) shows it there and then, and writes the
 * root for a pick. Until 2026-11-26 the table was shown later, by stock 1.12's own VerticalMenuView once its UI was
 * up (a third edit of stock, at the UI loop's redraw test 0x4002e464); the fast menu replaced it (multitone-list.md,
 * section 9). */

#include "s1.h"

typedef uint32_t u32;
typedef uint8_t u8;

void mt_crc_init(void);                                  /* kernel.c */
uint32_t mt_crc32(const void *p, uint32_t n);

struct mt1_list mt1_list __attribute__((section(".data"), aligned(4))) = {0};

static struct mt1_tab *tab(void)
{
    return (struct mt1_tab *)MT1_LIST_AT;
}

static void copy_root(struct mt1_root *dst, const struct mt1_root *src)   /* (no memcpy in the chunk) */
{
    for (u32 i = 0; i < sizeof *dst / 4u; i++)
        ((u32 *)dst)[i] = ((const u32 *)src)[i];
}

/* the row (the User, 2026-11-29: "we should have comment/name for slots and use a smaller font", "without it I don't
 * know what is what"; 2026-12-02, layout D: "1.12 + multitone should be slot zero", "date in full ! with the year too
 * please", the note on the bottom line): in menu.c's small font, MT1_ROW_COLS characters a line, the rest cut:
 *   name[0..]  cols 0-1 the slot's number (right-aligned), col 2 '*' when it is the root's pick, then the identity
 *              (stage1.c slot_label "<name> <version> <MM-DD>", its date shown whole: the MTID record's "YYYY-MM-DD";
 *              without an MTID record the note (the User, 2026-12-06: "if there is no identity we display the
 *              note/comment"), "SLOT nn" without either): " 3 WISHES 0.76.1 2026-11-29", "10 OVERTONE 1.15"
 *   name[32..] the note (guestrx.c's MTNT), whole: menu.c's bottom line when the row is the cursor's
 * Twin: scripts/mt_label.py row_text, row_note */
/* C into the row at *J (printable, upper case as the font draws it), while its line (0.. or 32..) has room */
static void put(struct mt1_row *w, u32 *j, u32 c)
{
    if (c >= 'a' && c <= 'z')
        c -= 32u;
    if ((*j & 31u) < MT1_ROW_COLS)
        w->name[(*j)++] = c >= ' ' && c <= '~' ? (char)c : '?';
}

/* REC the slot's note record (guestrx.c MTNT, the header sector's 192..255) -> its text's length, 0: none */
static u32 note_len(const u8 *rec)
{
    const u32 *w = (const u32 *)rec;                     /* (the sector buffer: 16-aligned; the ColdFire is big endian) */
    if (w[0] != 0x4D544E54u || w[1] - 0x00010001u > 31u || w[15] != mt_crc32(rec, 60u))   /* 'MTNT', 1, 1..32 */
        return 0;
    return rec[7];
}

static void name_row(struct mt1_row *w, u32 slot, const char *name, const u8 *rec, int current)
{
    u32 j = 0, len = 0, nn = note_len(rec);
    put(w, &j, slot >= 10u ? '0' + slot / 10u : ' ');
    put(w, &j, '0' + slot % 10u);
    put(w, &j, current ? '*' : ' ');
    while (len < 32u && name[len])
        len++;
    char none[8];
    int dated = len != 0u;                                /* only an MTID name carries " MM-DD" */
    if (!len && nn) {                                     /* no MTID record: the note is the name (the User, 2026-12-06) */
        name = (const char *)rec + 8;
        len = nn;
    } else if (!len) {                                    /* neither: "SLOT nn" (msg.c's) */
        mt1_name(none, name, slot);
        name = none;
        len = 7u;
    }
    u32 d = dated && len >= 6u && name[len - 6u] == ' ' && name[len - 3u] == '-' ? len - 5u : len;
    for (u32 k = 0; k < d; k++)
        put(w, &j, (u8)name[k]);
    for (u32 k = 0; d < len && k < 10u; k++)              /* "MM-DD" -> the record's "YYYY-MM-DD" (its 48..57: REC - 16) */
        put(w, &j, (rec - 16)[k]);
    w->name[j] = 0;
    j = MT1_LINE2;
    for (u32 i = 0; i < nn; i++)
        put(w, &j, rec[8 + i]);
    w->name[j] = 0;
    w->slot = slot;
}

/* at the decision point, PLAY held (mt1_late): the root and every slot header; nothing is written */
void mt1_list_scan(void)
{
    struct mt1_tab *t = tab();
    mt1_list.state = MT1_L_SCANNED;
    mt1_list.rows = 0;
    mt1_list.root_ok = 0;
    t->rows = 0;
    if (!mt1_drive_ok())
        return;
    mt_crc_init();
    struct mt1_root r;
    if (mt1_root_read(&r) == 0) {
        copy_root(&mt1_list.root, &r);
        mt1_list.root_ok = 1;
    }
    u32 pick = mt1_list.root_ok ? r.pick : 0;
    u32 n = 0;
    for (u32 s = 1; s < MT_SLOTS; s++) {
        struct mt1_slot2 h;                     /* (v1 or v2: the name at the same place) */
        if (!mt1_slot_get(s, &h))
            continue;
        name_row(&t->row[n++], s, h.name, mt1_slot_sector() + 192, s == pick);
    }
    t->rows = n;
    mt1_list.rows = n;
}
