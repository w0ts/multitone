"""The kit's shared sample library (kit/csrc/mtlib, built here for this computer) against the spec's own reader in Python
(mtkit/library.py): what the C writes the Python reads, record for record, and the other way round."""
from __future__ import annotations

import ctypes
import pathlib
import random
import shutil
import struct
import subprocess
import tempfile
import unittest
import zlib

from test_library import MemDrive, entry, folder, image

from mtkit import library as L
from mtkit.guest import FAIL, INFO, PASS

ROOT = pathlib.Path(__file__).resolve().parents[2]
U32, DEVICE = ctypes.c_uint32, 48_340_992
RD = ctypes.CFUNCTYPE(ctypes.c_int, U32, U32, ctypes.c_void_p)
N = ctypes.CFUNCTYPE(U32)
HOST = """
#include <stdlib.h>
#include "library.h"
struct mt_lib *host_new(const struct mt_lib_io *io, mt_u32 formats)
{
    struct mt_lib *l = malloc(sizeof *l);
    mt_lib_init(l, io, aligned_alloc(4096, MT_LIB_BYTES + 4096u - MT_LIB_BYTES % 4096u), formats);
    return l;
}
void host_free(struct mt_lib *l) { free(l->ram); free(l); }
"""


class IO(ctypes.Structure):
    _fields_ = [("read", RD), ("write", RD), ("sectors", N)]


def build() -> ctypes.CDLL:
    cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
    if cc is None:
        raise RuntimeError("test_library_c needs a host C compiler (cc)")
    d = pathlib.Path(tempfile.mkdtemp(prefix="mtlib-"))
    (d / "host.c").write_text(HOST)
    src = ROOT / "kit/csrc/mtlib"
    subprocess.run([cc, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-shared", "-fPIC", f"-I{src}", "-o", str(d / "l.so"),
                    str(d / "host.c"), str(src / "library.c"), str(src / "librx.c"), str(src / "foreign.c"),
                    str(src.parent / "mtdata/stamp.c"), str(src.parent / "mtdata/record.c")], check=True)
    so = ctypes.CDLL(str(d / "l.so"))
    shutil.rmtree(d)
    so.host_new.restype = ctypes.c_void_p
    so.mt_lib_rx.restype = so.mt_lib_folder_in.restype = U32
    return so


class Dn2:
    """the C library over the sectors of D; CUT: the +Drive refuses every write after that many"""
    so = None

    def __init__(self, d: MemDrive | None = None, formats: int = 7, keep=(), bad=()):
        Dn2.so = Dn2.so or build()
        self.d, self.cut, self.writes, self.log = d or MemDrive({}), None, 0, []
        self.bad, self.reads = set(bad), []             # sectors whose read fails; every read asked
        self.io = IO(RD(self.rd), RD(self.wr), N(lambda: DEVICE))
        self.l = ctypes.c_void_p(self.so.host_new(ctypes.byref(self.io), formats))
        for lo, hi in keep:
            assert self.so.mt_lib_keep(self.l, lo, hi) == 0
        self.so.mt_lib_read(self.l)

    def close(self):
        self.so.host_free(self.l)

    def rd(self, at, n, p):
        self.reads.append((at, n // 512))
        if any(at <= s < at + n // 512 for s in self.bad):
            return -1
        ctypes.memmove(p, self.d.bytes_at(at, n), n)
        return 0

    def wr(self, at, n, p):
        if self.cut is not None and self.writes >= self.cut:
            return -1
        self.writes += 1
        b = ctypes.string_at(p, n)
        self.log.append((at, n // 512))
        self.d.s.update({at + k: b[512 * k:512 * k + 512] for k in range(n // 512)})
        return 0

    def rx(self, cmd, args=b"", room=1992):
        rq, rp, st = b"\0\1" + bytes([cmd]) + args, ctypes.create_string_buffer(room + 64), ctypes.c_uint8()
        n = self.so.mt_lib_rx(self.l, rq, len(rq), rp, 3, room, ctypes.byref(st))
        assert 3 <= n <= room and not any(rp.raw[room:])
        return st.value, rp.raw[3:n]

    def send(self, name, body, fmt=1, folder=0, step=512, sum_=None):
        st, r = self.rx(18, struct.pack("<IBBf", len(body) // L.FRAME_BYTES[fmt], fmt, folder, 1.0) + name)
        if st:
            return st
        for at in range(0, len(body), step):
            st, _ = self.rx(19, struct.pack("<I", at) + body[at:at + step])
            if st:
                return st
        st, _ = self.rx(20, struct.pack("<I", zlib.adler32(body) if sum_ is None else sum_))
        return st

    def read(self):
        return L.read_library(self.d)


class C(unittest.TestCase):
    def dn2(self, *a, **k) -> Dn2:
        d = Dn2(*a, **k)
        self.addCleanup(d.close)
        return d

    def sound(self, d: Dn2):
        """the +Drive holds a library with no fault, every sample's frames as sent, and the C reads the same one"""
        self.assertNotIn(FAIL, [r.status for r in L.check_library(d.d, True)], [r.text for r in L.check_library(d.d, True)])
        entries, folders = d.read()
        again = self.dn2(MemDrive(dict(d.d.s)))
        for who in (d, again):
            got, at = [], 0
            while at != 0xFFFF:
                _, p = who.rx(102, struct.pack("<BH", 0, at), room=400)
                at, i = struct.unpack("<H", p[1:3])[0], 5
                while i < len(p):
                    k, frames, f, fmt, n = struct.unpack("<HIBBB", p[i:i + 9])
                    got.append((k, frames, f, fmt, p[i + 9:i + 9 + n].decode()))
                    i += 9 + n
            self.assertEqual(got, [(e.index, e.frames, e.folder, e.fmt, e.name) for e in entries if e.fmt != L.LAMP])
            parents = b"".join(who.rx(31, bytes([f]))[1][1:] for f in (0, 64, 128, 192))
            self.assertEqual({f: (p if p != 255 else -1) for f, p in enumerate(parents) if f in folders},
                             {f: v.parent for f, v in folders.items()})

    def test_nothing_is_written_before_the_first_sample(self):
        d = self.dn2()
        self.assertEqual(struct.unpack("<IIIIII", d.rx(16)[1])[:3], (1, 16384, 0))
        d.rx(21), d.rx(23), d.rx(102, bytes(3)), d.rx(22, b"\0\0")
        self.assertEqual(d.writes, 0)

    def test_samples_of_every_format(self):
        d, r = self.dn2(), random.Random(1)
        bodies = [(1, r.randbytes(2)), (1, r.randbytes(512)), (2, r.randbytes(65536)), (0, r.randbytes(65540)), (2, r.randbytes(200_000))]
        for i, (fmt, b) in enumerate(bodies):
            self.assertEqual(d.send(b"SAMPLE %d WITH A NAME OF 35 LETTERS!" % i, b, fmt, step=[7, 512, 577][i % 3]), 0)
        entries, folders = d.read()
        self.assertEqual([(e.fmt, e.sector) for e in entries][:3], [(1, L.DATA), (1, L.DATA + 1), (2, L.DATA + 2)])
        self.assertEqual(entries[0].name, "SAMPLE 0 WITH A NAME OF 35 LETTERS!")
        self.assertEqual([v.name for v in folders.values()], ["INCOMING", "RECORDED"])
        self.assertEqual([d.d.bytes_at(e.sector, len(b)) for e, (_, b) in zip(entries, bodies)], [b for _, b in bodies])
        self.sound(d)

    def test_a_wrong_sum_or_order_keeps_nothing(self):
        d = self.dn2()
        self.assertEqual(d.send(b"A", bytes(100), sum_=5), 1)
        d.rx(18, struct.pack("<IBBf", 50, 1, 0, 1.0) + b"B")
        self.assertEqual(d.rx(19, struct.pack("<I", 8) + bytes(8)), (1, bytes(4)))
        self.assertEqual(d.rx(20, bytes(4))[0], 1)
        self.assertEqual(d.read()[0], [])

    HEADS = ((L.LIB, L.MAGIC, L.CAP_LO), (L.EXT, L.MAGIC_X, L.CAP), (L.FOLD_HI, L.MAGIC_F, 128), (L.FOLD_H2, L.MAGIC_F, 224))

    def damaged(self, n=100, **put) -> tuple[MemDrive, bytes]:
        """a library with sample 3000 right after sample 0, N folders; PUT: extra sectors -> it, sample 3000's frames"""
        body = random.Random(5).randbytes(2048)
        d = image({0: entry(L.DATA, 1024), 3000: entry(L.DATA + 4, 1024, body=body)},
                  {f: folder(f"F{f}") for f in range(2, n)})
        d.s.update({L.DATA + 4 + k: body[512 * k:512 * k + 512] for k in range(4)})
        return d, body

    def still_there(self, d, body, n):
        entries, folders = d.read()
        self.assertEqual([e.sector for e in entries if e.index == 3000], [L.DATA + 4])
        self.assertEqual(d.d.bytes_at(L.DATA + 4, 2048), body)
        self.assertEqual([folders[f].name for f in range(2, n)], [f"F{f}" for f in range(2, n)])

    def fill(self, d) -> list[int]:
        return [*(d.send(b"NEW %d" % k, bytes(1024)) for k in range(3)), d.rx(17, b"MADE")[0]]

    def test_one_wrong_bit_in_a_header(self):
        """read as it was before the damage, nothing written; the header right again before the first new thing"""
        for at, magic, cap in self.HEADS:
            for bit in (0, 9, 32, 75, 127):
                for n in (100, 200):
                    with self.subTest(at=hex(at), bit=bit, n=n):
                        was, body = self.damaged(n)
                        h = bytearray(L.header(magic, cap))
                        h[bit // 8] ^= 1 << bit % 8
                        was.s[at] = bytes(h)
                        d = self.dn2(was)
                        self.assertEqual(d.writes, 0)
                        self.assertEqual(self.fill(d), [0] * 4)
                        if at != L.FOLD_H2 or n > 128:      # (no folder behind it: made with the first)
                            self.assertEqual((d.d.s[at], d.log[0]), (L.header(magic, cap), (at, 1)))
                        self.still_there(d, body, n)
                        self.sound(d)

    def test_a_header_put_right_and_a_power_cut(self):
        for at, magic, cap in self.HEADS:
            was, body = self.damaged()
            was.s[at] = bytes([was.s[at][0] ^ 1]) + was.s[at][1:]
            d = self.dn2(was)
            d.cut = 0
            self.assertTrue(all(self.fill(d)))
            d.cut = None
            self.assertEqual(self.fill(d), [0] * 4)
            self.still_there(d, body, 100)

    def test_a_header_of_another_version(self):
        """its check right, its version not ours: nothing is written"""
        for at, magic, cap in self.HEADS:
            was, _ = self.damaged()
            w = list(struct.unpack(">4I", was.s[at][:16]))
            w[1], w[3] = 2, w[3] ^ 3
            was.s[at] = struct.pack(">4I", *w).ljust(512, b"\0")
            d = self.dn2(was)
            self.assertTrue(all(self.fill(d)))
            self.assertEqual(d.writes, 0)

    def test_a_part_that_cannot_be_read(self):
        for at, *_ in self.HEADS:
            for off in (0, 1):
                d = self.dn2(self.damaged()[0], bad=(at + off,))
                self.assertTrue(all(self.fill(d)))
                self.assertEqual(d.writes, 0)

    def test_blank_headers_and_no_library(self):
        """zeros or ones: never made; something else over an index without a good entry: no library, a sample makes one"""
        for blank in (bytes(512), b"\xff" * 512):
            was, _ = self.damaged(64)
            was.s.update({at: blank for at, *_ in self.HEADS[1:]} | {L.EXT + 1 + (3000 - 2048) // 8: bytes(512)})
            d = self.dn2(was)
            self.assertEqual((d.send(b"N", bytes(1024)), d.log), (0, [(L.DATA + 4, 2), (L.INDEX, 1)]))
        d = self.dn2(MemDrive({L.LIB: random.Random(2).randbytes(512), L.INDEX: random.Random(3).randbytes(512)}))
        self.assertEqual(struct.unpack("<I", d.rx(16)[1][:4])[0], 1)
        self.assertEqual(d.send(b"FIRST", bytes(512)), 0)
        self.sound(d)

    def test_a_blank_header_over_a_library(self):
        """a power cut in a header's own write leaves its sector blank: what is behind it still counts, all four"""
        for at, magic, cap in self.HEADS:
            for blank in (bytes(512), b"\xff" * 512):
                for n in (100, 200):
                    with self.subTest(at=hex(at), blank=blank[0], n=n):
                        was, body = self.damaged(n)
                        was.s[at] = blank
                        self.assertTrue(at == L.FOLD_H2 and n <= 128 or L.damaged(was))
                        d = self.dn2(was)
                        self.assertEqual(d.writes, 0)
                        self.assertEqual(self.fill(d), [0] * 4)
                        self.still_there(d, body, n)
                        self.sound(d)

    def test_folders_under_a_header_with_nothing_right(self):
        for at in (L.FOLD_HI, L.FOLD_H2):
            was, body = self.damaged(200)
            was.s[at] = random.Random(1).randbytes(512)
            d = self.dn2(was)
            self.assertEqual(self.fill(d), [0] * 4)
            self.still_there(d, body, 200)

    def test_a_damaged_superblock_over_nothing_and_a_part_unread(self):
        """nothing found, the entries past 2,047 not read: not known, never empty"""
        was, _ = self.damaged()
        s = {k: v for k, v in was.s.items() if L.EXT <= k <= L.EXT + 1792}
        d = self.dn2(MemDrive(s | {L.LIB: random.Random(2).randbytes(512)}), bad=(L.EXT,))
        self.assertTrue(all(self.fill(d)))
        self.assertEqual(d.writes, 0)

    GHOSTS = {L.EXT + 1: b"".join(entry(L.DATA + 4 * k, 1024) for k in range(8))}

    def test_an_older_librarys_entries(self):
        """entries past 2,047 of a library a new one was made over: those on a sample of ours are none, on the +Drive too once the
        header is right again; one on free sectors is the old sample still whole, and is kept"""
        flipped = bytearray(L.header(L.MAGIC_X, L.CAP))
        flipped[2] ^= 2
        for h in (bytes(512), b"\xff" * 512, bytes(flipped)):
            was = image({k: entry(L.DATA + 4 * k, 1024) for k in range(7)}, extra=self.GHOSTS | {L.EXT: h})
            d = self.dn2(was)
            self.assertEqual((d.rx(15, struct.pack("<H", 2055))[0], d.rx(15, struct.pack("<H", 2048))[0], d.writes), (0, 1, 0))
            self.assertEqual(self.fill(d), [0] * 4)
            self.assertEqual(d.d.s[L.EXT + 1], bytes(448) + self.GHOSTS[L.EXT + 1][448:])
            self.sound(d)

    def test_a_new_library_leaves_no_old_entries(self):
        """made over an older one: its entries past 2,047 are zeros and their header right before the superblock is"""
        for cut in (None, *range(0, 60, 3)):
            d = self.dn2(MemDrive({L.EXT: L.header(L.MAGIC_X, L.CAP)} | self.GHOSTS))
            d.cut = cut
            st = d.send(b"A", bytes(512))
            if any(d.d.s.get(L.LIB, b"")):
                self.assertEqual((d.d.s[L.EXT + 1], d.d.s[L.EXT]), (bytes(512), L.header(L.MAGIC_X, L.CAP)))
            self.assertTrue(st == 0 or cut is not None)

    def test_a_size_past_a_u32(self):
        for fmt, frames in ((0, 0x3FFFFFFF), (0, 0x40000001), (1, 0x7FFFFF81), (2, 0x3FFFFF81)):
            d = self.dn2(self.damaged()[0])
            self.assertNotEqual(d.rx(18, struct.pack("<IBBf", frames, fmt, 0, 1.0) + b"HUGE")[0], 0)
            self.assertEqual(d.writes, 0)

    def test_power_cut_after_any_write(self):
        """the +Drive as it is after each write: never a fault, the new sample there whole or not at all"""
        for was in (None, image({0: entry(L.DATA, 256)}, ext=False, more=False)):
            for cut in range(60):
                d = self.dn2(MemDrive(dict(was.s) if was else {}))
                d.cut = cut
                st = d.send(b"NEW", bytes(range(256)) * 600)
                lib = d.read()
                bad = [r.text for r in L.check_library(d.d, True) if r.status == FAIL]
                self.assertIn(bad, ([], ["the header at 0x700000 is damaged"]))     # (all of it made but the superblock)
                if bad:
                    self.assertEqual(self.dn2(MemDrive(dict(d.d.s))).send(b"NEXT", bytes(512)), 0)
                self.assertEqual("NEW" in [e.name for e in (lib or ([], 0))[0]], st == 0)
                if st == 0:
                    break
            self.assertEqual(st, 0)

    def test_the_second_half_is_made_when_needed(self):
        full = {k: entry(L.DATA + k, 1) for k in range(2048)}
        d = self.dn2(image(full, ext=False))
        d.cut = 3                                       # in the middle of the second half's sectors
        self.assertEqual(d.send(b"X", bytes(4)), 3)
        self.assertEqual(len(d.read()[0]), 2048)
        d.cut = None
        self.assertEqual(d.send(b"X", bytes(4)), 0)
        self.assertEqual((d.read()[0][-1].index, d.read()[0][-1].sector), (2048, L.DATA + 2048))
        self.sound(d)

    def test_no_entry_behind_a_blank_header(self):
        """entries past 2,047 behind a blank header may be an older library's, and stage 1's erase takes even a private one (0x50) for
        that: so the second half is made empty, then its header, and only then the entry, whatever write the power goes after"""
        full = {k: entry(L.DATA + k, 1) for k in range(2048)}
        for blank in (None, bytes(512), b"\xff" * 512):
            for cut in range(40):
                d = self.dn2(image(full, ext=False, extra={L.EXT: blank} if blank else {}))
                d.cut = cut
                st = d.send(b"X", bytes(4))
                if d.d.s.get(L.EXT) != L.header(L.MAGIC_X, L.CAP):
                    self.assertFalse([a for a, b in d.d.s.items() if L.EXT < a <= L.EXT + 1792 and any(b)], cut)
                if not st:
                    break
            self.assertEqual((st, len(d.read()[0])), (0, 2049))
            self.sound(d)

    def test_what_it_does_not_know_stays(self):
        d = self.dn2(image({0: entry(L.DATA, 2000, L.LAMP), 1: entry(L.DATA + 4, 512, 9)}))
        self.assertEqual(struct.unpack("<I", d.rx(16)[1][8:12])[0], 1)
        self.assertEqual(d.rx(22, b"\0\0")[0], 1)
        self.assertEqual(d.send(b"NEW", bytes(100)), 0)
        self.assertEqual([(e.index, e.sector) for e in d.read()[0]], [(0, L.DATA), (1, L.DATA + 4), (2, L.DATA + 8)])

    def test_kept_out_ranges(self):
        d = self.dn2(keep=[(L.DATA + 2, L.DATA + 1000)])
        for n in (512, 1536, 512):
            self.assertEqual(d.send(b"S", bytes(n)), 0)
        self.assertEqual([e.sector for e in d.read()[0]], [L.DATA, L.DATA + 1000, L.DATA + 1])
        self.assertFalse([a for a, n in d.log if a < L.DATA + 1000 and a + n > L.DATA + 2])

    def test_no_room(self):
        top = L.ceiling(DEVICE)
        mid = L.DATA + 0x1000000
        d = self.dn2(image({0: entry(L.DATA, (mid - L.DATA) * 128, 0, body=b"-"),
                            1: entry(mid, (top - 2 - mid) * 128, 0, body=b"-")}))
        self.assertEqual(d.send(b"BIG", bytes(1026)), 2)
        self.assertEqual(d.send(b"FITS", bytes(1024)), 0)
        self.assertEqual(d.read()[0][2].sector, top - 2)

    def test_free_sectors(self):
        """107 FREE and mt_lib_free: what no sample takes and nothing keeps out, and the longest run, which then fits exactly"""
        top, rng = L.ceiling(DEVICE), random.Random(9)

        def free(d):
            st, r = d.rx(107)
            self.assertEqual((st, len(r)), (0, 8))
            return struct.unpack("<2I", r)

        self.assertEqual(free(self.dn2()), (top - L.DATA, top - L.DATA))
        for _ in range(12):
            taken, at = {}, L.DATA
            for k in range(rng.randrange(1, 200)):
                at += rng.choice((0, 0, 1, 7, 9000))
                n = rng.choice((1, 3, 400, 60000))
                taken[k] = entry(at, n * 128, 0, body=b"-")
                at += n
            keep = [(L.DATA + 5000, L.DATA + 9000), (top - 100, top + 50)][:rng.randrange(3)]
            d = self.dn2(image(taken), keep=keep)
            runs, gaps, at = sorted([(e.sector, e.end) for e in d.read()[0]] + keep), [], L.DATA
            for lo, hi in runs + [(top, top)]:
                gaps.append(max(0, min(lo, top) - at))
                at = max(at, hi)
            self.assertEqual(free(d), (sum(gaps), max(gaps)))
            self.assertEqual((L.free_run(d.read()[0], max(gaps), top, tuple(keep)) is None,
                              L.free_run(d.read()[0], max(gaps) + 1, top, tuple(keep))), (False, None))
        self.assertEqual(d.writes, 0)

    def test_free_of_a_library_that_cannot_be_read(self):
        d = self.dn2(image({}), bad=(0x700001,))
        self.assertEqual(d.rx(107), (3, bytes(8)))

    def test_formats_a_firmware_cannot_play(self):
        self.assertEqual(self.dn2(formats=2).send(b"ST", bytes(8), 2), 1)

    def test_what_is_no_single_sample(self):
        """a format not known here, or a multi-sample in one piece: listed and deleted, never moved or renamed"""
        d = self.dn2()
        for name, body in ((b"ONE", b"abcd"), (b"MULTI", b"DWM1".ljust(700, b"\1")), (b"NEW KIND", b"1234"), (b"UNREAD", b"5678")):
            self.assertEqual(d.send(name, body), 0)
        e = bytearray(d.d.s[0x700001][128:192])
        e[12] = 5
        e[60:] = struct.pack("<I", zlib.adler32(e[:60]) ^ 0x4C494245)
        d.d.s[0x700001] = d.d.s[0x700001][:128] + bytes(e) + d.d.s[0x700001][192:]
        d = self.dn2(d.d, bad=(d.read()[0][3].sector,))
        self.assertEqual([d.so.mt_lib_other(d.l, k) for k in range(5)], [0, 1, 1, 1, 1])
        self.assertEqual(struct.unpack("<3I", d.rx(16)[1][:12])[2], 4)
        self.assertEqual(d.rx(21, b"\0\0")[1][-4:], b"\1\1\5\1")
        for k in range(4):
            self.assertEqual((d.rx(77, struct.pack("<HB", k, 1))[0], d.rx(103, struct.pack("<BH", 0, k) + b"X")[0]), (0, 0) if k == 0 else (1, 1))
        self.assertEqual([d.rx(22, struct.pack("<H", k))[0] for k in range(4)], [0] * 4)
        self.assertEqual(d.read()[0], [])

    def test_a_firmwares_own_tables(self):
        """format 0x50: never listed, deleted, moved or renamed, its sectors and its folder taken; 0x4D: a multi-sample, listed"""
        d = self.dn2()
        for name in (b"ONE", b"TABLES", b"MULTI"):
            self.assertEqual(d.send(name, bytes(1024)), 0)
        s = d.d.s[0x700001]
        for k, fmt in ((1, 0x50), (2, 0x4D)):
            e = bytearray(s[64 * k:64 * k + 64])
            e[12] = fmt
            e[60:] = struct.pack("<I", zlib.adler32(e[:60]) ^ 0x4C494245)
            s = s[:64 * k] + bytes(e) + s[64 * k + 64:]
        d.d.s[0x700001] = s
        d = self.dn2(d.d)
        self.assertEqual(struct.unpack("<3I", d.rx(16)[1][:12])[2], 2)
        self.assertEqual([d.so.mt_lib_other(d.l, k) for k in range(3)], [0, 1, 1])
        was = dict(d.d.s)
        for cmd, body in ((22, struct.pack("<H", 1)), (77, struct.pack("<HB", 1, 1)), (103, struct.pack("<BH", 0, 1) + b"X"), (15, struct.pack("<H", 1))):
            self.assertEqual(d.rx(cmd, body)[0], 1, cmd)
        self.assertEqual(d.d.s, was)
        self.assertEqual(d.send(b"NEXT", bytes(512)), 0)
        self.assertNotIn(b"TABLES", [r.name for r in d.read()[0]])
        self.assertEqual(struct.unpack_from("<I", d.d.s[0x700001], 3 * 64)[0], 0x700105 + 6)
        self.assertEqual(d.rx(22, struct.pack("<H", 2))[0], 0)

    def test_folders(self):
        d = self.dn2()
        self.assertEqual(d.rx(17, b"PACK / KICKS/HARD"), (0, b"\x04"))
        self.assertEqual(d.rx(17, b"PACK/SNARES"), (0, b"\x05"))
        self.assertEqual(d.rx(30, b"\x02KICKS"), (0, b"\x03\x00"))
        self.assertEqual(d.send(b"K", bytes(10), folder=4), 0)
        self.assertEqual(d.rx(26, b"\x04")[0], 1)           # not empty
        self.assertEqual(d.rx(26, b"\x02")[0], 1)           # holds folders
        self.assertEqual(d.rx(26, b"\x00")[0], 1)
        self.assertEqual(d.rx(78, b"\x02\x04")[0], 1)       # into itself
        self.assertEqual(d.rx(78, b"\x03\xff")[0], 0)
        self.assertEqual(d.rx(77, struct.pack("<HB", 0, 5))[0], 0)
        self.assertEqual(d.rx(77, struct.pack("<HB", 0, 99))[0], 1)
        self.assertEqual(d.rx(26, b"\x04")[0], 0)
        self.assertEqual(d.rx(103, b"\x01\x05\x00CLAPS")[0], 0)
        self.assertEqual(d.rx(103, b"\x00\x00\x00RENAMED")[0], 0)
        self.assertEqual(d.rx(103)[0], 1)
        entries, folders = d.read()
        self.assertEqual([(e.name, e.folder) for e in entries], [("RENAMED", 5)])
        self.assertEqual({k: (f.name, f.parent) for k, f in folders.items() if k > 1},
                         {2: ("PACK", -1), 3: ("KICKS", -1), 5: ("CLAPS", 2)})
        self.sound(d)

    def test_every_folder_and_no_deeper_than_six(self):
        d = self.dn2()
        self.assertEqual(d.rx(17, b"1/2/3/4/5/6/7/8"), (0, b"\x07"))
        self.assertEqual(d.rx(30, b"\x07X"), (0, b"\x07\x02"))
        self.assertEqual(d.rx(30, b"\xffT"), (0, b"\x08\x01"))
        self.assertEqual(d.rx(30, b"\x08U"), (0, b"\x09\x01"))
        self.assertEqual(d.rx(78, b"\x08\x06")[0], 1)       # two levels under the fifth
        self.assertEqual(d.rx(78, b"\x08\x05")[0], 0)
        for k in range(10, 224):
            self.assertEqual(d.rx(30, bytes([(k - 1) if k in (150, 151) else 255]) + b"F%d" % k), (0, bytes([k, 1])))
        self.assertEqual(d.rx(30, b"\xffFULL")[0], 1)
        self.assertEqual(d.send(b"FAR", bytes(10), folder=223), 0)
        self.assertEqual((d.read()[0][0].folder, len(d.read()[1])), (223, 224))
        self.assertEqual(d.rx(26, bytes([223]))[0], 1)
        self.sound(d)

    def test_a_dropped_parents_child_does_not_turn_up_in_the_next_folder(self):
        d = self.dn2(image(folders={3: folder("ORPHAN", 0x82)}))
        self.assertEqual(d.rx(30, b"\xffNEW"), (0, b"\x02\x01"))
        self.assertEqual(d.read()[1][3].parent, -1)
        self.sound(d)

    def test_raw_blocks(self):
        d, body, n = self.dn2(), random.Random(3).randbytes(150_000), U32()
        d.rx(18, struct.pack("<IBBf", len(body) // 2, 1, 0, 1.0) + b"RAW")
        self.assertEqual((d.so.mt_lib_raw_open(d.l, ctypes.byref(n)), n.value), (1, len(body)))
        self.assertEqual(d.rx(18, struct.pack("<IBBf", 5, 1, 0, 1.0) + b"OTHER")[0], 4)
        self.assertEqual(d.rx(19, bytes(12))[0], 1)
        for at in range(0, len(body), 65536):
            b = body[at:at + 65536]
            self.assertEqual(d.so.mt_lib_raw_put(d.l, at, len(b), b.ljust((len(b) + 511) // 512 * 512, b"\0")), 0)
        self.assertEqual(d.rx(20, struct.pack("<I", zlib.adler32(body)))[0], 0)
        self.sound(d)
        d.rx(18, struct.pack("<IBBf", 500, 1, 0, 1.0) + b"CUT")
        d.so.mt_lib_raw_open(d.l, ctypes.byref(n))
        d.so.mt_lib_drop(d.l)
        self.assertEqual(d.rx(20, bytes(4))[0], 1)
        self.assertEqual([e.name for e in d.read()[0]], ["RAW"])

    def test_a_long_use(self):
        """samples sent, deleted, moved and renamed at random, the +Drive failing now and then"""
        d, r, held = self.dn2(), random.Random(7), {}
        for f in range(20):
            d.rx(30, b"\xffF%d" % f)
        for i in range(400):
            d.cut = d.writes + r.choice([0, 1, 2]) if r.random() < 0.1 else None
            op, k = r.random(), r.choice(list(held)) if held else 0
            if op < 0.55 or not held:
                b, f = r.randbytes(2 * r.randint(1, 3000)), r.randrange(22)
                if d.send(b"S%d" % i, b, folder=f) == 0:
                    new = max(set(e.index for e in d.read()[0]) - set(held))
                    held[new] = [b"S%d" % i, f, b]
            elif op < 0.8:
                if d.rx(22, struct.pack("<H", k))[0] == 0:
                    del held[k]
            elif op < 0.9:
                if d.rx(77, struct.pack("<HB", k, 3))[0] == 0:
                    held[k][1] = 3
            elif d.rx(103, struct.pack("<BH", 0, k) + b"R%d" % i)[0] == 0:
                held[k][0] = b"R%d" % i
        got = {e.index: [e.name.encode(), e.folder, d.d.bytes_at(e.sector, 2 * e.frames)] for e in d.read()[0]}
        self.assertEqual(got, held)
        self.sound(d)

    def test_the_c_reads_what_the_spec_allows(self):
        chain = {10 + k: folder(f"F{k}", 0x80 | (9 + k) if k else 0) for k in range(8)}
        d = self.dn2(image({0: entry(L.DATA, 5, folder=150), 2047: entry(L.DATA + 1, 5, 2, 70), 9000: entry(L.DATA + 2, 5, 0, 200)},
                           {**chain, 30: folder("A", 0x80 | 31), 31: folder("B", 0x80 | 30), 32: folder("C", 0x80 | 32),
                            70: folder("H", 0x85), 200: folder("D", 0x80 | 70), 201: folder("E", 200 - 127)}))
        self.sound(d)
        self.assertEqual(L.check_library(d.d)[0].status, PASS)
        self.assertNotIn(INFO, [r.status for r in L.check_library(d.d)])


class ReadBack(unittest.TestCase):
    def test_a_host_reads_what_lies_there_and_nothing_below(self):
        u = Dn2()
        u.d.s[0x600000] = bytes(range(256)) * 2
        u.d.s[0x600001] = b"\x55" * 512
        ask = lambda sector, q: u.rx(11, struct.pack("<IB", sector, q))    # noqa: E731
        head = lambda sector, q: struct.pack("<IB", sector, q)             # noqa: E731
        self.assertEqual(ask(0x600000, 1), (0, head(0x600000, 1) + bytes(range(128, 256))))
        self.assertEqual(ask(0x600000, 0x82), (0, head(0x600000, 0x82) + bytes(range(256)) * 2 + b"\x55" * 512))
        for sector, q in ((0x5FFFFF, 0), (0x600000, 4), (0x600000, 0x80), (0x600000, 0x84), (0xFFFFFFFF, 0x83)):
            self.assertEqual(ask(sector, q), (1, head(sector, q)))


if __name__ == "__main__":
    unittest.main()
