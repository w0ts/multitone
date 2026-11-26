"""The kit's tests on real firmware files, which are never tracked: give their paths in the environment.

    DN2_OS112=/path/Digitone_II_OS1.12.syx (or Elektron's .zip)     every check passes; the sizes and CRCs of
                                                                    docs/protocol-7d03.md "check:stock112"
    MT_GUEST_SYX=/path/a-guest-build.syx                            a firmware built for Multitone (e.g. a Wishes
                                                                    build with the receiver): every guest check passes

Without them these tests say so and skip.
"""
from __future__ import annotations

import os
import pathlib
import re
import sys
import unittest

KIT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(KIT))

from mtkit import guest as G                    # (the kit's package; the path is set just above)
from mtkit import slot as sl
from mtkit.depack import depack, main_os
from mtkit.fake_dn2 import FakeDN2
from mtkit.hostcheck import replay
from mtkit.refhost import Host
from mtkit.syx import container, crc32, decode, read_file

from test_protocol import doc_block


def _file(var: str) -> bytes:
    p = os.environ.get(var)
    if not p:
        raise unittest.SkipTest(f"{var} is not set")
    return read_file(pathlib.Path(p))


def failed(results):
    return [f"{r.check}: {r.text}" for r in results if r.status == G.FAIL]


class Stock112(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.raw = _file("DN2_OS112")
        cls.cont = container(decode(cls.raw).data).data

    def test_every_check_passes(self):
        res = G.run(self.raw, self.raw)
        self.assertEqual(failed(res), [])
        startup = next(r for r in res if r.check == "startup")
        self.assertIn("eligible", startup.text)

    def test_doc_sizes_and_crcs(self):
        want = dict(re.findall(r"^\| (v\d [a-z_0-9 ]+?) \| (.+?) \|", doc_block("stock112"), re.M))
        s2 = sl.slot_v2(self.cont)
        got = {
            "v1 len": str(len(self.cont)), "v1 crc": f"{crc32(self.cont):08x}",
            "v1 sectors": str((len(self.cont) + 511) // 512),
            "v2 len": str(len(s2.payload)), "v2 crc": f"{crc32(s2.payload):08x}",
            "v2 img_len": str(s2.img_len), "v2 img_crc": f"{s2.img_crc:08x}",
            "v2 range 0": " ".join([str(s2.ranges[0][0]), str(s2.ranges[0][1]), f"{s2.ranges[0][2]:08x}"]),
            "v2 range 1": " ".join([str(s2.ranges[1][0]), str(s2.ranges[1][1]), f"{s2.ranges[1][2]:08x}"]),
            "v2 sectors": str((len(s2.payload) + 511) // 512),
        }
        self.assertEqual(got, want)

    def test_depack_bounds(self):
        stream = main_os(self.cont)[0]
        self.assertIsNone(depack(stream[:-1]))                  # the end marker is not the last byte
        self.assertIsNone(depack(stream + b"\x00"))
        self.assertIsNone(depack(stream, 3_000_000))            # more than out_max

    def test_a_changed_site_fails(self):
        img = bytearray(depack(main_os(self.cont)[0]))
        img[0x401353AE - G.IMAGE] ^= 1
        self.assertEqual([r.check for r in G.check_sites(bytes(img)) if r.status == G.FAIL], ["site-R1"])

    def test_a_changed_startup_is_reported(self):
        img = bytearray(depack(main_os(self.cont)[0]))
        img[0x40000550 - G.IMAGE] ^= 1
        self.assertIn("differs", G.check_stock(bytes(img), self.raw)[0].text)

    def test_a_damaged_file_fails(self):
        raw = bytearray(self.raw)
        raw[5000] ^= 0x01                                       # a payload byte: that packet's checksum breaks
        self.assertEqual([r.check for r in G.run(bytes(raw)) if r.status == G.FAIL], ["syx"])

    def test_install_both_formats_and_replay(self):
        dn2, sent = FakeDN2(), []

        def t(msg):
            sent.append(msg)
            return dn2.handle(msg)
        host = Host(t)
        self.assertEqual(host.install(self.cont, 1, "STOCK", 1), 1)
        self.assertEqual(host.install(self.cont, 2, "STOCK", 2), 2)
        self.assertEqual((host.slot(1).version, host.slot(2).version), (1, 2))
        res = replay(sent, self.cont)
        self.assertEqual(failed(res), [])
        self.assertEqual(sum(r.check == "same" and r.status == G.PASS for r in res), 2)


class Startup(unittest.TestCase):
    """the compare stage 1 makes before the chain without the reset (Wishes csrc/multitone/nobs.c), on made-up
    images: no file needed"""

    def setUp(self):
        self.stock = bytes((k * 7 + 3) & 0xFF for k in range(0x2000))

    def diff(self, changes: dict[int, bytes]) -> list[int]:
        img = bytearray(self.stock)
        for va, b in changes.items():
            img[va - G.IMAGE:va - G.IMAGE + len(b)] = b
        return G.startup_diff(bytes(img), self.stock)

    def test_the_same_or_the_loader_call(self):
        self.assertEqual(self.diff({}), [])
        self.assertEqual(self.diff({0x4000053E: G.LOADER_BYTES}), [])

    def test_a_byte_in_each_range(self):
        for va, n in G.STARTUP:
            self.assertEqual(self.diff({va + n - 1: b"\xEE"}), [va + n - 1])

    def test_outside_the_ranges_is_free(self):
        self.assertEqual(self.diff({0x40000600: b"\xEE", 0x40001CD4: b"\xEE"}), [])

    def test_another_call(self):
        self.assertEqual(len(self.diff({0x4000053E: bytes(8)})), 8)

    def test_an_image_too_short(self):
        self.assertTrue(G.startup_diff(self.stock[:0x1000], self.stock))


class Guest(unittest.TestCase):
    def test_every_guest_check_passes(self):
        raw = _file("MT_GUEST_SYX")
        stock = os.environ.get("DN2_OS112")
        res = G.run(raw, read_file(pathlib.Path(stock)) if stock else None)
        self.assertEqual(failed(res), [])
        stage1 = next(r for r in res if r.check == "stage1")
        self.assertIn("not a Multitone stage 1", stage1.text)


if __name__ == "__main__":
    unittest.main()
