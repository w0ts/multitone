"""The kit's own tests that need no firmware file: the 7D 03 frames against docs/protocol-7d03.md, the fake DN2's
rules, the host replay, and the guest checks on made-up images.

    python3 -m unittest discover -s conformance/tests        (or: python3 -m pytest conformance/tests)
"""
from __future__ import annotations

import os
import pathlib
import re
import struct
import sys
import unittest

KIT = pathlib.Path(__file__).resolve().parents[1]
DOC = KIT.parent / "docs" / "protocol-7d03.md"
sys.path.insert(0, str(KIT))

from mtkit import guest as G                    # (the kit's package; the path is set just above)
from mtkit import proto as P
from mtkit import slot as sl
from mtkit.fake_dn2 import FakeDN2, Root, slot_sector
from mtkit.hostcheck import replay
from mtkit.refhost import Host, HostError
from mtkit.syx import crc32, pack7, unpack7

CONT = b"ELE3" + os.urandom(1500)               # a v1 payload: the receiver checks only its length and CRC


def doc_block(name: str) -> str:
    text = DOC.read_text(encoding="utf-8")
    m = re.search(rf"<!-- check:{name} -->\n(.*?)(?:\n<!-- check:|\n## |\Z)", text, re.S)
    if not m:
        raise AssertionError(f"no <!-- check:{name} --> block in {DOC.name}")
    return m.group(1)


def hexes(s: str) -> bytes:
    return bytes.fromhex(" ".join(re.findall(r"\b[0-9A-F]{2}\b", s)))


class Frames(unittest.TestCase):
    def test_pack7_round_trip(self):
        for n in range(0, 30):
            data = os.urandom(n)
            self.assertEqual(unpack7(pack7(data)), data)

    def test_doc_examples(self):
        block = doc_block("frames")
        lines = block.split("```")[1].strip().splitlines()
        want = {}
        for i, line in enumerate(lines):
            if ":" in line and not line.startswith(" "):
                label, rest = line.split(":", 1)
                if "F0" not in rest:                    # the frame is on the next line
                    rest = lines[i + 1]
                want[label.strip()] = hexes(rest[rest.index("F0"):])
        info_reply = b"".join(P.u32(w) for w in (3, 0, 0, 0, 4, 0, 0, 0, 63, 0, 0, 1))
        made = {
            "INFO seq 0x0001": P.request(0x0001, P.INFO),
            "PICK 4 seq 0x1234": P.request(0x1234, P.PICK, P.u32(4)),
            "SLOT 62 seq 0x00FF": P.request(0x00FF, P.SLOT, P.u32(62)),
            "ROUTE 1 seq 0x0203": P.request(0x0203, P.ROUTE, P.u32(1)),         # (a frame; the DN2 refuses it)
            "WRITE 0x200 of 80 FF 01 seq 0x0102": P.request(0x0102, P.WRITE, P.u32(0x200) + bytes([0x80, 0xFF, 1])),
            "reply WRITE seq 0x0102 status 1, next 0x200": P.reply(0x0102, P.WRITE, 1, P.u32(0x200)),
        }
        for label, frame in made.items():
            self.assertEqual(frame, want[label], label)
        info = next(v for k, v in want.items() if k.startswith("reply INFO"))
        self.assertEqual(P.reply(0x0001, P.INFO, 0, info_reply), info)

    def test_doc_status_and_commands(self):
        status = dict(re.findall(r"^\| (\d) \| (.+?) \|", doc_block("status"), re.M))
        self.assertEqual(sorted(int(k) for k in status), [P.OK, P.REFUSED, P.UNKNOWN, P.DRIVE_ERROR, P.NO_DRIVE, P.NOT_EARLY])
        cmds = {int(n): name for n, name in re.findall(r"^\| (\d+) \| ([A-Z0-9_]+) \|", doc_block("commands"), re.M)}
        self.assertEqual(cmds, P.NAMES)

    def test_ignored_frames(self):
        dn2 = FakeDN2(proto=3)                                   # (a protocol 3 receiver: v1 taken)
        self.assertIsNone(dn2.handle(bytes.fromhex("F0 00 20 3C 7D 03 00 01 F7")))      # shorter than 10
        self.assertIsNone(dn2.handle(P.request(1, P.INFO)[:-1] + b"\x00"))               # no F7
        self.assertIsNone(dn2.handle(bytes.fromhex("F0 00 20 3C 7D 02 00 00 01 01 F7")))  # another channel
        self.assertIsNone(dn2.handle(P.request(1, P.WRITE, bytes(700))))                  # too long

    def test_pause_bit_echoed(self):
        """seq bit 15 (PAUSE, section 1): every receiver answers with the seq as sent, bit 15 included"""
        self.assertIn("PAUSE, seq bit 15", DOC.read_text())
        for proto in (3, P.PROTO):
            dn2 = FakeDN2(proto=proto)
            for seq in (0x0001 | P.PAUSE, P.SEQ_MASK | P.PAUSE, 0x0002):
                raw = unpack7(dn2.handle(P.request(seq, P.INFO))[6:-1])
                self.assertEqual(struct.unpack(">H", raw[:2])[0], seq)
                self.assertEqual(raw[2], P.INFO | 0x80)


def _c_define(name: str) -> int:
    """a #define of the kit's stage 1 headers (s1.h, mt.h), evaluated: the conformance kit's twin of the C value"""
    src = "".join((KIT.parent / "kit" / "csrc" / "multitone" / f).read_text() for f in ("mt.h", "s1.h"))
    defs = dict(re.findall(r"^#define\s+([A-Z0-9_]+)\s+(.+?)\s*(?:/\*.*)?$", src, re.M))
    expr = re.sub(r"\b(0x[0-9A-Fa-f]+|\d+)u\b", r"\1", defs[name])
    return eval(re.sub(r"\b([A-Z][A-Z0-9_]+)\b", lambda m: str(_c_define(m.group(1))), expr))


class StageOneLimits(unittest.TestCase):
    """stage 1 1.3.0 (the User, 2026-12-27): the image part 5 MiB, the container part 2 MiB - 64 KiB"""

    def test_the_kit_equals_s1h(self):
        from mtkit import depack as D
        self.assertEqual(D.IMG_MAX, _c_define("MT1_IMG_MAX"))
        self.assertEqual(D.IMG_MAX, 5 << 20)
        self.assertEqual(sl.CONT_MAX, _c_define("MT_WIN_END") - _c_define("MT1_CONT_AT"))
        self.assertEqual(sl.CONT_MAX, (2 << 20) - (64 << 10))
        self.assertEqual((sl.ROOM, sl.V2_ROOM), (sl.CONT_MAX - 512, _c_define("MT1_V2_ROOM")))

    def test_an_image_over_4_mib_fits_v2(self):
        rr = [(0, 16336, 0), (0x16D4DC, 639050, 0)]
        staged = sum((n + 3) & ~3 for _, n, _ in rr)
        for img_len in (4 << 20, (4 << 20) + 512 * 1024, sl.IMG_MAX):
            self.assertEqual(sl.room(img_len, rr, ((img_len + 511) & ~511) + staged), staged, img_len)
        over = sl.IMG_MAX + 4
        self.assertEqual(sl.room(over, rr, ((over + 511) & ~511) + staged), 0)

    def test_a_v1_slot_over_the_room_is_refused(self):
        for length, ok in ((sl.ROOM, True), (sl.ROOM + 1, False), (2_135_334, False)):
            cont = b"ELE3" + bytes(length - 4)
            h = sl.parse_header(sl.header_v1(cont, "BIG"))
            self.assertEqual(h.version, 1 if ok else 0, length)
            if not ok:
                self.assertIn("reinstall it as v2", h.why)
            dn2 = FakeDN2(proto=P.PROTO)
            dn2.write(slot_sector(5), sl.header_v1(cont, "BIG") + bytes(448))
            st = Host(dn2.handle).ask(P.PICK, P.u32(5)).status
            self.assertEqual(st, P.OK if ok else P.REFUSED, length)
            self.assertEqual(dn2.root().pick, 5 if ok else 0)


class Receiver(unittest.TestCase):
    def setUp(self):
        self.dn2 = FakeDN2(proto=3)                              # (protocol 3: format v1 taken; 4: ProtocolFour)
        self.host = Host(self.dn2.handle)

    def ask(self, cmd, args=b""):
        return self.host.ask(cmd, args)

    def begin(self, n=3, cont=CONT, base=sl.BASE):
        return self.ask(P.BEGIN, P.u32(n) + P.u32(len(cont)) + P.u32(crc32(cont)) + P.u32(base) + sl.name_bytes("T"))

    def test_install_v1(self):
        self.host.install(CONT, 3, "TEST", 1)
        h = self.dn2.header(3)
        self.assertEqual((h.version, h.length, h.crc, h.name), (1, len(CONT), crc32(CONT), "TEST"))
        self.assertEqual(self.dn2.payload(3, h.length), CONT)

    def test_info(self):
        i = self.host.info()
        self.assertEqual((i["proto"], i["slots"], i["pick"], i["receiving"], i["root_flags"]), (3, 63, 0, 0, 0))
        self.assertEqual(len(self.ask(P.INFO).data), 48)                                       # 12 words

    def test_begin_refusals(self):
        self.assertEqual(self.begin(n=0).status, P.REFUSED)
        self.assertEqual(self.begin(n=63).status, P.REFUSED)
        self.assertEqual(self.begin(base=0x0111).status, P.REFUSED)
        self.assertEqual(self.begin(cont=bytes(0x1F)).status, P.REFUSED)
        self.assertEqual(self.begin(cont=bytes(sl.ROOM + 1)).status, P.REFUSED)

    def test_begin_zeroes_the_header_first(self):
        self.host.install(CONT, 3, "OLD", 1)
        self.assertEqual(self.begin().status, P.OK)
        self.assertEqual(self.dn2.header(3).version, 0)

    def test_write_rules(self):
        self.begin()
        self.assertEqual(self.ask(P.WRITE, P.u32(512) + CONT[512:1024]).status, P.REFUSED)    # not the next
        r = self.ask(P.WRITE, P.u32(0) + CONT[:100])                                            # wrong size
        self.assertEqual((r.status, r.data), (P.REFUSED, P.u32(0)))
        self.assertEqual(self.ask(P.WRITE, P.u32(0) + CONT[:512]).data, P.u32(512))
        r = self.ask(P.WRITE, P.u32(0) + CONT[:512])                                            # a repeat
        self.assertEqual((r.status, r.data), (P.OK, P.u32(512)))

    def test_end_rules(self):
        self.begin()
        self.assertEqual(self.ask(P.END).status, P.REFUSED)                                     # not all written
        self.assertEqual(self.ask(P.WRITE, P.u32(0) + CONT[:512]).status, P.REFUSED)            # END closed it
        self.begin()
        for off in range(0, len(CONT), 512):
            self.ask(P.WRITE, P.u32(off) + CONT[off:off + 512])
        self.dn2.sectors[slot_sector(3) + 1] = bytes(512)                                       # the read-back differs
        self.assertEqual(self.ask(P.END).status, P.DRIVE_ERROR)
        self.assertEqual(self.dn2.header(3).version, 0)

    def test_pick_forget(self):
        self.assertEqual(self.host.pick(5), P.REFUSED)                                          # empty slot
        self.assertEqual(self.host.pick(63), P.REFUSED)
        self.host.install(CONT, 5, "T", 1)
        self.assertEqual(self.host.pick(5), P.OK)
        self.assertEqual(self.host.info()["pick"], 5)
        self.assertEqual(self.host.forget(5), P.OK)
        self.assertEqual((self.host.info()["pick"], self.dn2.header(5).version), (0, 0))
        self.assertEqual(self.host.forget(0), P.REFUSED)

    def test_status_4_closes_the_install(self):
        self.begin()
        self.dn2.ready = False
        r = self.ask(P.INFO)
        self.assertEqual((r.status, r.data), (P.NO_DRIVE, b""))
        self.dn2.ready = True
        self.assertEqual(self.host.info()["receiving"], 0)

    def test_unknown_and_slot(self):
        self.assertEqual(self.ask(11).status, P.UNKNOWN)
        self.assertEqual(self.ask(P.SLOT, P.u32(0)).status, P.REFUSED)
        r = self.ask(P.SLOT, P.u32(62))
        self.assertEqual((r.status, r.data), (P.OK, bytes(128)))

    def test_route_0_is_ok(self):
        self.assertEqual(self.host.route(0), P.OK)
        self.assertEqual(self.host.info()["root_flags"], 0)

    def test_route_with_bit_0_is_refused_and_writes_nothing(self):
        """the route without the reset is withdrawn (2026-11-27): refused, nothing written"""
        for flags in (1, 0xFFFFFFFF, 0x80000001):
            self.assertEqual(self.host.route(flags), P.REFUSED, hex(flags))
        self.assertEqual(self.dn2.sectors, {})
        self.assertEqual(self.host.info()["root_flags"], 0)

    def test_route_0_clears_a_bit_an_older_build_wrote(self):
        self.host.install(CONT, 5, "T", 1)
        self.host.pick(5)
        self.dn2.put_root(Root(pick=5, tries=1, flags=P.ROOT_NOBS))                              # an older root
        self.assertEqual(self.host.info()["root_flags"], P.ROOT_NOBS)
        self.assertEqual(self.host.route(0), P.OK)
        i = self.host.info()
        self.assertEqual((i["pick"], i["tries"], i["root_flags"]), (5, 1, 0))                   # the rest kept

    def test_route_bit_1_and_up_are_ignored(self):
        self.assertEqual(self.ask(P.ROUTE, P.u32(0xFFFFFFFE)).status, P.OK)
        self.assertEqual(self.host.info()["root_flags"], 0)

    def test_route_refused_without_its_word(self):
        self.assertEqual(self.ask(P.ROUTE, b"\x00\x00\x01").status, P.REFUSED)
        self.assertEqual(self.dn2.read(0x4D8000), bytes(512))                                   # nothing written

    def test_pick_and_forget_keep_an_older_roots_flags(self):
        self.dn2.put_root(Root(flags=P.ROOT_NOBS))
        self.host.install(CONT, 5, "T", 1)
        self.host.pick(5)
        self.assertEqual(self.host.info()["root_flags"], P.ROOT_NOBS)
        self.host.forget(5)
        i = self.host.info()
        self.assertEqual((i["pick"], i["root_flags"]), (0, P.ROOT_NOBS))

    def test_route_drive_error(self):
        self.dn2.fail_sectors.add(0x4D8000)
        self.assertEqual(self.host.route(0), P.DRIVE_ERROR)

    def test_status_4_for_route(self):
        self.dn2.ready = False
        self.assertEqual(self.ask(P.ROUTE, P.u32(0)).status, P.NO_DRIVE)

    def test_restart_refused_unless_remote_control_is_on(self):
        self.assertEqual(self.host.restart(), P.REFUSED)                                        # off or unset
        self.assertEqual((self.dn2.restarts, self.dn2.sectors), (0, {}))
        self.dn2.remote_control = True
        self.assertEqual(self.host.restart(), P.OK)
        self.assertEqual(self.dn2.restarts, 1)
        self.assertEqual(self.dn2.sectors, {})                                                  # writes nothing

    def test_restart_refused_while_an_install_is_open(self):
        self.dn2.remote_control = True
        self.begin()
        self.assertEqual(self.host.ask(P.RESTART).status, P.REFUSED)
        self.assertEqual(self.dn2.restarts, 0)

    def test_restart_status_4(self):
        self.dn2.remote_control, self.dn2.ready = True, False
        self.assertEqual(self.ask(P.RESTART).status, P.NO_DRIVE)

    def test_stage1_info(self):
        dn2 = FakeDN2(booted_as_guest=False)                     # stage 1 answering itself: words 7, 9, 10 are 0
        i = Host(dn2.handle).info()
        self.assertEqual((i["booted_as_guest"], i["health_state"], i["health_calls"]), (0, 0, 0))

    def test_older_receivers(self):
        for proto, words in ((2, 11), (1, 9)):
            dn2, sent = FakeDN2(proto=proto), []

            def t(msg, dn2=dn2, sent=sent):
                sent.append(P.parse_request(msg).cmd)
                return dn2.handle(msg)
            host = Host(t)
            self.assertEqual(len(host.ask(P.INFO).data), 4 * words, proto)
            self.assertNotIn("root_flags", host.info())
            with self.assertRaises(HostError):
                host.route(0)
            with self.assertRaises(HostError):
                host.restart()
            self.assertFalse({P.ROUTE, P.RESTART} & set(sent), proto)                           # never sent
            self.assertEqual(host.ask(P.ROUTE, P.u32(0)).status, P.UNKNOWN)                     # (sent by hand)
            self.assertEqual(host.ask(P.RESTART).status, P.UNKNOWN)
        self.assertEqual(Host(FakeDN2(proto=1).handle).ask(P.BEGIN2, bytes(108)).status, P.UNKNOWN)

    def test_writes_stay_in_multitones_range(self):
        self.host.install(CONT, 62, "LAST", 1)
        self.host.pick(62)
        self.assertTrue(all(0x4D8000 <= s < 0x5D8000 for s in self.dn2.sectors))


def capture(fn) -> list[bytes]:
    dn2, sent = FakeDN2(proto=3), []

    def t(msg):
        sent.append(msg)
        return dn2.handle(msg)
    fn(Host(t))
    return sent


class HostReplay(unittest.TestCase):
    def test_reference_host_passes(self):
        msgs = capture(lambda h: (h.install(CONT, 4, "OK", 1), h.pick(4)))
        res = replay(msgs, None, proto=3)                           # (format v1: a protocol 3 receiver)
        self.assertFalse([r for r in res if r.status == G.FAIL], res)
        self.assertTrue(any(r.check == "slot" and r.status == G.PASS for r in res))

    def test_bad_hosts_fail(self):
        msgs = capture(lambda h: h.install(CONT, 4, "OK", 1))
        cases = {
            "end": msgs[:-1],                                       # no END
            "frame": msgs + [bytes.fromhex("F0 00 20 3C 7D 03 01 F7")],
            "status": msgs[:2] + msgs[3:],                          # a WRITE skipped
            "order": [P.request(1, P.BEGIN2, bytes(108))],          # BEGIN2 before INFO
        }
        for check, bad in cases.items():
            res = replay(bad, None, proto=3)
            self.assertIn(check, {r.check for r in res if r.status == G.FAIL}, check)

    def test_route_needs_info_first(self):
        res = replay([P.request(1, P.ROUTE, P.u32(1))], None)
        self.assertIn("order", {r.check for r in res if r.status == G.FAIL})
        msgs = capture(lambda h: h.route(0))                                                    # INFO, then ROUTE
        self.assertFalse([r for r in replay(msgs, None) if r.status == G.FAIL])

    def test_route_with_bit_0_fails_the_replay(self):
        res = replay([P.request(1, P.INFO), P.request(2, P.ROUTE, P.u32(1))], None)
        self.assertEqual({r.check for r in res if r.status == G.FAIL}, {"route", "status"})

    def test_bad_name_fails(self):
        args = P.u32(4) + P.u32(len(CONT)) + P.u32(crc32(CONT)) + P.u32(sl.BASE) + b"\x01BAD".ljust(32, b"\0")
        res = replay([P.request(1, P.INFO), P.request(2, P.BEGIN, args)], None)
        self.assertIn("name", {r.check for r in res if r.status == G.FAIL})


def image_with(area_chunks: list[tuple[bytes, bytes]]) -> bytes:
    """a made-up MAIN OS: stock's length with the two stock sites, then a DNFW area"""
    img = bytearray(G.STOCK_MAIN_LEN)
    for _, _, va, stock in G.SITES:
        img[va - G.IMAGE:va - G.IMAGE + len(stock)] = stock
    head = 12 + 12 * len(area_chunks)
    body, directory = b"", b""
    for cid, data in area_chunks:
        directory += cid + struct.pack(">II", head + len(body), len(data))
        body += data
    return bytes(img) + b"DNFW" + struct.pack(">II", head + len(body), len(area_chunks)) + directory + body


def code(load: int, image: bytes, bss: int = 0) -> tuple[bytes, bytes]:
    return b"CODE", struct.pack(">4I", load, len(image), bss, 0) + image


class GuestChecks(unittest.TestCase):
    def test_sites(self):
        img = bytearray(image_with([]))
        self.assertEqual({r.status for r in G.check_sites(bytes(img))}, {G.PASS})
        img[0x4012681C - G.IMAGE] = 0x4E ^ 0xFF
        self.assertEqual([r.check for r in G.check_sites(bytes(img)) if r.status == G.FAIL], ["site-U"])

    def test_ram(self):
        ok = G.check_ram(image_with([code(0x4670C000, bytes(64))]))
        self.assertEqual(ok[0].status, G.PASS)
        bad = G.check_ram(image_with([code(0x477FFF00, bytes(64), bss=0x200)]))
        self.assertEqual(bad[0].status, G.FAIL)

    def test_stage1(self):
        res, yes = G.check_stage1(image_with([code(G.MT_LOAD, b"MTKT" + P.u32(0x1234) + bytes(8))]))
        self.assertTrue(yes)
        self.assertIn("00001234", res[0].text)
        _, yes = G.check_stage1(image_with([code(G.MT_LOAD, b"MTKT" + bytes(12)), code(0x4670C000, bytes(8))]))
        self.assertFalse(yes)

    def test_not_a_firmware(self):
        res = G.run(b"not a syx")
        self.assertEqual([(r.status, r.check) for r in res], [(G.FAIL, "syx")])


if __name__ == "__main__":
    unittest.main()
