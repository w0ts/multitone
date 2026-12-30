"""Stage 1's type guard (kit/csrc/multitone/s1stash.c), built here for this computer: a project of sounds on wide machines loaded
and saved by stock 1.12, which sets each one's type to 0 and clears its link, comes back byte for byte, however many there are."""
from __future__ import annotations

import ctypes
import pathlib
import random
import shutil
import struct
import subprocess
import tempfile
import unittest

SRC = pathlib.Path(__file__).resolve().parents[2] / "kit/csrc/multitone"
TYPE, BYTES, LINK = 244, 359, range(36, 92, 8)
KIT0, KIT_BYTES, KITS, STRIDE = 0x4210D08C, 23921, 129, 1163
KIT = [KIT0 + KIT_BYTES * k + 52 + STRIDE * t for k in range(KITS) for t in range(16)]
POOL = [0x4240DBCB + STRIDE * n for n in range(128)]
CLIPBOARD = 0x44700000


def stored(n: int, type_: int = 0xC0) -> bytes:
    """a stored sound of its own: its values, and the link to its record"""
    b = bytearray(random.Random(n).randbytes(BYTES))
    b[TYPE] = type_
    for at, v in zip(LINK, (0x5700 | n >> 16, n & 0xFFFF, 0x1234, 0x5678, n & 0xFFFF ^ 0xFFFF, 40, 0x9ABC)):
        b[at:at + 2] = struct.pack(">H", v)
    return bytes(b)


def stock(b: bytes) -> bytes:
    """what stock 1.12's own load and save make of it: FM TONE, no link"""
    out = bytearray(b)
    out[TYPE] = 0
    for at in LINK:
        out[at:at + 2] = b"\0\0"
    return bytes(out)


class Guard(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
        if cc is None:
            raise RuntimeError("test_s1stash_c needs a host C compiler (cc)")
        cls.dir = pathlib.Path(tempfile.mkdtemp(prefix="s1stash-"))
        subprocess.run([cc, "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", "-shared", "-fPIC", "-D__section__(x)=__unused__", "-o",
                        str(cls.dir / "s.so"), str(SRC / "s1stash.c")], check=True)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir)

    def setUp(self):
        self.runs = 0
        self.fresh()

    def fresh(self):
        """the guard as after a power-on: a library of its own, its state at zero"""
        self.runs += 1
        own = self.dir / f"{self._testMethodName}{self.runs}.so"
        shutil.copy(self.dir / "s.so", own)
        self.c = ctypes.CDLL(str(own))

    def load(self, live: int, b: bytes):
        self.c.s1t_load(ctypes.c_uint32(live), b)

    def save(self, live: int, b: bytes, type_live: int = 0) -> bytes:
        out = ctypes.create_string_buffer(stock(b), BYTES)
        self.c.s1t_back(out, ctypes.c_uint32(live), ctypes.c_uint32(type_live))
        return out.raw

    def lost(self, sounds: dict[int, bytes]) -> int:
        for live, b in sounds.items():
            self.load(live, b)
        return sum(self.save(live, b) != b for live, b in sounds.items())

    def test_projects_of_wide_sounds(self):
        """255 and 256 different ones, and all a project holds: 129 kits of 16 and the pool's 128"""
        every = KIT + POOL
        for n in (1, 255, 256, 300, len(KIT), len(every)):
            with self.subTest(n):
                self.fresh()
                self.assertEqual(self.lost({live: stored(n * 5000 + k) for k, live in enumerate(every[:n])}), 0)

    def test_the_pool_beside_other_sounds(self):
        """a full pool, then sounds loaded elsewhere (a clipboard, a task's own copy): the pool keeps all of its machines"""
        pool = {live: stored(k, 51 if k % 2 else 0xC0) for k, live in enumerate(POOL)}
        for live, b in pool.items():
            self.load(live, b)
        for k in range(200):
            b = stored(9000 + k)
            self.load(CLIPBOARD + 0x500 * k, b)
            self.assertEqual(self.save(CLIPBOARD + 0x500 * k, b), b)
        self.assertEqual(sum(self.save(live, b)[TYPE] != b[TYPE] for live, b in pool.items()), 0)

    def test_another_project_loaded_over_it(self):
        self.assertEqual(self.lost({live: stored(k) for k, live in enumerate(KIT[:250])}), 0)
        second = {live: stored(50000 + k, 0xC1 if k % 3 else 2) for k, live in enumerate(KIT[:250])}
        for live, b in second.items():
            self.load(live, b)
        for live, b in second.items():
            self.assertEqual(self.save(live, b), b if b[TYPE] == 0xC1 else stock(b))

    def test_what_is_not_the_sound_that_was_loaded(self):
        """a value changed, another machine picked, another sound in its place, one never loaded: as stock saves it"""
        for live in (KIT[0], KIT[-1], POOL[0], POOL[-1], CLIPBOARD):
            b, edited = stored(1), bytearray(stored(1))
            edited[100] ^= 1
            self.load(live, b)
            self.assertEqual(self.save(live, b), b)
            self.assertEqual(self.save(live, bytes(edited)), stock(edited))
            self.assertEqual(self.save(live, b, 3), stock(b))
            self.assertEqual(self.save(live, stored(2)), stock(stored(2)))
            self.assertEqual(self.save(live + 1, b), stock(b))
            self.load(live, stored(3, 4))
            self.assertEqual(self.save(live, b), stock(b))

    def test_machines_below_0x80_and_a_sound_without_a_link(self):
        """the type alone comes back"""
        for b in (stored(1, 51), stored(2)[:36] + b"\0" + stored(2)[37:]):
            want = bytearray(stock(b))
            want[TYPE] = b[TYPE]
            self.load(KIT[5], stored(7))                        # (a link there before)
            self.load(KIT[5], b)
            self.assertEqual(self.save(KIT[5], b), bytes(want))


if __name__ == "__main__":
    unittest.main()
