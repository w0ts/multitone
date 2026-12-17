"""Wide machine types (spec/envelope.md 3.1 and 5): the Python reference (mtkit/wide.py) and the kit's C
(kit/csrc/mtdata/wtype.c, built here for the host with the system's C compiler) give the same bytes and answers.

    python3 -m unittest conformance.tests.test_wide
"""
from __future__ import annotations

import ctypes
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

KIT = pathlib.Path(__file__).resolve().parents[1]
ROOT = KIT.parent
sys.path.insert(0, str(KIT))

from mtkit import identity as I                 # (the kit's package; the path is set just above)
from mtkit import mtdata as M
from mtkit import wide as W

U32, P8 = ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint8)
RUNS = ctypes.CFUNCTYPE(ctypes.c_int, U32, U32)


def ident(number: int, version: str, brand: str, name: str) -> bytes:
    return M.body(number, I.pack_version(version), brand, name)


def descriptor(me: bytes, opens, types) -> bytes:
    who = I.Identity(M.be16(me), M.be32(me, 4), M._text(me[8:24]), M._text(me[24:40]))
    return I.Descriptor(who, None, frozenset(types),
                        tuple(I.Opens(b, n, I.pack_version(lo), I.pack_version(hi)) for b, n, lo, hi in opens),
                        ()).pack()


RIFT = ident(4, "1.1", "w0ts", "RIFT")
RIFT_OLD = ident(4, "1.0", "w0ts", "RIFT")
WISHES = ident(3, "2.0", "w0ts", "Wishes")
OPENS = [("Elektron", "DN2", "1.0", "1.12"), ("w0ts", "RIFT", "0.1", "9.9"), ("w0ts", "Wishes", "0.1", "9.9")]
RIFT_DESC = descriptor(RIFT, OPENS, range(0, 49))
OVERTONE_PRISM = (5, 9)                         # a firmware's own wide machine
MD_TRXSD = (0x2001, 3)                          # a lamp's machine (a lamp number of 0x2000..0x3FFF)


class Python(unittest.TestCase):
    def test_narrow_bytes_are_as_always(self):
        for b in (0, 4, 8, 57, 62, 127, 255):
            self.assertEqual(W.wtype_read(b, b"", 2)[0], W.NARROW, b)

    def test_owner_bits_in_the_byte(self):
        self.assertEqual(W.wtype_value(*OVERTONE_PRISM), (0x80, bytes([0x0A, 0x09])))   # 5 << 9 | 9
        self.assertEqual(W.wtype_value(*MD_TRXSD), (0xC0, bytes([0x02, 0x03])))   # bit 13: a lamp, in the byte
        self.assertEqual(W.wtype_value(0x3F7F, 0x1FF), (0xFE, bytes([0xFF, 0xFF])))   # never stock's 0xFF
        for owner, machine in ((0x3F80, 0), (0x4000, 0), (5, 0x200)):
            with self.assertRaises(ValueError):
                W.wtype_value(owner, machine)

    def test_read_back(self):
        for owner, machine in (OVERTONE_PRISM, MD_TRXSD):
            byte, rec = W.sound_record(owner, machine, {3: M.tlv({0x0010: b"wishes"})})
            self.assertEqual(W.wtype_read(byte, rec, 2), (W.WIDE, owner, machine))

    def test_lost(self):
        self.assertEqual(W.wtype_read(0xC0, b"", 2), (W.WIDE_LOST, 0x2000, 0))
        self.assertEqual(W.wtype_read(0xC0, M.tlv({0x0010: b"w"}), 1), (W.WIDE_LOST, 0x2000, 0))   # Wishes' alone

    def test_wuses_counts_only_for_its_writer(self):
        ksec = M.kernel_section(RIFT, types=(0,))
        ksec = M.tlv(dict(M.tlv_fields(ksec)) | {W.K_WUSES: W.wuses(RIFT, [MD_TRXSD])})
        self.assertEqual(W.wide_compatible(ksec, RIFT_DESC, lambda o, m: True)[0], M.OK)
        self.assertEqual(W.wide_compatible(ksec, RIFT_DESC, lambda o, m: False)[0], M.TYPES)
        older = M.tlv(dict(M.tlv_fields(ksec)) | {M.K_LAST: RIFT_OLD})   # saved since by a firmware without WUSES
        self.assertEqual(W.wide_compatible(older, RIFT_DESC, lambda o, m: False)[0], M.OK)
        part = M.tlv(dict(M.tlv_fields(ksec)) | {W.K_WUSES: W.wuses(RIFT, [MD_TRXSD], more=True)})
        self.assertEqual(W.wide_compatible(part, RIFT_DESC, lambda o, m: True)[0], M.TYPES)

    def test_wuses_problems(self):
        good = M.tlv({M.K_LAST: RIFT, W.K_WUSES: W.wuses(RIFT, [MD_TRXSD, OVERTONE_PRISM])})
        self.assertEqual(W.wuses_problems(good), [])
        self.assertTrue(W.wuses_problems(M.tlv({W.K_WUSES: b"\0" * 9})))
        self.assertTrue(W.wuses_problems(M.tlv({W.K_WUSES: W.wuses(RIFT, [])})))
        self.assertEqual(M.section_problems(M.tlv({M.K_LAST: RIFT, M.K_USES: M.uses(),
                                                   W.K_WUSES: b"\0" * 9}), project=False),
                         ["WUSES is 9 B, not 8 + 4n"])


def build_c() -> ctypes.CDLL:
    cc = shutil.which("cc") or shutil.which("gcc") or shutil.which("clang")
    if cc is None:
        raise RuntimeError("test_wide needs a host C compiler (cc) to build kit/csrc/mtdata")
    out = pathlib.Path(tempfile.mkdtemp(prefix="mtwide-")) / "libmtwide.so"
    src = [ROOT / "kit/csrc/mtdata" / f for f in ("record.c", "stamp.c", "wtype.c")]
    subprocess.run([cc, "-std=c99", "-O2", "-shared", "-fPIC", "-o", str(out), *map(str, src)], check=True)
    lib = ctypes.CDLL(str(out))
    shutil.rmtree(out.parent)
    return lib


class C(unittest.TestCase):
    lib: ctypes.CDLL

    @classmethod
    def setUpClass(cls):
        cls.lib = build_c()

    def buf(self, b: bytes, room: int = M.REC_MAX):
        return (ctypes.c_uint8 * room)(*b)

    def read(self, byte: int, rec: bytes, version: int):
        o, m = U32(), U32()
        r = self.lib.mt_wtype_read(U32(byte), self.buf(rec), U32(len(rec)), U32(version), ctypes.byref(o),
                                   ctypes.byref(m))
        return (r, o.value, m.value) if r else (r, 0, 0)

    def write(self, rec: bytes, version: int, owner: int, machine: int):
        b, v, byte = self.buf(rec), U32(version), ctypes.c_uint8()
        n = self.lib.mt_wtype_write(b, U32(len(rec)), ctypes.byref(v), U32(M.REC_MAX), U32(owner), U32(machine),
                                    ctypes.byref(byte))
        return n, (bytes(b[:n]) if n >= 0 else b""), v.value, byte.value

    def test_read_agrees(self):
        cases = [(b, b"", 2) for b in (0, 57, 127, 128, 0xC0, 0xFE, 255)]
        for owner, machine in (OVERTONE_PRISM, MD_TRXSD, (0x3F7F, 0x1FF)):
            byte, rec = W.sound_record(owner, machine, {3: M.tlv({0x10: b"x"})})
            cases.append((byte, rec, 2))
        cases.append((0x80, M.tlv({0x10: b"x"}), 1))
        for byte, rec, version in cases:
            self.assertEqual(self.read(byte, rec, version), W.wtype_read(byte, rec, version), (byte, rec))

    def test_write_onto_wishes_record_then_clear(self):
        wishes = M.tlv({0x0010: b"genie", 0x4011: b"tied"})          # a version 1 record: Wishes' section alone
        n, rec, version, byte = self.write(wishes, 1, *MD_TRXSD)
        want_byte, want = W.sound_record(*MD_TRXSD, {3: wishes})
        self.assertEqual((rec, version, byte), (want, 2, want_byte))
        b, v = self.buf(rec), U32(version)
        n2 = self.lib.mt_wtype_clear(b, U32(n), ctypes.byref(v), U32(M.REC_MAX))
        self.assertEqual((bytes(b[:n2]), v.value), (wishes, 1))     # spelt as before: version 1, the same bytes

    def test_write_refuses_what_does_not_fit(self):
        for owner, machine in ((0x3F80, 1), (0x4000, 1), (5, 0x200)):
            self.assertEqual(self.write(b"", 2, owner, machine)[0], -1, (owner, machine))

    def test_wuses_bytes_agree(self):
        w = (U32 * (W.WUSES_MAX + 2))()
        self.lib.mt_wuses_clear(w)
        for o, m in (MD_TRXSD, OVERTONE_PRISM, MD_TRXSD, (5, 2)):
            self.lib.mt_wuses_add(w, U32(o), U32(m))
        out = (ctypes.c_uint8 * 300)()
        n = self.lib.mt_wuses_bytes(w, self.buf(RIFT, 40), out)
        self.assertEqual(bytes(out[:n]), W.wuses(RIFT, [MD_TRXSD, OVERTONE_PRISM, (5, 2)]))

    def test_wuses_put_writes_once_and_removes_when_empty(self):
        rec = M.tlv({M.SEC_KERNEL: M.kernel_section(RIFT, pid=b"\1" * 8, made=RIFT)})
        w = (U32 * (W.WUSES_MAX + 2))()
        self.lib.mt_wuses_clear(w)
        self.lib.mt_wuses_add(w, U32(MD_TRXSD[0]), U32(MD_TRXSD[1]))
        b, v = self.buf(rec), U32(2)
        n = self.lib.mt_wuses_put(b, U32(len(rec)), ctypes.byref(v), U32(M.REC_MAX), self.buf(RIFT, 40), w)
        k = dict(M.tlv_fields(M.sections(bytes(b[:n]), 2)[M.SEC_KERNEL][1]))
        self.assertEqual(k[W.K_WUSES], W.wuses(RIFT, [MD_TRXSD]))
        again = self.lib.mt_wuses_put(b, U32(n), ctypes.byref(v), U32(M.REC_MAX), self.buf(RIFT, 40), w)
        self.assertEqual(again, n)
        self.lib.mt_wuses_clear(w)
        gone = self.lib.mt_wuses_put(b, U32(n), ctypes.byref(v), U32(M.REC_MAX), self.buf(RIFT, 40), w)
        self.assertEqual(bytes(b[:gone]), rec)                      # no wide type: the bytes of before

    def test_compatible_agrees(self):
        selfbuf = (ctypes.c_uint8 * 64)()                           # struct mt_self (pointers and words)
        d = self.buf(RIFT_DESC, len(RIFT_DESC))
        self.assertEqual(self.lib.mt_desc_self(d, U32(len(RIFT_DESC)), selfbuf), 0)
        base = dict(M.tlv_fields(M.kernel_section(RIFT, types=(0,))))
        stamps = [M.tlv(base | {W.K_WUSES: W.wuses(RIFT, [MD_TRXSD])}),
                  M.tlv(base | {W.K_WUSES: W.wuses(RIFT, [MD_TRXSD]), M.K_LAST: RIFT_OLD}),
                  M.tlv(base | {W.K_WUSES: W.wuses(RIFT, [MD_TRXSD], more=True)}),
                  M.tlv(base | {W.K_WUSES: b"\0" * 9}),
                  M.tlv(base)]
        for yes in (True, False):
            runs = RUNS(lambda o, m, yes=yes: int(yes))
            for st in stamps:
                last = (ctypes.c_uint8 * 40)()
                r = self.lib.mt_wide_compatible(selfbuf, self.buf(st), U32(len(st)), last, runs)
                self.assertEqual(r, W.wide_compatible(st, RIFT_DESC, lambda o, m, yes=yes: yes)[0], (yes, st))


if __name__ == "__main__":
    unittest.main()
