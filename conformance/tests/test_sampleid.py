"""The sample identity (mtkit/sampleid.py, spec/sample-identity.md) against the Digitakt II's own values: the vectors
in sample-identity-vectors.json were computed by DT2 OS 1.17's file-hash routine in the emulator. No firmware needed.

    python3 -m unittest discover -s conformance/tests
"""
from __future__ import annotations

import json
import pathlib
import struct
import sys
import unittest

KIT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(KIT))

from mtkit import sampleid as S                 # (the kit's package; the path is set just above)

VECTORS = json.loads((pathlib.Path(__file__).with_name("sample-identity-vectors.json")).read_text())


def pattern(n: int, seed: int) -> bytes:
    return bytes(((i * 151 + seed) ^ (i >> 8)) & 0xFF for i in range(n))


def expected(case: dict) -> tuple[bytes, int, int]:
    """-> (the whole message, the hash, the size) of a vector"""
    pcm = pattern(case["pcm_bytes"], case["seed"])
    if case["loop"] is None:
        msg = bytes(64) + pcm + bytes(16)
    else:
        msg = S.header(case["channels"], len(pcm), *case["loop"]) + pcm + bytes(16)
    return msg, int(case["hash"], 16), case["size"]


class TheDt2sValues(unittest.TestCase):
    def test_every_vector_one_shot(self):
        for case in VECTORS["cases"]:
            with self.subTest(case["name"]):
                msg, h, size = expected(case)
                self.assertEqual(S.lookup3(msg) | 1, h)
                self.assertEqual(S.identity_of_file(msg), (h, size))

    def test_identity_from_frames(self):
        for case in VECTORS["cases"]:
            if case["loop"] is None:
                continue
            with self.subTest(case["name"]):
                _, h, size = expected(case)
                pcm = pattern(case["pcm_bytes"], case["seed"])
                self.assertEqual(S.identity(pcm, case["channels"], *case["loop"]), (h, size))

    def test_streaming_any_pieces(self):
        for case in VECTORS["cases"]:
            msg, h, _ = expected(case)
            for piece in (1, 5, 12, 13, 512, 65536):
                with self.subTest(case["name"], piece=piece):
                    s = S.Lookup3()
                    for k in range(0, len(msg), piece):
                        s.update(msg[k:k + piece])
                    self.assertEqual(s.value() | 1, h)

    def test_tails_0_to_13(self):
        names = {c["name"] for c in VECTORS["cases"]}
        self.assertTrue(all(f"raw, PCM tail {k} B" in names for k in range(14)))

    def test_empty_message_is_c_unmixed(self):
        self.assertEqual(S.lookup3(b""), int(VECTORS["empty_message"], 16))
        self.assertEqual(S.Lookup3().update(b"").update(b"").value(), S.STATE)


class TheHeader(unittest.TestCase):
    def test_layout(self):
        h = S.header(2, 400, 7, 99, 0)
        self.assertEqual(len(h), 64)
        self.assertEqual(struct.unpack(">BBHIIIIB", h[:21]), (0, 1, 0, 400, 48000, 7, 99, 0))
        self.assertEqual(h[21:], bytes(43))

    def test_recorder_defaults(self):
        self.assertEqual(S.header(1, 2)[20], 0x7F)

    def test_refuses_bad_input(self):
        for ch, n in ((0, 2), (3, 6), (1, 3), (2, 6)):
            with self.subTest(ch=ch, n=n), self.assertRaises(ValueError):
                S.header(ch, n)

    def test_loop_fields_change_the_identity(self):
        pcm = pattern(200, 9)
        self.assertNotEqual(S.identity(pcm, 1), S.identity(pcm, 1, 0, 99, 0))


class TheBytes(unittest.TestCase):
    def test_mono_stereo_and_wav_order(self):
        self.assertEqual(S.pcm_be([1, -1, 32767, -32768]), bytes.fromhex("0001ffff7fff8000"))
        self.assertEqual(S.pcm_be_from_le(bytes.fromhex("0100ffffff7f0080")), bytes.fromhex("0001ffff7fff8000"))
        with self.assertRaises(ValueError):
            S.pcm_be_from_le(b"\x01")

    def test_identity_of_file_needs_80_bytes(self):
        with self.assertRaises(ValueError):
            S.identity_of_file(bytes(79))


if __name__ == "__main__":
    unittest.main()
