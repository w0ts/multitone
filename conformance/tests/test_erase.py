"""ERASE's plan ids (dn2-wishes docs/design/multitone/erase-split2.md 2.6.2's worked examples, which stage 1's
s1erase.c and the web manager's planErase also give), the records and the argument rules."""
from __future__ import annotations

import pathlib
import struct
import sys
import unittest

KIT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(KIT))

from mtkit import erase as E                    # noqa: E402
from mtkit import registry as R                 # noqa: E402

REG = R.load(KIT.parent / "registry")
DEV = 48_340_992
WORKED = [   # (op, target, slots, sectors, id)
    (E.SAMPLES, 0, {}, 38_905_606, 0x629D6310),
    (E.DATA, 3, {}, 1_076_227, 0x02326120),
    (E.DATA, 3, {4: 2}, 71_679, 0x4462CA43),
    (E.DATA, 2, {4: 3}, 42_230, 0x3CE9955D),
    (E.DATA, 2, {}, 1_046_778, 0xDC1B88DE),
    (E.SLOT, 5, {}, 16_384, 0x87752D36),
    (E.EVERYTHING, 0, {}, 43_261_951, 0x59B5F3B5),
]


class PlanTest(unittest.TestCase):
    def test_the_worked_ids(self):
        for op, target, slots, total, pid in WORKED:
            with self.subTest(op=op, target=target, slots=slots):
                p = E.plan(REG, op, target, DEV, slots)
                self.assertEqual((p.total, p.id), (total, pid))

    def test_nothing_below_the_kernel_never_dn2v(self):
        for op, target, slots, _, _ in WORKED:
            p = E.plan(REG, op, target, DEV, slots)
            self.assertTrue(all(a >= E.DRIVE_LO and b < DEV for a, b in p.spans))
            self.assertFalse(any(a <= 0x5FFC00 <= b for a, b in p.spans))

    def test_held_and_unknown(self):
        p = E.plan(REG, E.DATA, 3, DEV, {7: 3, 9: None})
        self.assertEqual((p.held, p.id), ((7,), None))
        with self.assertRaises(ValueError):
            E.plan(REG, E.DATA, 99, DEV)

    def test_records_and_rules(self):
        req = E.request(E.SAMPLES, 0, 0x629D6310, 1)
        body = E.parse(req, b"MTER", 32)
        self.assertEqual(struct.unpack(">4sHHIII4sI", body[:28]), (b"MTER", 1, 32, 1, 0, 0x629D6310, b"SMPL", 1))
        self.assertIsNone(E.parse(req[:27] + b"\xFF" + req[28:], b"MTER", 32))
        self.assertEqual(E.check_args(E.SAMPLES, 0, 1, b"DATA"), 1)
        self.assertEqual(E.check_args(E.DATA, 1, 1, b"DATA"), 2)
        self.assertEqual(E.check_args(E.DATA, 0x4000, 1, b"DATA"), 1)
        self.assertEqual(E.check_args(E.SLOT, 63, 1, b"SLOT"), 1)
        self.assertEqual(E.check_args(E.CANCEL, 0, 0, b"STOP"), 0)
        self.assertEqual(E.check_args(E.CANCEL, 0, 1, b"STOP"), 1)


if __name__ == "__main__":
    unittest.main()
