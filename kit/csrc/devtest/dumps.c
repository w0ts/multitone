/* The debug monitor's DUMP layer (command 80, sub 5; docs/design/system/debug-monitor.md): self-describing blocks of reads. */
#include "monitor.h"
#include "../include/reply.h"

#define NOJT __attribute__((optimize("no-jump-tables")))

/* ---- the dump framework ---------------------------------------------------------------------------------- */
enum { T_UINT, T_INT, T_HEX, T_TEXT, T_PTR };    /* a field's type; | 0x80 = computed (address 0 or the address of the value's source) */
#define F_COMPUTED 0x80u

struct dump { u32 nf, tl, vl, bad; };

static u32 rd_elem(u32 a, u32 w, u32 *bad)       /* one element: w bytes big-endian, checked; 0 and counted when not readable */
{
    if (rd_class(a, w) != RD_OK) {
        (*bad)++;
        return 0;
    }
    u32 v = 0;
    for (u32 k = 0; k < w; k++)
        v = v << 8 | rd8(a + k);
    return v;
}

static void dd_name(u8 *e, const char *name)
{
    u32 k = 0;
    for (; k < 8 && name[k]; k++)
        e[k] = (u8)name[k];
    for (; k < 8; k++)
        e[k] = 0;
}

static int dd_entry(struct dump *d, const char *name, u32 type, u32 width, u32 count, u32 addr, u32 stride)
{
    if (d->nf >= DUMP_FIELDS || d->vl + width * count > DUMP_VALS || width < 1 || width > 4 || count < 1) {
        d->bad |= 0x8000u;                        /* the dump is full: this field is left out, the flag says so */
        return 0;
    }
    u8 *e = M->dtab + d->nf * ENTRY;
    dd_name(e, name);
    e[8] = (u8)type;
    e[9] = (u8)width;
    put16(e + 10, count);
    put32(e + 12, addr);
    put16(e + 16, stride);
    d->nf++;
    return 1;
}

/* count elements of width bytes read from addr, addr + stride, ... (stride 0: contiguous) */
static void dd_mem(struct dump *d, const char *name, u32 type, u32 width, u32 count, u32 addr, u32 stride)
{
    u32 step = stride ? stride : width;
    if (!dd_entry(d, name, type, width, count, addr, stride))
        return;
    for (u32 i = 0; i < count; i++) {
        u32 v = rd_elem(addr + i * step, width, &d->bad);
        for (u32 k = 0; k < width; k++)
            M->dval[d->vl + k] = (u8)(v >> (8 * (width - 1 - k)));
        d->vl += width;
    }
}

/* count computed values (no memory address: the address field is 0, or the one of the value's source) */
static void dd_val(struct dump *d, const char *name, u32 type, u32 width, u32 count, const u32 *v, u32 addr, u32 stride)
{
    if (!dd_entry(d, name, type | F_COMPUTED, width, count, addr, stride))
        return;
    for (u32 i = 0; i < count; i++) {
        for (u32 k = 0; k < width; k++)
            M->dval[d->vl + k] = (u8)(v[i] >> (8 * (width - 1 - k)));
        d->vl += width;
    }
}

static void dd_one(struct dump *d, const char *name, u32 type, u32 width, u32 v)
{
    dd_val(d, name, type, width, 1, &v, 0, 0);
}

/* ---- the dumps (reads only, bounded, no locks, run in the MIDI task) -------------------------------------- */
#define SOUND_STRIDE 1163u
#define SOUND_BASE 52u
#define SOUND_TYPE 0xDEu
#define PANEL_LAST 0x445A2E30u
#define FB_FRONT_P 0x402A10C8u
#define FB_BACK_P 0x402A10CCu

static void dump_state(struct dump *d, u32 arg)
{
    extern u8 ins_sel[16][2];
    extern u8 set_remote;
    (void)arg;
    u32 kit = rd_elem(0x800052A0u, 4, &d->bad);
    dd_mem(d, "frames", T_UINT, 4, 1, 0x4058F8D4u, 0);
    dd_one(d, "tick", T_UINT, 4, dt_now());
    dd_mem(d, "kit", T_PTR, 4, 1, 0x800052A0u, 0);
    if (kit)
        dd_mem(d, "mtype", T_INT, 1, 16, kit + SOUND_BASE + SOUND_TYPE, SOUND_STRIDE);   /* each track's machine, -1 none */
    dd_mem(d, "insert", T_UINT, 1, 32, (u32)&ins_sel[0][0], 0);
    dd_mem(d, "panel", T_HEX, 1, 7, PANEL_LAST, 0);
    dd_mem(d, "fbfront", T_PTR, 4, 1, FB_FRONT_P, 0);
    dd_mem(d, "fbback", T_PTR, 4, 1, FB_BACK_P, 0);
    dd_mem(d, "remote", T_UINT, 1, 1, (u32)&set_remote, 0);
    dd_one(d, "armed", T_UINT, 1, dt_state_bits());
    dd_one(d, "cstate", T_UINT, 1, M->call_state);
}

static void dump_link(struct dump *d, u32 arg)    /* the ColdFire -> DSP link, the addresses scripts/link_capture.py reads */
{
    (void)arg;
    dd_mem(d, "frames", T_UINT, 4, 1, 0x4058F8D4u, 0);
    dd_mem(d, "holdoff", T_UINT, 4, 1, 0x40287C38u, 0);
    dd_mem(d, "linklen", T_UINT, 4, 1, 0x42441958u, 0);
    dd_mem(d, "reply", T_HEX, 4, 8, REPLY_AT(0), 0);          /* the DSP's reply as the ColdFire copied it: word 2 = block count
                                                                    (2026-12-02: the published buffer, reply.h) */
    dd_mem(d, "framehd", T_HEX, 4, 16, 0x80005E60u, 0);        /* the frame the audio interrupt builds: word 0 the command */
    dd_mem(d, "tdmrx", T_HEX, 4, 16, 0x4E6E7100u, 0);          /* the DSP's link packets */
}

/* the RTOS tasks (docs/research/coldfire/coldfire-tasks.md: the table is OS 1.11's, every address + 0x1000 on 1.12
 * [inferred from four tasks and the running-task word, to be checked on the 1.12 image]: TCB, stack, stack size) */
#define SHIFT 0x1000u
struct task { u32 tcb, stack, size; };
static const struct task tasks[] = {
    {0x4058D604u + SHIFT, 0x4058D658u + SHIFT, 2048u},   {0x4058BEE4u + SHIFT, 0x4058BF38u + SHIFT, 4096u},
    {0x46678E7Cu + SHIFT, 0x44617484u + SHIFT, 16384u},  {0x445E6764u + SHIFT, 0x445E67B8u + SHIFT, 32768u},
    {0x42C45624u + SHIFT, 0x42C41624u + SHIFT, 16384u},  {0x4059D1C0u + SHIFT, 0x4059DA34u + SHIFT, 163840u},
    {0x4461EB74u + SHIFT, 0x4461EBC8u + SHIFT, 16384u},  {0x446235F4u + SHIFT, 0x44635A68u + SHIFT, 32768u},
    {0x44623580u + SHIFT, 0x4462CA68u + SHIFT, 32768u},  {0x4462350Cu + SHIFT, 0x44623A68u + SHIFT, 32768u},
    {0x445EF420u + SHIFT, 0x445EF474u + SHIFT, 32768u},  {0x40385E48u + SHIFT, 0x40385E9Cu + SHIFT, 16384u},
    {0x4243C900u + SHIFT, 0x4243C954u + SHIFT, 16384u},  {0x424388ACu + SHIFT, 0x42438900u + SHIFT, 16384u},
};
#define NTASKS (sizeof tasks / sizeof tasks[0])
#define TCB_REGS 12u                             /* d0-d7, a0-a7 saved here by the context switch (0x40000410): a7 at +72 */
#define TCB_SP 72u

/* the lowest non-zero word of a stack (stacks start zeroed): a sample every 64 bytes, then the last block exactly;
 * -> bytes used from the stack's top, a LOWER bound (a zero word written deep is missed) */
static u32 stack_used(u32 lo, u32 size, u32 *bad)
{
    u32 top = lo + size, a = lo;
    if (rd_class(lo, size) != RD_OK) {            /* the whole stack checked once, then plain reads */
        (*bad)++;
        return 0;
    }
    while (a < top && *(const volatile u32 *)a == 0)
        a += 64u;
    if (a >= top)
        return 0;
    u32 b = a >= 64u + lo ? a - 64u : lo;
    while (b < a && *(const volatile u32 *)b == 0)
        b += 4u;
    return top - b;
}

static void dump_tasks(struct dump *d, u32 arg)
{
    u32 tcb[NTASKS], sp[NTASKS], spa[NTASKS], sr[NTASKS], pc[NTASKS], lo[NTASKS], size[NTASKS], used[NTASKS];
    (void)arg;
    for (u32 i = 0; i < NTASKS; i++) {
        tcb[i] = tasks[i].tcb;
        spa[i] = tcb[i] + TCB_SP;
        sp[i] = rd_elem(spa[i], 4, &d->bad);
        lo[i] = tasks[i].stack;
        size[i] = tasks[i].size;
        u32 ok = sp[i] >= lo[i] && sp[i] + 8u <= lo[i] + size[i];       /* a task never created has 0 here */
        sr[i] = ok ? rd_elem(sp[i] + 2u, 2, &d->bad) : 0;
        pc[i] = ok ? rd_elem(sp[i] + 4u, 4, &d->bad) : 0;
        used[i] = stack_used(lo[i], size[i], &d->bad);
    }
    dd_one(d, "running", T_PTR, 4, rd_elem(0x4664BCDCu, 4, &d->bad));
    dd_val(d, "tcb", T_PTR, 4, NTASKS, tcb, 0, 0);
    dd_val(d, "sp", T_PTR, 4, NTASKS, sp, TCB_SP, 0);          /* element i from tcb[i] + 72 */
    dd_val(d, "sr", T_HEX, 2, NTASKS, sr, 0, 0);
    dd_val(d, "pc", T_PTR, 4, NTASKS, pc, 0, 0);               /* the resume frame's PC, at sp + 4 */
    dd_val(d, "stacklo", T_PTR, 4, NTASKS, lo, 0, 0);
    dd_val(d, "stacksz", T_UINT, 4, NTASKS, size, 0, 0);
    dd_val(d, "used", T_UINT, 4, NTASKS, used, 0, 0);
    (void)spa;
}

/* ---- a task's backtrace: DUMP 4 STACK, arg = the task's index in TASKS -------------------------------------
 * Certain: the saved registers and the resume frame's fields (the context switch's own layout), and the raw
 * words. A6 chain: each link validated (inside the stack, aligned, rising; the return address inside code and
 * right after a call); weak where the code does not use LINK (our build omits frame pointers). Scan: every even word
 * of the live stack that is in code and follows a call instruction: a stale return address left in a dead slot passes
 * the same test. Measured 2026-12-29 on stock 1.12: 5.8 % of the code's even addresses follow a call-like word, so a random
 * word passes once in 78,000 and a scan of random words once in 150 scans. Two emulator snapshots, 20 task stacks, 324 live words, 57
 * of them in code: 22 listed; of the 4 behind a direct call, none was stale (the 18 indirect ones cannot be judged that way). */
static int in_code(u32 w)
{
    return within(w, 2, STOCK_LO, STOCK_HI) || within(w, 2, (u32)__image_start, (u32)__text_end);
}

static u32 code16(u32 a, u32 *bad)
{
    return in_code(a) ? rd_elem(a, 2, bad) : 0;
}

/* the instruction before RET ends at RET and is a call: jsr abs.l / bsr.l (6 bytes), jsr d16(An) / jsr index / bsr.w
 * / jsr abs.w (4), jsr (An) / bsr.b (2) */
static int after_call(u32 ret, u32 *bad)
{
    u32 w6 = code16(ret - 6u, bad), w4 = code16(ret - 4u, bad), w2 = code16(ret - 2u, bad);
    return w6 == 0x4EB9u || w6 == 0x61FFu
        || (w4 >= 0x4EA8u && w4 <= 0x4EAFu) || (w4 >= 0x4EB0u && w4 <= 0x4EB7u) || w4 == 0x6100u || w4 == 0x4EB8u
        || (w2 >= 0x4E90u && w2 <= 0x4E97u) || ((w2 & 0xFF00u) == 0x6100u && (w2 & 0xFFu) != 0u && (w2 & 0xFFu) != 0xFFu);
}

#define BT_N 16u
#define SCAN_BYTES 2048u

static void dump_stack(struct dump *d, u32 arg)
{
    u32 reg[16], bt[BT_N], kind[BT_N], nbt = 0;
    if (arg >= NTASKS) {
        d->bad |= 0x4000u;
        return;
    }
    u32 tcb = tasks[arg].tcb, lo = tasks[arg].stack, top = lo + tasks[arg].size;
    int running = tcb == rd_elem(0x4664BCDCu, 4, &d->bad);
    u32 sp, sr = 0, pc = 0, fmt = 0;
    if (running) {                                 /* us: the MIDI task answering, no saved context: our own SP, nothing else */
        __asm__ volatile ("move.l %%sp, %0" : "=r"(sp));
        for (u32 k = 0; k < 16; k++)
            reg[k] = 0;
    } else {
        for (u32 k = 0; k < 16; k++)
            reg[k] = rd_elem(tcb + TCB_REGS + 4u * k, 4, &d->bad);
        sp = reg[15];
        if (sp >= lo && sp + 8u <= top) {
            fmt = rd_elem(sp, 4, &d->bad);
            sr = fmt & 0xFFFFu;
            pc = rd_elem(sp + 4u, 4, &d->bad);
        }
    }
    int live = sp >= lo && sp < top;
    if (live && !running && in_code(pc)) {         /* the interrupted PC is entry 0 (certain) */
        bt[nbt] = pc;
        kind[nbt++] = 0;
    }
    u32 a6 = reg[14];                              /* a6 = register 14 (d0-d7 = 0..7, a0-a6 = 8..14, a7 = 15) */
    u32 last = 0;
    for (u32 depth = 0; live && !running && depth < 8u && nbt < BT_N; depth++) {
        if ((a6 & 3u) || a6 < sp || a6 + 8u > top || (last && a6 <= last))
            break;
        u32 next = rd_elem(a6, 4, &d->bad), ret = rd_elem(a6 + 4u, 4, &d->bad);
        if (!in_code(ret) || !after_call(ret, &d->bad))
            break;
        bt[nbt] = ret;
        kind[nbt++] = 1;
        last = a6;
        a6 = next;
    }
    u32 from = live ? (running ? sp : sp + 8u) : top;
    for (u32 a = from; a + 4u <= top && a < from + SCAN_BYTES && nbt < BT_N; a += 4u) {
        u32 w = rd_elem(a, 4, &d->bad);
        if ((w & 1u) || !in_code(w) || !after_call(w, &d->bad))
            continue;
        u32 dup = 0;
        for (u32 j = 0; j < nbt; j++)
            dup |= bt[j] == w;
        if (!dup) {
            bt[nbt] = w;
            kind[nbt++] = 2;
        }
    }
    dd_one(d, "tcb", T_PTR, 4, tcb);
    dd_one(d, "running", T_UINT, 1, (u32)running);
    dd_val(d, "regs", T_HEX, 4, 16, reg, tcb + TCB_REGS, 0);   /* d0-d7, a0-a7 (a6 is the frame pointer, a7 the SP) */
    dd_one(d, "sr", T_HEX, 2, sr);
    dd_one(d, "pc", T_PTR, 4, pc);
    dd_one(d, "frame", T_HEX, 4, fmt);                          /* the resume frame's first long: format, status, vector, SR */
    dd_one(d, "stacklo", T_PTR, 4, lo);
    dd_one(d, "stackhi", T_PTR, 4, top);
    dd_one(d, "used", T_UINT, 4, stack_used(lo, tasks[arg].size, &d->bad));
    if (nbt)
        dd_val(d, "btpc", T_PTR, 4, nbt, bt, 0, 0);
    if (nbt)
        dd_val(d, "btkind", T_UINT, 1, nbt, kind, 0, 0);       /* 0 the interrupted PC, 1 an A6 chain link, 2 a scanned word */
    if (live) {                                                 /* the raw words: the host symbolizes them itself */
        u32 n = (top - from) / 4u, cap = 64u;
        dd_mem(d, "rawstack", T_HEX, 4, n > cap ? cap : n, from, 0);
    }
}

/* DUMP 5 FAULT: the last exception reporter call's record (fault.c): the frame the reporter was handed, the saved registers, the
 * stack words above the frame. `present` 0 when no fault since the RAM was last cleared. The values are copies; `stackat` is
 * where the stack words were (frame + 8), so the host symbolizes them as it does STACK's. */
static void dump_fault(struct dump *d, u32 arg)
{
    const volatile u32 *r = (const volatile u32 *)(PROF_RAM + FAULT_AT);
    u32 base = PROF_RAM + FAULT_AT;
    (void)arg;
    u32 present = r[0] == FAULT_MAGIC;
    dd_one(d, "present", T_UINT, 1, present);
    if (!present)
        return;
    dd_mem(d, "count", T_UINT, 4, 1, base + 4, 0);
    dd_mem(d, "frames", T_UINT, 4, 1, base + 8, 0);
    dd_mem(d, "tcb", T_PTR, 4, 1, base + 12, 0);
    dd_mem(d, "frame", T_PTR, 4, 1, base + 16, 0);
    dd_mem(d, "spentry", T_PTR, 4, 1, base + 20, 0);
    dd_mem(d, "fhdr", T_HEX, 4, 1, base + 24, 0);                /* format / status / vector / SR */
    dd_one(d, "vector", T_UINT, 1, (r[6] >> 18) & 0xFFu);
    dd_one(d, "sr", T_HEX, 2, r[6] & 0xFFFFu);
    dd_mem(d, "pc", T_PTR, 4, 1, base + 28, 0);
    dd_mem(d, "d0d1a0a1", T_HEX, 4, 4, base + 32, 0);
    dd_mem(d, "regs", T_HEX, 4, 11, base + 48, 0);               /* d2-d7, a2-a6 */
    if (r[23]) {
        dd_one(d, "stackat", T_PTR, 4, r[4] + 8u);
        dd_mem(d, "rawstack", T_HEX, 4, 64, base + 96, 0);
    }
}

static void dump_dir(struct dump *d, u32 arg);

struct dumpdef { const char name[8]; void (*fn)(struct dump *, u32); };
static const struct dumpdef dumps[] = {
    {"DIR", dump_dir}, {"STATE", dump_state}, {"LINK", dump_link}, {"TASKS", dump_tasks}, {"STACK", dump_stack},
    {"FAULT", dump_fault},
};
#define NDUMPS (sizeof dumps / sizeof dumps[0])

u32 mon_ndumps(void)
{
    return NDUMPS;
}

static void dump_dir(struct dump *d, u32 arg)
{
    (void)arg;
    u32 id[NDUMPS];
    for (u32 i = 0; i < NDUMPS; i++)
        id[i] = i;
    dd_val(d, "id", T_UINT, 1, NDUMPS, id, 0, 0);
    if (dd_entry(d, "name", T_TEXT | F_COMPUTED, 1, NDUMPS * 8u, 0, 8u)) {
        for (u32 i = 0; i < NDUMPS; i++)
            for (u32 k = 0; k < 8; k++)
                M->dval[d->vl++] = (u8)dumps[i].name[k];
    }
}

static u32 fnv(const u8 *p, u32 n)
{
    u32 h = 0x811C9DC5u;
    for (u32 k = 0; k < n; k++)
        h = (h ^ p[k]) * 0x01000193u;
    return h;
}

static void dump_build(u32 id, u32 arg)
{
    struct dump d;                               /* field by field: an aggregate initialiser becomes a memset call */
    d.nf = 0;
    d.tl = 0;
    d.vl = 0;
    d.bad = 0;
    dumps[id].fn(&d, arg);
    u32 tl = d.nf * ENTRY, len = 12 + tl + d.vl;
    u8 *b = M->dbuf;
    b[0] = 'D'; b[1] = 'M'; b[2] = 'P'; b[3] = '1';
    b[4] = (u8)id; b[5] = (u8)arg; b[6] = (u8)d.nf; b[7] = (u8)(d.bad ? (d.bad > 255 ? 255 : d.bad) : 0);
    put16(b + 8, tl);
    put16(b + 10, d.vl);
    for (u32 k = 0; k < tl; k++)
        b[12 + k] = M->dtab[k];
    for (u32 k = 0; k < d.vl; k++)
        b[12 + tl + k] = M->dval[k];
    M->dump_id = id;
    M->dump_arg = arg;
    M->dump_len = len;
    M->dump_hash = fnv(b, len);
    M->dump_bad = d.bad;
    M->dump_valid = 1;
}

/* request: u8 sub=5, u8 id, u8 arg, u8 chunk, u8 flags (bit 0 build it again). Chunk 0 builds; later chunks serve that copy.
 * reply data: u8 id, u8 chunks, u16 length, u8 chunk, u8 bytes, u32 hash (FNV-1a of the whole), the bytes (<= 128) */
u32 mon_do_dump(const u8 *rq, u32 n, u8 *rp, u32 r, u8 *st)
{
    if (n < 8 || rq[4] >= NDUMPS) {
        *st = ST_ARGS;
        return r;
    }
    u32 id = rq[4], arg = rq[5], ch = rq[6], flags = rq[7];
    if (ch == 0 || (flags & 1u) || !M->dump_valid || M->dump_id != id || M->dump_arg != arg)
        dump_build(id, arg);
    u32 len = M->dump_len, chunks = (len + DUMP_CHUNK - 1u) / DUMP_CHUNK;
    if (ch >= chunks) {
        *st = ST_ARGS;
        return r;
    }
    u32 off = ch * DUMP_CHUNK, m = len - off > DUMP_CHUNK ? DUMP_CHUNK : len - off;
    rp[r++] = (u8)id;
    rp[r++] = (u8)chunks;
    put16(rp + r, len); r += 2;
    rp[r++] = (u8)ch;
    rp[r++] = (u8)m;
    put32(rp + r, M->dump_hash); r += 4;
    for (u32 k = 0; k < m; k++)
        rp[r++] = M->dbuf[off + k];
    return r;
}
