/* The library's commands from a host (library.h mt_lib_rx; spec/sample-library.md 8). Little-endian. A firmware hands its
 * receiver's requests here; what it does not know answers status 2, so the firmware asks this one last or by number. */
#include "library.h"

static mt_u32 g16(const mt_u8 *p) { return p[0] | (mt_u32)p[1] << 8; }
static mt_u32 g32(const mt_u8 *p) { return g16(p) | g16(p + 2) << 16; }

static mt_u32 p16(mt_u8 *rp, mt_u32 r, mt_u32 v)
{
    rp[r] = (mt_u8)v;
    rp[r + 1u] = (mt_u8)(v >> 8);
    return r + 2u;
}

static mt_u32 p32(mt_u8 *rp, mt_u32 r, mt_u32 v) { return p16(rp, p16(rp, r, v), v >> 16); }

/* N letters of NAME from FROM on, 0 after its end (NAME 0: none) */
static mt_u32 letters(mt_u8 *rp, mt_u32 r, const mt_u8 *name, mt_u32 from, mt_u32 n)
{
    mt_u32 k = 0;
    while (name && k < from && name[k])
        k++;
    for (mt_u32 c = 0; c < n; c++)
        rp[r++] = name && k == from && name[from + c] ? name[from + c] : 0;
    return r;
}

/* a path "A/B/C", each level inside the last, made where new; the spaces around a '/' are no part of a name. -> its last folder
 * (at the deepest level: the last that fits), or MT_LIB_TOP */
static mt_u32 path(struct mt_lib *l, const mt_u8 *p, mt_u32 n)
{
    mt_u32 at = MT_LIB_TOP, k = 0;
    while (k < n && p[k]) {
        mt_u32 from = k, to, next;
        int made;
        while (k < n && p[k] && p[k] != '/')
            k++;
        to = k;
        if (k < n && p[k] == '/') {
            while (to > from && p[to - 1u] == ' ')
                to--;
            for (k++; k < n && p[k] == ' '; k++)
                ;
        }
        if (to == from)
            continue;
        if (at != MT_LIB_TOP && l->depth[at] >= MT_LIB_DEPTH)
            break;
        next = mt_lib_folder_in(l, at, p + from, to - from, &made);
        if (next == MT_LIB_TOP)
            return MT_LIB_TOP;
        at = next;
    }
    return at;
}

/* 102 PAGE: the samples (OP 0) or folders (OP 1) from entry FROM on, the empty ones left out, as many as fit */
static mt_u32 page(const struct mt_lib *l, mt_u32 op, mt_u32 from, mt_u8 *rp, mt_u32 r, mt_u32 room)
{
    mt_u32 head = r, cap = op ? MT_LIB_FOLDERS : MT_LIB_CAP, most = op ? 3u + 31u : 9u + 35u, k = from;
    int ready = l->state == MT_LIB_READY;
    r += 5u;
    for (; ready && k < cap && r + most <= room; k++) {
        struct mt_lib_sample s;
        const mt_u8 *name = op ? mt_lib_folder(l, k) : mt_lib_sample(l, k, &s) ? s.name : 0;
        mt_u32 len = 0;
        if (!name)
            continue;
        if (op) {
            rp[r++] = (mt_u8)k;
            rp[r++] = l->parent[k];
        } else {
            r = p32(rp, p16(rp, r, k), s.frames);
            rp[r++] = (mt_u8)s.folder;
            rp[r++] = (mt_u8)s.format;
        }
        while (len < (op ? 31u : 35u) && name[len])
            len++;
        rp[r++] = (mt_u8)len;
        r = letters(rp, r, name, 0u, len);
    }
    rp[head] = (mt_u8)op;
    p16(rp, head + 1u, ready && k < cap ? k : 0xFFFFu);
    p16(rp, head + 3u, l->samples);
    return r;
}

/* 11 READ: what a host backs up, as it lies on the +Drive; from the samples' part of it on, never a project's or a setting's */
#define READ_FROM 0x600000u
static int read_back(struct mt_lib *l, const mt_u8 *rq, mt_u32 n, mt_u8 *rp, mt_u32 *at, mt_u32 room)
{
    mt_u32 sector = n >= 8u ? g32(rq + 3) : 0u, q = n >= 8u ? rq[7] : 0xFFu, r = *at;
    mt_u32 many = q > 0x80u && q <= 0x83u ? q - 0x80u : 0u, count = many ? many : 1u, end = l->io->sectors();
    r = p32(rp, r, sector);
    rp[r++] = (mt_u8)q;
    *at = r;
    if ((q > 3u && !many) || sector < READ_FROM || sector >= end || count > end - sector || r + 512u * many > room)
        return MT_LIB_BAD;
    for (mt_u32 s = 0; s < count; s++) {
        const mt_u8 *b = mt_lib_sector(l, sector + s);
        if (!b)
            return MT_LIB_DRIVE;
        for (mt_u32 k = 0; k < (many ? 512u : 128u); k++)
            rp[r++] = b[many ? k : 128u * q + k];
    }
    *at = r;
    return 0;
}

mt_u32 mt_lib_rx(struct mt_lib *l, const mt_u8 *rq, mt_u32 n, mt_u8 *rp, mt_u32 r, mt_u32 room, mt_u8 *st)
{
    mt_u32 cmd = n >= 3u ? rq[2] : 0u, k = n >= 5u ? g16(rq + 3) : 0xFFFFu, f = n >= 4u ? rq[3] : 0xFFu, i;
    struct mt_lib_sample s;
    int e = 0, made = 0;
    *st = 0;
    if (room < r + 144u) {                      /* the longest answer but PAGE's, which looks for itself */
        *st = MT_LIB_BAD;
        return r;
    }
    if (l->state == MT_LIB_UNREAD)
        mt_lib_read(l);
    switch (cmd) {
    case 11:                                    /* READ u32 sector, u8 0..3 its quarter | 0x81..0x83 so many whole sectors */
        e = read_back(l, rq, n, rp, &r, room);
        break;
    case 15:                                    /* ENTRY k -> k, its 64 bytes */
        r = p16(rp, r, k);
        if (!mt_lib_sample(l, k, &s)) {
            e = MT_LIB_BAD;
            break;
        }
        for (i = 0; i < 64u; i++)
            rp[r++] = s.name[(int)i - 24];
        break;
    case 16:                                    /* INFO */
        r = p32(rp, r, (mt_u32)l->state);
        r = p32(rp, r, MT_LIB_CAP);
        r = p32(rp, r, l->samples);
        r = p32(rp, r, mt_lib_ceil(l));
        r = p32(rp, r, MT_LIB_DATA);
        r = p32(rp, r, MT_LIB_FOLDERS);
        break;
    case 17:                                    /* FOLDER path -> its index */
        i = n > 3u ? path(l, rq + 3, n - 3u) : MT_LIB_TOP;
        e = i == MT_LIB_TOP ? MT_LIB_BAD : 0;
        rp[r++] = (mt_u8)i;
        break;
    case 18:                                    /* BEGIN u32 frames, u8 format, u8 folder, u32 rate, name */
        e = n < 13u ? MT_LIB_BAD : mt_lib_begin(l, g32(rq + 3), rq[7], rq[8], g32(rq + 9), rq + 13, n - 13u);
        if (!e)
            r = p32(rp, p32(rp, r, l->w_k), l->w_start);
        break;
    case 19:                                    /* WRITE u32 at, bytes -> where the next one goes */
        e = n < 7u || g32(rq + 3) != l->w_at ? MT_LIB_BAD : mt_lib_put(l, rq + 7, n - 7u);
        if (!e || e == MT_LIB_BAD)
            r = p32(rp, r, l->w_at);
        break;
    case 20:                                    /* END u32 sum -> the entry */
        e = n < 7u ? MT_LIB_BAD : mt_lib_end(l, g32(rq + 3), &i);
        if (!e)
            r = p32(rp, r, i);
        break;
    case 21:                                    /* LIST k: four entries, then their formats */
        k = n >= 5u ? k : 0u;
        r = p32(rp, r, l->samples);
        for (i = k; i < k + 4u; i++) {
            int is = mt_lib_sample(l, i, &s);
            r = p32(rp, p16(rp, r, i), is ? s.frames : 0u);
            rp[r++] = is ? (mt_u8)s.folder : 0xFFu;
            r = letters(rp, r, is ? s.name : 0, 0u, 24u);
        }
        for (i = k; i < k + 4u; i++)
            rp[r++] = mt_lib_sample(l, i, &s) ? (mt_u8)s.format : 0;
        break;
    case 22:                                    /* DELETE k */
        e = mt_lib_delete(l, k);
        break;
    case 23:                                    /* FOLDERS f: four names' first 24 letters */
    case 82:                                    /* ... and the rest */
        f = n >= 4u ? f : 0u;
        for (i = f; i < f + 4u; i++)
            r = letters(rp, r, mt_lib_folder(l, i), cmd == 82u ? 24u : 0u, cmd == 82u ? 7u : 24u);
        break;
    case 26:                                    /* DROP FOLDER f */
        e = mt_lib_folder_drop(l, f);
        break;
    case 30:                                    /* FOLDER IN u8 parent, name -> its index, 1 made | 2 as deep as it goes */
        i = MT_LIB_TOP;
        if (n >= 5u && f != MT_LIB_TOP && mt_lib_folder(l, f) && l->depth[f] >= MT_LIB_DEPTH) {
            i = f;
            made = 2;
        } else if (n >= 5u) {
            i = mt_lib_folder_in(l, f, rq + 4, n - 4u, &made);
        }
        e = i == MT_LIB_TOP ? MT_LIB_BAD : 0;
        rp[r++] = (mt_u8)i;
        rp[r++] = (mt_u8)made;
        break;
    case 31:                                    /* TREE f -> how deep, 64 parents */
        f = n >= 4u ? f : 0u;
        rp[r++] = MT_LIB_DEPTH;
        for (i = f; i < f + 64u; i++)
            rp[r++] = mt_lib_folder(l, i) ? l->parent[i] : MT_LIB_TOP;
        break;
    case 77:                                    /* MOVE k, u8 folder */
        e = n < 6u ? MT_LIB_BAD : mt_lib_move(l, k, rq[5]);
        break;
    case 78:                                    /* MOVE FOLDER f, u8 parent */
        e = n < 5u || !mt_lib_folder(l, f) ? MT_LIB_BAD : 0;
        if (!e) {
            mt_u8 name[32];
            letters(name, 0u, mt_lib_folder(l, f), 0u, 32u);
            e = f < 2u ? MT_LIB_BAD : mt_lib_folder_set(l, f, rq[4], name, 31u);
        }
        break;
    case 81:                                    /* the names' ends of LIST's four */
        k = n >= 5u ? k : 0u;
        r = p32(rp, r, l->samples);
        for (i = k; i < k + 4u; i++)
            r = letters(rp, p16(rp, r, i), mt_lib_sample(l, i, &s) ? s.name : 0, 24u, 12u);
        break;
    case 102:                                   /* PAGE u8 op, u16 from */
        if (n != 6u || rq[3] > 1u)
            e = 2;
        else
            r = page(l, rq[3], g16(rq + 4), rp, r, room);
        break;
    case 103:                                   /* RENAME u8 what (0 a sample, 1 a folder), u16 k, name */
        i = n >= 7u ? g16(rq + 4) : 0xFFFFu;
        if (n < 7u || rq[3] > 1u)
            e = MT_LIB_BAD;
        else if (!rq[3])
            e = mt_lib_rename(l, i, rq + 6, n - 6u);
        else
            e = i < 2u || !mt_lib_folder(l, i) ? MT_LIB_BAD : mt_lib_folder_set(l, i, l->parent[i], rq + 6, n - 6u);
        break;
    case 107:                                   /* FREE -> u32 sectors, u32 the longest run of them */
        if (l->state != MT_LIB_READY && l->state != MT_LIB_NONE)
            e = MT_LIB_DRIVE;
        i = mt_lib_free(l, &k);
        r = p32(rp, p32(rp, r, i), k);
        break;
    default:
        e = 2;
    }
    *st = (mt_u8)e;
    return r;
}
