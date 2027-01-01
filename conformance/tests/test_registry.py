"""The registry's check (registry/check.py, mtkit/registry.py) and a build checked against its line (mtkit/member.py,
mtkit/identity.py). No firmware file needed.

    python3 -m unittest discover -s conformance/tests
"""
from __future__ import annotations

import pathlib
import struct
import subprocess
import sys
import unittest

KIT = pathlib.Path(__file__).resolve().parents[1]
REG = KIT.parent / "registry"
sys.path.insert(0, str(KIT))

from mtkit import identity as I                 # (the kit's package; the path is set just above)
from mtkit import registry as R
from mtkit.guest import FAIL, MT_LOAD, PASS, STOCK_MAIN_LEN
from mtkit.member import check_registry

FIRMWARES = (REG / "firmwares.txt").read_text(encoding="utf-8")
FORMATS = (REG / "formats.txt").read_text(encoding="utf-8")


def registry(firmwares: str = FIRMWARES, formats: str = FORMATS) -> R.Registry:
    return R.Registry(R.parse_firmwares(firmwares), R.parse_formats(formats))


def swap(text: str, old: str, new: str) -> str:
    assert old in text, old
    return text.replace(old, new, 1)


WISH_LINE = next(x for x in FIRMWARES.splitlines() if x.startswith("3 "))


class TheFiles(unittest.TestCase):
    def test_the_real_registry_is_consistent(self):
        self.assertEqual(R.check(registry()), [])

    def test_the_script_says_so(self):
        p = subprocess.run([sys.executable, str(REG / "check.py")], capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("the registry is consistent", p.stdout)

    def test_the_lines(self):
        r = registry()
        self.assertEqual([(f.number, f.id) for f in r.firmwares], [(0, "STOK"), (1, "MBK1"), (2, "DPAT"), (3, "WISH"), (4, "RIFT"), (5, "OVTN"), (6, "DRST"), (7, "DWRK")])
        self.assertEqual(r.firmware(0).types, ((0, 4),))
        self.assertEqual(r.firmware(2).types, ((5, 30),))
        self.assertEqual(r.firmware(3).types, ((50, 62),))
        self.assertEqual(r.firmware(4).types, ((35, 48),))
        self.assertEqual(r.firmware(5).types, ((31, 34), (49, 49)))
        self.assertEqual(r.firmware(1).ram, ((0x47800000, 0x47F10000),))

    def test_the_ceiling(self):
        self.assertEqual(R.ceiling(48_340_992), 0x2C1A000)
        self.assertEqual(R.ceiling(61_120_512) % 0x800, 0)
        lib = registry().format("DN2L").drive[0]
        self.assertEqual(lib.at(48_340_992), (0x700000, 0x2C19FFF))


class Refusals(unittest.TestCase):
    """each rule, broken by one field of a good line"""

    def faults(self, firmwares: str = FIRMWARES, formats: str = FORMATS) -> list[str]:
        return R.check(registry(firmwares, formats))

    def test_a_number_twice(self):
        self.assertTrue(any("number 2" in f for f in self.faults(swap(FIRMWARES, "\n3        | WISH", "\n2        | WISH"))))

    def test_an_id_twice(self):
        self.assertTrue(any("id DPAT" in f for f in self.faults(swap(FIRMWARES, "| WISH |", "| DPAT |"))))

    def test_machine_types_overlap(self):
        self.assertTrue(any("machine types" in f for f in self.faults(swap(FIRMWARES, "| 50..62 ", "| 49..62 "))))

    def test_machine_types_past_62(self):
        with self.assertRaises(R.RegistryError):
            registry(swap(FIRMWARES, "| 50..62 ", "| 50..63 "))

    def test_drive_overlap(self):
        bad = swap(FIRMWARES, "| 0x5EE800..0x5FFFFF ", "| 0x5EE000..0x5FFFFF ")
        self.assertTrue(any("overlaps" in f and "+Drive" in f for f in self.faults(bad)))

    def test_a_top_range_against_the_library(self):
        bad = swap(FIRMWARES, "| 0x5EE800..0x5FFFFF ", "| 0x5EE800..0x5FFFFF, CEIL-0x10..CEIL+0x10 ")
        self.assertTrue(any("overlaps" in f for f in self.faults(bad)))

    def test_a_top_range_above_the_ceiling_is_fine(self):
        good = swap(FIRMWARES, "| 0x5EE800..0x5FFFFF ", "| 0x5EE800..0x5FFFFF, END-0x3FFFF..END-0x1800 ")
        self.assertEqual(self.faults(good), [])

    def test_a_range_past_the_device(self):
        bad = swap(FIRMWARES, "| 0x5EE800..0x5FFFFF ", "| 0x5EE800..0x5FFFFF, END..END+1 ")
        self.assertTrue(any("not inside" in f for f in self.faults(bad)))

    def test_ram_over_the_kernel(self):
        bad = swap(FIRMWARES, "| 0x4670C000..0x47800000 ", "| 0x4670C000..0x47800004 ")
        self.assertTrue(any("MBK1" in f for f in self.faults(bad)))

    def test_ram_inside_stock(self):
        bad = swap(FIRMWARES, "| 0x4670C000..0x47800000 ", "| 0x466B0000..0x47800000 ")
        self.assertTrue(any("STOK" in f for f in self.faults(bad)))

    def test_members_may_share_ram(self):
        good = swap(FIRMWARES, "| dn2mk2    | 5..30         | 0x600000..0x6FFFFF, 0x700000..CEIL-1        | - ",
                    "| dn2mk2    | 5..30         | 0x600000..0x6FFFFF, 0x700000..CEIL-1        | 0x46B00000..0x47000000 ")
        self.assertEqual(self.faults(good), [])

    def test_a_format_outside_its_owner(self):
        bad = swap(FORMATS, "WSET      | 3     | 0x5FFD00..0x5FFD00", "WSET      | 3     | 0x6FFD00..0x6FFD00")
        self.assertTrue(any("WSET" in f and "not inside" in f for f in self.faults(formats=bad)))

    def test_a_format_twice(self):
        bad = swap(FORMATS, "DN2B-SM   |", "DN2B      |")
        self.assertTrue(any("format DN2B" in f for f in self.faults(formats=bad)))

    def test_an_unknown_format(self):
        bad = swap(FIRMWARES, "| MTRO, MTSL, MTWS, DN2W, DN2Q", "| MTRO, MTSL, MTWS, DN2W, ZZZZ, DN2Q")
        self.assertTrue(any("ZZZZ" in f for f in self.faults(bad)))

    def test_no_stock_line(self):
        lines = [x for x in FIRMWARES.splitlines() if not x.startswith("0 ")]
        self.assertTrue(any("no line 0" in f for f in self.faults("\n".join(lines))))

    def test_a_bad_field(self):
        with self.assertRaises(R.RegistryError):
            registry(swap(FIRMWARES, "| WISH |", "| wish |"))
        with self.assertRaises(R.RegistryError):
            registry(swap(FIRMWARES, "| 0x5EE800..0x5FFFFF ", "| 0x5EE800-0x5FFFFF "))

    def test_a_firmware_number_in_the_lamps_range(self):
        self.assertTrue(any("above 0x1fff" in f
                            for f in self.faults(swap(FIRMWARES, "\n6        | DRST", "\n0x2000   | DRST"))))


class NotJoined(unittest.TestCase):
    """foreign.txt: +Drive ranges of firmwares that have not joined"""
    GOOD = "ABCD | Some 1.0 | 0x7C0000..0x7C00FF | 0x7C0000, 0x7C0030 | a library\n"

    def faults(self, text: str) -> list[str]:
        reg = R.load(REG)
        return R.check(R.Registry(reg.firmwares, reg.formats, reg.lamps, R.parse_foreign(text)))

    def test_the_real_file_is_what_the_kit_looks_for(self):
        from mtkit import library as L
        rows = {f.magic: (f.drive.lo.offset, f.drive.hi.offset + 1, f.headers) for f in R.load(REG).foreign}
        self.assertEqual(rows, {"DWS4": (L.OLD_AT, L.NEW_AT, (L.OLD_AT, L.OLD_AT + 48)),
                                "DWS5": (L.NEW_AT, L.NEW_END, (L.NEW_AT, L.NEW_AT + 8))})

    def test_a_good_line(self):
        self.assertEqual(self.faults(self.GOOD), [])

    def test_bad_lines(self):
        for bad, word in ((self.GOOD.replace("0x7C0030", "0x7C0100"), "headers"), (self.GOOD.replace("ABCD", "DN2L"), "formats.txt"),
                          (self.GOOD + self.GOOD.replace("ABCD", "ABCE"), "overlap")):
            with self.subTest(word):
                self.assertTrue(any(word in f for f in self.faults(bad)), self.faults(bad))
        for bad in (self.GOOD.replace("0x7C00FF", "END"), self.GOOD.replace("ABCD", "abcd"), self.GOOD.replace(" | a library", "")):
            with self.subTest(bad), self.assertRaises(R.RegistryError):
                R.parse_foreign(bad)

    def test_what_they_reach_into_is_said(self):
        """Digiwerk 0.7's range runs to the +Drive's last sector: into the members' own ranges there"""
        text = R.foreign_overlaps(R.load(REG), 48_340_992)
        self.assertEqual(len(text), 2)
        self.assertIn("DPAT, RIFT, OVTN, DRST", text[1])


class Lamps(unittest.TestCase):
    """registry/lamps.txt: numbers 0x2000..0x3FFF, each number and lamp id once (spec/envelope.md 3.1)"""

    def lamps(self, text: str) -> list[str]:
        return R.check(R.Registry(R.parse_firmwares(FIRMWARES), R.parse_formats(FORMATS), R.parse_lamps(text)))

    def test_the_real_file_reads(self):
        R.parse_lamps((REG / "lamps.txt").read_text(encoding="utf-8"))
        self.assertEqual(R.check(R.load(REG)), [])

    def test_good_lines(self):
        self.assertEqual(self.lamps("0x2000 | md | w0ts | Machinedrum\n0x2001 | rift | w0ts | RIFT's engines"), [])

    def test_a_number_twice(self):
        self.assertTrue(any("number" in f for f in self.lamps("0x2000 | md | w0ts | a\n0x2000 | rift | w0ts | b")))

    def test_a_lamp_id_twice(self):
        self.assertTrue(any("lamp id" in f for f in self.lamps("0x2000 | md | w0ts | a\n0x2001 | md | w0ts | b")))

    def test_a_number_outside_the_lamps_range(self):
        for n in ("0x1FFF", "0x3F80", "0x4000"):
            self.assertTrue(any("outside" in f for f in self.lamps(f"{n} | md | w0ts | a")), n)

    def test_a_bad_lamp_id(self):
        for bad in ("toolongid", "two words", ""):
            with self.assertRaises(R.RegistryError):
                R.parse_lamps(f"0x2000 | {bad} | w0ts | a")


WISHES = I.Descriptor(
    I.Identity(3, I.pack_version("0.72.1"), "w0ts", "Wishes"), (50, 62),
    frozenset([*range(0, 7), *range(8, 14), *range(17, 21), *range(50, 57)]),
    (I.Opens("Elektron", "DN2", I.pack_version("1.0"), I.pack_version("1.12")),
     I.Opens("w0ts", "Wishes", I.pack_version("0.1"), I.pack_version("0.72.1"))),
    (I.DeclaredRange(0x5FFD00, 0x5FFD00, "", "", "WSET"), I.DeclaredRange(0x5D8000, 0x5EE7FF, "", "", "DN2W"),
     I.DeclaredRange(0x700000, -1, "", "CEIL", "DN2L")))


def image(desc: bytes, chunks: tuple[tuple[int, int, int], ...] = ((0x46A40000, 0x1000, 0x100),)) -> bytes:
    """a made-up MAIN OS: stock's length of zeros, then a DNFW area holding the descriptor in a CODE chunk"""
    datas = [struct.pack(">III4x", load, n, bss) + (desc if k == 0 else b"").ljust(n, b"\0")
             for k, (load, n, bss) in enumerate(chunks)]
    off = 12 + 12 * len(datas)
    table, body = b"", b""
    for d in datas:
        table += struct.pack(">4sII", b"CODE", off + len(body), len(d))
        body += d
    area = b"DNFW" + struct.pack(">II", off + len(body), len(datas)) + table + body
    return bytes(STOCK_MAIN_LEN) + area


def status(results, check: str) -> str:
    return next(r.status for r in results if r.check == check)


class Descriptor(unittest.TestCase):
    def test_round_trip(self):
        blob = WISHES.pack()
        self.assertEqual(I.parse(blob), WISHES)
        self.assertEqual(blob[:4], b"MTFW")

    def test_a_damaged_one_does_not_parse(self):
        blob = bytearray(WISHES.pack())
        blob[20] ^= 1
        with self.assertRaises(I.DescriptorError):
            I.parse(bytes(blob))

    def test_versions(self):
        self.assertEqual(I.pack_version("1.12"), 0x010C0000)
        self.assertEqual(I.pack_version("0.69.6"), 0x00450600)
        self.assertLess(I.pack_version("1.9"), I.pack_version("1.12"))
        self.assertEqual(I.version_text(0x00480100), "0.72.1")

    def test_the_open_list(self):
        stock = I.Identity(0, I.pack_version("1.11"), "Elektron", "DN2")
        upstream = I.Identity(2, I.pack_version("0.72"), "De-Pattern", "dn2mk2")
        self.assertTrue(any(o.takes(stock) for o in WISHES.opens))
        self.assertFalse(any(o.takes(upstream) for o in WISHES.opens))


class Member(unittest.TestCase):
    def test_a_good_build(self):
        res = check_registry(image(WISHES.pack()), registry())
        self.assertEqual([r for r in res if r.status == FAIL], [])
        for c in ("descriptor", "line", "types", "drive", "line-ram", "opens"):
            self.assertEqual(status(res, c), PASS, c)

    def test_no_descriptor(self):
        res = check_registry(image(b""), registry())
        self.assertEqual(status(res, "descriptor"), FAIL)

    def test_two_descriptors(self):
        res = check_registry(image(WISHES.pack() + WISHES.pack()), registry())
        self.assertEqual(status(res, "descriptor"), FAIL)

    def test_another_lines_number(self):
        d = I.Descriptor(I.Identity(2, WISHES.identity.version, "w0ts", "Wishes"), *list(WISHES.__dict__.values())[1:])
        self.assertEqual(status(check_registry(image(d.pack()), registry()), "line"), FAIL)

    def test_a_number_with_no_line(self):
        d = I.Descriptor(I.Identity(99, 1, "x", "y"), None, frozenset(), (), ())
        self.assertEqual(status(check_registry(image(d.pack()), registry()), "line"), FAIL)

    def test_types_outside_its_block(self):
        d = I.Descriptor(WISHES.identity, (49, 62), WISHES.types_run, WISHES.opens, WISHES.ranges)
        self.assertEqual(status(check_registry(image(d.pack()), registry()), "types"), FAIL)

    def test_a_range_of_another_owner(self):
        d = I.Descriptor(WISHES.identity, WISHES.own_types, WISHES.types_run, WISHES.opens,
                         WISHES.ranges + (I.DeclaredRange(0x4DBE00, 0x4DBE00, "", "", "WISH"),))   # (the kernel's, no format Wishes implements)
        self.assertEqual(status(check_registry(image(d.pack()), registry()), "drive"), FAIL)

    def test_a_format_it_does_not_implement(self):
        d = I.Descriptor(I.Identity(2, 1, "De-Pattern", "dn2mk2"), (5, 49), frozenset(range(5, 21)),
                         (I.Opens("De-Pattern", "dn2mk2", 0, 0xFFFFFFFF),),
                         (I.DeclaredRange(0x5D8000, 0x5D8000, "", "", "DN2W"),))
        self.assertEqual(status(check_registry(image(d.pack()), registry()), "drive"), FAIL)

    def test_a_code_chunk_outside_its_ram(self):
        res = check_registry(image(WISHES.pack(), ((0x46A40000, 0x1000, 0), (0x477F0000, 0x20000, 0))), registry())
        self.assertEqual(status(res, "line-ram"), FAIL)

    def test_the_kernel_chunk_is_the_kernels(self):
        res = check_registry(image(WISHES.pack(), ((0x46A40000, 0x1000, 0), (MT_LOAD, 0x4000, 0))), registry())
        self.assertEqual(status(res, "line-ram"), PASS)

    def test_not_opening_its_own_projects(self):
        d = I.Descriptor(WISHES.identity, WISHES.own_types, WISHES.types_run, WISHES.opens[:1], WISHES.ranges)
        self.assertEqual(status(check_registry(image(d.pack()), registry()), "opens"), FAIL)

    def test_an_entry_that_names_no_line(self):
        d = I.Descriptor(WISHES.identity, WISHES.own_types, WISHES.types_run,
                         WISHES.opens + (I.Opens("Nobody", "X", 0, 1),), WISHES.ranges)
        res = check_registry(image(d.pack()), registry())
        self.assertEqual(status(res, "opens"), FAIL)
        self.assertIn("Nobody . X is no registry line", next(r.text for r in res if r.check == "opens"))

    def test_an_entry_upside_down(self):
        d = I.Descriptor(WISHES.identity, WISHES.own_types, WISHES.types_run,
                         WISHES.opens + (I.Opens("De-Pattern", "dn2mk2", 9, 1),), WISHES.ranges)
        self.assertEqual(status(check_registry(image(d.pack()), registry()), "opens"), FAIL)

    def test_types_run_in_no_line(self):
        narrow = swap(FIRMWARES, "| dn2mk2    | 5..30  ", "| dn2mk2    | 5..25  ")
        res = check_registry(image(WISHES.pack()), registry(narrow))
        self.assertEqual(status(res, "types-line"), PASS)
        d = I.Descriptor(WISHES.identity, WISHES.own_types, WISHES.types_run | {27}, WISHES.opens, WISHES.ranges)
        self.assertEqual(status(check_registry(image(d.pack()), registry(narrow)), "types-line"), FAIL)

    def test_stock_line_0(self):
        """1.12 + Multitone's descriptor (Wishes src/dnfw/multitone/mtfw.py stock_descriptor): line 0's own"""
        d = I.Descriptor(I.Identity(0, I.pack_version("1.12"), "Elektron", "DN2"), (0, 4), frozenset(range(5)),
                         (I.Opens("Elektron", "DN2", I.pack_version("1.0"), I.pack_version("1.12")),),
                         (I.DeclaredRange(0x4D8000, 0x4D8000, "", "", "MTRO"),
                          I.DeclaredRange(0x4D8001, 0x4D8082, "", "", "MTWS")))
        res = check_registry(image(d.pack(), ((MT_LOAD, 0x1000, 0),)), registry())
        self.assertEqual([r.text for r in res if r.status == FAIL], [])


if __name__ == "__main__":
    unittest.main()
