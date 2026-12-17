/* Wide machine types (spec/envelope.md 3.1 and 5; docs/wide-machine-types.md; the User's scheme, 2026-12-17).
 *
 * A sound's machine is one stored byte. Top bit 0: a narrow type, as always (0..127; 255 is stock's own value). Top
 * bit 1 (0x80..0xFE): a WIDE type, owner (14 bits) : machine (9 bits). The byte holds the owner's bits 13..7; WTYPE,
 * a u16 field of the kernel's section (1) of the sound's envelope, tied to the stock part, holds the owner's low 7
 * bits and the machine (owner & 0x7F) << 9 | machine. The owner is a registry number: a firmware (0..0x1FFF,
 * registry/firmwares.txt) or a lamp (0x2000..0x3F7F, registry/lamps.txt), so a lamp's machine has one id in every
 * firmware that loads the lamp. Owners 0x3F80.. are never given: their byte would be stock's 0xFF.
 *
 * The project's stamp names the wide types its sounds use (WUSES), with the firmware that wrote it: a firmware that
 * does not know WUSES rewrites LAST and USES at its save and keeps WUSES as it was, so WUSES counts only while LAST is
 * its writer.
 *
 * A file of its own: stage 1 does not compile it, so its bytes stay what they are. Plain C, no global state. */

#include "mtdata.h"

static mt_u32 be16(const mt_u8 *p)
{
    return (mt_u32)p[0] << 8 | p[1];
}

static mt_u32 be32(const mt_u8 *p)
{
    return (mt_u32)p[0] << 24 | (mt_u32)p[1] << 16 | (mt_u32)p[2] << 8 | p[3];
}

static void put16(mt_u8 *p, mt_u32 v)
{
    p[0] = (mt_u8)(v >> 8);
    p[1] = (mt_u8)v;
}

/* -- a sound's machine ---------------------------------------------------------------------------------------- */

int mt_wtype_read(mt_u32 byte, const mt_u8 *rec, mt_u32 len, mt_u32 version, mt_u32 *owner, mt_u32 *machine)
{
    mt_u32 at, n, hi;

    byte &= 0xFFu;
    if (byte < MT_WIDE_FLAG || byte == 0xFFu)
        return MT_NARROW;
    hi = (byte & 0x7Fu) << 7;
    *owner = hi;
    *machine = 0;
    if (!len || !mt_rec_valid(rec, len, version)
        || !mt_field_find(rec, len, version, MT_SEC_KERNEL, MT_K_WTYPE, &at, &n) || n != 2u)
        return MT_WIDE_LOST;
    *owner = hi | be16(rec + at) >> 9;
    *machine = be16(rec + at) & MT_MACHINE_MAX;
    return MT_WIDE;
}

int mt_wtype_write(mt_u8 *rec, mt_u32 len, mt_u32 *version, mt_u32 max, mt_u32 owner, mt_u32 machine,
                   mt_u8 *byte)
{
    mt_u8 v[2];
    int r;

    if (owner > MT_OWNER_MAX || machine > MT_MACHINE_MAX || (len && !mt_rec_valid(rec, len, *version)))
        return -1;
    put16(v, (owner & 0x7Fu) << 9 | machine);
    r = mt_field_put(rec, len, version, MT_SEC_KERNEL, MT_K_WTYPE, v, 2u, max);
    if (r >= 0)
        *byte = (mt_u8)(MT_WIDE_FLAG | owner >> 7);
    return r;
}

int mt_wtype_clear(mt_u8 *rec, mt_u32 len, mt_u32 *version, mt_u32 max)
{
    if (len && !mt_rec_valid(rec, len, *version))
        return -1;
    return mt_field_put(rec, len, version, MT_SEC_KERNEL, MT_K_WTYPE, (const mt_u8 *)0, 0u, max);
}

/* -- WUSES ------------------------------------------------------------------------------------------------------ */

void mt_wuses_clear(struct mt_wuses *w)
{
    w->n = 0;
    w->more = 0;
}

void mt_wuses_add(struct mt_wuses *w, mt_u32 owner, mt_u32 machine)
{
    mt_u32 t = (owner & 0xFFFFu) << 16 | (machine & 0xFFFFu), k, j;

    for (k = 0; k < w->n && w->t[k] < t; k++)
        ;
    if (k < w->n && w->t[k] == t)
        return;
    if (w->n >= MT_WUSES_MAX) {
        w->more = 1;                                            /* listed in part: a reader asks (5.1) */
        return;
    }
    for (j = w->n; j > k; j--)
        w->t[j] = w->t[j - 1u];
    w->t[k] = t;
    w->n++;
}

mt_u32 mt_wuses_bytes(const struct mt_wuses *w, const mt_u8 *me, mt_u8 *out)
{
    mt_u32 k;

    out[0] = me[0];                                             /* the writer: its number */
    out[1] = me[1];
    out[2] = me[4];                                             /* and its version */
    out[3] = me[5];
    out[4] = me[6];
    out[5] = me[7];
    put16(out + 6, w->n | (w->more ? 0x8000u : 0u));
    for (k = 0; k < w->n; k++) {
        put16(out + 8u + 4u * k, w->t[k] >> 16);
        put16(out + 10u + 4u * k, w->t[k] & 0xFFFFu);
    }
    return 8u + 4u * w->n;
}

int mt_wuses_put(mt_u8 *rec, mt_u32 len, mt_u32 *version, mt_u32 max, const mt_u8 *me, const struct mt_wuses *w)
{
    mt_u8 v[8u + 4u * MT_WUSES_MAX];
    mt_u32 n = 0, at, old, k;

    if (!mt_rec_valid(rec, len, *version))
        return -1;
    if (w->n || w->more)
        n = mt_wuses_bytes(w, me, v);                           /* no wide type: no field, the bytes of before */
    if (mt_field_find(rec, len, *version, MT_SEC_KERNEL, MT_K_WUSES, &at, &old) && old == n) {
        for (k = 0; k < n && rec[at + k] == v[k]; k++)
            ;
        if (k == n)
            return (int)len;                                    /* unchanged: the record and its link stay */
    }
    return mt_field_put(rec, len, version, MT_SEC_KERNEL, MT_K_WUSES, v, n, max);
}

/* -- compatible ----------------------------------------------------------------------------------------------- */

int mt_wide_compatible(const struct mt_self *s, const mt_u8 *ksec, mt_u32 klen, mt_u8 *last_out,
                       int (*runs)(mt_u32 owner, mt_u32 machine))
{
    mt_u32 at, n, k, count;
    int r = mt_compatible(s, ksec, klen, last_out);

    if (r != MT_OK || !klen || !mt_tlv_valid(ksec, klen) || !mt_tlv_find(ksec, klen, MT_K_WUSES, &at, &n))
        return r;
    if (n < 8u || at + n > klen)
        return r;                                               /* not a WUSES: read as none */
    count = be16(ksec + at + 6u);
    if (8u + 4u * (count & 0x7FFFu) != n)
        return r;
    /* LAST_OUT is the stamp's LAST (or the unstamped identity): WUSES counts only while it is WUSES' writer */
    if (be16(ksec + at) != be16(last_out) || be32(ksec + at + 2u) != be32(last_out + 4))
        return r;
    if (count & 0x8000u)
        return MT_TYPES;
    for (k = 0; k < count; k++)
        if (!runs(be16(ksec + at + 8u + 4u * k), be16(ksec + at + 10u + 4u * k)))
            return MT_TYPES;
    return MT_OK;
}
