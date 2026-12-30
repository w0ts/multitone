"""Sample libraries of firmwares that have not joined (kit/csrc/mtlib/foreign.c; spec/sample-library.md 9): found, and never
written into, whatever is damaged, unreadable or cut. The headers are made here from the layout's facts."""
from __future__ import annotations

import ctypes
import random
import struct
import unittest
import zlib

from test_library import MemDrive, entry, image
from test_library_c import DEVICE, RD, U32, Dn2

from mtkit import library as L

OLD, NEW, END = L.OLD_AT, L.NEW_AT, L.NEW_END
OLD_BIT, NEW_BIT, UNREAD, ENTERED = 1, 2, 4, 8
TOP = 0x2C15000                                                             # 0.7.1's other place for its tables


def dws5(took: int = 0, version: int = 5) -> bytes:
    b = b"DWS5" + struct.pack(">2I", version, took) + bytes(496)
    return b + struct.pack(">I", zlib.crc32(b))


def torn(b: bytes) -> bytes:
    return b[:300] + bytes(212)


DATA = L.DATA
DWS4 = b"DWS4" + struct.pack(">3I", 4, 7, 0x12345678) + bytes(496)
# name -> the headers there, the sectors whose read fails, what is found, the range kept out
CASES = {
    "none": ({}, (), 0, (0, 0)),
    "0.7": ({NEW: dws5(), NEW + 8: dws5()}, (), NEW_BIT, (NEW, END)),
    "0.7, one copy": ({NEW + 8: dws5()}, (), NEW_BIT, (NEW, END)),
    "0.7 after 0.6": ({NEW: dws5(3), NEW + 8: dws5(3)}, (), NEW_BIT | OLD_BIT, (OLD, END)),
    "0.7 taking 0.6 over, one copy written": ({NEW: dws5(3), NEW + 8: dws5()}, (), NEW_BIT | OLD_BIT, (OLD, END)),
    "0.7, a torn copy": ({NEW: torn(dws5(3)), NEW + 8: dws5()}, (), NEW_BIT | OLD_BIT, (OLD, END)),
    "0.7, both torn": ({NEW: torn(dws5()), NEW + 8: torn(dws5())[:200].ljust(512, b"\7")}, (), NEW_BIT | OLD_BIT, (OLD, END)),
    "a later version": ({NEW: dws5(version=6), NEW + 8: dws5(version=6)}, (), NEW_BIT | OLD_BIT, (OLD, END)),
    "0.6": ({OLD: DWS4, OLD + 48: DWS4}, (), OLD_BIT, (OLD, NEW)),
    "0.6, its second copy": ({OLD + 48: DWS4}, (), OLD_BIT, (OLD, NEW)),
    "both": ({OLD: DWS4, NEW: dws5()}, (), NEW_BIT | OLD_BIT, (OLD, END)),
    "0.6 cannot be read": ({}, (OLD,), OLD_BIT | UNREAD, (OLD, NEW)),
    "0.7 cannot be read": ({}, (NEW + 8,), NEW_BIT | OLD_BIT | UNREAD, (OLD, END)),
    "something else": ({OLD: b"DWS3" + bytes(508), NEW: b"dws5" + bytes(508), NEW + 8: b"\xff" * 512}, (), 0, (0, 0)),
}


class Ext(ctypes.Structure):
    _fields_ = [("ext", ctypes.c_void_p), ("n", U32), ("big", ctypes.c_void_p), ("bytes", U32), ("tables", U32)]


class Keep(ctypes.Structure):
    _fields_ = [("n", U32), ("r", (U32 * 2) * 32)]


def joined(runs) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    for a, z in sorted(runs):
        if out and a <= out[-1][1]:
            out[-1] = (out[-1][0], max(z, out[-1][1]))
        else:
            out.append((a, z))
    return out


def own(k: int, first: int, frames: int, kind: int = 1, hurt: bool = False) -> dict[int, dict[int, bytes]]:
    """entry K of Digiwerk's own index"""
    e = struct.pack(">2H4I", kind, 0, first, frames, 48000, 0) + b"KICK".ljust(24, b"\0") + bytes(16)
    return {k // 8: {k % 8: e + struct.pack(">I", zlib.crc32(e) ^ hurt)}}


def own_index(at: int, *entries: dict) -> dict[int, bytes]:
    out: dict[int, bytearray] = {}
    for e in entries:
        for s, row in e.items():
            b = out.setdefault(at + 0x400 + s, bytearray(512))
            for j, v in row.items():
                b[64 * j:64 * j + 64] = v
    return {k: bytes(v) for k, v in out.items()}


class Foreign(unittest.TestCase):
    def dn2(self, *a, **k) -> Dn2:
        d = Dn2(*a, **k)
        self.addCleanup(d.close)
        return d

    def find(self, d: Dn2, sectors: int = DEVICE, spans=(), big: int = 0, named: int = 0) -> tuple[int, list[tuple[int, int]]]:
        d.so.mt_foreign_find.restype = U32
        buf, k = ctypes.create_string_buffer(512), Keep()
        e, room = (U32 * (2 * len(spans) + 1))(*(v for s in sorted(spans) for v in s)), ctypes.create_string_buffer(big + 1)
        x = Ext(ctypes.cast(e, ctypes.c_void_p), len(spans), ctypes.cast(room, ctypes.c_void_p), big, named)
        d.reads.clear()
        found = d.so.mt_foreign_find(RD(d.rd), U32(sectors), buf, ctypes.byref(x) if spans else None, ctypes.byref(k))
        self.assertLessEqual(k.n, 32)
        return found, joined(tuple(k.r[i]) for i in range(k.n))

    def test_what_is_found(self):
        for name, (s, bad, found, keep) in CASES.items():
            with self.subTest(name):
                d = self.dn2(MemDrive(dict(s)), bad=bad)
                self.assertEqual(self.find(d), (found, [keep] * (keep != (0, 0))))
                self.assertEqual(d.reads, [(OLD, 1), (OLD + 48, 1), (NEW, 1), (NEW + 8, 1), (TOP, 1), (TOP + 8, 1)])
                self.assertEqual(d.writes, 0)
                if not bad:
                    self.assertEqual(L.foreign(d.d, DEVICE), [keep] * (keep != (0, 0)))

    def test_with_entries(self):
        """0.7.1: its tables have an entry, so nothing is kept out but what of its samples has none"""
        big = 200_000                                                      # frames: 782 sectors, 49 units
        rows = {"all entered": ([(1, 0x8C0000, big), (16382, 0x9C0000, 4)], (), []),
                "one without, 0.7.0's": ([(1, 0x8C0000, big), (9, 0x900000, big)], (9,), [(0x900000, 0x900000 + 784)]),
                "two without": ([(1, 0x8C0000, big), (9, 0x900000, 5), (10, 0xA00000, 5)], (9, 10), [(0x900000, 0x900010), (0xA00000, 0xA00010)]),
                "a shorter entry of another": ([(1, 0x8C0000, big)], (1,), [(0x8C0000, 0x8C0000 + 784)])}
        for at in (NEW, TOP, 0x700105, 0x1000000):
            for name, (own_rows, bare, keep) in rows.items():
                for size in (0, 512, 0x8000):
                    with self.subTest(name, at=hex(at), size=size):
                        s = {at: dws5(), at + 8: dws5()} | own_index(at, *(own(*r) for r in own_rows), own(77, 0xB00000, 9, hurt=True))
                        spans = [(at, at + 0x5000)] + [(a, a + -(-((f + 255) // 256) // 16) * 16) for k, a, f in own_rows if k not in bare]
                        spans += [(0x8C0000, 0x8C0001)] * (name[0:9] == "a shorter")
                        d = self.dn2(MemDrive(s))
                        self.assertEqual(self.find(d, spans=spans, big=size), (ENTERED | (NEW_BIT if bare else 0), keep))
                        self.assertEqual(sum(n for _, n in d.reads), 2 + 2 * (3 - (at in (NEW, TOP))) + 2048)
                        e = [L.Entry(k, a, 0, 1.0, 1, 0, 0, z - a, "") for k, (a, z) in enumerate(spans)]
                        self.assertEqual(L.foreign(d.d, DEVICE, e), keep)

    def test_entries_that_do_not_settle_it(self):
        tab, idx = (NEW, NEW + 0x5000), own_index(NEW, own(1, 0x8C0000, 4))
        for name, s, spans, bad, found, keep in (
                ("a sample of that size", {}, [(0x800000, 0x805000)], (), 0, []),
                ("a longer one at its place", {NEW: dws5()} | idx, [(NEW, NEW + 0x5001), (0x8C0000, 0x8C0010)], (), ENTERED, []),
                ("the entry gone", {NEW: dws5()} | idx, [(0x8C0000, 0x8C0010)], (), NEW_BIT, [(NEW, END)]),
                ("up there, the entry gone", {TOP: dws5()}, [(DATA, DATA + 5)], (), NEW_BIT, [(NEW, END)]),
                ("damaged", {NEW: torn(dws5())} | idx, [tab], (), ENTERED | NEW_BIT, [(0x8C0000, 0x8C0010)]),
                ("elsewhere, damaged", {0x900000: torn(dws5())}, [(0x900000, 0x905000)], (), ENTERED, []),
                ("a later version's", {NEW: dws5(version=6)} | idx, [tab], (), NEW_BIT | OLD_BIT, [(OLD, END)]),
                ("0.7.0's beside them", {TOP: dws5(), NEW: dws5()} | idx, [(TOP, TOP + 0x5000)], (), ENTERED | NEW_BIT,
                 [(NEW, NEW + 0x5000), (0x8C0000, 0x8C0010)]),
                ("0.7.0's beside them, damaged", {TOP: dws5(), NEW + 8: torn(dws5())} | idx, [(TOP, TOP + 0x5000)], (), ENTERED | NEW_BIT,
                 [(NEW, NEW + 0x5000), (0x8C0000, 0x8C0010)]),
                ("0.7.0's beside them, not read", {TOP: dws5()} | idx, [(TOP, TOP + 0x5000)], (NEW, NEW + 8), ENTERED | NEW_BIT | UNREAD,
                 [(NEW, NEW + 0x5000), (0x8C0000, 0x8C0010)]),
                ("0.7.0's index not read", {TOP: dws5(), NEW: dws5()} | idx, [(TOP, TOP + 0x5000)], (NEW + 0x900,),
                 NEW_BIT | OLD_BIT | UNREAD, [(OLD, END)]),
                ("0.6's catalog not read", {NEW: dws5()} | idx, [tab, (0x8C0000, 0x8C0010)], (OLD,), ENTERED | NEW_BIT | UNREAD, [(OLD, NEW)]),
                ("elsewhere, not read", {}, [(0x900000, 0x905000)], (0x900000,), NEW_BIT | OLD_BIT | UNREAD, [(OLD, END)]),
                ("its index not read", {NEW: dws5()} | idx, [tab], (NEW + 0x900,), NEW_BIT | OLD_BIT | UNREAD, [(OLD, END)]),
                ("0.6 ran again", {NEW: dws5(6), OLD: DWS4} | idx, [tab, (0x8C0000, 0x8C0010)], (), ENTERED | NEW_BIT, [(OLD, NEW)]),
                ("0.6's catalog, taken over", {NEW: dws5(7), OLD: DWS4} | idx, [tab, (0x8C0000, 0x8C0010)], (), ENTERED, [])):
            with self.subTest(name):
                d = self.dn2(MemDrive(dict(s)), bad=bad)
                self.assertEqual(self.find(d, spans=spans, big=4096), (found, keep))

    def test_its_tables_are_no_sample(self):
        """an entry of their size and place, its sum another's: not listed, played, moved, renamed or deleted, its sectors taken; new samples go past 0x888000"""
        s = {NEW: dws5(), NEW + 8: dws5()} | own_index(NEW, own(1, 0x8C0000, 4))
        img = image({0: entry(L.DATA, (NEW - L.DATA) * 128, 0, body=b"-"), 1: entry(NEW, 0x5000 * 256, folder=2, name="ANY NAME"),
                     2: entry(0x8C0000, 4, name="THEIRS"), 3: entry(0x900000, 0x5000 * 256, name="LONG")}, extra=s)
        d = self.dn2(img)
        was = d.d.s[L.INDEX]
        for cmd, args in ((22, b"\1\0"), (77, b"\1\0\0"), (103, b"\0\1\0NEW")):
            self.assertNotEqual(d.rx(cmd, args)[0], 0, cmd)
        self.assertEqual((d.d.s[L.INDEX], d.log), (was, []))
        p = d.rx(102, bytes(3), room=400)[1]
        self.assertTrue(b"THEIRS" in p and b"LONG" in p and b"ANY NAME" not in p)
        self.assertNotEqual(d.so.mt_lib_frames(d.l, 1, 0, 512, ctypes.create_string_buffer(512)), 0)
        self.assertEqual(d.send(b"NEW", bytes(512)), 0)
        self.assertEqual([e.sector for e in d.read()[0]], [L.DATA, NEW, 0x8C0000, 0x900000, NEW + 0x5000])
        self.assertEqual(d.rx(22, b"\3\0")[0], 0)

    def test_the_end_of_the_device(self):
        d = self.dn2(MemDrive({NEW: dws5(), NEW + 8: dws5()}))
        self.assertEqual(self.find(d, 0x1000000)[1], [(NEW, 0x1000000)])
        self.assertEqual(self.find(d, 61_120_512)[1], [(NEW, END)])       # Digiwerk uses no more of a larger one
        self.assertEqual((self.find(d, NEW), d.reads), ((0, []), [(OLD, 1), (OLD + 48, 1)]))
        self.assertEqual((self.find(d, OLD), d.reads), ((0, []), []))

    def test_the_entry_alone(self):
        """by the sum 1 Digiwerk gives it or by its name: tables, though nothing is left of their superblock"""
        t = entry(NEW, 0x5000 * 256, name="ANY NAME")
        ones = L.Entry(0, NEW, 0x500000, 1.0, 1, 0, 1, 0x5000, "ANY NAME")
        named = L.Entry(0, NEW, 0x500000, 1.0, 1, 0, 5, 0x5000, L.TABLES_NAME)
        self.assertEqual([L.tables_entry(e) for e in (ones, named)], [True, True])
        d = self.dn2(MemDrive({}))

        def put(e, total, name):
            return e[:16] + struct.pack("<I", total) + e[20:24] + name.ljust(36, b"\0") + e[60:]

        for total, name, yes in ((1, b"X", 1), (5, L.TABLES_NAME.encode(), 1), (5, L.TABLES_NAME[:-1].encode(), 0), (0, b"", 0), (0x101, b"", 0)):
            self.assertEqual(d.so.mt_foreign_entry(put(t, total, name)), yes, (total, name))
        self.assertEqual(d.so.mt_foreign_entry(put(t, 1, b"")[:20] + b"\1\x50\0\0" + bytes(40)), 0)
        idx = own_index(NEW, own(1, 0x8C0000, 4), own(2, 0x2A00000, 4))
        for s in ({}, {NEW: bytes(8) + dws5()[8:]}):
            d = self.dn2(MemDrive(s | idx))
            self.assertEqual(self.find(d, spans=[(NEW, NEW + 0x5000)], named=NEW),
                             (ENTERED | NEW_BIT, [(0x8C0000, 0x8C0010), (0x2A00000, 0x2A00010)]))
            self.assertEqual(L.foreign(d.d, DEVICE, [ones]), [(0x8C0000, 0x8C0010), (0x2A00000, 0x2A00010)])
        d = self.dn2(MemDrive({} | idx), bad=(NEW, NEW + 8))
        self.assertEqual(self.find(d, spans=[(NEW, NEW + 0x5000)], named=NEW)[0], ENTERED | NEW_BIT | UNREAD)

    def test_more_than_the_list_holds(self):
        """32 places; past them the ranges grow: everything of theirs stays inside, and little else"""
        r = random.Random(3)
        for n in (1, 31, 32, 33, 200, 2000):
            firsts = sorted(r.sample(range(0x8C0000, 0x2A00000, 0x100), n))
            r.shuffle(firsts)
            rows = [(k, a, 256 * r.randint(1, 0x90)) for k, a in enumerate(firsts)]
            d = self.dn2(MemDrive({NEW: dws5()} | own_index(NEW, *(own(*x) for x in rows))))
            _, got = self.find(d, spans=[(NEW, NEW + 0x5000)], big=0x8000)
            want = L.foreign(d.d, DEVICE, [L.Entry(0, NEW, 0, 1.0, 1, 0, 1, 0x5000, "")])
            self.assertTrue(all(any(lo <= a and z <= hi for lo, hi in got) for a, z in want), n)
            if n <= 32:
                self.assertEqual(got, want)

    def test_a_nearly_full_library_with_more_than_the_list_holds(self):
        """300 samples of theirs without an entry, 32 places: sends take what is still free, then are refused (2); no write ever
        touches one of theirs"""
        r = random.Random(4)
        rows = [(k, 0x8C0000 + 0x40 * k, 256 * 16 * r.randint(1, 3)) for k in range(300)]
        theirs = [(a, a + n // 256) for _, a, n in rows]
        end = L.ceiling(DEVICE) - 40
        runs = [(L.DATA, NEW), (NEW + 0x5000, 0x8C0000), (theirs[-1][1], 0x1800000), (0x1800000, end)]
        full = {k: entry(a, (z - a) * 128, 0, body=b"-") for k, (a, z) in enumerate(runs)}
        full[4] = entry(NEW, 0x5000 * 256, name="TABLES")
        d = self.dn2(image(full, extra={NEW: dws5(), NEW + 8: dws5()} | own_index(NEW, *(own(*x) for x in rows))))
        sent = 0
        while (st := d.send(b"S%d" % sent, bytes(512 * 16))) == 0:
            sent += 1
            self.assertLess(sent, 1000)
        self.assertEqual(st, 2)
        self.assertGreaterEqual(sent, 2)                                  # (the 40 sectors at the end)
        taken = [(e.sector, e.sector + e.sectors) for e in d.read()[0]][5:]
        self.assertEqual(len(taken), sent)
        for a, n in [(a, z - a) for a, z in taken] + d.log:
            self.assertFalse([x for x in theirs if a < x[1] and x[0] < a + n], hex(a))

    def outside(self, d: Dn2, keep):
        self.assertFalse([a for a, n in d.log if a < keep[1] and a + n > keep[0]])

    def test_the_library_places_nothing_there(self):
        """samples up to the first sector of theirs, the next one refused (2) unless there is room behind"""
        for name, (s, bad, _found, keep) in CASES.items():
            if keep == (0, 0):
                continue
            with self.subTest(name):
                full = {0: entry(L.DATA, (keep[0] - 3 - L.DATA) * 128, 0, body=b"-")}
                d = self.dn2(image(full, extra=dict(s)), bad=bad)
                self.assertEqual(d.send(b"FITS", bytes(1536)), 0)
                behind = keep[1] < L.ceiling(DEVICE)
                self.assertEqual(d.send(b"MORE", bytes(512)), 0 if behind else 2)
                self.assertEqual([e.sector for e in d.read()[0]][1:], [keep[0] - 3] + [keep[1]] * behind)
                self.outside(d, keep)

    def test_a_sample_already_there_is_read_and_deleted_not_written(self):
        body = bytes(range(256)) * 2
        d = self.dn2(image({0: entry(NEW + 0x1000, 256, body=body)}, extra={NEW: dws5(), NEW + 0x1000: body}))
        p = ctypes.create_string_buffer(512)
        self.assertEqual((d.so.mt_lib_frames(d.l, 0, 0, 512, p), p.raw), (0, body))
        self.assertEqual(d.rx(22, b"\0\0")[0], 0)
        self.assertEqual(d.log, [(L.INDEX, 1)])

    def test_read_again_when_the_library_is(self):
        """a read that failed once, or a library that is gone or new, counts only until the next mt_lib_read"""
        d = self.dn2(image({0: entry(L.DATA, (OLD - L.DATA) * 128, 0, body=b"-")}), bad=(NEW,))
        self.assertEqual(d.send(b"A", bytes(4)), 2)
        d.bad.clear()
        for _ in range(8):                                              # (no slot of the four is used up)
            d.so.mt_lib_read(d.l)
        self.assertEqual(d.send(b"A", bytes(4)), 0)
        d.d.s[OLD + 48] = DWS4
        d.so.mt_lib_read(d.l)
        self.assertEqual((d.send(b"B", bytes(4)), d.read()[0][-1].sector), (0, NEW))
        for k in range(4):
            self.assertEqual(d.so.mt_lib_keep(d.l, 0x900000 + k, 0x900001 + k), 0)
        self.assertEqual(d.so.mt_lib_keep(d.l, 1, 2), 1)

    def test_none_there_every_write_as_before(self):
        """without one: the sectors written are those the search in Python gives, samples across both ranges"""
        d, r = self.dn2(image({0: entry(L.DATA, (OLD - 5 - L.DATA) * 128, 0, body=b"-"),
                               1: entry(OLD + 60, (NEW - 5 - OLD - 60) * 128, 0, body=b"-")})), random.Random(2)
        for i in range(60):
            n = r.randint(1, 30)
            at = L.free_run(d.read()[0], n, L.ceiling(DEVICE))
            self.assertEqual(d.send(b"S%d" % i, bytes(512 * n)), 0)
            self.assertEqual(d.read()[0][-1].sector, at)

    def test_power_cut_beside_one(self):
        s = {OLD: DWS4, NEW: dws5(1), NEW + 8: dws5(1)}
        for cut in range(12):
            d = self.dn2(image({0: entry(L.DATA, (OLD - 300 - L.DATA) * 128, 0, body=b"-")}, extra=dict(s)))
            d.cut = cut
            st = d.send(b"NEW", bytes(300 * 512))
            self.outside(d, (OLD, END))
            self.assertEqual({k: d.d.s[k] for k in s}, s)
            self.assertEqual(len(d.read()[0]), 1 + (st == 0))
        self.assertEqual(st, 0)


if __name__ == "__main__":
    unittest.main()
