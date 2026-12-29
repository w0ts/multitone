/* A host's commands for multi-samples and a sample's musical data (multi.h mt_ms_answer; spec/multi-samples.md 7). What the host
 * sends and gets is little-endian but for a zone: its 48 bytes as they lie on the +Drive. */
#include "multi.h"

#define SCAN 32u                                /* places looked at in one request */
#define NO_ROOM 5u

static mt_u32 g16(const mt_u8 *p) { return p[0] | (mt_u32)p[1] << 8; }
static mt_u32 g32(const mt_u8 *p) { return g16(p) | g16(p + 2) << 16; }
static mt_u32 b16(const mt_u8 *p) { return (mt_u32)p[0] << 8 | p[1]; }

static mt_u32 p16(mt_u8 *rp, mt_u32 r, mt_u32 v)
{
    rp[r] = (mt_u8)v;
    rp[r + 1u] = (mt_u8)(v >> 8);
    return r + 2u;
}

static mt_u32 p32(mt_u8 *rp, mt_u32 r, mt_u32 v) { return p16(rp, p16(rp, r, v), v >> 16); }

/* a multi-sample's head at B: its zones, folder and name */
static mt_u32 head(mt_u8 *rp, mt_u32 r, const mt_u8 *b)
{
    mt_u32 len = 0, at;
    r = p16(rp, p16(rp, r, b16(b + 12)), b16(b + 64));
    at = r++;
    for (; len < 35u && b[28u + len]; len++)
        rp[r++] = b[28u + len];
    rp[at] = (mt_u8)len;
    return r;
}

/* LIST u16 from (a place) -> u16 next (0xFFFF: no more), then as many as fit: u32 id, u32 generation, head */
static int list(struct mt_ms_rx *x, mt_u32 from, mt_u8 *rp, mt_u32 *at, mt_u32 room)
{
    struct mt_ms *m = &x->m;
    mt_u32 r = *at + 2u, p = from;
    for (; p < MT_MS_PLACES && r + 48u <= room; p++) {
        mt_u32 q = 0;
        while (q < MT_MS_PLACES && !(m->id[q] == m->id[p] && m->gen[q] > m->gen[p]))
            q++;
        if (!m->id[p] || q < MT_MS_PLACES)      /* none here, or an older version */
            continue;
        if (m->io->read(MT_MS_AT + 16u * p, 512u, x->sec) != 0)
            return MT_LIB_DRIVE;
        r = head(rp, p32(rp, p32(rp, r, m->id[p]), m->gen[p]), x->sec);
    }
    p16(rp, *at, p < MT_MS_PLACES ? p : 0xFFFFu);
    *at = r;
    return 0;
}

/* GET u32 id, u16 from (a zone) -> head, then as many zones as fit */
static int get(struct mt_ms_rx *x, mt_u32 id, mt_u32 from, mt_u8 *rp, mt_u32 *at, mt_u32 room)
{
    mt_u32 r = *at;
    int e = mt_ms_load(&x->m, id, x->buf);
    x->put = 0;
    if (e)
        return e;
    r = head(rp, r, x->buf);
    for (mt_u32 i = from; i < mt_ms_zones(x->buf) && r + MT_MS_ZONE <= room; i++)
        for (mt_u32 k = 0; k < MT_MS_ZONE; k++)
            rp[r++] = x->buf[MT_MS_HEAD + MT_MS_ZONE * i + k];
    *at = r;
    return 0;
}

/* ZONES u16 at (how many it has), 48 bytes each -> u16 how many it has now */
static int zones(struct mt_ms_rx *x, const mt_u8 *p, mt_u32 n, mt_u8 *rp, mt_u32 *at)
{
    int e = !x->put || n < 2u || (n - 2u) % MT_MS_ZONE || g16(p) != mt_ms_zones(x->buf) ? MT_LIB_BAD : 0;
    for (mt_u32 k = 2; !e && k < n; k += MT_MS_ZONE) {
        struct mt_ms_zone z;
        mt_ms_parse(p + k, &z);
        e = mt_ms_put(x->buf, &z);
    }
    *at = p16(rp, *at, x->put ? mt_ms_zones(x->buf) : 0u);
    return e;
}

static int multi(struct mt_ms_rx *x, const mt_u8 *p, mt_u32 n, mt_u8 *rp, mt_u32 *r, mt_u32 room)
{
    char name[36];
    mt_u32 k = 0;
    int e;
    switch (n ? p[0] : 0xFFu) {
    case 0:
        return n < 3u ? MT_LIB_BAD : list(x, g16(p + 1), rp, r, room);
    case 1:
        return n < 7u ? MT_LIB_BAD : get(x, g32(p + 1), g16(p + 5), rp, r, room);
    case 2:                                     /* BEGIN u32 id, u16 folder, name */
        if (n < 8u || !g32(p + 1))
            return MT_LIB_BAD;
        for (; k < 35u && 7u + k < n && p[7u + k]; k++)
            name[k] = (char)p[7u + k];
        name[k] = 0;
        mt_ms_new(x->buf, g32(p + 1), name, g16(p + 5));
        x->put = 1;
        return 0;
    case 3:
        return zones(x, p + 1, n - 1u, rp, r);
    case 4:                                     /* END -> stored whole, or not at all */
        e = x->put ? mt_ms_store(&x->m, x->buf, x->sec) : MT_LIB_BAD;
        x->put = 0;
        return e;
    case 5:                                     /* DROP u32 id: its samples stay */
        return n < 5u ? MT_LIB_BAD : mt_ms_drop(&x->m, g32(p + 1), x->sec);
    default:
        return MT_LIB_BAD;
    }
}

/* u8 op (0 GET, 1 PUT, 2 DROP), u32 hash, u32 size[, u16 beats, u8 root, u8 loops, u32 loop, u32 end] -> GET: those five */
static int data(struct mt_ms_rx *x, const struct mt_lib_io *io, const mt_u8 *p, mt_u32 n, mt_u8 *rp, mt_u32 *r)
{
    struct mt_sx v;
    int e;
    if (n < 9u || p[0] > 2u || (p[0] == 1u && n < 21u))
        return MT_LIB_BAD;
    if (p[0]) {
        v = (struct mt_sx){0};
        if (p[0] == 1u)
            v = (struct mt_sx){g16(p + 9), p[11], p[12] & 1u, g32(p + 13), g32(p + 17)};
        return mt_sx_put(io, g32(p + 1), g32(p + 5), p[0] == 1u ? &v : 0, x->sec);
    }
    e = mt_sx_get(io, g32(p + 1), g32(p + 5), &v, x->sec);
    if (e)
        return e;
    *r = p16(rp, *r, v.beats);
    rp[(*r)++] = (mt_u8)v.root;
    rp[(*r)++] = (mt_u8)v.loops;
    *r = p32(rp, p32(rp, *r, v.loop), v.end);
    return 0;
}

mt_u32 mt_ms_answer(struct mt_ms_rx *x, const struct mt_lib_io *io, int may_write, const mt_u8 *rq, mt_u32 n, mt_u8 *rp, mt_u32 r,
                    mt_u32 room, mt_u8 *st)
{
    mt_u32 cmd = n >= 4u ? rq[2] : 0u, op = n >= 4u ? rq[3] : 0u;
    int e, writes = cmd == 105u ? op == 4u || op == 5u : op != 0u;
    if (cmd != 105u && cmd != 106u) {
        *st = 2;
        return r;
    }
    if (room < r + 64u) {
        *st = MT_LIB_BAD;
        return r;
    }
    rp[r++] = (mt_u8)op;
    if (writes && !may_write)
        e = MT_LIB_BUSY;
    else if (cmd == 106u)
        e = data(x, io, rq + 3, n - 3u, rp, &r);
    else if (mt_ms_step(&x->m, io, x->sec, SCAN) == MT_LIB_READY)
        e = multi(x, rq + 3, n - 3u, rp, &r, room);
    else
        e = x->m.state == MT_LIB_FAILED ? MT_LIB_DRIVE : MT_LIB_BUSY;
    if (x->m.state == MT_LIB_FAILED) {          /* the next request starts again */
        x->m.state = MT_LIB_UNREAD;
        x->m.at = 0;
    }
    *st = e == MT_LIB_ROOM ? NO_ROOM : (mt_u8)e;
    return r;
}
