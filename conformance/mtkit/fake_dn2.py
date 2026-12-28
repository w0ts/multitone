"""A fake DN2: the 7D 03 receiver as docs/protocol-7d03.md describes it, over a +Drive kept in memory.

It is the document turned into code, for testing a HOST (a page or a tool) without a DN2. It is not Wishes'
receiver (csrc/multitone/guestrx.c); where the two differ, the document is the reference and both are fixed.
"""
from __future__ import annotations

import struct
from dataclasses import dataclass, field

from . import erase as E
from . import guest as G
from . import proto as P
from . import slot as sl
from .bootcheck import decide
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


@dataclass(frozen=True)
class Root:
    """s1.h struct mt1_root's fields (a root that does not read valid: a fresh one, every field 0)"""
    pick: int = 0
    pending: int = 0
    tries: int = 0
    last_why: int = 0
    flags: int = 0                          # bit 0 MT1_ROOT_NOBS, withdrawn: only an older build wrote it; ROUTE 0 clears it


@dataclass
class FakeDN2:
    ready: bool = True                      # False: no +Drive, ERASE MOD DATA running, or stage 1 held: status 4
    booted_as_guest: bool = True            # (stage 1 answering itself: False; its healthy words are 0 too)
    proto: int = P.PROTO                    # an older receiver: 2 (no ROUTE, INFO 11 words), 1 (no BEGIN2, 9 words)
    fail_sectors: set[int] = field(default_factory=set)     # writes to these sectors fail (status 3)
    sectors: dict[int, bytes] = field(default_factory=dict)
    rx: Install | None = None
    remote_control: bool = False            # Wishes' REMOTE CONTROL setting (RESTART is refused while it is off or unset)
    restarts: int = 0                       # RESTARTs accepted (the DN2 would restart 200 ms later)
    device: int = 48_340_992                # the +Drive's sectors (INFO word 14, protocol 6)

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

    def root(self) -> Root:
        """the root; a root that does not read valid is a fresh one"""
        r = self.read(DRV_BASE)
        if be32(r, 0) != ROOT_MAGIC or be32(r, 4) != 1 or be32(r, 28) != crc32(r[:28]):
            return Root()
        return Root(*struct.unpack_from(">5I", r, 8))

    def put_root(self, root: Root) -> bool:
        body = struct.pack(">7I", ROOT_MAGIC, 1, root.pick, root.pending, root.tries, root.last_why, root.flags)
        return self.write(DRV_BASE, body + P.u32(crc32(body)))

    def put_pick(self, pick: int) -> bool:
        """PICK's and FORGET's write: that pick, pending 0, tries 0, last_why 0; the flags kept as read"""
        return self.put_root(Root(pick=pick, flags=self.root().flags))

    def header(self, n: int) -> sl.Header:
        return sl.parse_header(self.read(slot_sector(n)))

    def payload(self, n: int, length: int) -> bytes:
        first = slot_sector(n) + 1
        return b"".join(self.read(first + k) for k in range((length + 511) // 512))[:length]

    def boot(self) -> int:
        """stage 1's power-on, as the kit models it (bootcheck.decide): the slot it boots; 0 is stock 1.12 +
        Multitone. A pick with its tries used up falls back and writes nothing. A pick still allowed is booted, and
        the root counts the boot (pending 1, tries + 1), inside Multitone's range like every write of the fake."""
        rt = self.root()
        d = decide(rt.pick, rt.tries)
        if rt.pick and not d.falls_back:
            self.put_root(Root(rt.pick, 1, rt.tries + 1, rt.last_why, rt.flags))
        return d.slot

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
        if (cmd == P.BEGIN2 and self.proto < 2) or (cmd in (P.ROUTE, P.RESTART) and self.proto < P.ROUTE_MIN):
            return P.UNKNOWN, b""
        if cmd == P.ROUTE:
            return self._route(a), b""
        if cmd == P.RESTART:
            return self._restart(), b""
        if cmd in (P.BEGIN, P.BEGIN2):
            st, why = self._begin(a, cmd == P.BEGIN2)
            return st, (P.u32(why) if self.proto >= P.CHECKS_MIN else b"")
        if cmd == P.WRITE:
            return self._write(a)
        if cmd == P.END:
            return self._end()
        if cmd in (P.PICK, P.FORGET):
            return (self._forget(a) if cmd == P.FORGET else self._pick(a)), b""
        if cmd in (P.ERASE, P.ERASE_STATUS) and self.proto >= P.ERASE_MIN:
            return self._erase(a) if cmd == P.ERASE else (P.OK, self._erase_status())
        if cmd == P.SLOT:
            n = be32(a, 0) if len(a) >= 4 else 0
            if not P.FIRST <= n <= P.LAST:
                return P.REFUSED, b""
            return P.OK, self.read(slot_sector(n))[:128]
        return P.UNKNOWN, b""

    def _info(self) -> bytes:
        rx, rt = self.rx, self.root()
        words = (self.proto, 1 if rx else 0, rx.slot if rx else 0, rx.next if rx else 0, rt.pick, rt.pending,
                 rt.tries, 1 if self.booted_as_guest else 0, SLOTS, 0, 0, rt.flags,
                 3, 3, self.device, self._pending_op())     # (protocol 6: capabilities LOCK + ERASE, Wishes, sectors)
        count = 16 if self.proto >= P.ERASE_MIN else 12 if self.proto >= 3 else 11 if self.proto == 2 else 9
        return b"".join(P.u32(w) for w in words[:count])

    def _route(self, a: bytes) -> int:
        """ROUTE (docs/protocol-7d03.md 2.6): refused (1) with bit 0 set, the route without the reset being
        withdrawn (2026-11-27), nothing written; ROUTE 0 clears the bit on a root an older build wrote, every other
        field kept (a root that does not read valid is written as a fresh one, nothing picked)"""
        if len(a) < 4 or be32(a, 0) & P.ROOT_NOBS:
            return P.REFUSED
        rt = self.root()
        return P.OK if self.put_root(Root(rt.pick, rt.pending, rt.tries, rt.last_why, rt.flags & ~P.ROOT_NOBS)) \
            else P.DRIVE_ERROR

    def _restart(self) -> int:
        """RESTART (2.7): refused (1) while REMOTE CONTROL is off or unset, or while an install is open; else status
        0 and the DN2 restarts 200 ms later (here: counted)"""
        if not self.remote_control or self.rx is not None:
            return P.REFUSED
        self.restarts += 1
        return P.OK

    def _begin(self, a: bytes, v2: bool) -> tuple[int, int]:
        """-> (status, the reason word: protocol 4, docs/protocol-7d03.md 2.8)"""
        self.rx = None
        if not v2 and self.proto >= P.CHECKS_MIN:
            return P.REFUSED, G.R_V1 << 8 | 1
        if len(a) < (108 if v2 else 48):
            return P.REFUSED, G.R_ROOM << 8 | 1
        n, length, crc, base = struct.unpack_from(">4I", a, 0)
        if not P.FIRST <= n <= P.LAST:
            return P.REFUSED, G.R_SLOT << 8 | 1
        if base not in (sl.BASES if v2 else (sl.BASE,)):
            return P.REFUSED, G.R_BASE << 8 | 1
        fields = None
        if v2:
            img_len, img_crc, count = struct.unpack_from(">3I", a, 48)
            rr = tuple(struct.unpack_from(">3I", a, 60 + 12 * k) for k in range(min(count, sl.RANGES)))
            if count > sl.RANGES or not sl.room(img_len, list(rr), length):
                return P.REFUSED, G.R_ROOM << 8 | 2
            fields = (img_len, img_crc, rr, base)
        elif not sl.MIN_LEN <= length <= sl.ROOM:
            return P.REFUSED, G.R_ROOM << 8 | 3
        if not self.write(slot_sector(n), ZERO):
            return P.DRIVE_ERROR, 0
        self.rx = Install(n, length, crc, a[16:48], fields)
        return P.OK, 0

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
        why = P.u32(0) if self.proto >= P.CHECKS_MIN else b""      # (protocol 4: the reason word after the CRC)
        if rx is None or rx.next != rx.length:
            return P.REFUSED, P.u32(0) + why
        stored = self.payload(rx.slot, rx.length)
        got = crc32(stored)
        if got != rx.crc:
            return P.DRIVE_ERROR, P.u32(got) + why
        if self.proto >= P.CHECKS_MIN and rx.v2 is not None:
            r = G.receiver_reason(stored, rx.v2[0], rx.v2[2][0][1], rx.v2[3])
            if r:
                return P.REFUSED, P.u32(got) + P.u32(r)
        if rx.v2 is None:
            body = struct.pack(">6I", sl.MAGIC_SLOT, 1, sl.BASE, rx.length, rx.crc, 0) + rx.name + bytes(4)
        else:
            img_len, img_crc, rr, base = rx.v2
            full = list(rr) + [(0, 0, 0)] * (sl.RANGES - len(rr))
            body = struct.pack(">6I", sl.MAGIC_SLOT, 2, base, rx.length, rx.crc, 0) + rx.name
            body += struct.pack(">3I", img_len, img_crc, len(rr)) + b"".join(struct.pack(">3I", *r) for r in full)
            body += bytes(8)
        if not self.write(slot_sector(rx.slot), body + P.u32(crc32(body))):
            return P.DRIVE_ERROR, P.u32(got) + why
        return P.OK, P.u32(got) + why

    def _pick(self, a: bytes) -> int:
        n = be32(a, 0) if len(a) >= 4 else -1
        if not 0 <= n <= P.LAST or (n and not self.header(n).version):
            return P.REFUSED
        return P.OK if self.put_pick(n) else P.DRIVE_ERROR

    def _forget(self, a: bytes) -> int:
        n = be32(a, 0) if len(a) >= 4 else 0
        if not P.FIRST <= n <= P.LAST:
            return P.REFUSED
        if not self.write(slot_sector(n), ZERO):
            return P.DRIVE_ERROR
        if self.root().pick == n and not self.put_pick(0):
            return P.DRIVE_ERROR
        return P.OK

    # -- ERASE (protocol 6, dn2-wishes docs/design/multitone/erase-split2.md 2.1, 2.6): a receiver only schedules --
    def _pending_op(self) -> int:
        r = E.parse(self.read(E.REQ), b"MTER", 32)
        return be32(r, 8) if r else 0

    def _erase(self, a: bytes) -> tuple[int, bytes]:
        """ERASE: 2.6.1's rules, then OPEN, PENDING, IN_USE; the request written (one sector); CANCEL zeroes it"""
        if len(a) < 16:
            return P.REFUSED, P.u32(1)
        op, target, pid = struct.unpack_from(">3I", a, 0)
        why = E.check_args(op, target, pid, a[12:16])
        if why:
            return P.REFUSED, P.u32(why)
        if op == E.CANCEL:
            if self._pending_op() and not self.write(E.REQ, ZERO):
                return P.DRIVE_ERROR, P.u32(0)
            return P.OK, P.u32(0)
        if self.rx is not None:
            return P.REFUSED, P.u32(3)
        if self._pending_op():
            return P.REFUSED, P.u32(4)
        if op == E.SLOT and self.header(target).version:
            return P.REFUSED, P.u32(5)
        res = E.parse(self.read(E.RES), b"MTEZ", 68)
        serial = be32(res, 20) + 1 if res else 1
        return (P.OK if self.write(E.REQ, E.request(op, target, pid, serial)) else P.DRIVE_ERROR), P.u32(0)

    def _erase_status(self) -> bytes:
        """ERASE STATUS's 96 bytes (2.6.4)"""
        d = bytearray(96)
        q = E.parse(self.read(E.REQ), b"MTER", 32)
        if q:
            d[0], d[1] = 1, q[11]
            d[4:20] = q[12:16] + q[16:20] + q[24:28] + q[20:24]
            best = 0
            for s in (E.CKA, E.CKB):
                c = E.parse(self.read(s), b"MTEC", 40)
                if c and c[8:12] == q[24:28] and c[12:16] == q[16:20] and be32(c, 16) > best:
                    best = be32(c, 16)
                    d[20], d[21], d[22] = 1, c[20], c[21]
                    d[24:40] = c[8:12] + c[28:32] + c[32:36] + c[16:20]
        r = E.parse(self.read(E.RES), b"MTEZ", 68)
        if r:
            d[40], d[41], d[42], d[43] = 1, r[8], r[9], r[10]
            d[44:96] = r[12:64]
        return bytes(d)
