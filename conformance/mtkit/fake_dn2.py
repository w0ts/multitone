"""A fake DN2: the 7D 03 receiver as docs/protocol-7d03.md describes it, over a +Drive kept in memory.

It is the document turned into code, for testing a HOST (a page or a tool) without a DN2. It is not Wishes'
receiver (csrc/multitone/guestrx.c); where the two differ, the document is the reference and both are fixed.
"""
from __future__ import annotations

import struct
from dataclasses import dataclass, field

from . import proto as P
from . import slot as sl
from .syx import be32, crc32

DRV_BASE, DRV_PART, DRV_END = 0x4D8000, 0x4000, 0x5D8000
SLOTS = 63
ROOT_MAGIC = 0x4D54524F         # 'MTRO'
ZERO = bytes(512)


def slot_sector(n: int) -> int:
    return DRV_BASE + n * DRV_PART


@dataclass
class Install:
    slot: int
    length: int
    crc: int
    name: bytes
    v2: tuple[int, int, tuple[tuple[int, int, int], ...]] | None    # (img_len, img_crc, ranges) for BEGIN2
    next: int = 0


@dataclass
class FakeDN2:
    ready: bool = True                      # False: no +Drive (or ERASE MOD DATA running): status 4
    booted_as_guest: bool = True
    fail_sectors: set[int] = field(default_factory=set)     # writes to these sectors fail (status 3)
    sectors: dict[int, bytes] = field(default_factory=dict)
    rx: Install | None = None

    # -- the +Drive --
    def read(self, sector: int) -> bytes:
        return self.sectors.get(sector, ZERO)

    def write(self, sector: int, data: bytes) -> bool:
        if not DRV_BASE <= sector < DRV_END:
            raise AssertionError(f"the receiver wrote sector {sector:#x}, outside Multitone's range")
        if sector in self.fail_sectors:
            return False
        self.sectors[sector] = data.ljust(512, b"\0")
        return True

    def root(self) -> tuple[int, int, int, int]:
        """(pick, pending, tries, last_why); a root that does not read valid is a fresh one"""
        r = self.read(DRV_BASE)
        if be32(r, 0) != ROOT_MAGIC or be32(r, 4) != 1 or be32(r, 28) != crc32(r[:28]):
            return 0, 0, 0, 0
        return be32(r, 8), be32(r, 12), be32(r, 16), be32(r, 20)

    def put_root(self, pick: int, pending: int = 0, tries: int = 0, why: int = 0) -> bool:
        body = struct.pack(">7I", ROOT_MAGIC, 1, pick, pending, tries, why, 0)
        return self.write(DRV_BASE, body + P.u32(crc32(body)))

    def header(self, n: int) -> sl.Header:
        return sl.parse_header(self.read(slot_sector(n)))

    def payload(self, n: int, length: int) -> bytes:
        first = slot_sector(n) + 1
        return b"".join(self.read(first + k) for k in range((length + 511) // 512))[:length]

    # -- the messages --
    def handle(self, msg: bytes) -> bytes | None:
        b = P.parse_request(msg)
        if b is None:
            return None
        if not self.ready:
            self.rx = None
            return P.reply(b.seq, b.cmd, P.NO_DRIVE)
        status, data = self._dispatch(b.cmd, b.args)
        return P.reply(b.seq, b.cmd, status, data)

    def _dispatch(self, cmd: int, a: bytes) -> tuple[int, bytes]:
        if cmd == P.INFO:
            return P.OK, self._info()
        if cmd in (P.BEGIN, P.BEGIN2):
            return self._begin(a, cmd == P.BEGIN2), b""
        if cmd == P.WRITE:
            return self._write(a)
        if cmd == P.END:
            return self._end()
        if cmd in (P.PICK, P.FORGET):
            return (self._forget(a) if cmd == P.FORGET else self._pick(a)), b""
        if cmd == P.SLOT:
            n = be32(a, 0) if len(a) >= 4 else 0
            if not P.FIRST <= n <= P.LAST:
                return P.REFUSED, b""
            return P.OK, self.read(slot_sector(n))[:128]
        return P.UNKNOWN, b""

    def _info(self) -> bytes:
        rx = self.rx
        pick, pending, tries, _ = self.root()
        words = (P.PROTO, 1 if rx else 0, rx.slot if rx else 0, rx.next if rx else 0, pick, pending, tries,
                 1 if self.booted_as_guest else 0, SLOTS, 0, 0)
        return b"".join(P.u32(w) for w in words)

    def _begin(self, a: bytes, v2: bool) -> int:
        self.rx = None
        if len(a) < (108 if v2 else 48):
            return P.REFUSED
        n, length, crc, base = struct.unpack_from(">4I", a, 0)
        if not P.FIRST <= n <= P.LAST or base != sl.BASE:
            return P.REFUSED
        fields = None
        if v2:
            img_len, img_crc, count = struct.unpack_from(">3I", a, 48)
            rr = tuple(struct.unpack_from(">3I", a, 60 + 12 * k) for k in range(min(count, sl.RANGES)))
            if count > sl.RANGES or not sl.room(img_len, list(rr), length):
                return P.REFUSED
            fields = (img_len, img_crc, rr)
        elif not sl.MIN_LEN <= length <= sl.ROOM:
            return P.REFUSED
        if not self.write(slot_sector(n), ZERO):
            return P.DRIVE_ERROR
        self.rx = Install(n, length, crc, a[16:48], fields)
        return P.OK

    def _write(self, a: bytes) -> tuple[int, bytes]:
        rx = self.rx
        if rx is None or len(a) < 4:
            return P.REFUSED, P.u32(rx.next if rx else 0)
        off, data = be32(a, 0), a[4:]
        repeat = rx.next > 0 and off == ((rx.next - 1) // 512) * 512
        ok = (off == rx.next or repeat) and off < rx.length and off % 512 == 0
        if not ok or len(data) != min(512, rx.length - off):
            return P.REFUSED, P.u32(rx.next)
        if not self.write(slot_sector(rx.slot) + 1 + off // 512, data):
            self.rx = None
            return P.DRIVE_ERROR, P.u32(rx.next)
        if off == rx.next:
            rx.next = off + len(data)
        return P.OK, P.u32(rx.next)

    def _end(self) -> tuple[int, bytes]:
        rx, self.rx = self.rx, None
        if rx is None or rx.next != rx.length:
            return P.REFUSED, P.u32(0)
        got = crc32(self.payload(rx.slot, rx.length))
        if got != rx.crc:
            return P.DRIVE_ERROR, P.u32(got)
        if rx.v2 is None:
            body = struct.pack(">6I", sl.MAGIC_SLOT, 1, sl.BASE, rx.length, rx.crc, 0) + rx.name + bytes(4)
        else:
            img_len, img_crc, rr = rx.v2
            full = list(rr) + [(0, 0, 0)] * (sl.RANGES - len(rr))
            body = struct.pack(">6I", sl.MAGIC_SLOT, 2, sl.BASE, rx.length, rx.crc, 0) + rx.name
            body += struct.pack(">3I", img_len, img_crc, len(rr)) + b"".join(struct.pack(">3I", *r) for r in full)
            body += bytes(8)
        if not self.write(slot_sector(rx.slot), body + P.u32(crc32(body))):
            return P.DRIVE_ERROR, P.u32(got)
        return P.OK, P.u32(got)

    def _pick(self, a: bytes) -> int:
        n = be32(a, 0) if len(a) >= 4 else -1
        if not 0 <= n <= P.LAST or (n and not self.header(n).version):
            return P.REFUSED
        return P.OK if self.put_root(n) else P.DRIVE_ERROR

    def _forget(self, a: bytes) -> int:
        n = be32(a, 0) if len(a) >= 4 else 0
        if not P.FIRST <= n <= P.LAST:
            return P.REFUSED
        if not self.write(slot_sector(n), ZERO):
            return P.DRIVE_ERROR
        if self.root()[0] == n and not self.put_root(0):
            return P.DRIVE_ERROR
        return P.OK
