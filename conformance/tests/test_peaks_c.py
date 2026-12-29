"""The kit's stored sample analysis (kit/csrc/mtdata/peaks.c, DN2Y, spec/sample-analysis.md), built for this computer, over a
model +Drive: what it writes is the spec's record; torn, foreign and other samples' records are never used."""
from __future__ import annotations

import ctypes
import pathlib
import shutil
import struct
import subprocess
import tempfile
import unittest
import zlib

ROOT = pathlib.Path(__file__).resolve().parents[2]
U32, I, P = ctypes.c_uint32, ctypes.c_int, ctypes.c_void_p
AT, END, BYTES = 0x5F0000, 0x5FC001, 0x31600
RW, FLAG = ctypes.CFUNCTYPE(I, U32, U32, P), ctypes.CFUNCTYPE(I)
LIVE, REV = ctypes.CFUNCTYPE(I, U32, ctypes.POINTER(U32)), ctypes.CFUNCTYPE(I, ctypes.POINTER(U32))
H, H2 = 0x12345679, 0x12345679 + (16384 << 1)           # the same bucket


class Host(ctypes.Structure):
    _fields_ = [("read", RW), ("write", RW), ("up", FLAG), ("free_range", FLAG), ("idle", FLAG), ("live", LIVE), ("live_rev", REV)]


class State(ctypes.Structure):
    _fields_ = [(n, I) for n in ("state", "hits", "misses", "puts", "bad", "swept", "sweeps", "fails", "fresh", "tries", "sw",
                                 "at", "sw_at", "sw_rev", "sw_done", "sw_wait")]


def build() -> ctypes.CDLL:
    cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
    if cc is None:
        raise RuntimeError("test_peaks_c needs a host C compiler (cc)")
    d = pathlib.Path(tempfile.mkdtemp(prefix="mtpeaks-"))
    subprocess.run([cc, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-shared", "-fPIC", "-o", str(d / "p.so"),
                    str(ROOT / "kit/csrc/mtdata/peaks.c")], check=True)
    so = ctypes.CDLL(str(d / "p.so"))
    shutil.rmtree(d)
    so.mt_peaks_get.restype = U32
    return so


class Unit:
    """one power-on over the sectors of DISK"""
    so = None

    def __init__(self, disk: dict[int, bytes], live=(), free: bool = True, sweeps: bool = False, cut: int | None = None):
        Unit.so = Unit.so or build()
        self.disk, self.live, self.cut, self.writes, self.lock, self.unknown = disk, list(live), cut, [], False, False
        self.h = Host(RW(self.rd), RW(self.wr), FLAG(lambda: not self.lock), FLAG(lambda: free), FLAG(lambda: 1),
                      LIVE(self.each) if sweeps else LIVE(), REV(self.rev))
        self.s, self.raw = State(), ctypes.create_string_buffer(BYTES + 16)
        self.blk = P((ctypes.addressof(self.raw) + 15) & ~15)

    def rd(self, s: int, n: int, p: int) -> int:
        ctypes.memmove(p, b"".join(self.disk.get(s + i, bytes(512)) for i in range(n // 512)), n)
        return 0

    def wr(self, s: int, n: int, p: int) -> int:
        b = ctypes.string_at(p, n)
        for i in range(n // 512):                       # a power cut may fall inside one write
            if self.cut is not None:
                if self.cut == 0:
                    return 1
                self.cut -= 1
            self.disk[s + i] = b[512 * i:512 * i + 512]
            self.writes.append(s + i)
        return 0

    def each(self, i: int, out) -> int:
        if i >= len(self.live):
            return 2
        out[0] = self.live[i]
        return 0 if self.unknown else 1

    def rev(self, out) -> int:
        out[0] = len(self.live)
        return 1

    def poll(self, n: int = 1000) -> "Unit":
        for _ in range(n):
            self.so.mt_peaks_poll(ctypes.byref(self.h), ctypes.byref(self.s), self.blk)
        return self

    def put(self, hash_: int = H, n_bytes: int = 9000, fmt: int = 1, ons=(0, 5, 900), whole: bool = True, seed: int = 3) -> None:
        ovw, hi = bytes((seed * i) & 255 for i in range(100)), bytes((seed + i) & 255 for i in range(1024))
        self.so.mt_peaks_put(ctypes.byref(self.h), ctypes.byref(self.s), self.blk, U32(hash_), fmt, n_bytes,
                             ovw if whole else None, hi, (ctypes.c_uint16 * 128)(*ons), len(ons))

    def get(self, hash_: int = H, n_bytes: int = 9000, fmt: int = 1):
        ovw, hi, ons, ok = (ctypes.create_string_buffer(100), ctypes.create_string_buffer(1024), (ctypes.c_uint16 * 128)(), I())
        n = self.so.mt_peaks_get(ctypes.byref(self.h), ctypes.byref(self.s), self.blk, U32(hash_), fmt, n_bytes, ovw,
                                 ctypes.byref(ok), hi, ons)
        return (tuple(ons[:n]), ok.value, ovw.raw, hi.raw) if n else None


def sector(h: int, probe: int = 0) -> int:
    return AT + 1 + 3 * (((h >> 1) + probe) & 16383)


class Peaks(unittest.TestCase):
    def test_the_record_is_the_specs(self):
        disk: dict[int, bytes] = {}
        u = Unit(disk).poll(500)
        self.assertEqual((u.s.state, u.writes), (2, []))
        u.put()
        self.assertEqual(u.writes[0], AT)
        head = disk[AT]
        self.assertEqual(struct.unpack_from("<4sHHI", head), (b"DN2Y", 1, 3, 16384))
        self.assertEqual(struct.unpack_from("<I", head, 12)[0], zlib.crc32(head[:12] + bytes(4) + head[16:]))
        r = b"".join(disk[sector(H) + i] for i in range(3))
        self.assertEqual(struct.unpack_from("<4sHHIIIHH", r), (b"DN2Y", 1, 3, H, 9000, 1, 3, 1))
        self.assertEqual(struct.unpack_from("<I", r, 24)[0], zlib.crc32(r[:24] + bytes(4) + r[28:]))
        self.assertEqual(struct.unpack_from("<4H", r, 132), (0, 5, 900, 0))
        self.assertEqual((r[33], r[512], r[1535]), (3, 3, (3 + 1023) & 255))

    def test_the_next_power_on_reads_it(self):
        disk: dict[int, bytes] = {}
        u = Unit(disk).poll(500)
        u.put()
        u.put(H2, whole=False, seed=7)                  # its bucket is taken: the next one
        self.assertIn(sector(H, 1), disk)
        v = Unit(disk).poll(500)
        self.assertEqual(v.get()[0], (0, 5, 900))
        self.assertEqual((v.get()[1], v.get(H2)[1], v.get(H2)[3][0]), (1, 0, 7))
        self.assertIsNone(v.get(n_bytes=9002))
        self.assertIsNone(v.get(fmt=2))

    def test_another_ones_range_is_left_alone(self):
        for head in (b"XXXX" + bytes(508), struct.pack("<4sHHI", b"DN2Y", 2, 3, 16384) + bytes(500)):
            u = Unit({AT: head}).poll(500)
            u.put()
            self.assertEqual((u.s.state, u.writes, u.get()), (-1, [], None))
        u = Unit({}, free=False).poll(500)
        u.put()
        self.assertEqual((u.s.state, u.writes), (0, []))

    def test_a_power_cut_leaves_no_wrong_record(self):
        for cut in range(5):
            disk: dict[int, bytes] = {}
            u = Unit(disk, cut=cut).poll(500)
            u.put()
            v = Unit(disk).poll(500)
            got = v.get()
            self.assertEqual(got is not None, cut >= 4)     # the header, then its three sectors
            v.put()
            self.assertEqual(Unit(disk).poll(500).get()[0], (0, 5, 900))

    def test_every_flipped_byte_is_seen(self):
        disk: dict[int, bytes] = {}
        Unit(disk).poll(500).put()
        good = {k: v for k, v in disk.items()}
        u = Unit(disk).poll(500)
        for i in range(0, 1536, 13):
            s = sector(H) + i // 512
            b = bytearray(good[s])
            b[i % 512] ^= 0x40
            disk[s] = bytes(b)
            u.s.state = 0                                   # a power-on
            u.poll(500)
            self.assertIsNone(u.get(), i)
            disk[s] = good[s]

    def test_the_sweep(self):
        disk: dict[int, bytes] = {}
        u = Unit(disk).poll(500)
        u.put(H)
        u.put(H2)
        u.put(0x777)
        u.poll(500)
        self.assertEqual(u.s.swept, 0)                      # a firmware that cannot name every sample
        v = Unit(disk, live=[H2, 0x777], sweeps=True)
        v.unknown = True
        v.poll(2000)
        self.assertEqual(v.s.swept, 0)                      # an identity not known yet: nothing goes
        v.unknown = False
        v.poll(2000)
        self.assertEqual((v.s.swept, v.s.sweeps), (1, 1))
        self.assertEqual((v.get(H), v.get(H2) is not None, v.get(0x777) is not None), (None, True, True))

    def test_an_erase_stops_every_write(self):
        disk: dict[int, bytes] = {}
        u = Unit(disk).poll(500)
        u.lock = True
        u.put()
        self.assertEqual((u.writes, u.get()), ([], None))

    def test_bad_values_are_not_written(self):
        u = Unit({}).poll(500)
        u.put(H - 1)                                        # no identity: bit 0 clear
        u.put(n_bytes=0)
        u.put(ons=())
        self.assertEqual(u.writes, [])
        u.put()
        self.assertTrue(all(AT <= s < END for s in u.writes))


if __name__ == "__main__":
    unittest.main()
