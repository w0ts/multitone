"""The kit's multi-samples and sample data (kit/csrc/mtlib/multi.c, MTMS and MTSX, spec/multi-samples.md), built for this computer."""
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

ROOT = pathlib.Path(__file__).resolve().parents[2]
U32, I, P, U8 = ctypes.c_uint32, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint8
AT, SX, PLACES, BAD, ROOM, DRIVE = 0x4DA141, 0x4DB942, 384, 1, 2, 3
RW, N = ctypes.CFUNCTYPE(I, U32, U32, P), ctypes.CFUNCTYPE(U32)


class IO(ctypes.Structure):
    _fields_ = [("read", RW), ("write", RW), ("sectors", N)]


class Ms(ctypes.Structure):
    _fields_ = [("io", P), ("state", I), ("at", U32), ("id", U32 * PLACES), ("gen", U32 * PLACES), ("n", U8 * PLACES)]


class Zone(ctypes.Structure):
    _fields_ = [("hash", U32), ("size", U32), ("key_lo", U8), ("key_hi", U8), ("vel_lo", U8), ("vel_hi", U8), ("loops", U32),
                ("root", U32), ("tune", U32), ("follow", U32), ("level", U32), ("start", U32), ("end", U32), ("loop", U32),
                ("turn", U8), ("turns", U8), ("rnd_lo", U8), ("rnd_hi", U8)]


class Sx(ctypes.Structure):
    _fields_ = [(n, U32) for n in ("beats", "root", "loops", "loop", "end")]


class Rx(ctypes.Structure):
    _fields_ = [("buf", U8 * 0x8000), ("sec", U8 * 512), ("m", Ms), ("put", I)]


def bits(x: float) -> int:
    return struct.unpack(">I", struct.pack(">f", x))[0]


def zone(i: int = 0, **k) -> Zone:
    v = dict(hash=(0x1000 + i) << 1 | 1, size=64 + 2000, key_lo=i % 128, key_hi=127, vel_lo=0, vel_hi=127, loops=1, root=60,
             tune=bits(-0.25), follow=bits(1.0), level=bits(0.5), start=10, end=900, loop=20, turn=1, turns=3, rnd_lo=0, rnd_hi=255)
    return Zone(**{**v, **k})


def build() -> ctypes.CDLL:
    cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
    if cc is None:
        raise RuntimeError("test_multi_c needs a host C compiler (cc)")
    d = pathlib.Path(tempfile.mkdtemp(prefix="mtmulti-"))
    subprocess.run([cc, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-shared", "-fPIC", "-o", str(d / "m.so"),
                    str(ROOT / "kit/csrc/mtlib/multi.c"), str(ROOT / "kit/csrc/mtlib/multirx.c"), str(ROOT / "kit/csrc/mtdata/stamp.c"),
                    str(ROOT / "kit/csrc/mtdata/record.c")], check=True)
    so = ctypes.CDLL(str(d / "m.so"))
    shutil.rmtree(d)
    so.mt_ms_zones.restype = U32
    so.mt_ms_answer.restype = U32
    return so


class Unit:
    so = None

    def __init__(self, disk: dict[int, bytes], cut: int | None = None):
        Unit.so = Unit.so or build()
        self.disk, self.cut, self.writes = disk, cut, []
        self.io = IO(RW(self.rd), RW(self.wr), N(lambda: 48_340_992))
        self.m, self.sec, self.buf = Ms(), ctypes.create_string_buffer(512), ctypes.create_string_buffer(0x8000)
        self.r = ctypes.byref(self.m)
        self.so.mt_ms_scan(self.r, ctypes.byref(self.io), self.sec)

    def rd(self, s: int, n: int, p: int) -> int:
        ctypes.memmove(p, b"".join(self.disk.get(s + i, bytes(512)) for i in range(n // 512)), n)
        return 0

    def wr(self, s: int, n: int, p: int) -> int:
        b = ctypes.string_at(p, n)
        for i in range(n // 512):
            if self.cut is not None:
                if self.cut == 0:
                    return 1
                self.cut -= 1
            self.disk[s + i] = b[512 * i:512 * i + 512]
            self.writes.append(s + i)
        return 0

    def store(self, id_: int, zones: int, name: bytes = b"PIANO", **k) -> int:
        self.so.mt_ms_new(self.buf, U32(id_), name, 7)
        for i in range(zones):
            assert self.so.mt_ms_put(self.buf, ctypes.byref(zone(i, **k))) == 0
        return self.so.mt_ms_store(self.r, self.buf, self.sec)

    def load(self, id_: int) -> list[bytes] | None:
        b = ctypes.create_string_buffer(0x8000)
        if self.so.mt_ms_load(self.r, U32(id_), b):
            return None
        out = []
        for i in range(self.so.mt_ms_zones(b)):
            z = Zone()
            self.so.mt_ms_get(b, i, ctypes.byref(z))
            out.append(bytes(z))
        return out

    def ids(self) -> list[int]:
        return sorted(i for i in self.m.id if i)


def want(n: int, **k) -> list[bytes]:
    return [bytes(zone(i, **k)) for i in range(n)]


class Multi(unittest.TestCase):
    def test_the_bytes_are_the_specs(self):
        disk: dict[int, bytes] = {}
        self.assertEqual(Unit(disk).store(0xCAFE, 2), 0)
        b = b"".join(disk[AT + i] for i in range(1))
        self.assertEqual(struct.unpack_from(">4sHHIHHI", b), (b"MTMS", 1, 48, 0xCAFE, 2, 1, 1))
        self.assertEqual(struct.unpack_from(">I", b, 20)[0], zlib.crc32(b[:20] + bytes(4) + b[24:128]))
        self.assertEqual(struct.unpack_from(">I", b, 24)[0], zlib.crc32(b[128:224]))
        self.assertEqual((b[28:64], struct.unpack_from(">H", b, 64)[0]), (b"PIANO".ljust(36, b"\0"), 7))
        self.assertEqual(struct.unpack_from(">II4BHBBfffIII4BI", b, 176),
                         (0x1001 << 1 | 1, 2064, 1, 127, 0, 127, 1, 60, 0, -0.25, 1.0, 0.5, 10, 900, 20, 1, 3, 0, 255, 0))

    def test_every_size_comes_back(self):
        for n in (1, 8, 9, 168, 169, 640):
            disk: dict[int, bytes] = {}
            self.assertEqual(Unit(disk).store(5, n), 0)
            u = Unit(disk)
            self.assertEqual(u.load(5), want(n))
            self.assertEqual(max(u.m.n), (128 + 48 * n + 8191) // 8192)
            self.assertTrue(all(AT <= s < AT + 6144 for s in disk))
        self.assertIsNone(u.load(6))
        self.assertEqual(u.so.mt_ms_put(u.buf, ctypes.byref(zone())), 0)

    def test_a_power_cut_leaves_the_old_or_the_new(self):
        base: dict[int, bytes] = {}
        self.assertEqual(Unit(base).store(5, 200), 0)
        seen = set()
        for cut in range(60):
            disk = dict(base)
            done = Unit(disk, cut=cut).store(5, 180, level=bits(2.0)) == 0
            u = Unit(disk)
            got = u.load(5)
            self.assertIn(got, (want(200), want(180, level=bits(2.0))), cut)
            if done:
                self.assertEqual(got, want(180, level=bits(2.0)))
            seen.add(len(got))
            self.assertEqual(u.store(5, 3), 0)
            self.assertEqual((Unit(disk).load(5), Unit(disk).ids()), (want(3), [5]))
        self.assertEqual(seen, {200, 180})

    def test_a_cut_delete_never_brings_an_old_version_back(self):
        base: dict[int, bytes] = {}
        self.assertEqual(Unit(base).store(5, 2), 0)
        u = Unit(base, cut=1 + 1)                           # the new one whole, the old one not cleared
        self.assertEqual(u.store(5, 4), 0)
        self.assertEqual(Unit(base).ids(), [5, 5])
        for cut in (0, 1, 2):
            disk = dict(base)
            v = Unit(disk, cut=cut)
            v.so.mt_ms_drop(v.r, 5, v.sec)
            self.assertIn(Unit(disk).load(5), (want(4), None))

    def test_it_fills_and_empties(self):
        disk: dict[int, bytes] = {}
        u, rnd, have = Unit(disk), random.Random(4), {}
        for _ in range(900):
            id_ = rnd.randrange(1, 260)
            if rnd.random() < 0.25:
                self.assertEqual(u.so.mt_ms_drop(u.r, id_, u.sec), 0 if have.pop(id_, None) else BAD)
                continue
            n = rnd.choice((1, 40, 168, 169, 400, 640))
            r = u.store(id_, n)
            self.assertIn(r, (0, ROOM))
            if r == 0:
                have[id_] = n
        v = Unit(disk)
        self.assertEqual(v.ids(), sorted(have))
        for id_, n in have.items():
            self.assertEqual(v.load(id_), want(n))
        self.assertGreater(sum(v.m.n), 300)

    def test_a_damaged_one_is_not_read(self):
        disk: dict[int, bytes] = {}
        self.assertEqual(Unit(disk).store(5, 100), 0)
        for s, at in ((AT, 9), (AT, 40), (AT, 200), (AT + 5, 77)):
            d = dict(disk)
            b = bytearray(d[s])
            b[at] ^= 1
            d[s] = bytes(b)
            self.assertIsNone(Unit(d).load(5), (s, at))

    def test_bad_zones_are_refused(self):
        u = Unit({})
        u.so.mt_ms_new(u.buf, 5, b"X", 0)
        self.assertEqual(u.so.mt_ms_store(u.r, u.buf, u.sec), BAD)
        for k in (dict(hash=2), dict(size=64), dict(key_lo=9, key_hi=8), dict(vel_hi=128), dict(root=128), dict(tune=0x7FC00000),
                  dict(level=bits(-1.0)), dict(level=bits(17.0)), dict(follow=0x7F800000), dict(start=900), dict(loop=900),
                  dict(turn=3), dict(rnd_lo=9, rnd_hi=8)):
            self.assertEqual(u.so.mt_ms_put(u.buf, ctypes.byref(zone(**k))), BAD, k)
        self.assertEqual(u.so.mt_ms_put(u.buf, ctypes.byref(zone(level=bits(-0.0), end=0, start=0))), 0)

    def test_a_samples_data(self):
        disk: dict[int, bytes] = {}
        u, s, x = Unit(disk), ctypes.create_string_buffer(512), Sx()
        io = ctypes.byref(u.io)

        def put(h, v, size=100):
            return u.so.mt_sx_put(io, U32(h), size, ctypes.byref(v) if v else None, s)

        def get(h, size=100):
            r = u.so.mt_sx_get(io, U32(h), size, ctypes.byref(x), s)
            return tuple(getattr(x, n) for n, _ in Sx._fields_) if r == 0 else r

        same = [1 + (1024 << 1) * i for i in range(65)]     # all in one home sector: 64 fit
        for i, h in enumerate(same):
            self.assertEqual(put(h, Sx(i, 60, 1, 5, 9)), 0 if i < 64 else ROOM)
        self.assertEqual([get(h) for h in same[:64]], [(i, 60, 1, 5, 9) for i in range(64)])
        self.assertEqual(put(same[0], None), 0)
        self.assertEqual((get(same[0]), get(same[63])), (BAD, (63, 60, 1, 5, 9)))
        self.assertEqual(put(same[63], Sx(8, 0xFF, 0, 0, 0)), 0)     # its own record, not the free one before it
        self.assertEqual(put(same[63], None), 0)
        self.assertEqual((get(same[63]), get(same[1], 101)), (BAD, BAD))
        self.assertEqual((put(2, Sx(1, 60)), put(1, Sx(70000, 60)), put(1, Sx(1, 60, 1, 9, 9))), (BAD, BAD, BAD))
        self.assertTrue(all(SX <= k < SX + 1024 for k in disk))
        self.assertLessEqual(SX + 1024, 0x4DC000)


class Commands(unittest.TestCase):
    """What a host sends (multirx.c, spec/multi-samples.md 7)"""

    def setUp(self):
        self.disk: dict[int, bytes] = {}
        self.u, self.x = Unit(self.disk), Rx()

    def ask(self, cmd: int, body: bytes, room: int = 1992, write: int = 1) -> tuple[int, bytes]:
        rq = b"\1\2" + bytes([cmd]) + body
        rp, st = ctypes.create_string_buffer(b"\xEE" * (room + 16), room + 16), U8(0)
        n = self.u.so.mt_ms_answer(ctypes.byref(self.x), ctypes.byref(self.u.io), write, rq, len(rq), rp, 4, room, ctypes.byref(st))
        self.assertLessEqual(n, room)
        self.assertEqual(rp.raw[n:], b"\xEE" * (room + 16 - n))
        return st.value, rp.raw[4:n]

    def ready(self):
        for _ in range(13):
            r = self.ask(105, b"\0\0\0")
            if r[0] != 4:
                return r
        self.fail("never ready")

    @staticmethod
    def raw(zones: int) -> list[bytes]:
        u = Unit({})
        u.store(1, zones)
        return [u.buf.raw[128 + 48 * i:176 + 48 * i] for i in range(zones)]

    def send(self, id_: int, zones: list[bytes], name: bytes = b"PIANO", folder: int = 7) -> int:
        self.assertEqual(self.ask(105, struct.pack("<BIH", 2, id_, folder) + name)[0], 0)
        for i in range(0, len(zones), 10):
            some = zones[i:i + 10]
            st, a = self.ask(105, struct.pack("<BH", 3, i) + b"".join(some))
            self.assertEqual((st, a), (0, b"\3" + struct.pack("<H", i + len(some))))
        return self.ask(105, b"\4")[0]

    def fetch(self, id_: int) -> tuple[bytes, list[bytes]]:
        got: list[bytes] = []
        while True:
            st, a = self.ask(105, struct.pack("<BIH", 1, id_, len(got)))
            self.assertEqual(st, 0)
            n, folder, ln = struct.unpack_from("<HHB", a, 1)
            z = a[6 + ln:]
            self.assertEqual(len(z) % 48, 0)
            got += [z[k:k + 48] for k in range(0, len(z), 48)]
            if len(got) >= n:
                return a[6:6 + ln], got

    def listed(self) -> dict[int, tuple[int, int, bytes]]:
        out, at = {}, 0
        while at != 0xFFFF:
            st, a = self.ask(105, struct.pack("<BH", 0, at))
            self.assertEqual(st, 0)
            at, k = struct.unpack_from("<H", a, 1)[0], 3
            while k < len(a):
                id_, gen, zones, _folder, ln = struct.unpack_from("<IIHHB", a, k)
                self.assertNotIn(id_, out)
                out[id_] = (gen, zones, a[k + 13:k + 13 + ln])
                k += 13 + ln
        return out

    def test_there_and_back(self):
        self.assertEqual(self.ready(), (0, b"\0\xff\xff"))
        z = self.raw(300)
        self.assertEqual(self.send(9, z), 0)
        self.assertEqual(self.fetch(9), (b"PIANO", z))
        self.assertEqual(self.send(9, z[:5], b"N" * 50), 0)
        self.assertEqual(self.fetch(9), (b"N" * 35, z[:5]))
        self.assertEqual(self.listed(), {9: (2, 5, b"N" * 35)})
        self.x = Rx()                                       # after a power-on
        self.ready()
        self.assertEqual(self.fetch(9), (b"N" * 35, z[:5]))
        self.assertEqual((self.ask(105, struct.pack("<BI", 5, 9))[0], self.listed()), (0, {}))
        self.assertEqual(self.ask(105, struct.pack("<BIH", 1, 9, 0))[0], 1)

    def test_a_long_list_comes_in_pages_and_a_full_table_says_so(self):
        self.ready()
        z = self.raw(1)
        for i in range(384):
            self.assertEqual(self.send(i + 1, z, b"S%034d" % i), 0)
        self.assertEqual(self.send(999, z), 5)
        self.assertEqual(self.listed(), {i + 1: (1, 1, b"S%034d" % i) for i in range(384)})

    def test_what_is_out_of_order_is_refused(self):
        self.assertEqual(self.ask(105, struct.pack("<BIH", 2, 5, 0) + b"X")[0], 4)     # the places are not read yet
        self.ready()
        z = self.raw(3)
        self.assertEqual(self.ask(105, b"\3\0\0" + z[0])[0], 1)                       # no BEGIN
        self.assertEqual(self.ask(105, b"\4")[0], 1)
        self.assertEqual(self.ask(105, struct.pack("<BIH", 2, 0, 0) + b"X")[0], 1)     # id 0
        self.assertEqual(self.ask(105, struct.pack("<BIH", 2, 5, 0) + b"X")[0], 0)
        self.assertEqual(self.ask(105, b"\3\0\0" + z[0])[0], 0)
        self.assertEqual(self.ask(105, b"\3\0\0" + z[1]), (1, b"\3\1\0"))             # the same place again
        self.assertEqual(self.ask(105, b"\3\1\0" + z[1][:-1])[0], 1)
        self.assertEqual(self.ask(105, b"\3\1\0" + b"\0" * 48)[0], 1)                 # not a zone
        self.assertEqual(self.ask(105, b"\4", write=0)[0], 4)                          # the +Drive is busy: kept, ask again
        self.assertEqual(self.ask(105, b"\4")[0], 0)
        self.assertEqual(self.fetch(5)[1], z[:1])
        for body in (b"\x09", b"\1", b"\0", b"\2\1"):
            self.assertEqual(self.ask(105, body)[0], 1)
        self.assertEqual(self.ask(107, b"\0")[0], 2)
        for cmd in (105, 106):
            rnd = random.Random(cmd)
            for _ in range(4000):
                self.ask(cmd, bytes([rnd.randrange(8)]) + rnd.randbytes(rnd.randrange(120)), rnd.choice((64, 90, 400, 1992)))
        self.assertTrue(all(AT <= s < SX + 1024 for s in self.disk))

    def test_a_samples_data_from_a_host(self):
        key = struct.pack("<II", 0x1235, 9000)
        self.assertEqual(self.ask(106, b"\0" + key)[0], 1)
        v = struct.pack("<HBBII", 16, 48, 1, 100, 8000)
        self.assertEqual(self.ask(106, b"\1" + key + v, write=0)[0], 4)
        self.assertEqual(self.ask(106, b"\1" + key + v)[0], 0)
        self.assertEqual(self.ask(106, b"\0" + key), (0, b"\0" + v))
        self.assertEqual((self.ask(106, b"\2" + key)[0], self.ask(106, b"\0" + key)[0]), (0, 1))


if __name__ == "__main__":
    unittest.main()
