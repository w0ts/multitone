"""Stage 1's scheduled erase (kit/csrc/multitone/s1erase.c, s1stop.c), built here for this computer, over a model drive that
records every call and fails or stops where a test says. Its hardware (stock's block driver and TRIM, the card's state, a timer)
and its neighbours in the kernel (guestrx.c's records, the root, the screen) are stand-ins; its plan, jobs and records are its own."""
from __future__ import annotations

import ctypes
import functools
import pathlib
import re
import shutil
import struct
import subprocess
import tempfile
import unittest
import zlib

from test_library import entry

from mtkit import erase as E
from mtkit import library as L
from mtkit.registry import load

ROOT = pathlib.Path(__file__).resolve().parents[2]
SRC = ROOT / "kit/csrc/multitone"
DEVICE, CEIL = 48_340_992, 0x2C1A000
U32 = ctypes.c_uint32
CB = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_int, U32, U32, ctypes.c_void_p)
SAMPLES = [(0x6F0000, 0x6F0700), (0x6FF800, 0x6FF80E), (0x700000, CEIL - 1)]
DWS5 = b"DWS5" + struct.pack(">2I", 5, 0) + bytes(496)
DWS5 += struct.pack(">I", zlib.crc32(DWS5))

HOST = r"""
#include <stdint.h>
#include <string.h>
typedef uint8_t u8;
typedef uint32_t u32;
#define MT1_KERNEL 1
#define MT1_KERNEL_DEFS 1
#include "s1.h"
#include "../mtlib/foreign.h"
static int (*dev)(int, u32, u32, void *);
static u8 sec[512] __attribute__((aligned(16)));
static u8 cells[128u * 512u];
static u32 clock_;
static u32 ticks(void) { return clock_ += 13200000u; }
static int MT_READ(u32 s, u32 n, void *b) { return dev(0, s, n, b); }
static int MT_WRITE(u32 s, u32 n, const void *b) { return dev(1, s, n, (void *)(uintptr_t)b); }
static int host_trim(u32 s, u32 n) { return dev(2, s, n, 0); }
#define MT_DEV_SECTORS HOST_DEVICE
#define ER_REQ   (MT1_DRV_BASE + 0xF0u)
#define ER_CKA   (MT1_DRV_BASE + 0xF1u)
#define ER_RES   (MT1_DRV_BASE + 0xF3u)
#define ER_MTER  0x4D544552u
#define ER_MTEC  0x4D544543u
#define ER_MTEZ  0x4D54455Au
static const u32 er_word[5] = {0x53544F50u, 0x534D504Cu, 0x44415441u, 0x534C4F54u, 0x45565259u};
static u32 s7_get32(const u8 *p) { return (u32)p[0] << 24 | (u32)p[1] << 16 | (u32)p[2] << 8 | p[3]; }
static void s7_put32(u8 *p, u32 v) { p[0] = (u8)(v >> 24); p[1] = (u8)(v >> 16); p[2] = (u8)(v >> 8); p[3] = (u8)v; }
static u32 s7_crc_more(u32 c, const u8 *p, u32 n)
{
    while (n--) {
        c ^= *p++;
        for (int k = 0; k < 8; k++)
            c = c >> 1 ^ (c & 1u ? 0xEDB88320u : 0u);
    }
    return c;
}
static u32 crc(const void *p, u32 n) { return ~s7_crc_more(0xFFFFFFFFu, p, n); }
static void zero_sec(void) { memset(sec, 0, sizeof sec); }
static int drive_ok(void) { return 1; }
static int er_rec(u32 at, u32 magic, u32 size)
{
    if (MT_READ(at, 512u, sec))
        return -1;
    return s7_get32(sec) == magic && !sec[4] && sec[5] == 1u && !sec[6] && sec[7] == size
        && s7_get32(sec + size - 4u) == crc(sec, size - 4u);
}
static int slot_valid(u32 n) { return !MT_READ(MT1_SLOT_SECTOR(n), 512u, sec) && s7_get32(sec) == MT1_MAGIC_SLOT; }
int mt1_root_read(struct mt1_root *r) { memset(r, 0, sizeof *r); return 0; }
int mt1_root_write(struct mt1_root *r) { (void)r; return 0; }
char mt1_txt_self[4], mt1_txt_self_ver[4];
static char shown[128];
void mt1_show_bar(const char *const *l, u32 n, u32 pct)
{
    (void)pct;
    shown[0] = 0;
    for (u32 k = 2; k < n; k++) {
        strcat(shown, l[k]);
        strcat(shown, "/");
    }
}
void mt1_bar(u32 pct);
void mt1_bar(u32 pct) { (void)pct; }
const char *s1_stop(u8 *buf);
struct s1dbg_head { u32 (*theirs)(u32, u8 *, u32 *); const char *(*stop)(u8 *); };
u32 s1_theirs(u32 sectors, u8 *buf, u32 *range);
static const struct s1dbg_head *s1dbg(void)
{
    static const struct s1dbg_head h = {s1_theirs, HOST_STOP};
    return &h;
}
#include "s1erase_host.c"
const char *host_run(int (*d)(int, u32, u32, void *), int stop)
{
    dev = d;
    memset(&mt1_er, 0, sizeof mt1_er);
    shown[0] = 0;
    if (stop) {
        const char *t = HOST_CALL_STOP;
        return t ? t : "";
    }
    mt1_erase();
    return shown;
}
"""


@functools.cache
def build() -> ctypes.CDLL:
    cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
    if cc is None:
        raise RuntimeError("test_s1erase_c needs a host C compiler (cc)")
    d = pathlib.Path(tempfile.mkdtemp(prefix="s1erase-"))
    src = (SRC / "s1erase.c").read_text()
    for name, stand_in in (("ER_TRIM", "host_trim"), ("ER_PRSSTAT", "(1u << 24)"), ("ER_DTCN0", "ticks()"), ("ER_CELL_BUF", "cells")):
        src, n = re.subn(rf"(?m)^#define {name}( +).*$", rf"#define {name}\1{stand_in}", src)
        assert n == 1, name
    src = re.sub(r' __attribute__\(\(section\("\.data"\)\)\)', "", src.replace("(void *)cells", "cells"))
    has = (SRC / "s1stop.c").exists()
    host = HOST.replace("HOST_STOP", "s1_stop" if has else "0").replace("HOST_CALL_STOP", "mt1_erase_stop()" if has else "0")
    (d / "s1erase_host.c").write_text(src)
    (d / "host.c").write_text(host.replace("HOST_DEVICE", f"{DEVICE}u"))
    io = ("extern int host_rd(unsigned, unsigned, void *);\nextern int host_wr(unsigned, unsigned, const void *);\n"
          "#define MT_READ host_rd\n#define MT_WRITE host_wr\n")
    look, n = re.subn(r"(?m)^#define MT_READ .*$", "", (SRC / "s1theirs.c").read_text())
    assert n == 1
    (d / "s1theirs_host.c").write_text(io + look)
    extra = [str(d / "s1theirs_host.c")]
    with (d / "host.c").open("a") as f:
        f.write("int host_rd(u32 s, u32 n, void *b);\nint host_rd(u32 s, u32 n, void *b) { return MT_READ(s, n, b); }\n"
                "int host_wr(u32 s, u32 n, const void *b);\nint host_wr(u32 s, u32 n, const void *b) { return MT_WRITE(s, n, b); }\n")
    if has:
        stop, n = re.subn(r"(?m)^#define (MT_READ|MT_WRITE) .*$", "", (SRC / "s1stop.c").read_text())
        assert n == 2
        (d / "s1stop_host.c").write_text(io + stop)
        extra.append(str(d / "s1stop_host.c"))
    subprocess.run([cc, "-std=gnu11", "-Wall", "-Wextra", "-Werror", "-O1", "-shared", "-fPIC", f"-I{SRC}", f"-I{d}", "-o", str(d / "e.so"),
                    str(d / "host.c"), *extra, str(ROOT / "kit/csrc/mtlib/foreign.c"), str(ROOT / "kit/csrc/mtdata/stamp.c"),
                    str(ROOT / "kit/csrc/mtdata/record.c")], check=True)
    so = ctypes.CDLL(str(d / "e.so"))
    shutil.rmtree(d)
    so.host_run.restype = ctypes.c_char_p
    return so


class Cut(Exception):
    pass


NAME = "DIGIWERK LIBRARY - DO NOT DELETE"


class Drive:
    """sectors by number; what is not there reads as zeros. BAD: reads that fail; STOP: the power is cut after that many TRIMs"""

    def __init__(self, sectors: dict[int, bytes]):
        self.s, self.trims, self.writes, self.bad, self.cut, self.dead = dict(sectors), [], [], set(), None, False
        self.once: dict[int, int] = {}                          # sectors that fail that many times, then read
        self.cb = CB(self.call)

    def call(self, what, at, n, p):
        if self.dead:
            return -1
        if what == 2:
            if self.cut is not None and len(self.trims) >= self.cut:
                self.dead = True
                return -1
            self.trims.append((at, n))
            for k in [k for k in self.s if at <= k < at + n]:
                del self.s[k]
            return 0
        n //= 512
        if what == 0:
            if self.bad & set(range(at, at + n)):
                return -1
            if self.once.get(at):
                self.once[at] -= 1
                return -1
            ctypes.memmove(p, b"".join(self.s.get(at + k, bytes(512)) for k in range(n)), 512 * n)
            return 0
        b = ctypes.string_at(p, 512 * n)
        self.writes.append(at)
        self.s.update({at + k: b[512 * k:512 * k + 512] for k in range(n)})
        return 0

    def power_on(self, stop=False, cut=None) -> str:
        """one power-on -> what the screen said"""
        self.cut, self.dead, self.trims, self.writes = cut, False, [], []
        return build().host_run(self.cb, int(stop)).decode()

    def erased(self) -> list[tuple[int, int]]:
        return E.norm([(a, a + n - 1) for a, n in self.trims])

    def result(self) -> dict | None:
        r = E.parse(self.s.get(E.RES, bytes(512)), b"MTEZ", 68)
        return r and {"outcome": E.OUTCOME[r[8]], "reason": r[9], "op": r[10], "id": struct.unpack(">I", r[16:20])[0],
                      "serial": struct.unpack(">I", r[20:24])[0], "kept": struct.unpack(">I", r[52:56])[0]}

    def pending(self) -> bool:
        return E.parse(self.s.get(E.REQ, bytes(512)), b"MTER", 32) is not None

    def checkpoint(self, job, nxt, done, total, seq=9, serial=1, pid=0x58C20536):
        self.s[E.CKA] = E.record(b"MTEC", struct.pack(">3IBBHIII", serial, pid, seq, 2, 0, job, nxt, done, total))


def drive(op=E.SAMPLES, target=0, more=None) -> Drive:
    pid = E.plan(load(ROOT / "registry"), op, target, DEVICE).id
    return Drive({E.REQ: E.request(op, target, pid, 1), 0x700001: entry(CEIL + 16, 1024).ljust(512, b"\0")} | (more or {}))


def less(spans, lo, hi):
    return E.cut(spans, [(lo, hi)])


ABOVE = (CEIL + 16, CEIL + 19)


class Erase(unittest.TestCase):
    def test_samples(self):
        d = drive()
        self.assertEqual(d.power_on(), "ERASING SAMPLES/")
        self.assertEqual(d.erased(), E.norm([*SAMPLES, ABOVE]))
        self.assertEqual((d.result()["outcome"], d.pending()), ("DONE", False))

    def test_another_library_is_left(self):
        for more, bad, lo, hi in (({0x888000: DWS5}, (), 0x7C0000, DEVICE), ({0x888008: DWS5}, (), 0x7C0000, DEVICE),
                                  ({0x2C15000: DWS5}, (), 0x7C0000, DEVICE),
                                  ({0x7C0000: b"DWS4" + bytes(508)}, (), 0x7C0000, 0x888000), ({}, (0x888000,), 0x7C0000, DEVICE),
                                  ({}, (0x7C0000,), 0x7C0000, 0x888000)):
            with self.subTest(at=hex(lo), bad=bad):
                d = drive(more=more)
                d.bad = set(bad)
                self.assertEqual(d.power_on(), "ERASING SAMPLES/DIGIWERK LIBRARY KEPT/")
                want = less([*SAMPLES, ABOVE], lo, hi - 1)
                got = d.erased()
                self.assertEqual([x for x in got if x[1] >= lo and x[0] < hi], [])
                if not bad:
                    self.assertEqual(got, want)
                self.assertEqual((d.result()["outcome"], d.result()["kept"]), ("DONE", 1 << 31))

    def test_digiwerk_0_7_1(self):
        """its tables with an entry, where they usually are: as before; anywhere else, or the index not read: nothing of the shared
        library erased, what names its samples neither"""
        for at, more in ((0x888000, True), (0x2C15000, True), (0x700105, False), (0x1234560, False)):
            for k in (5, 3000):
                with self.subTest(at=hex(at), k=k):
                    d = drive(more={at: DWS5, 0x700001 + k // 8 if k < 2048 else 0x6F0001 + (k - 2048) // 8:
                                    bytes(64 * (k % 8)) + entry(at, 0x5000 * 256).ljust(512 - 64 * (k % 8), b"\0")})
                    d.power_on()
                    self.assertEqual((d.result()["outcome"], d.result()["kept"]), ("DONE" if more else "REFUSED", 1 << 31))
                    self.assertEqual([x for x in d.erased() if x != ABOVE], less(SAMPLES, 0x7C0000, DEVICE) if more else [])
        for other in (0x2E19FFF, 0xFFFFFFF0, 0x1234560):                   # an entry of that size that is not the tables'
            d = drive(more={0x700001: entry(other, 0x5000 * 256).ljust(512, b"\0")})
            d.power_on()
            self.assertEqual((d.result()["outcome"], d.result()["kept"]), ("DONE", 0))

    def outcome(self, more, *bad_once):
        d = drive(more=more)
        d.once = {b: 4 for b in bad_once}
        d.power_on()
        return d.result()["outcome"], bool([x for x in d.erased() if x != ABOVE]), d.result()["kept"] != 0

    def test_what_only_an_entry_names_is_not_erased(self):
        """a private entry anywhere, beside Digiwerk's library too (its sectors would stay, what names them would go); the same for
        Digiwerk's tables that lost their superblock; behind a blank extension header one left from an older library is nothing"""
        def at(k, e):
            return {0x700001 + k // 8 if k < 2048 else 0x6F0001 + (k - 2048) // 8: bytes(64 * (k % 8)) + e.ljust(512 - 64 * (k % 8), b"\0")}
        no, yes, kept = ("REFUSED", False, True), ("DONE", True, False), ("DONE", True, True)
        ext = {0x6F0000: b"X2ND" + bytes(range(100)).ljust(508, b"\0")}      # not blank: its records count
        for name, more, want in (
                ("private", at(3, entry(0x800000, 8, 0x50)), no),
                ("private, below", at(3, entry(0x700105, 8, 0x50)), no),
                ("private beside DWS5", at(3, entry(0x900000, 8, 0x50)) | {0x888000: DWS5}, no),
                ("Digiwerk's own, private", at(3, entry(0x888000, 0x5000 * 128, 0x50)) | {0x888000: DWS5}, kept),
                ("an unknown format", at(3, entry(0x800000, 8, 0x51)), yes),
                ("private, its check wrong", at(3, entry(0x800000, 8, 0x50)[:-1] + b"\0"), yes),
                ("private, past 2,047", at(3000, entry(0x800000, 8, 0x50)) | ext, no),
                ("private, past 2,047, a blank header", at(3000, entry(0x800000, 8, 0x50)), yes),
                ("the same, all ones", at(3000, entry(0x800000, 8, 0x50)) | {0x6F0000: b"\xff" * 512}, yes),
                ("tables, blank", at(3, entry(0x888000, 0x5000 * 256, name=NAME)), no),
                ("tables elsewhere, blank", at(3, entry(0x900000, 0x5000 * 256, name=NAME)), no),
                ("tables, damaged", at(3, entry(0x888000, 0x5000 * 256, name=NAME)) | {0x888000: DWS5[:-1] + b"\1"}, kept),
                ("tables elsewhere, damaged", at(3, entry(0x900000, 0x5000 * 256)) | {0x900008: DWS5[:-1] + b"\1"}, no)):
            with self.subTest(name):
                self.assertEqual(self.outcome(more), want)

    def test_each_read_of_the_look_is_tried_again(self):
        """a sector that fails four times and then reads: what it says counts, not the failure"""
        self.assertEqual(self.outcome({}, 0x888000, 0x7C0000), ("DONE", True, False))
        self.assertEqual(self.outcome({0x700001: entry(0x800000, 8, 0x50).ljust(512, b"\0")}, 0x700001), ("REFUSED", False, True))

    def test_an_index_that_cannot_be_read(self):
        """nothing of the library erased (its tables may be named there), the request stays, given up at the third time"""
        d = drive()
        d.bad = {0x700044}
        for outcome in ("FAILED", "FAILED", "GAVE_UP"):
            d.power_on()
            self.assertEqual((d.result()["outcome"], [x for x in d.erased() if x != ABOVE]), (outcome, []))

    def test_a_cut_anywhere(self):
        """SAMPLES cut after any of its TRIMs near the start and at each checkpoint, then powered on: all of it erased, nothing else"""
        for theirs in ({}, {0x888000: DWS5}):
            want = less(SAMPLES, 0x7C0000, DEVICE) if theirs else E.norm(SAMPLES)
            whole = drive(more=theirs)
            whole.power_on()
            n = len(whole.trims)
            for cut in [*range(8), 255, 256, 257, n // 2, n - 4, n - 3, n - 2, n - 1]:
                with self.subTest(cut=cut, theirs=bool(theirs)):
                    d = drive(more=theirs)
                    d.power_on(cut=cut)
                    self.assertTrue(d.pending())
                    first = d.erased()
                    d.power_on()
                    got = E.norm(first + d.erased())
                    self.assertEqual([x for x in got if x != ABOVE], [x for x in want if x != ABOVE])
                    self.assertEqual((d.result()["outcome"], d.pending()), ("DONE", False))

    def test_an_erase_another_stage_1_began(self):
        """1.2.1's checkpoint (the same three jobs, a total without a library left out): gone on with where it stopped; beside
        Digiwerk's begun again from the first job; never given up"""
        total = sum(b - a + 1 for a, b in SAMPLES)
        for job, nxt in ((0, 0x6F0400), (1, 0), (2, 0x900000), (2, 0x2000000), (3, 0)):
            for theirs in ({}, {0x888000: DWS5}):
                with self.subTest(job=job, nxt=hex(nxt), theirs=bool(theirs)):
                    d = drive(more=theirs)
                    d.checkpoint(job, nxt, 1000, total)
                    d.power_on()
                    self.assertEqual((d.result()["outcome"], d.pending()), ("DONE", False))
                    left = [(max(a, nxt), b) if k == job else (a, b) for k, (a, b) in enumerate(SAMPLES) if k >= job]
                    want = left if not theirs else less(SAMPLES, 0x7C0000, DEVICE)
                    self.assertEqual([x for x in d.erased() if x != ABOVE], E.norm(want))

    def test_a_library_that_can_no_longer_be_read(self):
        """begun with none there, resumed with Digiwerk's place unreadable: taken as there, begun again without it"""
        d = drive()
        d.power_on(cut=300)
        d.bad = {0x888000, 0x888008}
        d.power_on()
        self.assertEqual([x for x in d.erased() if x[1] >= 0x7C0000 and x[0] >= 0x6F0000 and x[1] > 0x7BFFFF], [])
        self.assertEqual((d.result()["outcome"], d.result()["kept"]), ("DONE", 1 << 31))

    def test_one_firmwares_data(self):
        """DATA of every member, alone and beside each other one in a slot: the plan the host works out from the registry (its id:
        else CHANGED), exactly that erased"""
        reg = load(ROOT / "registry")
        numbers = [f.number for f in reg.firmwares if f.number > 1]
        for target in numbers:
            for other in (None, *numbers):
                with self.subTest(target=target, other=other):
                    slots = {} if other is None else {7: other}
                    plan = E.plan(reg, E.DATA, target, DEVICE, slots)
                    mtid = b"MTID" + struct.pack(">4H", 1, 64, other or 0, 0) + bytes(48)
                    head = b"MTSL" + bytes(124) + mtid + struct.pack(">I", zlib.crc32(mtid))
                    d = Drive({E.REQ: E.request(E.DATA, target, plan.id or 0, 1)}
                              | ({E.DRIVE_LO + 7 * E.PART: head.ljust(512, b"\0")} if slots else {}))
                    d.power_on()
                    if other == target:
                        self.assertEqual((d.result()["outcome"], d.trims), ("HELD", []))
                        continue
                    self.assertEqual((d.result()["outcome"], d.erased()), ("DONE", list(plan.spans)))
                    self.assertEqual([f.id for k, f in enumerate(reg.formats) if d.result()["kept"] >> k & 1], list(plan.kept))

    def test_no_request(self):
        d = Drive({})
        self.assertEqual((d.power_on(), d.trims, d.writes), ("", [], []))

    def test_stop_calls_off_what_has_not_started(self):
        for op, target in ((E.SAMPLES, 0), (E.SLOT, 5), (E.EVERYTHING, 0), (E.DATA, 4)):
            d = drive(op, target)
            self.assertEqual(d.power_on(stop=True), "ERASE CANCELLED")
            self.assertEqual((d.trims, d.writes, d.pending()), ([], [E.REQ, E.RES], False))
            self.assertEqual({k: d.result()[k] for k in ("outcome", "op", "serial")}, {"outcome": "STOPPED", "op": op, "serial": 1})
            d.power_on()
            self.assertEqual(d.trims, [])

    def test_stop_with_one_that_has_started(self):
        """begun, so parts of it are gone: it waits, and goes on at the next power-on without STOP"""
        for cut in (0, 1, 300):
            d = drive()
            d.power_on(cut=cut)
            self.assertEqual((d.power_on(stop=True), d.trims, d.writes, d.pending()), ("ERASE NOT FINISHED", [], [], True))
            d.power_on()
            self.assertEqual((d.result()["outcome"], d.pending()), ("DONE", False))

    def test_stop_and_nothing_or_what_cannot_be_read(self):
        self.assertEqual(Drive({}).power_on(stop=True), "")
        d = drive()
        d.bad = {E.CKB}
        self.assertEqual((d.power_on(stop=True), d.writes, d.pending()), ("ERASE NOT FINISHED", [], True))
        d = drive()
        d.checkpoint(1, 0, 5, 9, serial=7)          # another request's, long done
        self.assertEqual((d.power_on(stop=True), d.pending()), ("ERASE CANCELLED", False))


if __name__ == "__main__":
    unittest.main()
