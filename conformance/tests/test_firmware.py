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
from mtkit import proto as P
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
        self.assertEqual(failed(G.run(self.raw)), [])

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

    def test_a_damaged_file_fails(self):
        raw = bytearray(self.raw)
        raw[5000] ^= 0x01                                       # a payload byte: that packet's checksum breaks
        self.assertEqual([r.check for r in G.run(bytes(raw)) if r.status == G.FAIL], ["syx"])

    def test_install_both_formats_and_replay(self):
        dn2, sent = FakeDN2(proto=3), []                        # (format v1: a protocol 3 receiver)

        def t(msg):
            sent.append(msg)
            return dn2.handle(msg)
        host = Host(t)
        self.assertEqual(host.install(self.cont, 1, "STOCK", 1), 1)
        self.assertEqual(host.install(self.cont, 2, "STOCK", 2), 2)
        self.assertEqual((host.slot(1).version, host.slot(2).version), (1, 2))
        res = replay(sent, self.cont, proto=3)
        self.assertEqual(failed(res), [])
        self.assertEqual(sum(r.check == "same" and r.status == G.PASS for r in res), 2)

    def test_protocol_4_takes_stock_in_v2_and_refuses_v1(self):
        dn2 = FakeDN2()
        host = Host(dn2.handle)
        self.assertEqual(host.install(self.cont, 1, "STOCK"), 2)
        self.assertEqual(host.slot(1).version, 2)
        with self.assertRaises(Exception):
            host.install(self.cont, 2, "STOCK", 1)
        r = host.ask(P.BEGIN, P.u32(3) + P.u32(len(self.cont)) + P.u32(crc32(self.cont)) + P.u32(sl.BASE) + bytes(32))
        self.assertEqual((r.status, r.data), (P.REFUSED, P.u32(0x0101)))

    def test_the_receivers_checks_on_stock_and_each_changed_byte(self):
        """protocol 4 (guestrx.c, docs/protocol-7d03.md 2.8): stock 1.12 passes; one byte changed at a site or an
        anchor, the header, the product, the version or the entry: that check's reason"""
        s2 = sl.slot_v2(self.cont)
        r0 = s2.ranges[0][1]
        self.assertEqual(G.receiver_reason(s2.payload, s2.img_len, r0), 0)
        p0 = (s2.img_len + 511) & ~511
        cases = [(va + len(b) - 1 - G.IMAGE, 0x0600 | k) for k, (_, _, va, b) in enumerate(G.SITES, 1)]
        cases += [(va + len(b) - 1 - G.IMAGE, 0x0700 | k) for k, _, va, b in G.ANCHORS]
        cases += [(p0, 0x0201), (p0 + 0x1F, 0x0201), (p0 + 7, 0x0301), (p0 + 0x14, 0x0401), (3, 0x0501)]
        for at, why in cases:
            pay = bytearray(s2.payload)
            pay[at] ^= 0x01 if at != p0 + 0x1F else 0x06       # (the count: 6 -> 0)
            self.assertEqual(G.receiver_reason(bytes(pay), s2.img_len, r0), why, hex(at))

    def test_a_code_chunk_in_multitones_ram_is_refused(self):
        s2 = sl.slot_v2(self.cont)
        img = s2.payload[:s2.img_len]
        area = (b"DNFW" + P.u32(56) + P.u32(1) + b"CODE" + P.u32(24) + P.u32(32)
                + P.u32(0x47F00000) + P.u32(16) + bytes(24))
        big = img + area
        pay = big + bytes(-len(big) % 512) + s2.payload[(s2.img_len + 511) & ~511:]
        self.assertEqual(G.receiver_reason(pay, len(big), s2.ranges[0][1]), 0x0801)
        self.assertEqual([r.check for r in G.check_ram(big) if r.status == G.FAIL], ["ram"])

    def test_stock_base_and_store_writers(self):
        img = depack(main_os(self.cont)[0])
        self.assertEqual(failed(G.check_stock_base(img) + G.check_store_writers(img)), [])
        other = bytes(len(img))                                 # nothing of stock 1.12 left
        self.assertEqual([r.check for r in G.check_stock_base(other) if r.status == G.FAIL], ["stock-base"])
        extra = img + bytes.fromhex("4EB94012F612")             # a third absolute call pattern of FORMAT
        res = G.check_store_writers(extra)                       # a warning (INFO), never a refusal (2026-11-28)
        self.assertEqual([r.check for r in res if r.status == G.FAIL], [])
        self.assertEqual([r.check for r in res if r.status == G.INFO], ["store-writers"])


class Guest(unittest.TestCase):
    def test_every_guest_check_passes(self):
        raw = _file("MT_GUEST_SYX")
        res = G.run(raw)
        self.assertEqual(failed(res), [])
        stage1 = next(r for r in res if r.check == "stage1")
        self.assertIn("not a Multitone stage 1", stage1.text)


if __name__ == "__main__":
    unittest.main()
