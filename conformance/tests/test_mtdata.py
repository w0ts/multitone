"""The kit's reference of the kernel's shared data (mtkit/mtdata.py) against the C's own host tests (Wishes repository,
test/test_mtdata_c.py, test_mtboot_c.py, test_slotchk_c.py: the same cases and expected values here). The fixed
hashes and link bytes below are the C's (csrc/mtdata, compiled for the host, 2026-11-26). No firmware file needed.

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

from mtkit import identity as I                 # (the kit's package; the path is set just above)
from mtkit import mtdata as M
from mtkit.mtdata import MUST, NOT_LISTED, OK, TYPES


def ident(number: int, version: str, brand: str, name: str) -> bytes:
    return M.body(number, I.pack_version(version), brand, name)


def descriptor(me: bytes, opens, types, own) -> bytes:
    who = I.Identity(M.be16(me), M.be32(me, 4), M._text(me[8:24]), M._text(me[24:40]))
    return I.Descriptor(who, own, frozenset(types),
                        tuple(I.Opens(b, n, I.pack_version(lo), I.pack_version(hi)) for b, n, lo, hi in opens),
                        ()).pack()


# test_mtdata_c.py's firmwares
WISHES = ident(3, "0.72.1", "w0ts", "Wishes")
STOCK = ident(0, "1.12", "Elektron", "DN2")
WISHES_TYPES = {*range(0, 7), *range(8, 14), *range(17, 21), *range(50, 57)}
WISHES_DESC = descriptor(WISHES, [("Elektron", "DN2", "1.0", "1.12"), ("w0ts", "Wishes", "0.1", "0.72.1")],
                         WISHES_TYPES, (50, 62))
STOCK_DESC = descriptor(STOCK, [("Elektron", "DN2", "1.0", "1.12")], range(5), (0, 4))


def project(me: bytes, types=(), secs=()) -> bytes:
    """the kernel's section a first stamped save leaves (mt_stamp: PID, MADE, LAST, USES)"""
    return M.kernel_section(me, types, secs, pid=b"S" * 8, made=me)


def bank_header(extra: bytes = b"\x00" * 16, words: int = 12) -> bytes:
    """test_mtboot_c.py header(): a bank's first sector as stock 1.12 writes it"""
    body = struct.pack(">II", 0x42, words * 4 - 8) + extra
    body = body.ljust(words * 4, b"\x00")
    total = sum((w ^ (k + 1)) for k, w in enumerate(struct.unpack(f">{words}I", body))) & 0xFFFFFFFF
    return (b"COKi" + struct.pack(">I", total) + body).ljust(512, b"\xAA")


class Hash(unittest.TestCase):
    def test_xxh32(self):
        self.assertEqual(M.xxh32(b""), 0x02CC5D05)
        self.assertEqual(M.xxh32(b"abc"), 0x32D153FF)
        self.assertEqual(M.xxh32(bytes(range(64)), M.SEED0), 0x9B630BF7)
        self.assertEqual(M.xxh32(bytes(range(64)), M.SEED1), 0x57B374BC)
        self.assertEqual(M.xxh32(b"Multitone", M.SEED0), 0xB014FD9F)

    def test_crc32_is_zlibs(self):
        b = bytes(range(256)) * 2
        for n in (0, 1, 12, 511, 512):
            self.assertEqual(M.crc32(b[:n]), zlib.crc32(b[:n]))


class Link(unittest.TestCase):
    def test_both_versions(self):
        v1, v2 = M.link_encode(M.Link(1, 2, 30, 1)), M.link_encode(M.Link(1, 2, 30, 2))
        self.assertEqual(v1.hex(), "57010000000100000002001ea923")
        self.assertEqual(v2.hex(), "57020000000100000002001e2264")
        self.assertEqual(M.link_decode(v2), M.Link(1, 2, 30, 2))
        later = bytearray(v2)
        later[1] = 3
        self.assertIsNone(M.link_decode(bytes(later)))          # a later version: no link
        self.assertIsNone(M.link_decode(bytes(14)))             # stock's zeros
        bad = bytearray(v1)
        bad[13] ^= 1
        self.assertIsNone(M.link_decode(bytes(bad)))


class Record(unittest.TestCase):
    def test_spelling(self):
        wishes = M.tlv({0x10: b"abc"})
        self.assertTrue(M.spelt_right(wishes, 1))
        self.assertFalse(M.spelt_right(M.tlv({3: wishes}), 2))  # section 3 alone: version 1
        self.assertFalse(M.spelt_right(b"", 2))
        self.assertTrue(M.spelt_right(M.tlv({1: M.tlv({3: WISHES}), 3: wishes}), 2))
        self.assertTrue(M.spelt_right(M.tlv({0x8003: wishes}), 2))   # flagged: not respelt

    def test_validity(self):
        self.assertTrue(M.rec_valid(M.tlv({1: M.tlv({3: b"x"}), 3: b""}), 2))
        self.assertFalse(M.rec_valid(M.tlv({1: b"\x00\x03\x00\x09x"}), 2))    # a section that is not fields
        self.assertFalse(M.tlv_valid(struct.pack(">HH", 5, 0) + struct.pack(">HH", 5, 0)))   # not ascending

    def test_must_counted_as_uses_counts_it(self):
        foreign = struct.pack(">HH", 0x0002, 9) + M.tlv({0x8077: b"zzzzz"})
        self.assertEqual(M.must_anywhere(foreign, 2), {2: True})
        self.assertEqual(M.must_anywhere(M.tlv({0x10: b"a"}), 1), {3: False})
        self.assertEqual(M.must_anywhere(M.tlv({1: M.tlv({3: STOCK}), 0x8009: M.tlv({1: b"a"})}), 2), {9: True})


class Compatible(unittest.TestCase):
    """test_mtdata_c.py test_compatible, test_mtboot_c.py, test_slotchk_c.py test_compatible_and_not"""

    def test_the_descriptor(self):
        s = M.desc_self(WISHES_DESC)
        self.assertEqual((s.number, len(s.opens)), (3, 2))
        bad = bytearray(WISHES_DESC)
        bad[20] ^= 1
        self.assertIsNone(M.desc_self(bytes(bad)))

    def test_mtdata_cases(self):
        ks = project(WISHES, (0, 50))
        self.assertEqual(M.compatible(ks, WISHES_DESC)[0], OK)                          # Wishes opens its own
        self.assertEqual(M.compatible(ks, STOCK_DESC), (NOT_LISTED, WISHES))           # stock: not in its list
        self.assertEqual(M.compatible(b"", WISHES_DESC)[0], OK)                         # no stamp: 1.12
        self.assertEqual(M.compatible(b"", STOCK_DESC)[0], OK)
        self.assertEqual(M.compatible(project(STOCK, (0, 60)), WISHES_DESC)[0], TYPES)  # no engine for 60
        self.assertEqual(M.compatible(project(STOCK, secs=[0x8009]), WISHES_DESC)[0], MUST)
        newer = ident(3, "0.99", "w0ts", "Wishes")
        self.assertEqual(M.compatible(project(newer), WISHES_DESC)[0], NOT_LISTED)     # a later Wishes

    def test_mtboot_cases(self):
        self.assertEqual(M.compatible(b"", STOCK_DESC), (OK, STOCK))                    # unstamped is 1.12
        other = ident(9, "1.0", "Someone", "Other")
        self.assertEqual(M.compatible(M.kernel_section(other, (0,)), WISHES_DESC)[0], NOT_LISTED)
        self.assertEqual(M.compatible(M.kernel_section(WISHES, (0, 61)), WISHES_DESC)[0], TYPES)

    def test_own_and_kernel_must_sections_are_known(self):
        self.assertEqual(M.compatible(project(WISHES, secs=[0x8003]), WISHES_DESC)[0], OK)
        self.assertEqual(M.compatible(project(STOCK, secs=[0x8003]), STOCK_DESC)[0], MUST)

    def test_a_stamp_that_is_not_fields_counts_as_unstamped(self):
        ks = project(WISHES)[:-3]
        self.assertEqual(M.compatible(ks, STOCK_DESC), (OK, STOCK))

    def test_a_descriptor_object_works_too(self):
        d = I.parse(WISHES_DESC)
        self.assertEqual(M.compatible(project(WISHES), d)[0], OK)


class Stamps(unittest.TestCase):
    def test_the_stamp_sector(self):
        ks = M.kernel_section(WISHES, (1,))
        sec = M.stamp_sector(0x12345678, ks)
        self.assertEqual(sec[:4], b"MTWS")
        self.assertEqual(struct.unpack_from(">I", sec, 12 + len(ks))[0], zlib.crc32(sec[:12 + len(ks)]))
        self.assertEqual(M.stamp_read(sec, 0x12345678), ks)
        self.assertIsNone(M.stamp_read(sec, 0x12345679))                   # the place written since
        bad = bytearray(sec)
        bad[20] ^= 1
        self.assertIsNone(M.stamp_read(bytes(bad), 0x12345678))

    def test_ksec_is_last_and_uses(self):
        k = M.kernel_section(WISHES, (0, 50))
        self.assertEqual(struct.unpack_from(">HH", k, 0), (3, 40))
        self.assertEqual(k[4:44], WISHES)
        self.assertEqual(struct.unpack_from(">HH", k, 44), (4, 16))
        self.assertEqual(len(k), 64)

    def test_the_bank_header(self):
        h = bank_header()
        self.assertTrue(M.ws_header_ok(h))
        for at in (0, 4, 8, 13, 20):
            bad = bytearray(h)
            bad[at] ^= 1
            self.assertFalse(M.ws_header_ok(bytes(bad)), at)
        self.assertFalse(M.ws_header_ok(bank_header(words=63)))

    def test_the_bank_stock_reads(self):
        a, b = bank_header(b"A" * 16), bank_header(b"B" * 16)
        self.assertEqual(M.ws_current(a, b), M.WS_BANK_A)
        self.assertEqual(M.ws_current(b"\x00" + a[1:], b), M.WS_BANK_B)
        self.assertEqual(M.ws_current(bytes(512), bytes(512)), 0)
        self.assertEqual(M.ws_current(None, b), 0)                         # bank A not read: none

    def test_slot_sectors(self):
        self.assertEqual([M.slot_sector(n) for n in (0, 127, 128, 129)], [0x58000, 0x450000, 0x50000, 0])


SLOT_ME = descriptor(ident(3, "0.72", "w0ts", "Wishes"),
                     [("Elektron", "DN2", "1.0", "1.12"), ("w0ts", "Wishes", "0.1", "0.72")], range(64), (50, 62))
OTHER = ident(9, "2.1.3", "Someone", "Otherfirmware")


def slot_head() -> bytes:
    return (struct.pack(">II", 0xBEEFBACE, 90000) + b"MYPROJECT".ljust(16, b"\0")).ljust(512, b"\x11")


def slot_ksec(last: bytes, types=(0, 1)) -> bytes:
    return M.kernel_section(last, types, pid=bytes(8), made=last)


class SlotCheck(unittest.TestCase):
    """test_slotchk_c.py"""

    def test_empty_and_unread_slots_load(self):
        self.assertEqual(M.slot_verdict(SLOT_ME, None, None)[0], OK)
        self.assertEqual(M.slot_verdict(SLOT_ME, bytes(512), M.stamp_sector(0, slot_ksec(OTHER)))[0], OK)

    def test_unstamped_opens(self):
        self.assertEqual(M.slot_verdict(SLOT_ME, slot_head(), None)[0], OK)
        self.assertEqual(M.slot_verdict(SLOT_ME, slot_head(), bytes(512))[0], OK)

    def test_compatible_and_not(self):
        h = slot_head()
        tie = zlib.crc32(h)
        me = ident(3, "0.72", "w0ts", "Wishes")
        self.assertEqual(M.slot_verdict(SLOT_ME, h, M.stamp_sector(tie, slot_ksec(me)))[0], OK)
        self.assertEqual(M.slot_verdict(SLOT_ME, h, M.stamp_sector(tie, slot_ksec(OTHER))), (NOT_LISTED, OTHER))
        self.assertEqual(M.slot_verdict(SLOT_ME, h, M.stamp_sector(tie, slot_ksec(me, (0, 70))))[0], TYPES)

    def test_a_stamp_not_tied_or_broken_counts_as_unstamped(self):
        h = slot_head()
        self.assertEqual(M.slot_verdict(SLOT_ME, h, M.stamp_sector(zlib.crc32(h) ^ 1, slot_ksec(OTHER)))[0], OK)
        bad = bytearray(M.stamp_sector(zlib.crc32(h), slot_ksec(OTHER)))
        bad[12 + len(slot_ksec(OTHER))] ^= 1
        self.assertEqual(M.slot_verdict(SLOT_ME, h, bytes(bad))[0], OK)

    def test_question_line(self):
        self.assertEqual(M.slot_line(ident(3, "0.72", "w0ts", "Wishes")), "MADE WITH WISHES 0.72")
        s = M.slot_line(OTHER)
        self.assertTrue(len(s) <= 21 and s.startswith("MADE WITH OTHER") and s.endswith(" 2.1.3"), s)


class Sections(unittest.TestCase):
    def test_a_good_project_stamp(self):
        self.assertEqual(M.section_problems(project(WISHES, (0, 50), [3]), project=True), [])
        self.assertEqual(M.section_problems(M.kernel_section(WISHES), project=False), [])

    def test_what_is_wrong(self):
        self.assertIn("field 1 (PID) missing", M.section_problems(M.kernel_section(WISHES), project=True))
        bad_uses = M.tlv({3: WISHES, 4: bytes(16) + struct.pack(">HH", 5, 3)})
        self.assertTrue(any("ascending" in p for p in M.section_problems(bad_uses, project=False)))
        must = M.tlv({3: WISHES, 4: bytes(16), 0x8005: b"x"})
        self.assertTrue(any("MUST" in p for p in M.section_problems(must, project=False)))
        kernel = M.tlv({3: WISHES, 4: bytes(16) + struct.pack(">H", 1)})
        self.assertTrue(any("section 1" in p for p in M.section_problems(kernel, project=False)))
        junk = bytearray(WISHES)
        junk[20] = 0x7F
        self.assertTrue(any("LAST" in p for p in M.section_problems(M.kernel_section(bytes(junk)), project=False)))


class Cells(unittest.TestCase):
    def test_a_cell(self):
        rec = M.tlv({0x10: b"abc"})
        p = M.cell_make(1, rec, 1)
        self.assertEqual((p[:4], p[4], p[5], M.be16(p, 6), p[19]), (b"DN2W", 1, 1, len(rec), 0))
        self.assertEqual(M.be32(p, 508), M.cell_check(p))
        self.assertEqual((M.be32(p, 8), M.be32(p, 12)), M.record_hash(rec))
        self.assertEqual(M.cell_make(5, M.tlv({1: project(STOCK)}), 2)[19], 2)

    def test_home(self):
        self.assertEqual(M.cell_home(5, M.CELL0 + 5), 0)
        self.assertEqual(M.cell_home(M.CELLS - 1, M.CELL0 + 1), 2)     # wraps past the last cell


if __name__ == "__main__":
    unittest.main()
