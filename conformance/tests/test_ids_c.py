"""The identity engine (kit/csrc/mtdata/ids.c) and "used in" (usedin.c) for a firmware with more sample slots than Wishes: built
here with MT_IDS_POOL 1,152 and driven with 1,143 slots (Digiwerk's number), and as Multitone's services are built (512)."""
from __future__ import annotations

import ctypes
import pathlib
import shutil
import struct
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SRC = ROOT / "kit/csrc/mtdata"
SLOT = 3
HOST = """
#include <string.h>
#include "usedin.h"
#include "boot.h"
static _Alignas(8) mt_u8 st_b[MT_IDS_BYTES], ui_b[MT_USEDIN_BYTES];
static mt_u8 drive[64 * 130][512], head[128][512];              /* the sidecars' places; the project slots' first sectors */
static mt_u32 up = 1, sectors = 48340992, ticks = 1;
static int erasing, lib_state = 2, pl_on, pl_owner, fb_open, fb_menu, redraw;
static signed char active = 3;
int slots, all_float;                                           /* slots filled; none of them with an identity */
int nosum;      /* 1: every library sample is 100 frames long and has no sum yet, and the slots came from the library; 2: sums */
static mt_u8 *at(mt_u32 s)
{
    static mt_u8 none[512];
    if (s - MT_SP_FIRST < 64u * 129u)
        return drive[s - MT_SP_FIRST];
    for (mt_u32 k = 0; k < 128; k++)
        if (s == mt_slot_sector(k))
            return head[k];
    memset(none, 0, 512);
    return none;
}
static int rd(mt_u32 s, mt_u8 *b) { memcpy(b, at(s), 512); return 0; }
static int wr(mt_u32 s, const mt_u8 *b) { memcpy(at(s), b, 512); return 0; }
static int rdn(mt_u32 s, mt_u32 n, void *b) { (void)s; memset(b, 0, n); return 0; }
static int no(void) { return 0; }
static int yes(void) { return 1; }
/* library sample K: 100 + K frames; slot K holds frames of the same bytes */
static int lused(int k) { return k < 1200; }
static int lfmt(int k) { (void)k; return 1; }
static mt_u32 lsum(int k) { return nosum == 1 ? 0 : 77u + (mt_u32)k; }
static mt_u32 lframes(int k) { return nosum ? 100u : 100u + (mt_u32)k; }
static mt_u32 lfirst(int k) { return 0x700105u + (mt_u32)k; }
static int lread(int k, mt_u32 o, mt_u32 n, void *b) { (void)o; memset(b, k & 255, n); return 0; }
static int slot(int k, mt_u32 *a, mt_u32 *f, mt_u32 *fmt, mt_u32 *id)
{
    if (k >= slots)
        return -1;
    *a = (mt_u32)k, *f = lframes(k), *fmt = all_float ? 0 : 1, *id = nosum ? lsum(k) ^ *a * 0x9E3779B1u : 0;
    return 0;
}
static const mt_u8 *frames(mt_u32 a, mt_u32 o, mt_u32 n, mt_u8 *b) { (void)o; memset(b, (int)(a & 255), n); return b; }
static const char *name(int k) { (void)k; return "S"; }
static int refs(mt_u32 *u) { memset(u, 0xFF, MT_IDS_POOL / 8); return 0; }
static const struct mt_io io = {.read = rd, .write = wr};
static const struct mt_ids_host h = {&io, rdn, &up, &sectors, &erasing, &lib_state, &pl_on, &pl_owner, &active, &ticks, &fb_open,
    &fb_menu, &redraw, no, no, lused, lfmt, lsum, lframes, lfirst, lread, slot, yes, frames, name, refs};
struct mt_ids *start(mt_u32 pool_n, const mt_u8 *project)
{
    struct mt_ids *st = (struct mt_ids *)st_b;
    memset(st_b, 0xA5, sizeof st_b);
    memset(st, 0, sizeof *st);
    memset(drive, 0, sizeof drive);
    memset(head, 0, sizeof head);
    memcpy(head[3], project, 512);
    st->writer = 9, st->version = 1, st->pool_n = pool_n, st->note_slot = 3, st->sp_slot = st->sp_redo = st->sp_last = -1;
    mt_usedin_init(ui_b);
    return st;
}
void run(mt_u32 n)
{
    while (n--) {
        ticks += 25;
        mt_ids_poll(&h, (struct mt_ids *)st_b);
        mt_usedin_poll(&h, (struct mt_ids *)st_b, ui_b);
    }
}
const mt_u8 *place(mt_u32 k) { return drive[64 * k]; }
mt_u32 slot_hash(int k) { mt_u32 v = 0; return mt_ids_pool_hash(&h, (struct mt_ids *)st_b, k, &v) == 1 ? v : 0; }
int lib_state_of(int k) { mt_u32 v; return mt_ids_lib_hash(&h, (struct mt_ids *)st_b, k, &v); }
int id_state(void) { return ((struct mt_ids *)st_b)->id_state; }
int lists(mt_u32 hash, mt_u32 size) { static mt_u8 sc[MT_SP_LMAX]; return mt_sp_lists(&io, 3, sc, hash, size); }
int known(mt_u32 s) { return (int)(((struct mt_usedin *)(ui_b + MT_USEDIN_STATE))->known[s >> 5] >> (s & 31) & 1); }
int uses(mt_u32 s, mt_u32 k) { return (int)(((mt_u32 *)(void *)(ui_b + 2048 * s))[k >> 5] >> (k & 31) & 1); }
mt_u32 offsets(mt_u32 k) { const mt_u32 o[] = {MT_IDS_PH, MT_IDS_PK, MT_IDS_IDH, MT_IDS_BYTES, sizeof(struct mt_ids)}; return o[k]; }
"""


def build(pool: int | None) -> ctypes.CDLL:
    cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
    if cc is None:
        raise RuntimeError("test_ids_c needs a host C compiler (cc)")
    d = pathlib.Path(tempfile.mkdtemp(prefix="mtids-"))
    (d / "host.c").write_text(HOST)
    src = [str(SRC / f) for f in ("ids.c", "usedin.c", "sidecar.c", "slotchk.c", "lookup3_dt2.c", "stamp.c", "record.c")]
    subprocess.run([cc, "-std=gnu11", "-Wall", "-Wextra", "-Werror", "-O2", "-shared", "-fPIC", f"-I{SRC}", "-o", str(d / "i.so"),
                    *([f"-DMT_IDS_POOL={pool}u"] if pool else []), str(d / "host.c"), *src], check=True)
    so = ctypes.CDLL(str(d / "i.so"))
    shutil.rmtree(d)
    so.place.restype = ctypes.POINTER(ctypes.c_uint8)
    so.offsets.restype = ctypes.c_uint32
    return so


PROJECT = b"DN1P" + bytes(4) + b"PROJECT".ljust(504, b"\0")


class Ids(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.big, cls.std = build(1152), build(None)

    def go(self, so, filled: int, *, pool_n: int, floats: int = 0, polls: int = 60_000):
        ctypes.c_int.in_dll(so, "slots").value = filled
        ctypes.c_int.in_dll(so, "all_float").value = floats
        so.start(pool_n, PROJECT)
        so.run(polls)
        b = bytes(so.place(SLOT)[:64 * 512])
        n, flags = struct.unpack_from(">H", b, 36)[0], struct.unpack_from(">H", b, 18)[0]
        return b, n, flags

    def test_the_layout_of_the_services_stays(self):
        self.assertEqual([self.std.offsets(k) for k in range(4)], [0x2000, 0x2800, 0x10000, 0x38000])
        self.assertLessEqual(self.big.offsets(4), 0x400)

    def test_the_last_of_1143_slots_is_listed(self):
        """700 of 1,143 slots filled, the last ones: every one listed, and "used in" answers for each"""
        so = self.big
        b, n, flags = self.go(so, 700, pool_n=1143)
        self.assertEqual((n, flags & 0x18), (700, 0))
        self.assertEqual([struct.unpack_from(">H", b, 64 + 32 * i + 10)[0] for i in range(n)], list(range(700)))
        self.assertEqual(so.known(SLOT), 1)
        self.assertEqual([k for k in range(1200) if so.uses(SLOT, k)], list(range(700)))

    def test_more_than_the_format_holds_is_not_known(self):
        """1,143 filled: 768 listed, MORE set; a listed sample is "used", another is "not known", never "not used\""""
        so = self.big
        b, n, flags = self.go(so, 1143, pool_n=1143)
        self.assertEqual((n, flags & 0x10), (768, 0x10))
        first = struct.unpack_from(">2I", b, 64)
        self.assertEqual(so.lists(*map(ctypes.c_uint32, first)), 1)
        self.assertEqual(so.lists(ctypes.c_uint32(1), ctypes.c_uint32(2)), -1)
        self.assertEqual(so.known(SLOT), 0)

    def test_a_sum_of_0_is_no_sum(self):
        """two library samples of one length without a sum yet (Digiwerk enters first, sums later): each slot has its own
        frames' identity, the entries none, and "used in" does not know them; with their sums all is known"""
        so = self.std
        so.slot_hash.restype = ctypes.c_uint32
        got = {}
        try:
            for mode in (2, 1):
                ctypes.c_int.in_dll(so, "nosum").value = mode
                self.go(so, 3, pool_n=512, polls=20_000)
                got[mode] = [so.slot_hash(k) for k in range(3)]
                self.assertEqual([so.lib_state_of(k) for k in range(3)], [1 if mode == 2 else -1] * 3)
        finally:
            ctypes.c_int.in_dll(so, "nosum").value = 0
        self.assertEqual(got[1], got[2])
        self.assertEqual(len({*got[1], 0}), 4)

    def test_exactly_the_most_is_whole(self):
        _, n, flags = self.go(self.big, 768, pool_n=1143)
        self.assertEqual((n, flags & 0x18), (768, 0))
        self.assertEqual(self.big.lists(ctypes.c_uint32(1), ctypes.c_uint32(2)), 0)

    def test_the_services_leave_a_larger_pool_alone(self):
        """built with 512, asked for 1,143: nothing written past its arrays, nothing known; 512 as ever"""
        _, n, _ = self.go(self.std, 1143, pool_n=1143, polls=2000)
        self.assertEqual((n, self.std.id_state(), self.std.known(SLOT)), (0, 0, 0))
        _, n, flags = self.go(self.std, 512, pool_n=512)
        self.assertEqual((n, flags & 0x18, self.std.known(SLOT)), (512, 0, 1))


if __name__ == "__main__":
    unittest.main()
