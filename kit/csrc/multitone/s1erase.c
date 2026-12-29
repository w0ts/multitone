/* Multitone stage 1: a scheduled erase, run at the decision point (docs/design/multitone/erase-split2.md 3.1, 4).
 * Included by s1rx.c after guestrx.c (its sector buffer `sec`, er_rec, slot_valid, crc, MT_READ / MT_WRITE: the
 * receiver is held while mt1_late runs, so nothing else uses them then).
 *
 * mt1_erase (from mt1_late, after STOP's test) reads the request MTER (0x4D80F0).
 * None: returns at once. Else, in 2.6.2's order: the argument rules (REFUSED), DATA's number in the table
 * (UNKNOWN_NUMBER), an identified slot holding it (HELD), SLOT n's header valid again (CHANGED), the plan's id
 * (CHANGED); then the plan's spans are erased with stock's TRIM in calls of 2,048 sectors, lowest sector first (each
 * format's header is its first sector: a power cut leaves each format valid or empty), a checkpoint MTEC (A 0x4D80F1,
 * B 0x4D80F2, alternating) every 256 calls, then the read-back (64 sectors spread over each span, each all 0x00 or
 * all 0xFF), the result MTEZ (0x4D80F3), the request cleared. A power-on after a cut resumes from the newer valid
 * checkpoint of this request. A driver failure: FAILED, the request stays, the checkpoint's tries + 1; at the third:
 * GAVE_UP, the request cleared. EVERYTHING erases the request sectors last (its result is lost with them).
 *
 * Part 0 also holds the slot-header recorder MTHL (0x4D80E0, hlrec.h; 2026-11-30): like MTER, a kernel record that
 * is not a line of the registry's formats.txt (so not in er_fmt_span below), inside the kernel's line: only
 * EVERYTHING (0x4D8000 .. END) erases it; SLOT n names one slot's part, SAMPLES and DATA never the kernel's line.
 *
 * (1.3.0) What SAMPLES does past its plan's id (er_samples: the id, which the host computes, stays what it was): the
 * sample library of a firmware that has not joined (Digiwerk's, mtlib/foreign.c) is cut out of the plan and of phase 0,
 * never erased; the screen says so and the result's bit 31 of "formats kept". And the multi-samples' and the beats' tables
 * (MTMS, MTSX, spec/multi-samples.md), which name the samples, are erased after them: the last job, so that the jobs before
 * it are those stage 1 1.1..1.2.1 has, and either can go on with an erase the other began. A checkpoint made for another
 * total (theirs; a library found or no longer found since) starts the jobs again: a TRIM made twice is harmless.
 *
 * (1.3.0) STOP held at power-on calls off a request that has not begun (mt1_erase_stop, s1stop.c in the debug chunk); so a
 * checkpoint is written before the first TRIM. One that has begun waits, and goes on at the next power-on without STOP.
 *
 * The guard: every TRIM and read lies inside a span of the plan, at or above 0x4D8000 and at or below the device's
 * last sector; SAMPLES and DATA never touch the kernel's line (0x4D8000 .. 0x5EE7FF) but for those two tables; DN2V
 * (0x5FFC00) never.
 *
 * DATA's cells pass (er_cells): after the spans, every cell read, those holding the target's sections alone erased. */

#include "../mtlib/foreign.h"

#define ER_CKB        (MT1_DRV_BASE + 0xF2u)
#define ER_FLOOR      MT1_DRV_BASE                   /* nothing below 0x4D8000 is ever named */
#define ER_KERNEL_END 0x5EE7FFu                      /* the kernel's line: 0x4D8000 .. 0x5EE7FF */
#define ER_DN2V       0x5FFC00u
#define ER_TABLES     0x4DA141u                      /* MTMS, MTSX: .. ER_TABLES_END */
#define ER_TABLES_END 0x4DBD41u
#define ER_KEPT_THEIRS 0x80000000u                   /* the result's "formats kept": a library left (no format's bit) */
#define ER_CHUNK      2048u
#define ER_CK_EVERY   256u
#define ER_TRIES      5u
#define ER_GIVE_UP    3u
#define ER_SPANS      24u
#define ER_CEIL1      0xFFFFFFFFu                    /* a table end: CEIL - 1 */
#define ER_TRIM       ((int (*)(u32, u32))0x4012C792u)                /* (sector, count) -> 0 ok: CMD35/36/38(1) */
#define ER_PRSSTAT    (*(volatile const u32 *)0xFC0CC024u)            /* eSDHC present state: DAT0, inhibits */
#define ER_IDLE(p)    (((p) & (1u << 24)) && !((p) & 3u))
#define ER_DTCN0      (*(volatile const u32 *)0xFC07000Cu)            /* 132 MHz */
#define ER_MS         132000u
#define ER_STOCK_IMG  0x16E8F3F1u                    /* stock 1.12's image CRC: a v2 slot of it is STOK */
#define ER_MTID       0x4D544944u
#define ER_CELLS      0x5D8000u                      /* DN2W: one cell a sector (csrc/wishes/store.c) */
#define ER_NCELLS     92160u
#define ER_CELL_RUN   128u                           /* cells read at once (64 KiB into the staging window) */
#define ER_CELL_BUF   ((const u8 *)MT_WIN)           /* free at the decision point, before any chain */

enum { OUT_DONE = 1, OUT_CHANGED = 2, OUT_HELD = 3, OUT_UNKNOWN = 4, OUT_FAILED = 5, OUT_GAVE_UP = 6, OUT_REFUSED = 7 };
enum { DRV_GUARD = 1, DRV_TRIM = 2, DRV_READ = 3, DRV_NOT_ERASED = 4, DRV_DRIVE = 5, DRV_BUSY = 6 };

/* the registry (multitone registry/formats.txt and firmwares.txt of 2026-12-12, main ec41c57, as the web manager's
 * REGISTRY_LINES): the formats in their file's order (the result's "formats kept" bits), each format's spans. A sector
 * value: hex; ER_CEIL1 = CEIL - 1; ER_END(x) = END - x (the device's last sector less x, a top range) */
#define ER_END(x) (0xF0000000u | (x))
#define ER_NFMT 29u
#define F_MTRO 0
#define F_DN2V 9
#define F_DN2X 17
#define F_DN2F 19
#define F_DN2L 20
static const u8 er_fmt_owner[ER_NFMT] = {1, 1, 1, 1, 3, 3, 3, 3, 3, 3, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
                                         1, 3, 4, 6, 5, 3, 1, 1};   /* MTSP, DN2H, RSET, DRSS, OVSS, DN2Y, MTMS, MTSX (lines 22..29) */
static const u8 er_fmt_of[] = {0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 16, 17, 18,
                                19, 20, 21, 22, 23, 24, 25, 26, 27, 28};   /* each span's format */
static const u32 er_fmt_span[][2] = {                /* first, last */
    {0x4D8000u, 0x4D8000u}, {0x4D8001u, 0x4D8082u}, {0x4DC000u, 0x5D7FFFu}, {0x5D8000u, 0x5EE7FFu},
    {0x5EE800u, 0x5EF000u}, {0x5FF000u, 0x5FF101u}, {0x5FF102u, 0x5FF102u}, {0x5FF200u, 0x5FFA00u},
    {0x5FFB00u, 0x5FFB00u}, {0x5FFC00u, 0x5FFC00u}, {0x5FFD00u, 0x5FFD00u}, {0x600000u, 0x6C8000u},
    {0x6D0000u, 0x6D0001u}, {0x6D0100u, 0x6E02FFu}, {0x6E0400u, 0x6E04FFu}, {0x6E0500u, 0x6E05FFu},
    {0x6E0600u, 0x6EEDFFu}, {0x6F0800u, 0x6FEFFFu}, {0x6F0000u, 0x6F0700u}, {0x6FF000u, 0x6FF000u},
    {0x6FF800u, 0x6FF80Eu}, {0x700000u, ER_CEIL1}, {0x4D8100u, 0x4DA13Fu}, {0x5EF100u, 0x5EF1FFu},
    {ER_END(0x7FFu), ER_END(0x7FFu)}, {ER_END(0xFFFu), ER_END(0xFFFu)}, {ER_END(0x17FFu), ER_END(0x17FFu)},
    {0x5F0000u, 0x5FC000u}, {0x4DA141u, 0x4DB940u}, {0x4DB942u, 0x4DBD41u},
};
#define ER_NFSPAN (sizeof er_fmt_span / sizeof er_fmt_span[0])
/* the firmwares, by their numbers: the formats its line implements (a bit per format), its own spans ({0, 0}: none) */
struct er_fw { u32 impl; u32 span[2][2]; };
static const struct er_fw er_fws[] = {
    {0x20000Fu, {{0, 0x4D7FFFu}, {0, 0}}},                              /* STOK: MTRO, MTWS, MTSL, DN2W, MTSP */
    {0, {{0x4D8000u, 0x5D7FFFu}, {0x5D8000u, 0x5EE7FFu}}},             /* MBK1 */
    {0, {{0x600000u, 0x6FFFFFu}, {0x700000u, ER_CEIL1}}},              /* DPAT */
    {0x183FF80Fu, {{0x5EE800u, 0x5FFFFFu}, {0, 0}}},                   /* WISH: + DN2Q..DN2L (11..20), MTSP, MTMS, MTSX */
    {0x1E780Fu, {{ER_END(0x7FFu), ER_END(0)}, {0, 0}}},                /* RIFT: + DN2Q..DN2T, DN2X..DN2L */
    {0xFu, {{ER_END(0x17FFu), ER_END(0x1000u)}, {0, 0}}},              /* OVTN */
    {0xFu, {{ER_END(0xFFFu), ER_END(0x800u)}, {0, 0}}},                /* DRST */
};
#define ER_NFW (sizeof er_fws / sizeof er_fws[0])

struct er_spans { u32 n, a[ER_SPANS], b[ER_SPANS]; };
extern char mt1_txt_self[], mt1_txt_self_ver[];      /* (stage1.c) */

/* the plan (2.6.2) and the run's state; one, in .data (mt1_er is read by the emulator steps) */
struct er_run {
    u32 op, target, id, word, serial;                /* the request */
    u32 ceil, end;                                   /* the device: CEIL, its last sector */
    u32 outcome, reason, fail_at, fail_val, done, total, checks, nchecks, kept_fmt, slots_hi, slots_lo, tries;
    u32 job, next, seq, calls, my_id;
    u32 cells_erased, cells_kept, cells_phase;       /* DATA's cells pass (4.2 rule 6) */
    u32 above_phase, above_sectors, above_extents;   /* SAMPLES' phase 0: the extents above the ceiling (4.4) */
    int num[MT_SLOTS];                               /* each slot's registry number, -1 not identified */
    struct er_spans plan;
    mt_u32 foreign, theirs[2];                       /* SAMPLES: a library that has not joined, its sectors [0], [1) */
};
struct er_run mt1_er __attribute__((section(".data"))) = {0};

static void sp_add(struct er_spans *s, u32 a, u32 b)
{
    if (a <= b && s->n < ER_SPANS) {
        s->a[s->n] = a;
        s->b[s->n] = b;
        s->n++;
    }
}

/* sorted by first sector, overlapping and touching spans merged (2.6.2) */
static void sp_norm(struct er_spans *s)
{
    for (u32 i = 1; i < s->n; i++)
        for (u32 j = i; j > 0 && (s->a[j] < s->a[j - 1] || (s->a[j] == s->a[j - 1] && s->b[j] < s->b[j - 1])); j--) {
            u32 ta = s->a[j], tb = s->b[j];
            s->a[j] = s->a[j - 1];
            s->b[j] = s->b[j - 1];
            s->a[j - 1] = ta;
            s->b[j - 1] = tb;
        }
    u32 k = 0;
    for (u32 i = 0; i < s->n; i++) {
        if (k && s->a[i] <= s->b[k - 1] + 1u) {
            if (s->b[i] > s->b[k - 1])
                s->b[k - 1] = s->b[i];
        } else {
            s->a[k] = s->a[i];
            s->b[k] = s->b[i];
            k++;
        }
    }
    s->n = k;
}

/* S less every span of C (both normalised first) */
static void sp_cut(struct er_spans *s, struct er_spans *c)
{
    sp_norm(s);
    sp_norm(c);
    for (u32 j = 0; j < c->n; j++) {
        struct er_spans o;
        o.n = 0;
        for (u32 i = 0; i < s->n; i++) {
            u32 a = s->a[i], b = s->b[i], ca = c->a[j], cb = c->b[j];
            if (cb < a || ca > b) {
                sp_add(&o, a, b);
                continue;
            }
            if (a < ca)
                sp_add(&o, a, ca - 1u);
            if (b > cb)
                sp_add(&o, cb + 1u, b);
        }
        s->n = o.n;                                  /* (a loop: no memcpy in this chunk) */
        for (u32 i = 0; i < o.n; i++) {
            s->a[i] = o.a[i];
            s->b[i] = o.b[i];
        }
    }
}

static u32 er_at(u32 v)
{
    return v == ER_CEIL1 ? mt1_er.ceil - 1u : v >= ER_END(0) ? mt1_er.end - (v & 0x0FFFFFFFu) : v;
}

static void sp_fmt(struct er_spans *s, u32 f)
{
    for (u32 k = 0; k < ER_NFSPAN; k++)
        if (er_fmt_of[k] == f)
            sp_add(s, er_at(er_fmt_span[k][0]), er_at(er_fmt_span[k][1]));
}

static const struct er_fw *er_fw_of(int n)
{
    return (u32)n < ER_NFW ? &er_fws[n] : 0;
}

/* each slot's identity (4.3 rule 1): a valid header, then its MTID record; else stock 1.12 by its image CRC; else -1 */
static void er_identities(void)
{
    for (u32 s = 1; s < MT_SLOTS; s++) {
        mt1_er.num[s] = -1;
        if (!slot_valid(s))                          /* (sec: the header sector) */
            continue;
        const u8 *r = sec + 128;
        if (s7_get32(r) == ER_MTID && r[4] == 0 && r[5] == 1u && r[6] == 0 && r[7] == 64u
            && s7_get32(r + 60) == crc(r, 60u))
            mt1_er.num[s] = (int)((u32)r[8] << 8 | r[9]);
        else if (s7_get32(sec + 4) == MT1_VERSION2 && ((const struct mt1_slot2 *)sec)->img_crc == ER_STOCK_IMG)
            mt1_er.num[s] = 0;
    }
}

/* -> 0: the plan in mt1_er.plan (its id in my_id); else the outcome (UNKNOWN_NUMBER, HELD) */
static u32 er_make_plan(void)
{
    struct er_run *e = &mt1_er;
    struct er_spans *p = &e->plan, cut;
    u32 cells = 0;
    p->n = cut.n = 0;
    if (e->op == 1u) {                                                  /* SAMPLES */
        sp_fmt(p, F_DN2X);
        sp_fmt(p, F_DN2F);
        sp_fmt(p, F_DN2L);
    } else if (e->op == 3u) {                                           /* SLOT */
        sp_add(p, MT1_SLOT_SECTOR(e->target), MT1_SLOT_SECTOR(e->target) + MT1_DRV_PART - 1u);
    } else if (e->op == 4u) {                                           /* EVERYTHING */
        sp_add(p, ER_FLOOR, e->end);
    } else {                                                            /* DATA(n): only THAT firmware's (4.2) */
        const struct er_fw *me = er_fw_of((int)e->target);
        if (!me)
            return OUT_UNKNOWN;
        for (u32 s = 1; s < MT_SLOTS; s++)
            if (e->num[s] == (int)e->target) {
                if (s > 32u)
                    e->slots_hi |= 1u << (s - 33u);
                else
                    e->slots_lo |= 1u << (s - 1u);
            }
        if (e->slots_hi | e->slots_lo)
            return OUT_HELD;
        for (u32 k = 0; k < 2u && me->span[k][1]; k++)
            sp_add(p, er_at(me->span[k][0]), er_at(me->span[k][1]));
        for (u32 f = 0; f < ER_NFMT; f++) {
            u32 own = er_fmt_owner[f];
            if (!(own == e->target || (me->impl >> f & 1u)) || own == 1u || f == F_DN2X || f == F_DN2F
                || f == F_DN2L || f == F_DN2V)
                continue;
            u32 by = 0;
            for (u32 s = 1; s < MT_SLOTS; s++) {
                int n = e->num[s];
                const struct er_fw *o = n >= 0 && n != (int)e->target ? er_fw_of(n) : 0;
                if (n >= 0 && n != (int)e->target && ((u32)n == own || (o && (o->impl >> f & 1u)))) {
                    by = 1;
                    if (s > 32u)
                        e->slots_hi |= 1u << (s - 33u);
                    else
                        e->slots_lo |= 1u << (s - 1u);
                }
            }
            if (by) {
                e->kept_fmt |= 1u << f;
                sp_fmt(&cut, f);
            } else if (own != e->target) {
                sp_fmt(p, f);
            }
        }
        sp_add(&cut, er_fws[1].span[0][0], er_fws[1].span[0][1]);     /* the kernel's line */
        sp_add(&cut, er_fws[1].span[1][0], er_fws[1].span[1][1]);
        sp_fmt(&cut, F_DN2X);                                           /* the samples */
        sp_fmt(&cut, F_DN2F);
        sp_fmt(&cut, F_DN2L);
        sp_cut(p, &cut);
        cells = 1;
    }
    cut.n = 0;
    sp_fmt(&cut, F_DN2V);
    sp_add(&cut, 0, ER_FLOOR - 1u);
    sp_cut(p, &cut);
    /* the plan's id: CRC-32 of op, target, each span's first and last, cells (big-endian) */
    u8 w[4];
    u32 c = 0xFFFFFFFFu;
    s7_put32(w, e->op);
    c = s7_crc_more(c, w, 4);
    s7_put32(w, e->target);
    c = s7_crc_more(c, w, 4);
    e->total = 0;
    for (u32 i = 0; i < p->n; i++) {
        s7_put32(w, p->a[i]);
        c = s7_crc_more(c, w, 4);
        s7_put32(w, p->b[i]);
        c = s7_crc_more(c, w, 4);
        e->total += p->b[i] - p->a[i] + 1u;
    }
    s7_put32(w, cells);
    c = s7_crc_more(c, w, 4);
    e->my_id = ~c;
    return 0;
}

/* SAMPLES past its plan's id: another library out of it, the tables that name samples after it */
static void er_samples(void)
{
    struct er_run *e = &mt1_er;
    struct er_spans cut;
    cut.n = 0;
    const struct s1dbg_head *h = s1dbg();
    e->theirs[0] = MT_FOREIGN_LO;                    /* (no chunk to look with, never in a build: taken as there) */
    e->theirs[1] = e->end + 1u;
    e->foreign = h ? h->theirs(e->end + 1u, sec, e->theirs) : MT_FOREIGN_UNREAD;
    if (e->foreign) {
        e->kept_fmt = ER_KEPT_THEIRS;
        sp_add(&cut, e->theirs[0], e->theirs[1] - 1u);
    }
    sp_cut(&e->plan, &cut);
    sp_add(&e->plan, ER_TABLES, ER_TABLES_END);      /* (not normalised again: the last job) */
    e->total = 0;
    for (u32 i = 0; i < e->plan.n; i++)
        e->total += e->plan.b[i] - e->plan.a[i] + 1u;
}

/* the registry's ranges on this device (every firmware line's and every format's, DN2L's aside: 4.4), K-th of
 * ER_NREG -> 1 and [*A, *B], or 0 (DN2L, a line's unused second span); the last: another library (er_samples) */
#define ER_NREG (ER_NFSPAN + 2u * ER_NFW + 1u)
static int er_reg(u32 k, u32 *a, u32 *b)
{
    if (k < ER_NFSPAN) {
        *a = er_at(er_fmt_span[k][0]);
        *b = er_at(er_fmt_span[k][1]);
        return er_fmt_of[k] != F_DN2L;
    }
    if (k == ER_NREG - 1u) {
        *a = mt1_er.theirs[0];
        *b = mt1_er.theirs[1] - 1u;
        return mt1_er.foreign != 0;
    }
    const struct er_fw *f = &er_fws[(k - ER_NFSPAN) >> 1];
    u32 j = (k - ER_NFSPAN) & 1u;
    *a = er_at(f->span[j][0]);
    *b = er_at(f->span[j][1]);
    return f->span[j][1] != 0;
}

/* SAMPLES' phase 0 (4.4): from sector S, -> the last sector of the registered range holding S (*IN = 1), else the
 * last sector before the next registered range above S, or END (*IN = 0) */
static u32 er_reg_run(u32 s, int *in)
{
    u32 a, b, z = mt1_er.end;
    *in = 0;
    for (u32 k = 0; k < ER_NREG; k++) {
        if (!er_reg(k, &a, &b) || a > b)
            continue;
        if (a <= s && s <= b) {
            *in = 1;
            return b;
        }
        if (a > s && a - 1u < z)
            z = a - 1u;
    }
    return z;
}

/* the guard (4.1): [A, A + N) inside one span of the plan, above the floor, inside the device; SAMPLES and DATA
 * never the kernel's line; DN2V never; SAMPLES' phase 0 above the ceiling and outside every registered range */
static int er_guard(u32 a, u32 n)
{
    const struct er_run *e = &mt1_er;
    u32 z = a + n - 1u;
    if (!n || z < a || a < ER_FLOOR || z > e->end || (a <= ER_DN2V && z >= ER_DN2V))
        return 0;
    if (e->cells_phase)                              /* DATA's cells: inside DN2W only */
        return a >= ER_CELLS && z < ER_CELLS + ER_NCELLS;
    if (e->above_phase) {                            /* SAMPLES' phase 0: the index's extents, CEIL .. END only, */
        int in;                                      /* outside every registered range */
        return e->op == 1u && a >= e->ceil && er_reg_run(a, &in) >= z && !in;
    }
    if ((e->op == 1u || e->op == 2u) && a <= ER_KERNEL_END && !(e->op == 1u && a >= ER_TABLES && z <= ER_TABLES_END))
        return 0;
    for (u32 i = 0; i < e->plan.n; i++)
        if (a >= e->plan.a[i] && z <= e->plan.b[i])
            return 1;
    return 0;
}

static int er_wait_idle(void)
{
    u32 t0 = ER_DTCN0;
    while (!ER_IDLE(ER_PRSSTAT))
        if (ER_DTCN0 - t0 > 10000u * ER_MS)
            return 0;
    return 1;
}

static void er_pause(void)
{
    u32 t0 = ER_DTCN0;
    while (ER_DTCN0 - t0 < 200u * ER_MS)
        ;
}

/* one TRIM through the guard, the card idle first, tried again after 200 ms (5 in all) -> 0 ok, else DRV_* */
static u32 er_trim(u32 a, u32 n)
{
    if (!er_guard(a, n)) {
        mt1_er.fail_at = a;
        return DRV_GUARD;
    }
    for (u32 t = 0; t < ER_TRIES; t++) {
        if (t)
            er_pause();
        if (!er_wait_idle()) {
            mt1_er.fail_at = a;
            return DRV_BUSY;
        }
        int rv = ER_TRIM(a, n);
        if (rv == 0) {
            mt1_er.calls++;
            return 0;
        }
        mt1_er.fail_val = (u32)rv;
    }
    mt1_er.fail_at = a;
    return DRV_TRIM;
}

static u32 er_read(u32 s)
{
    for (u32 t = 0; t < ER_TRIES; t++) {
        if (t)
            er_pause();
        if (!er_guard(s, 1u)) {
            mt1_er.fail_at = s;
            return DRV_GUARD;
        }
        if (er_wait_idle() && !MT_READ(s, 512u, sec))
            return 0;
    }
    mt1_er.fail_at = s;
    return DRV_READ;
}

static void er_rec_head(u32 magic, u32 size)
{
    zero_sec();
    s7_put32(sec, magic);
    sec[5] = 1u;
    sec[7] = (u8)size;
}

static void er_checkpoint(u32 phase)
{
    struct er_run *e = &mt1_er;
    e->seq++;
    er_rec_head(ER_MTEC, 40u);
    s7_put32(sec + 8, e->serial);
    s7_put32(sec + 12, e->id);
    s7_put32(sec + 16, e->seq);
    sec[20] = (u8)phase;
    sec[21] = (u8)e->tries;
    sec[22] = (u8)(e->job >> 8);
    sec[23] = (u8)e->job;
    s7_put32(sec + 24, e->next);
    s7_put32(sec + 28, e->done);
    s7_put32(sec + 32, e->total);
    s7_put32(sec + 36, crc(sec, 36u));
    (void)MT_WRITE((e->seq & 1u) ? ER_CKA : ER_CKB, 512u, sec);
}

static void er_result(void)
{
    const struct er_run *e = &mt1_er;
    er_rec_head(ER_MTEZ, 68u);
    sec[8] = (u8)e->outcome;
    sec[9] = (u8)e->reason;
    sec[10] = (u8)e->op;
    sec[11] = (u8)e->tries;
    s7_put32(sec + 12, e->target);
    s7_put32(sec + 16, e->my_id);
    s7_put32(sec + 20, e->serial);
    s7_put32(sec + 24, e->done);
    s7_put32(sec + 28, e->total);
    sec[32] = (u8)(e->checks >> 8);
    sec[33] = (u8)e->checks;
    sec[34] = (u8)(e->nchecks >> 8);
    sec[35] = (u8)e->nchecks;
    s7_put32(sec + 36, e->fail_at);
    s7_put32(sec + 40, e->fail_val);
    s7_put32(sec + 44, e->cells_erased);
    s7_put32(sec + 48, e->cells_kept);
    s7_put32(sec + 52, e->kept_fmt);
    s7_put32(sec + 56, e->slots_hi);
    s7_put32(sec + 60, e->slots_lo);
    s7_put32(sec + 64, crc(sec, 64u));
    (void)MT_WRITE(ER_RES, 512u, sec);
}

static void er_clear(void)
{
    zero_sec();
    (void)MT_WRITE(ER_REQ, 512u, sec);
}

/* the screen: MULTITONE / its version and date / what is erased / the bar, drawn whole once (er_show); then the bar
 * alone as it grows (er_bar: msg.c's mt1_bar, only while stock's UART ring has room, never a wait) */
static char er_txt[4][MT1_MSG_COLS + 1u] __attribute__((section(".data"))) = {
    "ERASING SAMPLES", "ERASING DATA", "REMOVING SLOT", "ERASING EVERYTHING"};
static char er_txt_theirs[] __attribute__((section(".data"))) = "DIGIWERK LIBRARY KEPT";
static u32 er_pct(void)
{
    const struct er_run *e = &mt1_er;
    u32 pct = e->total >= 100u ? e->done / (e->total / 100u) : e->total ? e->done * 100u / e->total : 0u;
    return pct > 100u ? 100u : pct;
}

static void er_show(void)
{
    const struct er_run *e = &mt1_er;
    const char *lines[4];
    lines[0] = mt1_txt_self;
    lines[1] = mt1_txt_self_ver;
    lines[2] = er_txt[e->op - 1u];
    lines[3] = er_txt_theirs;
    mt1_show_bar(lines, e->foreign ? 4u : 3u, er_pct());
}

static void er_bar(void)
{
    mt1_bar(er_pct());
}

/* the read-back: 64 sectors spread over each span (its first and last included), each all 0x00 or all 0xFF */
static u32 er_verify(void)
{
    struct er_run *e = &mt1_er;
    e->nchecks = 64u * e->plan.n;
    for (u32 i = 0; i < e->plan.n; i++) {
        u32 a = e->plan.a[i], len = e->plan.b[i] - a;
        for (u32 k = 0; k < 64u; k++) {
            u32 s = a + len / 63u * k + len % 63u * k / 63u;          /* (no 64-bit division in the chunk) */
            u32 rv = er_read(s);
            if (rv)
                return rv;
            u8 v = sec[0];
            for (u32 j = 0; j < 512u; j++)
                if (sec[j] != v || (v != 0 && v != 0xFFu)) {
                    e->fail_at = s;
                    e->fail_val = s7_get32(sec);
                    return DRV_NOT_ERASED;
                }
            e->checks++;
        }
    }
    return 0;
}

/* the erase from the checkpoint (job, next) on -> 0 or DRV_* */
static u32 er_bulk(void)
{
    struct er_run *e = &mt1_er;
    for (; e->job < e->plan.n; e->job++) {
        u32 b = e->plan.b[e->job];
        if (e->next < e->plan.a[e->job] || e->next > b)
            e->next = e->plan.a[e->job];
        while (e->next <= b) {
            u32 n = b - e->next + 1u < ER_CHUNK ? b - e->next + 1u : ER_CHUNK;
            u32 rv = er_trim(e->next, n);
            if (rv)
                return rv;
            e->next += n;
            e->done += n;
            if (e->calls % ER_CK_EVERY == 0u) {
                er_checkpoint(2u);
                er_bar();
            }
            if (e->next == 0u)                       /* (the device's last sector reached) */
                break;
        }
        e->next = 0;
    }
    return 0;
}

/* a cell (envelope.md 4) holds number N's sections alone: 'DN2W', version 1; spelled 0 or 1 (Wishes' fields alone)
 * it is number 3's; spelled 2 (an envelope) its sections each name a number (u16 & 0x3FFF, u16 length, the bytes).
 * Not a cell (empty, erased): 0, nothing to erase. -> 1 erase it, 0 nothing, -1 keep (another number's section) */
static int er_cell_mine(const u8 *c, u32 n)
{
    u32 len = (u32)c[6] << 8 | c[7], k = 0;
    if (c[0] != 'D' || c[1] != 'N' || c[2] != '2' || c[3] != 'W' || c[4] != 1u)
        return 0;
    if (c[19] != 2u)
        return n == 3u ? 1 : -1;
    if (len > 488u)
        return -1;
    while (k + 4u <= len) {
        if (((u32)c[20u + k] << 8 | c[21u + k]) % 0x4000u != n)
            return -1;
        k += 4u + ((u32)c[22u + k] << 8 | c[23u + k]);
    }
    return 1;
}

/* DATA's cells pass (4.2 rule 6): every cell read (64 KiB at a time), a run of cells holding the target alone erased
 * with one TRIM, a cell with any other section (the kernel's stamp included) kept and never rewritten -> 0 or DRV_* */
static u32 er_cells(void)
{
    struct er_run *e = &mt1_er;
    e->cells_phase = 1;
    for (u32 at = 0; at < ER_NCELLS; at += ER_CELL_RUN) {
        u32 run = 0, rv = 0;
        if (!er_wait_idle() || MT_READ(ER_CELLS + at, ER_CELL_RUN * 512u, (void *)ER_CELL_BUF)) {
            e->fail_at = ER_CELLS + at;
            rv = DRV_READ;
        }
        for (u32 k = 0; !rv && k <= ER_CELL_RUN; k++) {
            int m = k < ER_CELL_RUN ? er_cell_mine(ER_CELL_BUF + 512u * k, e->target) : 0;
            e->cells_kept += m < 0;
            if (m > 0) {
                run++;
                continue;
            }
            if (run && (rv = er_trim(ER_CELLS + at + k - run, run)) == 0)
                e->cells_erased += run;
            run = 0;
        }
        if (rv) {
            e->cells_phase = 0;
            return rv;
        }
    }
    e->cells_phase = 0;
    return 0;
}

/* SAMPLES' phase 0 (4.4): each extent the library's index names (lib.c: 2,048 entries at 0x700001, 14,336 more in
 * the extension at 0x6F0001; an entry, little-endian: +0 its first sector, +20 its sectors, +60 its check, adler-32 of
 * bytes 0..59 from 1, XOR 'LIBE'), clipped to CEIL .. END, less every registered range (every line's and format's
 * but DN2L's: RIFT's, Overtone's and DigiRust's top ranges, their settings RSET, OVSS, DRSS, since 2026-12-12),
 * erased; run first, while the index is whole (a power cut here: the next power-on reads it again). The sectors are
 * not in the plan's id (the rule is) -> 0 or DRV_* */
static u32 le32(const u8 *p)
{
    return p[0] | (u32)p[1] << 8 | (u32)p[2] << 16 | (u32)p[3] << 24;
}

static u32 er_adler(const u8 *p, u32 n)
{
    u32 a = 1u, b = 0;
    for (u32 k = 0; k < n; k++) {
        a = (a + p[k]) % 65521u;
        b = (b + a) % 65521u;
    }
    return b << 16 | a;
}

static u32 er_above_run(u32 first, u32 sectors)
{
    struct er_run *e = &mt1_er;
    for (u32 at = 0; at < sectors; at += ER_CELL_RUN) {
        u32 n = sectors - at < ER_CELL_RUN ? sectors - at : ER_CELL_RUN, rv = 0;
        e->above_phase = 0;                          /* (the index is read inside the plan: DN2X and DN2L's) */
        if (!er_wait_idle() || !er_guard(first + at, n) || MT_READ(first + at, n * 512u, (void *)ER_CELL_BUF)) {
            e->fail_at = first + at;
            return DRV_READ;
        }
        e->above_phase = 1;
        for (u32 k = 0; k < n * 8u; k++) {
            const u8 *x = ER_CELL_BUF + 64u * k;
            u32 s = le32(x), len = le32(x + 20);
            if (s < 0x700105u || s > e->end || !len || le32(x + 60) != (er_adler(x, 60u) ^ 0x4C494245u)
                || x[13] >= 128u)
                continue;
            u32 z = len - 1u > e->end - s ? e->end : s + len - 1u;
            if (z < e->ceil)
                continue;
            u32 a = s > e->ceil ? s : e->ceil;
            e->above_extents++;
            while (a <= z) {                         /* each piece outside the registered ranges */
                int in;
                u32 y = er_reg_run(a, &in);
                y = y < z ? y : z;
                for (u32 c; !in && a <= y; a += c) {
                    c = y - a + 1u < ER_CHUNK ? y - a + 1u : ER_CHUNK;
                    if ((rv = er_trim(a, c)) != 0) {
                        e->above_phase = 0;
                        return rv;
                    }
                    e->above_sectors += c;
                }
                if (y >= z)
                    break;
                a = y + 1u;
            }
        }
        e->above_phase = 0;
    }
    return 0;
}

static u32 er_above(void)
{
    u32 rv = er_above_run(0x700001u, 256u);
    return rv ? rv : er_above_run(0x6F0001u, 1792u);
}

/* the newer valid checkpoint of this request: resume there */
static void er_resume(void)
{
    struct er_run *e = &mt1_er;
    for (u32 k = 0; k < 2u; k++) {
        if (er_rec(ER_CKA + k, ER_MTEC, 40u) != 1 || s7_get32(sec + 8) != e->serial || s7_get32(sec + 12) != e->id
            || s7_get32(sec + 16) <= e->seq)
            continue;
        e->seq = s7_get32(sec + 16);
        e->tries = sec[21];
        e->job = (u32)sec[22] << 8 | sec[23];
        e->next = s7_get32(sec + 24);
        e->done = s7_get32(sec + 28);
        if (s7_get32(sec + 32) != e->total)          /* another plan's jobs */
            e->job = e->next = e->done = 0;
    }
}

/* the root's pick removed by this erase (SLOT of the picked slot, EVERYTHING): its header no longer valid -> the root
 * written as FORGET leaves it (guestrx.c cmd_pick): pick 0, MT1_ROOT_GONE, so mt1_late shows SLOT EMPTY / PICK WHAT TO
 * BOOT now (a root the erase took: a fresh one) */
static void er_gone(u32 pick)
{
    struct mt1_root r;
    if (!pick || slot_valid(pick))
        return;
    if (mt1_root_read(&r))
        for (u32 i = 0; i < sizeof r / 4u; i++)
            ((u32 *)&r)[i] = 0;
    r.magic = MT1_MAGIC_ROOT;
    r.version = MT1_VERSION;
    r.pick = 0;
    r.pending = 0;
    r.tries = 0;
    r.spare |= MT1_ROOT_GONE;
    (void)mt1_root_write(&r);
}

/* 2.6.1's rules on the request as read (a broken writer's): -> 1 they hold */
static int er_rules(const struct er_run *e)
{
    if (e->op < 1u || e->op > 4u || e->word != er_word[e->op])
        return 0;
    if (e->op == 2u)
        return e->target >= 2u && e->target <= 0x3FFFu;
    if (e->op == 3u)
        return e->target >= 1u && e->target <= 62u;
    return e->target == 0u;
}

void mt1_erase(void)
{
    struct er_run *e = &mt1_er;
    if (!drive_ok() || er_rec(ER_REQ, ER_MTER, 32u) != 1)
        return;
    e->op = s7_get32(sec + 8);
    e->target = s7_get32(sec + 12);
    e->id = s7_get32(sec + 16);
    e->word = s7_get32(sec + 20);
    e->serial = s7_get32(sec + 24);
    e->end = MT_DEV_SECTORS - 1u;
    e->ceil = (MT_DEV_SECTORS - 0x200000u) & ~0x7FFu;
    if (!er_rules(e) || e->ceil <= 0x700000u) {
        e->outcome = OUT_REFUSED;
    } else {
        if (e->op == 2u)
            er_identities();
        e->outcome = er_make_plan();
        if (!e->outcome && e->op == 3u && slot_valid(e->target))
            e->outcome = OUT_CHANGED;
        if (!e->outcome && e->my_id != e->id)
            e->outcome = OUT_CHANGED;
    }
    if (e->outcome) {
        e->done = e->total = 0;
        er_result();
        er_clear();
        return;
    }
    if (e->op == 1u)
        er_samples();
    struct mt1_root r0;                              /* the pick before the erase (SLOT, EVERYTHING may take it) */
    u32 pick = (e->op == 3u || e->op == 4u) && !mt1_root_read(&r0) ? r0.pick : 0u;
    if (e->op == 3u && pick != e->target)
        pick = 0;
    struct er_spans keep;                            /* EVERYTHING: the request sectors last */
    keep.n = 0;
    if (e->op == 4u) {
        sp_add(&keep, ER_REQ, ER_RES);
        sp_cut(&e->plan, &keep);
    }
    er_resume();
    er_checkpoint(1u);                               /* begun: STOP no longer calls it off */
    er_show();
    u32 rv = 0;
    if (e->op == 1u && e->job == 0 && e->done == 0)     /* SAMPLES, from the start: phase 0 first */
        rv = er_above();
    if (!rv)
        rv = er_bulk();
    if (!rv && e->op == 2u) {                       /* (from the start again after a cut: an erased cell reads empty) */
        er_checkpoint(3u);
        rv = er_cells();
    }
    if (!rv) {
        er_checkpoint(4u);
        rv = er_verify();
    }
    if (rv) {
        e->tries++;
        e->reason = rv;
        e->outcome = e->tries >= ER_GIVE_UP ? OUT_GAVE_UP : OUT_FAILED;
        er_checkpoint(2u);
        er_result();
        if (e->outcome == OUT_GAVE_UP)
            er_clear();
        er_gone(pick);
        return;
    }
    e->outcome = OUT_DONE;
    e->done = e->total;
    er_bar();
    if (e->op == 4u) {                               /* the request, checkpoints and result go with the rest */
        sp_add(&e->plan, ER_REQ, ER_RES);
        (void)er_trim(ER_REQ, 4u);
        er_gone(pick);
        return;
    }
    er_result();
    er_clear();
    er_gone(pick);
}

/* STOP held at power-on (mt1_late) -> the screen's line, or 0: nothing pending */
const char *mt1_erase_stop(void)
{
    const struct s1dbg_head *h = s1dbg();
    return h && drive_ok() ? h->stop(sec) : 0;
}
