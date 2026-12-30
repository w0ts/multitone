"""The records' cells (kit/csrc/mtdata/cell.c, format DN2W) built for this computer, on a +Drive in memory: the cells mtkit makes,
collisions, every full place, a failed read or write, a power cut."""
from __future__ import annotations

import ctypes
import pathlib
import shutil
import subprocess
import tempfile
import unittest

from mtkit import mtdata as M

SRC = pathlib.Path(__file__).resolve().parents[2] / "kit/csrc/mtdata"
IO = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint8))


class Io(ctypes.Structure):
    _fields_ = [("read", IO), ("write", IO)]


class Link(ctypes.Structure):
    _fields_ = [(n, ctypes.c_uint32) for n in ("h0", "h1", "len", "version")]


class Drive:
    def __init__(self):
        self.s, self.bad, self.badw, self.torn, self.log = {}, set(), set(), None, []
        self.io = Io(IO(self.read), IO(self.write))

    def read(self, s, b):
        if s in self.bad:
            return -1
        ctypes.memmove(b, self.s.get(s, bytes(512)), 512)
        return 0

    def write(self, s, b):
        if s in self.badw:
            return -1
        self.log.append(s)
        v = ctypes.string_at(b, 512)
        self.s[s] = v if self.torn is None else v[:self.torn].ljust(512, b"\xff")
        return 0


def record(n: int) -> bytes:
    return M.tlv({0x10: n.to_bytes(4, "big"), 0x11: bytes(n % 60)})


class Cells(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
        if cc is None:
            raise RuntimeError("test_cell_c needs a host C compiler (cc)")
        d = pathlib.Path(tempfile.mkdtemp(prefix="mtcell-"))
        subprocess.run([cc, "-std=gnu11", "-Wall", "-Wextra", "-Werror", "-O2", "-fsanitize=undefined", "-fno-sanitize-recover=all", "-shared", "-fPIC", "-o",
                        str(d / "c.so"), *(str(SRC / f) for f in ("cell.c", "record.c", "stamp.c"))], check=True)
        cls.so = ctypes.CDLL(str(d / "c.so"))
        shutil.rmtree(d)

    def write(self, d, rec, kind=1, version=1):
        k, a, b = Link(), ctypes.create_string_buffer(512), ctypes.create_string_buffer(512)
        return self.so.mt_cell_write(ctypes.byref(d.io), kind, rec, len(rec), version, a, b, ctypes.byref(k)), k

    def read(self, d, k):
        b = ctypes.create_string_buffer(512)
        r = self.so.mt_cell_read(ctypes.byref(d.io), ctypes.byref(k), b)
        return r, b.raw[20:20 + k.len]

    def test_the_cell_is_the_one_every_member_writes(self):
        d = Drive()
        for n, (kind, rec, version) in enumerate(((1, record(5), 1), (5, M.tlv({1: M.tlv({2: bytes(40)})}), 2))):
            r, k = self.write(d, rec, kind, version)
            self.assertEqual((r, len(d.log)), (1, n + 1))
            self.assertEqual(d.s[M.CELL0 + k.h0 % M.CELLS], M.cell_make(kind, rec, version))
            self.assertEqual((k.h0, k.h1), M.record_hash(rec))
            self.assertEqual(self.read(d, k), (1, rec))
            self.assertEqual(self.write(d, rec, kind, version)[0], 1)
            self.assertEqual(len(d.log), n + 1)                             # there already: not written again

    def full(self, d, h0, n):
        """N other whole cells from H0's place on"""
        for i in range(n):
            d.s[M.CELL0 + (h0 % M.CELLS + i) % M.CELLS] = M.cell_make(1, record(1000 + i), 1)

    def test_a_full_place_the_next_and_none(self):
        for n, want in ((1, 1), (63, 1), (64, 0)):
            d, rec = Drive(), record(7)
            h0 = M.record_hash(rec)[0]
            self.full(d, h0, n)
            was = dict(d.s)
            r, k = self.write(d, rec)
            self.assertEqual((r, d.log), (want, [M.CELL0 + (h0 + n) % M.CELLS] if want else []))
            self.assertEqual(self.read(d, k)[0], want)
            self.assertEqual({s: d.s[s] for s in was}, was)

    def test_what_is_not_there_or_not_whole(self):
        d, rec = Drive(), record(9)
        _, k = self.write(d, rec)
        at = M.CELL0 + k.h0 % M.CELLS
        good = d.s[at]
        for i in (0, 4, 6, 9, 13, 19, 25, 300, 510):
            d.s[at] = good[:i] + bytes([good[i] ^ 4]) + good[i + 1:]
            self.assertEqual(self.read(d, k)[0], 0, i)
        d.s[at] = good
        self.assertEqual(self.read(d, Link(k.h0, k.h1, k.len + 1, 1))[0], 0)
        self.assertEqual(self.read(Drive(), k)[0], 0)
        wrong = bytearray(good)                                             # a whole cell whose record is not its hash's
        wrong[24] ^= 1
        wrong[508:] = M.cell_check(bytes(wrong)).to_bytes(4, "big")
        d.s[at] = bytes(wrong)
        self.assertEqual(self.read(d, k)[0], 0)

    def test_a_drive_that_fails(self):
        d, rec = Drive(), record(11)
        at = M.CELL0 + M.record_hash(rec)[0] % M.CELLS
        for bad in (d.bad, d.badw):
            bad.add(at)
            self.assertEqual((self.write(d, rec)[0], d.log), (-1, []))
            bad.clear()
        r, k = self.write(d, rec)
        d.bad.add(at)
        self.assertEqual((r, self.read(d, k)[0], self.write(d, rec)[0]), (1, -1, -1))

    def test_a_power_cut_in_the_write(self):
        """a torn cell reads as no cell and is left as it lies (it could be anyone's, damaged): the same record goes behind it"""
        for torn in (0, 16, 200, 511):
            d, rec = Drive(), record(13)
            d.torn = torn
            _, k = self.write(d, rec)
            self.assertEqual(self.read(d, k)[0], 0)
            d.torn = None
            self.assertEqual(self.write(d, rec)[0], 1)
            self.assertEqual((self.read(d, k), len(set(d.log))), ((1, rec), 1 + (torn >= 4)))

    def test_a_damaged_or_later_cell_is_not_free(self):
        """nothing is written there, and what is filed behind it in the same stretch is still found"""
        for what in ("later", "a bit of its check", "a bit of its magic", "two of its magic"):
            d, rec = Drive(), record(15)
            at = M.CELL0 + M.record_hash(rec)[0] % M.CELLS
            c = bytearray(M.cell_make(1, record(1), 1))
            for i, x in {"later": ((4, 3),), "a bit of its check": ((509, 1),), "a bit of its magic": ((2, 8),), "two of its magic": ((0, 1), (3, 64))}[what]:
                c[i] ^= x
            if what == "later":
                c[508:] = M.cell_check(bytes(c)).to_bytes(4, "big")
            d.s[at] = bytes(c)
            r, k = self.write(d, rec)
            self.assertEqual((r, d.s[at], d.log, self.read(d, k)), (1, bytes(c), [at + 1], (1, rec)), what)
        for free in (bytes(512), b"\xff" * 512, b"DN2B".ljust(512, b"\1")):       # (DN2B: the bank lists there before the cells)
            d.s[at], d.log = free, []
            self.assertEqual((self.write(d, rec)[0], d.log), (1, [at]))

    def test_what_is_no_record_is_refused(self):
        d = Drive()
        for rec, kind, version in ((b"", 1, 1), (b"\0\x10", 1, 1), (record(3) + b"\0", 1, 1), (record(3), 0, 1), (record(3), 6, 1), (record(3), 1, 3)):
            self.assertEqual(self.write(d, rec, kind, version)[0], 0, (rec, kind, version))
        self.assertEqual(d.log, [])


if __name__ == "__main__":
    unittest.main()
