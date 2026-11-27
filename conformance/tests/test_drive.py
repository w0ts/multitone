"""check.py --drive (mtkit/drive.py): Multitone's records read from a +Drive image, each reported valid or invalid.
The images are made here, sector by sector, from the specs. No firmware file and no DN2 needed.

    python3 -m unittest discover -s conformance/tests
"""
from __future__ import annotations

import pathlib
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib

KIT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(KIT))

from mtkit import drive as D                    # (the kit's package; the path is set just above)
from mtkit import mtdata as M
from mtkit import slot as sl
from mtkit.guest import FAIL, INFO, PASS

from test_mtdata import STOCK, WISHES, bank_header, project, slot_head


def root(pick=1, pending=1, tries=0, flags=1) -> bytes:
    body = struct.pack(">7I", D.ROOT_MAGIC, 1, pick, pending, tries, 0, flags)
    return body + struct.pack(">I", zlib.crc32(body))


def fw_slot(sectors: dict, n: int, cont: bytes, name: str) -> None:
    at = D.ROOT_SECTOR + n * D.FW_PART
    sectors[at] = sl.header_v1(cont, name)
    for k in range(0, len(cont), 512):
        sectors[at + 1 + k // 512] = cont[k:k + 512]


def home(sectors: dict, kind: int, rec: bytes, version: int, past: int = 0) -> int:
    """a cell filed where a lookup finds it (PAST cells after its first place)"""
    h0, _ = M.record_hash(rec)
    at = M.CELL0 + (h0 % M.CELLS + past) % M.CELLS
    sectors[at] = M.cell_make(kind, rec, version)
    return at


def by(results, check: str):
    return [r for r in results if r.check == check]


def statuses(results, prefix: str) -> list[str]:
    return [r.status for r in results if r.check.startswith(prefix)]


class Root(unittest.TestCase):
    def test_root(self):
        self.assertEqual(by(D.check_root(D.MemDrive({D.ROOT_SECTOR: root()})), "root")[0].status, PASS)
        res = D.check_root(D.MemDrive({D.ROOT_SECTOR: root(flags=1)}))                  # an older build's bit 0
        self.assertEqual([r.status for r in res], [PASS, INFO])
        self.assertIn("withdrawn 2026-11-27", res[1].text)
        self.assertEqual([r.status for r in D.check_root(D.MemDrive({D.ROOT_SECTOR: root(flags=0)}))], [PASS])
        self.assertEqual(D.check_root(D.MemDrive({}))[0].status, INFO)                  # none written
        bad = bytearray(root())
        bad[9] ^= 1
        self.assertEqual(D.check_root(D.MemDrive({D.ROOT_SECTOR: bytes(bad)}))[0].status, FAIL)
        self.assertIn("not in the image", D.check_root(D.MemDrive({}, lo=0x5D8000))[0].text)

    def test_firmware_slots(self):
        s: dict = {}
        fw_slot(s, 1, bytes(range(256)) * 5, "GOOD")
        fw_slot(s, 2, bytes(range(256)) * 5, "BAD")
        s[D.ROOT_SECTOR + 2 * D.FW_PART + 2] = b"\x01" * 512                           # its payload changed
        res = D.check_fw_slots(D.MemDrive(s))
        self.assertEqual([(r.check, r.status) for r in res], [("fw-slot 1", PASS), ("fw-slot 2", FAIL)])


class Stamps(unittest.TestCase):
    def ws(self, tie: int, ksec: bytes, a: bytes | None = None, b: bytes | None = None):
        s = {M.STAMP_WS: M.stamp_sector(tie, ksec), M.WS_BANK_A: a if a is not None else bank_header(),
             M.WS_BANK_B: b if b is not None else bytes(512)}
        return D.check_ws_stamp(D.MemDrive(s))[0]

    def test_working_stamp(self):
        ks = M.kernel_section(WISHES, (0, 50), [3])
        r = self.ws(M.WS_BANK_A, ks)
        self.assertEqual(r.status, PASS)
        self.assertIn("w0ts . Wishes . 0.72.1", r.text)
        self.assertIn("types 0, 50", r.text)
        self.assertEqual(self.ws(M.WS_BANK_B, ks).status, INFO)                          # stock reads bank A
        self.assertEqual(self.ws(0x12345, ks).status, FAIL)                              # neither bank
        self.assertEqual(self.ws(M.WS_BANK_A, M.tlv({4: bytes(16)})).status, FAIL)       # no LAST
        broken = bytearray(M.stamp_sector(M.WS_BANK_A, ks))
        broken[30] ^= 1
        self.assertEqual(D.check_ws_stamp(D.MemDrive({M.STAMP_WS: bytes(broken)}))[0].status, FAIL)
        self.assertEqual(D.check_ws_stamp(D.MemDrive({}))[0].status, INFO)              # no stamp

    def test_unsaved(self):
        h = bytearray(bank_header())
        h[0x3E] = 1                                     # (outside the 12 words the sum covers here)
        self.assertIn("unsaved", self.ws(M.WS_BANK_A, M.kernel_section(STOCK), a=bytes(h)).text)

    def test_slot_stamps(self):
        h = slot_head()
        ks = M.kernel_section(WISHES, (50,))
        s = {M.slot_sector(5): h, M.STAMP_WS + 1 + 5: M.stamp_sector(zlib.crc32(h), ks),
             M.slot_sector(6): h, M.STAMP_WS + 1 + 6: M.stamp_sector(zlib.crc32(h) ^ 1, ks),
             M.STAMP_WS + 1 + 7: M.stamp_sector(0, ks),
             M.slot_sector(8): h, M.STAMP_WS + 1 + 8: M.stamp_sector(zlib.crc32(h), M.tlv({3: b"short"}))}
        res = D.check_slot_stamps(D.MemDrive(s))
        self.assertEqual([(r.check, r.status) for r in res],
                         [("stamp-s5", PASS), ("stamp-s6", INFO), ("stamp-s7", INFO), ("stamp-s8", FAIL)])


class Cells(unittest.TestCase):
    def test_valid_cells_and_project_stamps(self):
        s: dict = {}
        home(s, 1, M.tlv({0x10: b"routes"}), 1)
        settings = M.tlv({1: project(STOCK, (0, 1), [3]), 3: M.tlv({0x10: b"abc"})})
        home(s, 5, settings, 2)
        home(s, 2, M.tlv({0x20: b"kit"}), 1, past=63)                                   # the last a lookup reaches
        res = D.check_cells(D.MemDrive(s))
        self.assertEqual([r.status for r in res], [PASS, PASS])
        self.assertIn("Elektron . DN2 . 1.12", res[0].text)
        self.assertIn("3 valid cells (1 sound, 1 kit, 1 project settings), 1 project stamps, 0 invalid", res[-1].text)
        every = D.check_cells(D.MemDrive(s), every=True)
        self.assertEqual(len(every), 4)

    def invalid(self, sector: int, p: bytes) -> str:
        probs, _, _ = D.cell_problems(sector, p)
        self.assertTrue(probs)
        return "; ".join(probs)

    def test_invalid_cells(self):
        rec = M.tlv({0x10: b"abc"})
        h0, _ = M.record_hash(rec)
        at = M.CELL0 + h0 % M.CELLS
        good = M.cell_make(1, rec, 1)
        self.assertEqual(D.cell_problems(at, good)[0], [])
        self.assertIn("no lookup reaches it", self.invalid(M.CELL0 + (h0 % M.CELLS + 64) % M.CELLS, good))
        torn = bytearray(good)
        torn[30] ^= 1
        self.assertIn("check does not match", self.invalid(at, bytes(torn)))

        def remake(p: bytearray) -> bytes:
            struct.pack_into(">I", p, 508, M.cell_check(p))
            return bytes(p)
        wrong = bytearray(good)
        wrong[8] ^= 1
        self.assertIn("xxHash32", self.invalid(at, remake(wrong)))
        kind = bytearray(good)
        kind[5] = 9
        self.assertIn("kind 9", self.invalid(at, remake(kind)))

        alone = M.tlv({3: rec})                                         # an envelope with section 3 alone
        h0b, _ = M.record_hash(alone)
        self.assertIn("spelt as version 1", self.invalid(M.CELL0 + h0b % M.CELLS, M.cell_make(1, alone, 2)))

        sound = M.tlv({1: project(STOCK), 3: rec})                      # a stamp in a sound's record
        self.assertIn("outside a project settings", self.invalid(M.CELL0 + M.record_hash(sound)[0] % M.CELLS,
                                                                  M.cell_make(1, sound, 2)))
        unnamed = M.tlv({1: project(STOCK), 3: rec})                    # USES misses section 3
        self.assertIn("does not name section 3", self.invalid(M.CELL0 + M.record_hash(unnamed)[0] % M.CELLS,
                                                               M.cell_make(5, unnamed, 2)))
        must = M.tlv({1: project(STOCK, secs=[3]), 3: M.tlv({0x8010: b"m"})})
        self.assertIn("MUST here", self.invalid(M.CELL0 + M.record_hash(must)[0] % M.CELLS,
                                                M.cell_make(5, must, 2)))

    def test_counted_and_capped(self):
        s: dict = {}
        torn = bytearray(M.cell_make(1, b"\x00\x10\x00\x01x", 1))
        torn[30] ^= 1
        for k in range(D.FAIL_LINES + 5):
            s[M.CELL0 + 1000 + k] = bytes(torn)
        s[M.CELL0 + 5] = b"junk".ljust(512, b"\x01")
        res = D.check_cells(D.MemDrive(s))
        self.assertEqual(len([r for r in res if r.status == FAIL]), D.FAIL_LINES + 1)
        self.assertIn("1 sectors of other bytes", res[-1].text)


class CheckPy(unittest.TestCase):
    """check.py --drive on dump files: Multitone's part (root, stamps) and the cells, each at its own base"""

    def run_check(self, path: pathlib.Path, base: int) -> tuple[int, str]:
        r = subprocess.run([sys.executable, str(KIT / "check.py"), "--drive", str(path), "--base", hex(base)],
                           capture_output=True, text=True)
        return r.returncode, r.stdout

    def test_dumps(self):
        with tempfile.TemporaryDirectory() as tmp:
            part = pathlib.Path(tmp) / "mt.bin"
            sectors = {D.ROOT_SECTOR: root(), M.STAMP_WS: M.stamp_sector(M.WS_BANK_A, M.kernel_section(STOCK))}
            img = bytearray(0x83 * 512)
            for s, b in sectors.items():
                img[(s - D.ROOT_SECTOR) * 512:(s - D.ROOT_SECTOR) * 512 + len(b)] = b
            part.write_bytes(bytes(img))
            rc, out = self.run_check(part, D.ROOT_SECTOR)
            self.assertEqual(rc, 0, out)
            self.assertIn("PASS  root", out)
            self.assertIn("PASS  ws-stamp", out)                # (the banks are not in this dump)
            self.assertIn("INFO  cells", out)
            self.assertIn("every record found is valid", out)

            cells = pathlib.Path(tmp) / "cells.bin"
            s: dict = {}
            home(s, 5, M.tlv({1: project(WISHES, (50,))}), 2)
            bad = home(s, 1, M.tlv({0x10: b"x"}), 1)
            s[bad] = s[bad][:300] + b"\xEE" + s[bad][301:]
            with open(cells, "wb") as f:                         # sparse: only the cells written
                f.truncate(M.CELLS * 512)
                for at, b in s.items():
                    f.seek((at - M.CELL0) * 512)
                    f.write(b)
            rc, out = self.run_check(cells, M.CELL0)
            self.assertEqual(rc, 1, out)
            self.assertIn("project stamp: LAST w0ts . Wishes . 0.72.1", out)
            self.assertIn("1 valid cells (1 project settings), 1 project stamps, 1 invalid", out)
            self.assertIn("invalid records found", out)

    def test_nothing_to_check(self):
        r = subprocess.run([sys.executable, str(KIT / "check.py")], capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)


if __name__ == "__main__":
    unittest.main()
