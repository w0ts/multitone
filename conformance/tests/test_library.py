"""The shared sample library's reader and checks (mtkit/library.py, spec/sample-library.md), on images made here."""
from __future__ import annotations

import pathlib
import struct
import sys
import unittest
import zlib

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from mtkit import library as L
from mtkit.drive import MemDrive
from mtkit.guest import FAIL, INFO, PASS


def entry(sector, frames, fmt=1, folder=0, name="KICK", body=None, sectors=None) -> bytes:
    n = frames * L.FRAME_BYTES.get(fmt, 4)
    sectors = (n + 511) // 512 if sectors is None else sectors
    lo, hi = (folder, 0) if folder < 128 else (0, folder)
    e = struct.pack("<IIfBBBBII", sector, frames, 1.0, fmt, lo, hi, 0, zlib.adler32(body or bytes(n)), sectors)
    e += name.encode().ljust(36, b"\0")
    return e + struct.pack("<I", zlib.adler32(e) ^ 0x4C494245)


def folder(name, tag=0) -> bytes:
    return name.encode().ljust(31, b"\0") + bytes([tag])


def image(entries=None, folders=None, ext=True, more=True, extra=None) -> MemDrive:
    s = {L.LIB: L.header(L.MAGIC, L.CAP_LO)}
    if ext:
        s[L.EXT] = L.header(L.MAGIC_X, L.CAP)
    if more:
        s[L.FOLD_HI], s[L.FOLD_H2] = L.header(L.MAGIC_F, 128), L.header(L.MAGIC_F, 224)

    def put(sector, at, b):
        old = bytearray(s.get(sector, bytes(512)))
        old[at:at + len(b)] = b
        s[sector] = bytes(old)
    for k, e in (entries or {}).items():
        put(L.INDEX + k // 8 if k < 2048 else L.EXT + 1 + (k - 2048) // 8, 64 * (k % 8), e)
    for k, f in {0: folder("INCOMING"), 1: folder("RECORDED"), **(folders or {})}.items():
        base = L.FOLDERS_LO if k < 64 else L.FOLD_HI + 1 - 4 if k < 128 else L.FOLD_H2 + 1 - 8
        put(base + k // 16, 32 * (k % 16), f)
    s.update(extra or {})

    return MemDrive(s)


class Library(unittest.TestCase):
    def test_no_library(self):
        d = image()
        d.s[L.LIB] = d.s[L.FOLDERS_LO] = bytes(512)
        self.assertIsNone(L.read_library(d))
        self.assertEqual([r.status for r in L.check_library(d)], [INFO])

    def test_entries_and_folders(self):
        d = image({0: entry(L.DATA, 300), 2047: entry(L.DATA + 2, 10, 2, 5, "PAD"),
                   2048: entry(L.DATA + 3, 9, 0, 200, "FAR")},
                  {5: folder("DRUMS"), 70: folder("SUB", 0x85), 200: folder("DEEP", 0x80 | 70), 201: folder("IN", 200 - 127)})
        entries, folders = L.read_library(d)
        self.assertEqual([(e.index, e.name, e.folder, e.sectors) for e in entries],
                         [(0, "KICK", 0, 2), (2047, "PAD", 5, 1), (2048, "FAR", 200, 1)])
        self.assertEqual({k: f.parent for k, f in folders.items()}, {0: -1, 1: -1, 5: -1, 70: 5, 200: 70, 201: 200})
        self.assertEqual([r.status for r in L.check_library(d)], [PASS])

    def test_an_older_library_has_no_second_parts(self):
        d = image({0: entry(L.DATA, 300), 3000: entry(L.DATA + 2, 300)}, {70: folder("SUB")}, ext=False, more=False)
        entries, folders = L.read_library(d)
        self.assertEqual([e.index for e in entries], [0])
        self.assertEqual(sorted(folders), [0, 1])

    def test_a_damaged_header_is_a_fault(self):
        """wrong or blank over records that count; with none behind it, it was never made"""
        for at in (L.LIB, L.EXT, L.FOLD_HI, L.FOLD_H2):
            for h in (b"\1" + bytes(511), b"\xff" * 512, bytes(512)):
                d = image({0: entry(L.DATA, 300), 2048: entry(L.DATA + 9, 1)}, {64: folder("A"), 128: folder("B")})
                d.s[at] = h
                self.assertIn(f"the header at {at:#x} is damaged", [r.text for r in L.check_library(d) if r.status == FAIL])
                d = image(extra={at: h, L.FOLDERS_LO: bytes(512)})
                self.assertNotIn(FAIL, [r.status for r in L.check_library(d)])

    def test_a_torn_entry_is_free(self):
        torn = bytearray(entry(L.DATA, 300))
        torn[30] ^= 1
        self.assertEqual(L.read_library(image({4: bytes(torn)}))[0], [])

    def test_folder_loops_and_depth_end_at_the_top(self):
        chain = {10 + k: folder(f"F{k}", 0x80 | (9 + k) if k else 0) for k in range(8)}
        _, f = L.read_library(image(folders={**chain, 30: folder("A", 0x80 | 31), 31: folder("B", 0x80 | 30),
                                             32: folder("C", 0x80 | 32), 33: folder("D", 0x80 | 60)}))
        self.assertEqual((f[32].parent, f[33].parent), (-1, -1))
        for k in f:
            p, n = f[k].parent, 1
            while p >= 0:
                p, n = f[p].parent, n + 1
                self.assertLessEqual(n, L.DEPTH)

    def test_a_folder_without_its_name_is_incoming(self):
        self.assertEqual(L.read_library(image({0: entry(L.DATA, 5, folder=150)}))[0][0].folder, 0)

    def test_faults(self):
        d = image({0: entry(L.DATA, 3000, name="A"), 1: entry(L.DATA + 4, 10, name="B"),
                   2: entry(L.DATA + 100, 10, sectors=9), 3: entry(L.DATA + 200, 10, 7)})
        text = " ".join(r.text for r in L.check_library(d) if r.status == FAIL)
        for word in ("share sectors", "are not 9 sectors", "format 0x7"):
            self.assertIn(word, text)

    def test_changed_frames(self):
        body = bytes(range(200))
        good = image({0: entry(L.DATA, 100, body=body)}, extra={L.DATA: body.ljust(512, b"\0")})
        self.assertEqual([r.status for r in L.check_library(good, True)], [PASS])
        bad = image({0: entry(L.DATA, 100, body=body)}, extra={L.DATA: bytes(512)})
        self.assertIn(FAIL, [r.status for r in L.check_library(bad, True)])

    def test_digiwerk_on_the_same_card(self):
        dw = {L.NEW_AT: b"DWS5".ljust(512, b"\0")}
        clear = L.check_library(image({0: entry(L.DATA, 300)}, extra=dw))
        self.assertEqual([r.status for r in clear], [PASS, INFO])
        hit = L.check_library(image({0: entry(L.NEW_AT - 1, 300, name="LONG")}, extra=dw))
        self.assertEqual(hit[-1].status, FAIL)
        self.assertIn("LONG", hit[-1].text)

    def test_free_run(self):
        es, _ = L.read_library(image({0: entry(L.DATA, 256), 1: entry(L.DATA + 3, 256), 2: entry(L.DATA + 10, 256, 0x4C)}))
        self.assertEqual(L.free_run(es, 2, 1 << 25), L.DATA + 1)
        self.assertEqual(L.free_run(es, 6, 1 << 25), L.DATA + 4)
        self.assertEqual(L.free_run(es, 7, 1 << 25), L.DATA + 11)
        self.assertIsNone(L.free_run(es, 7, L.DATA + 12))
        self.assertEqual(L.free_run(es, 6, 1 << 25, ((L.DATA + 5, L.DATA + 40),)), L.DATA + 40)
        self.assertEqual(L.ceiling(48_340_992), 0x2C1A000)


if __name__ == "__main__":
    unittest.main()
