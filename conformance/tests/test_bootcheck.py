"""The boot rule's drive check (mtkit/bootcheck.py, check.py --boot-drive, spec/boot-rule.md) on made-up +Drive
images, and the fallback without a format: a pick with its tries used up gives stock and leaves the drive as it was.

    python3 -m unittest discover -s conformance/tests
"""
from __future__ import annotations

import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

KIT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(KIT))

from mtkit import bootcheck as B                # (the kit's package; the path is set just above)
from mtkit import proto as P
from mtkit.drive import MemDrive
from mtkit.fake_dn2 import FakeDN2, Root
from mtkit.guest import FAIL, INFO, PASS
from mtkit.refhost import Host

MAGIC = B.STOCK_MAGIC.to_bytes(4, "big")
CONT = b"ELE3" + bytes(range(256)) * 6


def stock_store() -> dict[int, bytes]:
    """a stock +Drive: sector 0 with its header, then a few sectors of projects, presets and samples"""
    s = {0: MAGIC + b"\x01" * 508}
    for n in (1, 0x1000, 0x2345, 0x457FFF):
        s[n] = bytes([n & 0xFF]) * 512
    return s


def result(res, check: str):
    return next(r for r in res if r.check == check)


def after_with(s: dict, changes: dict | None = None, **by_name) -> dict:
    """S with the sectors of CHANGES (by number) replaced; s<N>=... replaces sector N, N in decimal"""
    out = dict(s)
    out.update(changes or {})
    out.update({int(k[1:]): v for k, v in by_name.items()})
    return out


class BootCheck(unittest.TestCase):
    def setUp(self):
        self.before = stock_store()

    def check(self, after: dict, declared=()):
        return B.check_boot(MemDrive(self.before), MemDrive(after), declared)

    def statuses(self, res) -> dict:
        return {r.check: r.status for r in res}

    def test_a_clean_boot_passes(self):
        after = dict(self.before)
        after[0x4D8000] = b"\x07" * 512                 # the root: Multitone's own
        after[0x5D8000 + 9] = b"\x08" * 512             # a cell: the shared data rule's
        self.assertEqual(self.statuses(self.check(after)), {"sector0": PASS, "store": PASS, "outside": PASS})

    def test_sector_0_changed_fails(self):
        after = after_with(self.before, s0=b"\x00" * 512)
        res = self.check(after)
        self.assertEqual(result(res, "sector0").status, FAIL)
        self.assertIn("0xbeefbace", result(res, "sector0").text)
        self.assertEqual(result(res, "store").status, FAIL)             # it is also a change of the store

    def test_sector_0_with_the_magic_but_other_bytes_is_a_store_change_only(self):
        after = after_with(self.before, s0=MAGIC + b"\x02" * 508)
        st = self.statuses(self.check(after))
        self.assertEqual((st["sector0"], st["store"]), (PASS, FAIL))

    def test_a_store_change_fails_and_names_it(self):
        res = self.check(after_with(self.before, {0x2345: b"\xEE" * 512}))
        self.assertEqual(self.statuses(res), {"sector0": PASS, "store": FAIL, "outside": PASS})
        self.assertIn("0x2345", result(res, "store").text)

    def test_the_last_sector_of_the_store_and_the_first_after_it(self):
        self.assertEqual(result(self.check(after_with(self.before, {0x457FFF: b"\x01" * 512})), "store").status, FAIL)
        res = self.check(after_with(self.before, {0x458000: b"\x01" * 512}))      # 0x458000: outside the store
        self.assertEqual((result(res, "store").status, result(res, "outside").status), (PASS, FAIL))

    def test_a_write_outside_fails(self):
        for sector in (0x458000, 0x4D7FFF, 0x5EE7FF + 1, 0x5FFD00):
            after = dict(self.before)
            after[sector] = b"\x09" * 512
            res = self.check(after)
            self.assertEqual(result(res, "outside").status, FAIL, hex(sector))
            self.assertIn(f"{sector:#x}", result(res, "outside").text)

    def test_declared_ranges_may_change(self):
        after = after_with(self.before, {0x1000: b"\xEE" * 512})
        after[0x5FFD00] = b"\x09" * 512
        self.assertEqual(self.statuses(self.check(after)), {"sector0": PASS, "store": FAIL, "outside": FAIL})
        res = self.check(after, B.parse_ranges("0x1000, 0x5ffd00-0x5ffd0f"))
        self.assertEqual(self.statuses(res), {"sector0": PASS, "store": PASS, "outside": PASS})

    def test_a_declared_range_does_not_excuse_sector_0s_magic(self):
        after = after_with(self.before, s0=bytes(512))
        res = self.check(after, [(0, 0)])
        self.assertEqual((result(res, "sector0").status, result(res, "store").status), (FAIL, PASS))

    def test_a_deleted_sector_counts_as_a_change(self):
        after = dict(self.before)
        del after[0x2345]                               # a sector that was data reads as zeros now
        self.assertEqual(result(self.check(after), "store").status, FAIL)

    def test_sectors_in_one_image_only_are_counted_not_failed(self):
        res = B.check_boot(MemDrive(self.before), MemDrive(self.before, lo=0, hi=0x2000))
        self.assertEqual(result(res, "compared").status, INFO)
        self.assertNotIn(FAIL, self.statuses(res).values())

    def test_parse_ranges(self):
        self.assertEqual(B.parse_ranges("0x10-0x1f, 5"), [(16, 31), (5, 5)])
        self.assertEqual(B.parse_ranges(""), [])
        with self.assertRaises(ValueError):
            B.parse_ranges("9-3")


class FromFiles(unittest.TestCase):
    """check.py --boot-drive on sparse files: sector n at byte n x 512"""

    def run_check(self, before: dict, after: dict, *extra: str):
        with tempfile.TemporaryDirectory() as d:
            paths = []
            for name, s in (("before.img", before), ("after.img", after)):
                p = pathlib.Path(d) / name
                with open(p, "wb") as f:
                    for n, data in s.items():
                        f.seek(n * 512)
                        f.write(data)
                    f.truncate(0x4E0000 * 512)       # sparse: no real disk used
                paths.append(str(p))
            return subprocess.run([sys.executable, str(KIT / "check.py"), "--boot-drive", *paths, *extra],
                                  capture_output=True, text=True)

    def test_pass_and_fail_exit_codes(self):
        before = stock_store()
        ok = self.run_check(before, after_with(before, {0x4D8000: b"\x01" * 512}))
        self.assertEqual(ok.returncode, 0, ok.stdout)
        self.assertIn("left stock's +Drive as it was", ok.stdout)
        bad = self.run_check(before, after_with(before, s0=bytes(512)))
        self.assertEqual(bad.returncode, 1, bad.stdout)
        self.assertIn("FAIL  sector0", bad.stdout)
        declared = self.run_check(before, after_with(before, {0x1000: b"\x01" * 512}), "--declare", "0x1000")
        self.assertEqual(declared.returncode, 0, declared.stdout)

    def test_a_missing_file_exits_2(self):
        r = subprocess.run([sys.executable, str(KIT / "check.py"), "--boot-drive", "/nonexistent/a", "/nonexistent/b"],
                           capture_output=True, text=True)
        self.assertEqual(r.returncode, 2)


class FallbackWithoutFormat(unittest.TestCase):
    """a failed guest boot falls back to stock, and the drive stays as it was (the kit's model of stage 1)"""

    def dn2(self, tries: int) -> FakeDN2:
        dn2 = FakeDN2(proto=3)                                   # (a protocol 3 receiver: v1 taken)
        dn2.sectors.update(stock_store())                 # stock's store beside Multitone's range
        Host(dn2.handle).install(CONT, 1, "GUEST", 1)
        dn2.put_root(Root(pick=1, pending=1, tries=tries))
        return dn2

    def test_the_model(self):
        self.assertEqual(B.decide(1, 0), B.Decision(1, False))
        self.assertEqual(B.decide(1, B.TRIES_MAX - 1), B.Decision(1, False))
        self.assertEqual(B.decide(1, B.TRIES_MAX), B.Decision(0, True))
        self.assertEqual(B.decide(1, 9), B.Decision(0, True))
        self.assertEqual(B.decide(0, 9), B.Decision(0, False))              # nothing picked: stock, no fallback

    def test_tries_at_the_maximum_gives_stock_and_changes_nothing(self):
        dn2 = self.dn2(B.TRIES_MAX)
        before = MemDrive(dict(dn2.sectors))
        self.assertEqual(dn2.boot(), 0)
        res = B.check_boot(before, MemDrive(dn2.sectors))
        self.assertEqual({r.check: r.status for r in res}, {"sector0": PASS, "store": PASS, "outside": PASS})
        self.assertEqual(dn2.sectors, before.s)                             # not even Multitone's own range

    def test_tries_below_the_maximum_boots_the_guest_and_still_touches_no_stock_sector(self):
        dn2 = self.dn2(B.TRIES_MAX - 1)
        before = MemDrive(dict(dn2.sectors))
        self.assertEqual(dn2.boot(), 1)
        self.assertEqual(dn2.root().tries, B.TRIES_MAX)                     # the boot is counted: the next falls back
        res = B.check_boot(before, MemDrive(dn2.sectors))
        self.assertEqual({r.check: r.status for r in res}, {"sector0": PASS, "store": PASS, "outside": PASS})
        self.assertEqual(dn2.boot(), 0)                                     # the second try: stock

    def test_the_check_catches_a_boot_that_does_break_it(self):
        dn2 = self.dn2(B.TRIES_MAX)
        before = MemDrive(dict(dn2.sectors))
        broken = dict(dn2.sectors)
        broken[0] = bytes(512)                                              # what a failed start-up led to, 2026-11-27
        self.assertEqual(result(B.check_boot(before, MemDrive(broken)), "sector0").status, FAIL)

    def test_the_fake_never_writes_stocks_store(self):
        dn2 = self.dn2(0)
        with self.assertRaises(AssertionError):
            dn2.write(0x1000, bytes(512))


if __name__ == "__main__":
    unittest.main()
