"""The kit's reader of a multi-sample in one piece (kit/csrc/mtlib/multi.c) against mtkit/multi.py, on whole, cut and damaged
ones; then the C alone under the address and undefined-behaviour checkers, each table in a buffer of exactly its size.
MT_FUZZ=N: N damaged pieces (default 20,000)."""
from __future__ import annotations

import ctypes
import os
import pathlib
import random
import shutil
import struct
import subprocess
import tempfile
import unittest
from dataclasses import replace

from mtkit import multi as M

SRC = pathlib.Path(__file__).resolve().parents[2] / "kit/csrc/mtlib"
FUZZ = int(os.environ.get("MT_FUZZ", "20000"))
U32 = ctypes.c_uint32
WALK = r"""
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "multi.h"
int main(int argc, char **argv)
{
    static unsigned char all[1 << 16];
    unsigned long n = fread(all, 1, sizeof all, stdin), left = strtoul(argc > 1 ? argv[1] : "1", 0, 10), good = 0;
    srand(7);
    while (left--) {
        unsigned have = rand() % 4 ? (unsigned)(n > MT_MULTI_TABLE ? MT_MULTI_TABLE : n) : (unsigned)(rand() % 700);
        unsigned size = rand() % 4 ? (unsigned)n : (unsigned)rand();
        unsigned char *t = malloc(have ? have : 1);
        memcpy(t, all, have);
        for (int k = rand() % 4; k && have; k--)
            t[(rand() % 2 ? (unsigned)rand() % 160u : (unsigned)rand()) % have] = (unsigned char)(rand() % 3 ? rand() : 0xFF * (rand() % 2));
        unsigned zones = mt_multi_check(t, have, size);
        good += zones != 0;
        for (unsigned i = 0; i < zones; i++) {
            struct mt_multi_zone z;
            mt_multi_zone(t, i, &z);
            if (z.at + 2ull * z.frames > size || z.loop + 2u > z.frames || z.key_hi > 127 || z.key_lo > z.key_hi)
                abort();
        }
        for (int k = 0; zones && k < 8; k++) {
            int r, i = mt_multi_pick(t, rand() % 128u, rand() % 128u, (unsigned)rand(), rand() % 255u, &r);
            if (i >= (int)zones)
                abort();
        }
        free(t);
    }
    printf("%lu\n", good);
    return 0;
}
"""


class CZone(ctypes.Structure):
    _fields_ = [(n, ctypes.c_uint8) for n in ("key_lo", "key_hi", "vel_lo", "vel_hi", "loops", "turn", "turns", "rnd_lo", "rnd_hi")] + \
               [(n, U32) for n in ("at", "frames", "loop")] + [(n, ctypes.c_uint32) for n in ("rate", "level", "track")]


def bits(x: float) -> int:
    return struct.unpack("<I", struct.pack("<f", x))[0]


def pack(r: random.Random, n: int) -> bytes:
    out = []
    for lo in sorted(r.randint(0, 120) for _ in range(n)):
        v = sorted(r.choices(range(128), k=2)) if r.random() < 0.5 else (0, 127)
        turns = r.choice((0, 0, 2, 3))
        body = r.randbytes(2 * r.randint(2, 40))
        out.append((M.Zone((lo, r.randint(lo, 127)), tuple(v), rate=r.choice((1.0, 0.5, 2.25)), turn=(r.randint(1, turns), turns) if turns else (0, 0),
                           random=r.choice(((0, 0), (0, 128), (128, 255))), level=r.choice((0.0, 1.0, 1.5)),
                           loop=r.randint(0, len(body) // 2 - 2) if r.random() < 0.3 else None, track=r.choice((1.0, 0.0, -1.0))), body))
    return M.build(out, about=r.choice((b"", b'{"v":1}')))


class Multi(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
        if cls.cc is None:
            raise RuntimeError("test_multi_c needs a host C compiler (cc)")
        cls.dir = pathlib.Path(tempfile.mkdtemp(prefix="mtmulti-"))
        cls.addClassCleanup(shutil.rmtree, cls.dir)
        subprocess.run([cls.cc, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-shared", "-fPIC", "-o", str(cls.dir / "m.so"), str(SRC / "multi.c")], check=True)
        cls.so = ctypes.CDLL(str(cls.dir / "m.so"))
        cls.so.mt_multi_check.restype = U32

    def c(self, b: bytes, size: int) -> list[CZone] | None:
        n = self.so.mt_multi_check(b, U32(len(b)), U32(size))
        out = [CZone() for _ in range(n)]
        for i, z in enumerate(out):
            self.so.mt_multi_zone(b, U32(i), ctypes.byref(z))
        return out or None

    def same(self, b: bytes, size: int) -> list[M.Zone] | None:
        want, got = M.read(b, size), self.c(b, size)
        self.assertEqual(want is None, got is None)
        for z, c in zip(want or [], got or []):
            self.assertEqual((z.keys, z.velocities, z.at, z.frames, z.turn, z.random, z.loop is not None),
                             ((c.key_lo, c.key_hi), (c.vel_lo, c.vel_hi), c.at, c.frames, (c.turn, c.turns), (c.rnd_lo, c.rnd_hi), bool(c.loops)))
            self.assertEqual((bits(z.rate), bits(z.level), bits(z.track)), (c.rate, c.level, c.track))
            self.assertTrue(z.loop is None or z.loop == c.loop)
        return want

    def test_what_is_built_is_read(self):
        r = random.Random(1)
        for n in (1, 2, 7, 60, 512):
            b = pack(r, n)
            zones = self.same(b[:64 + 32 * 512], len(b))
            self.assertEqual(len(zones), n)
            for _ in range(400):
                key, vel, turn, rnd = r.randint(0, 127), r.randint(0, 127), r.randint(0, 9), r.randint(0, 254)
                self.assertEqual(self.so.mt_multi_pick(b, key, vel, turn, rnd, None), M.pick(zones, key, vel, turn, rnd))

    def test_refused(self):
        z = M.Zone((10, 20))
        good = M.build([(z, bytes(20)), (replace(z, keys=(12, 30)), bytes(1000))])
        self.assertEqual(len(self.same(good, len(good))), 2)
        nan, inf, tiny = 0x7FC00000, 0x7F800000, 1
        for name, at, v in (("magic", 0, 0x324D5744), ("no zones", 8, 0), ("too many", 8, 513), ("longer than the entry", 12, len(good) + 1),
                            ("shorter than its map", 12, 100), ("keys the wrong way", 64, 0x7F00_0A14), ("velocity 128", 64, 0x8000_140A),
                            ("not sorted", 64, 0x7F00_1E0D), ("a sound in the map", 68, 64), ("not on a word", 68, 514), ("a sound behind the end", 68, len(good) + 4),
                            ("one frame", 72, 1), ("too many frames", 72, len(good)), ("frames that wrap", 72, 0x80000002), ("rate 0", 76, 0), ("rate -1", 76, bits(-1.0)),
                            ("rate not a number", 76, nan), ("rate too high", 76, 0x47800001), ("rate too small", 76, tiny), ("level endless", 84, inf),
                            ("level -1", 84, bits(-1.0)), ("level 17", 84, bits(17.0)), ("track 17", 92, bits(-17.0)), ("track not a number", 92, nan)):
            with self.subTest(name):
                self.assertIsNone(self.same(good[:at] + struct.pack("<I", v) + good[at + 4:], len(good)))
        for n in range(0, 130, 3):
            self.assertIsNone(self.same(good[:n], len(good)) if n < 128 else None)

    def test_damaged_ones_read_alike(self):
        r = random.Random(2)
        some = [pack(r, n) for n in (1, 3, 20)]
        read = 0
        for _ in range(FUZZ // 5):
            b = bytearray(r.choice(some))
            for _ in range(r.randint(0, 3)):
                b[r.randrange(min(len(b), 200))] = r.choice((0, 1, 127, 128, 255, r.randrange(256)))
            read += self.same(bytes(b[:r.choice((len(b), r.randrange(len(b))))]), r.choice((len(b), r.randrange(2 * len(b))))) is not None
        self.assertGreater(read, FUZZ // 100)

    def test_the_c_reads_nothing_outside_its_table(self):
        (self.dir / "w.c").write_text(WALK)
        subprocess.run([self.cc, "-std=c11", "-g", "-O1", "-fsanitize=address,undefined", "-fno-sanitize-recover=all", f"-I{SRC}", "-o",
                        str(self.dir / "w"), str(self.dir / "w.c"), str(SRC / "multi.c")], check=True)
        for n in (1, 5, 300):
            p = subprocess.run([str(self.dir / "w"), str(FUZZ)], input=pack(random.Random(n), n)[:1 << 16], capture_output=True)
            self.assertEqual(p.returncode, 0, p.stderr.decode()[-2000:])
            self.assertGreater(int(p.stdout), FUZZ // 10)


if __name__ == "__main__":
    unittest.main()
