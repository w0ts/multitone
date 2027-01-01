"""RESTART's store of stock 1.12's working project (kit/csrc/multitone/wstore.c), compiled for this computer against a +Drive in
memory: whatever write is refused, wherever the power goes, in the middle of a sector too, a whole project is left, the one stock
would start; and what stock's power-fail interrupt makes of it when it comes in between."""
from __future__ import annotations

import ctypes
import pathlib
import shutil
import struct
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
A, B, NONE = 0x40000, 0x48000, 0xFFFFFFFF
BYTES = 0x8000 * 4 + 12_345 // 4 * 4                          # a small image: four of stock's chunks and a part of one
U32 = ctypes.c_uint32
LATER, SECOND = 0x4C415445, 132_000_000                       # wstore.h MT_RX_LATER; the clock, 132 MHz
CB = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_int, U32, U32, ctypes.c_void_p)

HOST = """
#include "../mtdata/mtdata.h"
static int (*dev)(int, mt_u32, mt_u32, void *);
static mt_u8 img[%d] __attribute__((aligned(16)));
mt_u32 host_next, host_current;
#define MT_WS_HOST
#define MT_READ(s, n, p) dev(0, s, n, p)
#define MT_WRITE(s, n, p) dev(1, s, n, (void *)(p))
#define IMAGE ((const mt_u8 *)img)
#define BYTES %du
#define NEXT host_next
#define CURRENT host_current
mt_u32 host_clock, host_taken, host_busy, host_queue;        /* stock's job queue: HOST_QUEUE it exists; HOST_BUSY another has its mutex */
static mt_u32 queue[32];
static int job_try(void *m)
{
    if ((mt_u8 *)m != (mt_u8 *)queue + 4 || host_busy || host_taken)
        return 0;
    host_taken = 1;
    return 1;
}
static void job_free(void *m)
{
    if ((mt_u8 *)m == (mt_u8 *)queue + 4)
        host_taken = 0;
}
#define JOBS (host_queue ? (mt_u8 *)queue : (mt_u8 *)0)
#define JOB_TRY job_try
#define JOB_FREE job_free
#define JOB_AT(q, o) (*(volatile mt_u32 *)((q) + (o)))
#define CLOCK host_clock
#include "wstore.c"
void host_jobs(mt_u32 waiting)
{
    queue[44 / 4] = 0x100u;
    queue[60 / 4] = 0x100u + waiting;
}
int host_store(int (*d)(int, mt_u32, mt_u32, void *), const mt_u8 *image)
{
    static mt_u8 b[512] __attribute__((aligned(16)));
    dev = d;
    for (mt_u32 k = 0; k < BYTES; k++)
        img[k] = image[k];
    return mt_ws_store(b);
}
""" % (BYTES, BYTES)


def build(where: pathlib.Path) -> ctypes.CDLL:
    cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
    if cc is None:
        raise RuntimeError("test_wstore_c needs a host C compiler (cc)")
    (where / "host.c").write_text(HOST)
    kit = ROOT / "kit/csrc"
    subprocess.run([cc, "-std=gnu11", "-Wall", "-Wextra", "-Werror", "-O1", "-shared", "-fPIC", f"-I{kit / 'multitone'}", "-o",
                    str(where / "w.so"), str(where / "host.c"),
                    *(str(kit / "mtdata" / f) for f in ("boot.c", "slotchk.c", "stamp.c", "record.c"))], check=True)
    return ctypes.CDLL(str(where / "w.so"))


def image(tag: int) -> bytes:
    """a project: a header stock takes (0x400bb5e8), every other byte its own"""
    body = bytearray((k * 7 + tag * 31 + k // 512) & 0xFF for k in range(BYTES))
    body[:4] = b"COKi"
    struct.pack_into(">I", body, 12, 240)
    n = (240 + 8) >> 2
    words = struct.unpack(f">{n}I", body[8:8 + 4 * n])
    struct.pack_into(">I", body, 4, sum(w ^ (k + 1) for k, w in enumerate(words)) & 0xFFFFFFFF)
    return bytes(body)


def checks(sector: bytes) -> bool:
    if sector[:4] != b"COKi" or struct.unpack_from(">I", sector, 12)[0] > 240:
        return False
    n = (struct.unpack_from(">I", sector, 12)[0] + 8) >> 2
    return sum(w ^ (k + 1) for k, w in enumerate(struct.unpack_from(f">{n}I", sector, 8))) & 0xFFFFFFFF == struct.unpack_from(">I", sector, 4)[0]


SECS = -(-BYTES // 512)


class Cut(Exception):
    pass


class Drive:
    """BANKS: what each bank holds (None: nothing). FAIL: the write refused (nothing of it stored); CUT, TORN: the power goes in
    that write, TORN bytes of it stored; BAD: sectors that do not read"""

    def __init__(self, a: bytes | None, b: bytes | None, fail=None, cut=None, torn=0, bad=()):
        self.s: dict[int, bytes] = {}
        for at, img in ((A, a), (B, b)):
            for k in range(SECS if img else 0):
                self.s[at + k] = img[512 * k:512 * k + 512].ljust(512, b"\0")
        self.fail, self.cut, self.torn, self.bad, self.writes, self.dead = fail, cut, torn, set(bad), [], False
        self.cb = CB(self.call)

    def call(self, what, at, n, p):
        if self.dead or (what == 0 and at in self.bad):
            return -1
        if what == 0:
            ctypes.memmove(p, self.s.get(at, bytes(512)), n)
            return 0
        k = len(self.writes)
        self.writes.append((at, n))
        if k == self.fail:
            return -1
        data = ctypes.string_at(p, n)
        if k == self.cut:
            self.dead, data = True, data[:self.torn]
        for i in range(0, len(data), 512):
            part = data[i:i + 512]
            self.s[at + i // 512] = part + self.s.get(at + i // 512, bytes(512))[len(part):]
        return -1 if self.dead else 0

    def starts(self) -> bytes | None:
        """what stock starts with at power-on (0x400f2168): bank A when its header checks, whatever follows; else B"""
        for at in (A, B):
            if checks(self.s.get(at, bytes(512))):
                return b"".join(self.s.get(at + k, bytes(512)) for k in range(SECS))[:BYTES]
        return None

    def power_fail(self, ram: bytes, to: int, old: int):
        """stock's power-fail interrupt (0x400f19b4): the image into bank TO, whole, then the old bank's first byte cleared"""
        self.dead = False
        if to > 1:
            return
        for k in range(SECS):
            self.s[(A, B)[to] + k] = ram[512 * k:512 * k + 512].ljust(512, b"\0")
        if old <= 1:
            at = (A, B)[old]
            self.s[at] = b"\0" + self.s.get(at, bytes(512))[1:]


OLD, NEW, STALE = image(1), image(2), image(3)
GONE = b"\0" + STALE[1:]                                       # the bank before last: its mark cleared, as stock leaves it


class Store(unittest.TestCase):
    def left(self, d: Drive, *want: bytes):
        """stock starts with one of WANT, byte for byte (named: the whole project is no message)"""
        got = d.starts()
        name = {OLD: "old", NEW: "new", STALE: "stale", None: "none"}
        self.assertIn(name.get(got, "a mix"), [name[w] for w in want])

    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.TemporaryDirectory(prefix="wstore-")
        cls.addClassCleanup(cls.dir.cleanup)
        cls.so = build(pathlib.Path(cls.dir.name))

    def store(self, d: Drive, to: int, old: int) -> tuple[bool, int]:
        nxt = U32.in_dll(self.so, "host_next")
        nxt.value, U32.in_dll(self.so, "host_current").value = to, old
        return self.so.host_store(d.cb, NEW) == 0, nxt.value

    def word(self, name: str, value: int | None = None) -> int:
        w = U32.in_dll(self.so, name)
        if value is not None:
            w.value = value & 0xFFFFFFFF
        return w.value

    def queue(self, waiting: int = 0, busy: int = 0) -> None:
        """stock's job queue as it is after its start: WAITING jobs in it, BUSY: another task has its mutex"""
        for name, v in (("host_queue", 1), ("host_busy", busy), ("host_taken", 0)):
            self.word(name, v)
        self.so.host_jobs(waiting)
        self.addCleanup(self.word, "host_queue", 0)

    def ask(self, d: Drive) -> int:
        self.word("host_next", 1)
        self.word("host_current", 0)
        return self.so.host_store(d.cb, NEW)

    def test_no_job_the_queue_is_held_to_the_reset(self):
        self.queue()
        d = self.drive(1)
        self.assertEqual((self.ask(d), self.word("host_taken")), (0, 1))
        self.left(d, NEW)

    def test_a_refused_store_gives_the_queue_back(self):
        self.queue()
        d = self.drive(1, fail=2)
        self.assertEqual((self.ask(d), self.word("host_taken")), (-1, 0))
        self.left(d, OLD)

    def test_a_job_at_work_is_waited_for_5_s_then_refused(self):
        for k, (waiting, busy) in enumerate(((1, 0), (0, 1))):
            with self.subTest(waiting=waiting, busy=busy):
                self.queue(waiting, busy)
                d, t0 = self.drive(1), 0xF0000000 + k * 20 * SECOND     # (the clock wraps on the way)
                for half in range(10):
                    self.word("host_clock", t0 + half * SECOND // 2)
                    self.assertEqual(self.ask(d), LATER)
                self.word("host_clock", t0 + 5 * SECOND)
                self.assertEqual(self.ask(d), -1)
                self.assertEqual((d.writes, self.word("host_taken")), ([], 0))
                self.word("host_clock", t0 + 5 * SECOND + 1000)          # asked again: a new wait
                self.assertEqual(self.ask(d), LATER)
                self.queue()                                            # the job is done: written
                self.assertEqual(self.ask(d), 0)
                self.left(d, NEW)

    def drive(self, to: int, stale: bytes = GONE, **k) -> Drive:
        return Drive(OLD if to else stale, stale if to else OLD, **k)

    def test_written(self):
        for to in (0, 1):
            for stale in (GONE, STALE, None):
                with self.subTest(to=to, stale=stale and stale[:1]):
                    d = self.drive(to, stale)
                    self.assertEqual(self.store(d, to, 1 - to), (True, NONE))
                    self.left(d, NEW)
                    at, was = (A, B)[to], (B, A)[to]
                    self.assertEqual(d.s[was], b"\0" + OLD[1:512])
                    self.assertTrue(all(at <= a and a + n // 512 <= at + SECS + 1 for a, n in d.writes if a != was))
                    self.assertEqual((d.writes[-1], d.writes[-2], d.writes[-3]), ((was, 512), (at, 512), (at, 512)))

    def test_nothing_to_write(self):
        for to in (NONE, 2):
            d = self.drive(1)
            self.assertEqual((self.store(d, to, 0), d.writes), ((True, to), []))

    def test_no_bank_yet(self):
        d = Drive(None, None)
        self.assertEqual(self.store(d, 0, NONE), (True, NONE))
        self.left(d, NEW)

    def test_every_write_refused_once(self):
        for to in (0, 1):
            for stale in (GONE, STALE):
                n = 0
                while True:
                    d = self.drive(to, stale, fail=n)
                    done, left = self.store(d, to, 1 - to)
                    if done:
                        break
                    with self.subTest(to=to, write=n, stale=stale[:1]):
                        self.assertEqual(left, to)             # power-off still writes it
                        self.assertEqual(len(d.writes), n + 1)  # nothing after it
                        # (A never has a mark while B is the open one, but for the first write's own case)
                        self.left(d, OLD, NEW, *[STALE] * (to == 0 and stale == STALE and n == 0))
                        self.assertEqual(b"".join(d.s[(B, A)[to] + k] for k in range(SECS))[:BYTES] == OLD, True)
                        d.power_fail(NEW, left, 1 - to)
                        self.left(d, NEW)
                    n += 1
                self.assertGreater(n, 6)

    def test_the_power_goes_in_every_write(self):
        """whole sectors and parts of one: stock starts the project of before or this one, each whole; and when its power-fail
        interrupt still runs, this one, or (B the target, in the very last write) the one before"""
        for to in (0, 1):
            for stale in (GONE, STALE):
                total = self.count(to, stale)
                for cut in range(total):
                    size = self.sizes[cut]
                    for torn in sorted({t for t in (0, 1, 3, 200, 256, 300, 511, 512, 513, 0x4001, 0x7FFF, size) if t <= size}):
                        with self.subTest(to=to, write=cut, torn=torn, stale=stale[:1]):
                            d = self.drive(to, stale, cut=cut, torn=torn)
                            # (the interrupt never returns: NEXT is what it is at that moment)
                            self.at_cut = None
                            nxt = U32.in_dll(self.so, "host_next")
                            call = d.call

                            def watched(what, at, n, p, call=call, d=d, nxt=nxt):
                                r = call(what, at, n, p)
                                if d.dead and self.at_cut is None:
                                    self.at_cut = nxt.value
                                return r
                            d.cb = CB(watched)
                            self.store(d, to, 1 - to)
                            self.left(d, OLD, NEW, *[STALE] * (to == 0 and stale == STALE and cut == torn == 0))
                            self.assertEqual(self.at_cut, NONE if cut == total - 1 else to)
                            d.power_fail(NEW, self.at_cut, 1 - to)
                            self.left(d, NEW, *[OLD] * (cut == total - 1 and to == 1 and not torn))

    def count(self, to, stale) -> int:
        d = self.drive(to, stale)
        self.store(d, to, 1 - to)
        self.sizes = [n for _, n in d.writes]
        return len(d.writes)

    def test_a_bank_that_does_not_read(self):
        for to in (0, 1):
            for bad in (A, B):
                d = self.drive(to, bad=(bad,))
                self.assertEqual(self.store(d, to, 1 - to), (False, to))
                d.bad.clear()
                self.left(d, OLD, NEW)

    def test_an_image_whose_header_does_not_check(self):
        """never the case while a project is open; then nothing is claimed and the old bank stays"""
        global NEW
        was, NEW = NEW, NEW[:40] + bytes([NEW[40] ^ 1]) + NEW[41:]
        try:
            for to in (0, 1):
                d = self.drive(to)
                self.assertEqual(self.store(d, to, 1 - to), (False, to))
                self.left(d, OLD)
        finally:
            NEW = was


if __name__ == "__main__":
    unittest.main()
