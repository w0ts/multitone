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
OLD_BIT, NEW_BIT, UNREAD = 1, 2, 4


def dws5(took: int = 0, version: int = 5) -> bytes:
    b = b"DWS5" + struct.pack(">2I", version, took) + bytes(496)
    return b + struct.pack(">I", zlib.crc32(b))


def torn(b: bytes) -> bytes:
    return b[:300] + bytes(212)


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


class Foreign(unittest.TestCase):
    def dn2(self, *a, **k) -> Dn2:
        d = Dn2(*a, **k)
        self.addCleanup(d.close)
        return d

    def find(self, d: Dn2, sectors: int = DEVICE) -> tuple[int, tuple[int, int]]:
        d.so.mt_foreign_find.restype = U32
        buf, r = ctypes.create_string_buffer(512), (U32 * 2)()
        d.reads.clear()
        return d.so.mt_foreign_find(RD(d.rd), U32(sectors), buf, r), tuple(r)

    def test_what_is_found(self):
        for name, (s, bad, found, keep) in CASES.items():
            with self.subTest(name):
                d = self.dn2(MemDrive(dict(s)), bad=bad)
                self.assertEqual(self.find(d), (found, keep))
                self.assertEqual(d.reads, [(OLD, 1), (OLD + 48, 1), (NEW, 1), (NEW + 8, 1)])
                self.assertEqual(d.writes, 0)
                if not bad:
                    self.assertEqual(L.foreign(d.d, DEVICE) or (0, 0), keep)

    def test_the_end_of_the_device(self):
        d = self.dn2(MemDrive({NEW: dws5(), NEW + 8: dws5()}))
        self.assertEqual(self.find(d, 0x1000000)[1], (NEW, 0x1000000))
        self.assertEqual(self.find(d, 61_120_512)[1], (NEW, END))       # Digiwerk uses no more of a larger one
        self.assertEqual((self.find(d, NEW), d.reads), ((0, (0, 0)), [(OLD, 1), (OLD + 48, 1)]))
        self.assertEqual((self.find(d, OLD), d.reads), ((0, (0, 0)), []))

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
