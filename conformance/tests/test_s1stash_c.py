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
static unsigned host_masked;                        /* interrupts masked: no other task and no interrupt gets in */
unsigned s1t_mask(void);
void s1t_unmask(unsigned sr);
unsigned s1t_mask(void) { return host_masked++; }
void s1t_unmask(unsigned sr) { host_masked = sr; }
void __sanitizer_cov_trace_pc(void);
void __sanitizer_cov_trace_pc(void) { if (host_step && !host_masked) host_step(); }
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
        # the same one, calling host_step between its steps (each branch and each turn of a loop)
        (cls.dir / "host.c").write_text(HOST)
        subprocess.run([*flags, "-c", "-o", str(cls.dir / "host.o"), str(cls.dir / "host.c")], check=True)
        subprocess.run([*flags, "-O2", "-shared", "-o", str(cls.dir / "s.so"), str(SRC / "s1stash.c"), str(cls.dir / "host.o")], check=True)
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

    def copy(self, dst: int, src: int, n: int = STRIDE):
        """stock copies N bytes from SRC to DST (s1type.S, at the call sites that copy sounds and kits)"""
        self.c.s1t_copy(ctypes.c_uint32(dst), ctypes.c_uint32(src), ctypes.c_uint32(n))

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

    def test_copy_paste_undo(self):
        """TRK + COPY, PASTE on another track, UNDO, PASTE again: the machine and link go where the sound goes"""
        a, b, clip, undo = stored(1, 0xC0), stored(2, 0xC1), CLIPBOARD, CLIPBOARD + 0x800
        self.load(KIT[0], a)
        self.load(KIT[1], b)
        self.copy(clip, KIT[0])
        self.copy(undo, KIT[1])
        self.copy(KIT[1], clip)
        self.assertEqual((self.save(KIT[0], a), self.save(KIT[1], a)), (a, a))
        self.copy(KIT[1], undo)
        self.assertEqual((self.save(KIT[1], b), self.save(KIT[1], a)), (b, stock(a)))
        self.copy(KIT[1], clip)
        self.assertEqual(self.save(KIT[1], a), a)

    def swap(self, x: int, y: int):
        """stock's track swap, 0x40041acc: both out to its stack, then back crossed"""
        s1, s2 = 0x46A0E674, 0x46A0EB00
        for dst, src in ((s1, x), (s2, y), (x, s2), (y, s1)):
            self.copy(dst, src)

    def test_same_values_on_different_machines(self):
        """two sounds with the same values, swapped or one pasted over the other: each keeps its own machine; so does an FM TONE sound,
        copied over a place that had one of ours"""
        a = stored(1, 0xC0)
        b = stored(2, 0xC1)[:94] + a[94:242] + stored(2, 0xC1)[242:]
        fm = stock(a)
        self.load(KIT[0], a)
        self.load(KIT[1], b)
        self.load(KIT[2], fm)
        self.swap(KIT[0], KIT[1])
        self.assertEqual((self.save(KIT[0], b), self.save(KIT[1], a)), (b, a))
        self.swap(KIT[1], KIT[2])
        self.assertEqual((self.save(KIT[1], fm), self.save(KIT[2], a)), (fm, a))
        self.copy(CLIPBOARD, KIT[0])                            # (b's machine in the clipboard, then the FM TONE sound there)
        self.copy(CLIPBOARD, KIT[1])
        self.copy(KIT[0], CLIPBOARD)
        self.assertEqual(self.save(KIT[0], fm), fm)
        self.copy(KIT[2], 0x44990000)                           # (from a sound never seen)
        self.assertEqual(self.save(KIT[2], fm), fm)

    def test_a_kit_and_a_preset(self):
        kit, clip = KIT0 + KIT_BYTES * 3, 0x44829A72
        sounds = [stored(k, 0xC0 + k) if k % 3 else stored(k, 1) for k in range(16)]
        for k, b in enumerate(sounds):
            self.load(kit + 52 + STRIDE * k, b)
            self.load(KIT[128 * 16 + k], stored(77))
        self.copy(clip, kit, KIT_BYTES)
        self.copy(KIT0 + KIT_BYTES * 128, clip, KIT_BYTES)
        for k, b in enumerate(sounds):
            self.assertEqual(self.save(KIT[128 * 16 + k], b), b if b[TYPE] != 1 else stock(b))
        self.load(0x447E33F0, sounds[1])                        # (a preset: loaded into the list's own sound, then copied)
        self.copy(KIT[5], 0x447E33F0)
        self.assertEqual(self.save(KIT[5], sounds[1]), sounds[1])
        for n in (0, 4, 153, STRIDE - 1, STRIDE + 1, 49152):    # (any other length is not a sound's or a kit's)
            self.copy(KIT[5], KIT[0], n)
        self.assertEqual(self.save(KIT[5], sounds[1]), sounds[1])

    def test_a_clear(self):
        """a sound cleared: FM TONE, also when its values were the ones a clear writes; UNDO gives it back; a new project's first kit
        cleared, then copied over the others"""
        a, undo = stored(1), CLIPBOARD
        self.load(KIT[0], a)
        self.copy(undo, KIT[0])
        self.c.s1t_clear(ctypes.c_uint32(KIT[0]))
        self.assertEqual(self.save(KIT[0], a), stock(a))
        self.copy(KIT[0], undo)
        self.assertEqual(self.save(KIT[0], a), a)
        for live in KIT[:32]:
            self.load(live, a)
        for live in KIT[:16]:
            self.c.s1t_clear(ctypes.c_uint32(live))
        self.c.s1t_clear(ctypes.c_uint32(0x44990000))           # (one never seen: nothing)
        self.copy(KIT0 + KIT_BYTES, KIT0, KIT_BYTES)
        self.assertEqual([self.save(live, a) for live in KIT[:32]], [stock(a)] * 32)

    def test_a_copy_edited_after_it(self):
        a, edited = stored(1), bytearray(stored(1))
        edited[120] ^= 4
        self.load(KIT[0], a)
        self.copy(KIT[1], KIT[0])
        self.assertEqual(self.save(KIT[1], bytes(edited)), stock(edited))
        self.assertEqual(self.save(KIT[1], a, 2), stock(a))

    def test_more_clipboards_than_places(self):
        """the 64 other places run out: the oldest goes, and its sound is FM TONE wherever it is pasted, never on another's machine,
        though all have the same values; the project's own sounds keep theirs"""
        v = stored(0)[94:242]
        sounds = [b[:94] + v + b[242:] for b in (stored(k, 0xC0 + k % 32) for k in range(200))]
        for k, b in enumerate(sounds):
            self.load(KIT[k], b)
            self.copy(CLIPBOARD + 0x500 * k, KIT[k])
        got = []
        for k, b in enumerate(sounds):
            self.load(KIT[1000], stored(0, 0xDF))
            self.copy(KIT[1000], CLIPBOARD + 0x500 * k)
            got.append(self.save(KIT[1000], b))
        self.assertEqual(got, [stock(b) for b in sounds[:136]] + sounds[136:])
        self.assertEqual([self.save(KIT[k], b) for k, b in enumerate(sounds)], sounds)

    def test_sounds_without_a_machine_take_no_place(self):
        """the lists of stock presets and kits, row after row: a clipboard's machine stays"""
        a = stored(1)
        self.load(KIT[0], a)
        self.copy(CLIPBOARD, KIT[0])
        for k in range(500):
            self.load(0x44900000 + 0x500 * k, stored(k, 3))
            self.copy(0x44C00000 + 0x500 * k, 0x44900000 + 0x500 * k)
        self.copy(KIT[1], CLIPBOARD)
        self.assertEqual(self.save(KIT[1], a), a)

    def test_one_in_the_middle_of_another(self):
        """a copy, a load or the swap by another task or an interrupt, after any step of a copy or a load, all the sounds with the same
        values: once both are done every sound has its own machine and link"""
        v = stored(0)[94:242]
        a, b, c = (x[:94] + v + x[242:] for x in (stored(1, 0xC1), stored(2, 0xC2), stored(3, 0xC3)))
        x, y, z, w, clip, clip2 = KIT[7], KIT[8], POOL[3], KIT[9], CLIPBOARD, CLIPBOARD + 0x800
        firsts = {"copy out": lambda: self.copy(clip, x), "copy in": lambda: self.copy(y, x), "load": lambda: self.load(clip, a)}
        others = {"copy out": lambda: self.copy(clip2, z), "copy in": lambda: self.copy(w, z), "load": lambda: self.load(clip2, c),
                  "swap": lambda: self.swap(z, w)}
        for one, call in firsts.items():
            for two, other in others.items():
                with self.subTest(f"{two} in {one}"):
                    self.fresh("steps.so")
                    for at in range(100000):
                        for k in range(at % 3):                 # (the round of the other places at any point)
                            self.load(CLIPBOARD + 0x9000 + 0x500 * k, b)
                        for live, s in ((x, a), (y, b), (z, c), (w, b)):
                            self.load(live, s)
                        more = self.cut_in(at, call, other)
                        if not more:                            # (past the last step: one after the other)
                            other()
                        if one != "copy in":
                            self.copy(y, clip)
                        if two in ("copy out", "load"):
                            self.copy(w, clip2)
                        self.assertEqual((self.save(y, a), self.save(w, c)), (a, c), at)
                        if not more:
                            break

    def test_a_paste_in_the_middle_of_a_save(self):
        a, b = stored(1, 0xC0), stored(2, 0xC1)
        self.fresh("steps.so")
        for at in range(100000):
            self.load(KIT[7], a)
            self.load(KIT[8], b)
            out, live = ctypes.create_string_buffer(stock(a), BYTES), ctypes.c_uint32(KIT[7])
            more = self.cut_in(at, lambda: self.c.s1t_back(out, live, ctypes.c_uint32(0)), lambda: self.copy(KIT[7], KIT[8]))
            self.assertIn(out.raw, (a, stock(a)))
            if not more:
                break
        self.assertGreater(at, 20)


if __name__ == "__main__":
    unittest.main()
