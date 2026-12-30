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
STEP = ctypes.CFUNCTYPE(None)
HOST = """
void (*host_step)(void);
void __sanitizer_cov_trace_pc(void);
void __sanitizer_cov_trace_pc(void) { if (host_step) host_step(); }
"""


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
        flags = [cc, "-std=c11", "-Wall", "-Wextra", "-Werror", "-fPIC", "-D__section__(x)=__unused__"]
        subprocess.run([*flags, "-O2", "-shared", "-o", str(cls.dir / "s.so"), str(SRC / "s1stash.c")], check=True)
        # the same one, calling host_step between its steps (each branch and each turn of a loop)
        (cls.dir / "host.c").write_text(HOST)
        subprocess.run([*flags, "-c", "-o", str(cls.dir / "host.o"), str(cls.dir / "host.c")], check=True)
        clang = "clang" in subprocess.run([cc, "--version"], capture_output=True, text=True, check=True).stdout
        steps = "-fsanitize-coverage=trace-pc" + ",no-prune" * clang             # (clang leaves out what it can tell from others)
        subprocess.run([*flags, "-O0", steps, "-c", "-o", str(cls.dir / "s.o"), str(SRC / "s1stash.c")], check=True)
        subprocess.run([cc, "-shared", "-o", str(cls.dir / "steps.so"), str(cls.dir / "s.o"), str(cls.dir / "host.o")], check=True)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir)

    def setUp(self):
        self.runs = 0
        self.fresh()

    def fresh(self, lib: str = "s.so"):
        """the guard as after a power-on: a library of its own, its state at zero"""
        self.runs += 1
        own = self.dir / f"{self._testMethodName}{self.runs}.so"
        shutil.copy(self.dir / lib, own)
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

    def cut_in(self, at: int, call, other) -> bool:
        """CALL, and OTHER run by another task after its step AT -> False: it has no such step"""
        n = 0

        def step():
            nonlocal n
            n += 1
            if n == at + 1:
                hook.value = None
                other()
        hook = ctypes.c_void_p.in_dll(self.c, "host_step")
        cb = STEP(step)
        hook.value = ctypes.cast(cb, ctypes.c_void_p).value
        call()
        hook.value = None
        return n > at

    def test_a_save_in_the_middle_of_a_load(self):
        """another task saves the sound while it is loaded anew: the machine and link of one of the two or stock's own, never the type of
        one with the link of the other; in a sound's own place, and in one a clipboard's sound is given that another had"""
        a, b = stored(1, 0xC0), stored(2, 0xC1)
        twin = b[:94] + a[94:242] + b[242:]                     # b's machine, a's values
        for live, new in ((KIT[7], b), (KIT[7], twin), (POOL[3], b), (POOL[3], twin), (CLIPBOARD, b), (CLIPBOARD, twin), (None, twin)):
            self.fresh("steps.so")
            for at in range(100000):
                for k in range(1 if live else 64):              # (None: every other place taken by sounds with a's values)
                    self.load(live or CLIPBOARD + 0x500 * k + 0x40000 * (at % 2), a)
                to, got = live or CLIPBOARD + 0x500 * (1000 + at), []
                more = self.cut_in(at, lambda: self.load(to, new), lambda: got.extend((self.save(to, a), self.save(to, new))))
                self.assertEqual(self.save(to, new), new)
                if not more:
                    break
                for out, sound in zip(got, (a, new)):
                    link = [out[k:k + 2] for k in LINK]
                    fits = {x[TYPE]: [x[k:k + 2] for k in LINK] for x in ((a, new) if live else (new,))} | {0: [b"\0\0"] * 7}
                    self.assertEqual(link, fits.get(out[TYPE]), (at, live, out[TYPE]))
            self.assertGreater(at, 20)

    def test_a_load_in_the_middle_of_a_save(self):
        a, b = stored(1, 0xC0), stored(2, 0xC1)
        self.fresh("steps.so")
        for at in range(100000):
            self.load(KIT[7], a)
            out = ctypes.create_string_buffer(stock(a), BYTES)
            live = ctypes.c_uint32(KIT[7])
            more = self.cut_in(at, lambda: self.c.s1t_back(out, live, ctypes.c_uint32(0)), lambda: self.load(KIT[7], b))
            self.assertIn(out.raw, (a, stock(a)))
            if not more:
                break
        self.assertGreater(at, 20)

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
