"""The sample sidecar (mtkit/sidecar.py, spec/sample-sidecar.md) and check.py --drive's sidecar-pN lines: round trips,
every check of section 7 failing once, a write cut after each sector, MORE, PENDING then complete, and the tie to the
project slot (current, stale, empty, the temp slot). The images are made here. No firmware file and no DN2 needed.

    python3 -m unittest discover -s conformance/tests
"""
from __future__ import annotations

import pathlib
import struct
import sys
import unittest
import zlib

KIT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(KIT))

from mtkit import drive as D                    # (the kit's package; the path is set just above)
from mtkit import mtdata as M
from mtkit import sampleid as I
from mtkit import sidecar as S
from mtkit.guest import FAIL, INFO, PASS

NUMBERS = {0, 1, 2, 3}


def slot_head(name: bytes = b"MYPROJECT", words: int = 90000) -> bytes:
    return (struct.pack(">II", 0xBEEFBACE, words) + name.ljust(16, b"\0")).ljust(512, b"\x11")


def pcm(n: int, seed: int) -> bytes:
    return bytes(((i * 151 + seed) ^ (i >> 8)) & 0xFF for i in range(n))


def entries(count: int, where: bool = True) -> tuple[S.Entry, ...]:
    out = [S.entry_of(pcm(2 * (k % 40 + 1), k), 1, S.POOL | S.LIBRARY, k if where else S.WHERE_NONE, f"S{k:03d}")
           for k in range(count)]
    return S.ordered(out)


def sidecar(n_entries: int = 3, place: int = 5, tie: int | None = None, **kw) -> S.Sidecar:
    return S.Sidecar(tie=M.crc32(slot_head()) if tie is None else tie, place=place, pid=b"PROJECT1", saves=2,
                     version=0x01000000, entries=entries(n_entries), **kw)


def recrc(b: bytes) -> bytes:
    total = struct.unpack_from(">I", b, 8)[0]
    return b[:total - 4] + struct.pack(">I", zlib.crc32(b[:total - 4]) & 0xFFFFFFFF) + b[total:]


def poke(b: bytes, at: int, fmt: str, value) -> bytes:
    x = bytearray(b)
    struct.pack_into(fmt, x, at, value)
    return recrc(bytes(x))


def image(blob: bytes, place: int = 5, head: bytes | None = None) -> D.MemDrive:
    sec = {S.place_sector(place) + k: blob[512 * k:512 * (k + 1)] for k in range(S.sectors(len(blob)))}
    if head is not None and place < 128:
        sec[M.slot_sector(place)] = head
    return D.MemDrive(sec)


class TheFormat(unittest.TestCase):
    def test_round_trip(self):
        for n in (0, 1, 13, 14, 200, S.N_MAX):
            with self.subTest(n=n):
                sc = sidecar(n)
                b = S.build(sc)
                self.assertEqual(len(b), 64 + 32 * n + 4)
                self.assertEqual(S.parse(b), sc)
                self.assertEqual(S.problems(b, 5, NUMBERS), [])

    def test_sizes(self):
        self.assertEqual(S.sectors(len(S.build(sidecar(13)))), 1)          # 13 entries: one sector (rule 3)
        self.assertEqual(S.sectors(len(S.build(sidecar(14)))), 2)
        self.assertEqual(S.sectors(len(S.build(sidecar(S.N_MAX)))), 49)
        self.assertEqual(len(S.build(sidecar(20))), 708)
        self.assertEqual(S.place_sector(0), 0x4D8100)
        self.assertEqual(S.place_sector(128) + 63, 0x4DA13F)
        with self.assertRaises(ValueError):
            S.place_sector(129)

    def test_entry_identity_is_the_standards(self):
        e = S.entry_of(pcm(200, 9), 1)
        self.assertEqual((e.hash, e.size), (0xAAE157A9, 264))      # the DT2's value (sample-identity-vectors.json)

    def test_more_than_768_refused(self):
        with self.assertRaises(ValueError):
            S.build(S.Sidecar(tie=1, place=0, entries=entries(S.N_MAX + 1)))
        b = S.build(sidecar(S.N_MAX, flags=S.POOLS | S.ENGINES | S.MORE))
        self.assertEqual(S.problems(b, 5, NUMBERS), [])

    def test_stock_writes_nothing_listed(self):
        b = S.build(S.Sidecar(tie=7, place=9, writer=0, flags=0))
        self.assertEqual(S.problems(b, 9, NUMBERS), [])
        bad = S.build(S.Sidecar(tie=7, place=9, writer=0, flags=0, entries=entries(1)))
        self.assertIn("POOLS and ENGINES both 0 with 1 entries", S.problems(bad, 9, NUMBERS))

    def test_pending_then_complete(self):
        es = list(entries(3))
        es[1] = S.Entry(0, es[1].size, es[1].flags | S.NOHASH, 1, es[1].where, es[1].name)
        pending = S.build(S.Sidecar(tie=1, place=5, flags=S.POOLS | S.ENGINES | S.PENDING, entries=tuple(es)))
        self.assertEqual(S.problems(pending, 5, NUMBERS), [])
        not_pending = S.build(S.Sidecar(tie=1, place=5, entries=tuple(es)))
        self.assertTrue(any("not PENDING" in p for p in S.problems(not_pending, 5, NUMBERS)))
        done = S.build(S.Sidecar(tie=1, place=5, entries=entries(3)))
        self.assertEqual(S.problems(done, 5, NUMBERS), [])

    def test_float_slot_is_nohash_for_good(self):
        e = S.Entry(0, 64 + 2000, S.POOL | S.NOHASH | S.NOTPCM16, 1, 7, b"F32")
        self.assertEqual(S.problems(S.build(S.Sidecar(tie=1, place=5, entries=(e,))), 5, NUMBERS), [])

    def test_higher_layout_read_for_what_it_knows(self):
        sc = sidecar(2)
        b = bytearray(S.build(sc))
        head = bytes(b[:64]) + bytes(8)                       # H 72: 8 more header bytes
        body = b"".join(bytes(b[64 + 32 * k:96 + 32 * k]) + b"\xEE" * 4 for k in range(2))   # E 36
        x = bytearray(head + body + bytes(4))
        struct.pack_into(">HHI", x, 4, 2, 72, len(x))
        struct.pack_into(">H", x, 38, 36)
        x = recrc(bytes(x))
        got = S.parse(x)
        self.assertEqual((got.layout, got.entries), (2, sc.entries))
        self.assertEqual(S.problems(x, 5, NUMBERS), [])


class EveryCheckFailsOnce(unittest.TestCase):
    """section 7, checks 1, 3, 4 and 5 (2, the tie, is the drive's: below)"""

    def setUp(self):
        self.b = S.build(sidecar(3))

    def fails(self, b: bytes, words: str, place: int = 5):
        probs = S.problems(b, place, NUMBERS)
        self.assertTrue(any(words in p for p in probs), probs)

    def test_check_1(self):
        b = self.b
        self.fails(b"XXXX" + b[4:], "no MTSP")
        self.fails(poke(b, 4, ">H", 0), "layout 0")
        self.fails(poke(b, 6, ">H", 60), "header size 60")
        self.fails(poke(b, 38, ">H", 28), "entry size 28")
        self.fails(poke(b, 8, ">I", len(b) + 4), "is not H + N x E + 4")
        self.fails(poke(b, 36, ">H", 769), "769 entries")
        self.fails(b[:-1] + bytes([b[-1] ^ 1]), "CRC")
        self.fails(b[:-8], "bytes, L says")

    def test_check_2_place_and_3(self):
        self.fails(self.b, "place byte is 5, read from place 6", place=6)
        self.fails(poke(self.b, 16, ">H", 77), "writer 77")
        self.fails(poke(self.b, 18, ">H", 0x0103), "header flag bits 0x0100")
        self.fails(poke(self.b, 41, ">B", 1), "zero bytes")
        self.fails(poke(self.b, 50, ">B", 1), "zero bytes")

    def test_check_4(self):
        e0 = 64                                   # the first entry: hash +0, size +4, flags +8, channels +9, name +12
        self.fails(poke(self.b, e0 + 8, ">B", S.LIBRARY), "neither POOL nor DIRECT")
        self.fails(poke(self.b, e0 + 8, ">B", S.POOL | 0x40), "flag bits 0x40")
        self.fails(poke(self.b, e0 + 9, ">B", 3), "3 channels")
        self.fails(poke(self.b, e0 + 4, ">I", 63), "size 63")
        self.fails(poke(poke(self.b, e0 + 9, ">B", 2), e0 + 4, ">I", 64 + 6), "whole 2-channel")
        self.fails(poke(self.b, e0 + 8, ">B", S.POOL | S.NOTPCM16), "NOTPCM16 without NOHASH")
        self.fails(poke(self.b, e0 + 8, ">B", S.POOL | S.NOHASH), "NOHASH with a hash")
        self.fails(poke(self.b, e0, ">I", 0x10), "without bit 0")
        self.fails(poke(self.b, e0 + 12, ">B", 0x07), "name hint")
        self.fails(poke(self.b, e0 + 13, ">B", 0), "name hint")              # a zero inside the text

    def test_check_5(self):
        es = entries(3)
        swapped = (es[1], es[0], es[2])
        self.fails(S.build(S.Sidecar(tie=1, place=5, entries=swapped)), "with a `where`")
        twice = (es[0], S.Entry(es[1].hash, es[1].size, es[1].flags, 1, es[0].where, b""), es[2])
        self.fails(S.build(S.Sidecar(tie=1, place=5, entries=twice)), "once each")
        loose = entries(3, where=False)
        self.fails(S.build(S.Sidecar(tie=1, place=5, entries=tuple(reversed(loose)))), "by (hash, size)")
        mixed = (loose[0],) + es
        self.fails(S.build(S.Sidecar(tie=1, place=5, entries=mixed)), "with a `where`")


class TheDriveCheck(unittest.TestCase):
    def line(self, d: D.MemDrive, place: int = 5):
        rs = [r for r in D.check_sidecars(d, NUMBERS) if r.check == f"sidecar-p{place}"]
        self.assertEqual(len(rs), 1, D.check_sidecars(d, NUMBERS))
        return rs[0]

    def test_current(self):
        r = self.line(image(S.build(sidecar(20)), head=slot_head()))
        self.assertEqual(r.status, PASS)
        self.assertIn("current, tied to slot 5: 20 samples", r.text)

    def test_stale_after_a_write_without_it(self):
        r = self.line(image(S.build(sidecar(3)), head=slot_head(words=90001)))
        self.assertEqual(r.status, INFO)
        self.assertIn("stale", r.text)

    def test_empty_slot(self):
        r = self.line(image(S.build(sidecar(3)), head=bytes(512)))
        self.assertEqual((r.status, "empty" in r.text), (INFO, True))

    def test_temp_slot_and_none(self):
        r = self.line(image(S.build(sidecar(1, place=128)), place=128), place=128)
        self.assertEqual(r.status, PASS)
        self.assertEqual([(x.status, x.check) for x in D.check_sidecars(D.MemDrive({}), NUMBERS)],
                         [(INFO, "sidecar-p")])

    def test_invalid(self):
        b = S.build(sidecar(3))
        r = self.line(image(b[:-1] + bytes([b[-1] ^ 1]), head=slot_head()))
        self.assertEqual((r.status, "CRC" in r.text), (FAIL, True))
        r = self.line(image(poke(b, 4, ">H", 0), head=slot_head()))
        self.assertEqual(r.status, FAIL)

    def test_a_write_cut_after_each_sector_never_reads_current(self):
        """rule 3: the sectors after the first are written first, the header's last. An earlier sidecar (3 entries)
        was in the place; the new one (40 entries, 3 sectors) is cut after each of its sector writes"""
        old, new = S.build(sidecar(3, tie=0x1111)), S.build(sidecar(40))
        order = list(range(1, S.sectors(len(new)))) + [0]
        for cut in range(len(order)):
            with self.subTest(cut=cut):
                sec = {S.place_sector(5) + k: old[512 * k:512 * (k + 1)] for k in range(S.sectors(len(old)))}
                for k in order[:cut]:
                    sec[S.place_sector(5) + k] = new[512 * k:512 * (k + 1)]
                sec[M.slot_sector(5)] = slot_head()
                r = self.line(D.MemDrive(sec))
                self.assertNotEqual(r.status, PASS, r.text)          # never current with the wrong bytes
        sec = {S.place_sector(5) + k: new[512 * k:512 * (k + 1)] for k in range(S.sectors(len(new)))}
        sec[M.slot_sector(5)] = slot_head()
        self.assertEqual(self.line(D.MemDrive(sec)).status, PASS)

    def test_in_the_whole_check(self):
        names = [r.check for r in D.check(image(S.build(sidecar(2)), head=slot_head()))]
        self.assertIn("sidecar-p5", names)
        self.assertLess(names.index("sidecar-p5"), names.index("cells"))


class ReadsAFileImage(unittest.TestCase):
    def test_check_py_drive(self):
        import subprocess
        import tempfile
        b = S.build(S.Sidecar(tie=M.crc32(slot_head()), place=127, entries=entries(20)))
        base = M.slot_sector(127)                 # a sparse dump from slot 127's header to place 127's end
        with tempfile.TemporaryDirectory() as t:
            img = pathlib.Path(t) / "dump.img"
            with open(img, "wb") as f:
                f.write(slot_head())
                f.seek((S.place_sector(127) - base) * 512)
                f.write(b)
                f.truncate((S.place_sector(127) + 64 - base) * 512)
            r = subprocess.run([sys.executable, str(KIT / "check.py"), "--drive", str(img), "--base", hex(base)],
                               capture_output=True, text=True)
        self.assertIn("PASS  sidecar-p127", r.stdout, r.stdout + r.stderr)
        self.assertIn("current, tied to slot 127: 20 samples", r.stdout)


if __name__ == "__main__":
    unittest.main()
