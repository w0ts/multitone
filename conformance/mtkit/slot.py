"""Multitone's slot formats v1 and v2 (docs/protocol-7d03.md section 5; Wishes' csrc/multitone/s1.h, scripts/mt_slot.py).

v1: the payload is the OS container as it is; stage 1 unpacks MAIN OS at every chained boot.
v2: the payload is MAIN OS unpacked (padded to 512), then every byte of the container but section 3's stored bytes,
    in up to 4 ranges, each padded to 4; stage 1 checks CRCs and unpacks nothing.
"""
from __future__ import annotations

import struct
from dataclasses import dataclass

from . import bases as BS
from .depack import IMG_MAX, IMG_MIN, depack, main_os
from .syx import be32, crc32

MAGIC_SLOT = 0x4D54534C         # 'MTSL'
BASE = 0x0112                   # a v1 slot's (stage 1 takes v1 of 1.12 only)
BASES = tuple(b.version for b in BS.BASES)   # a v2 slot's: 0x0112 or 0x0111 (MT111, 2026-12-28; bases.py)
CONT_MAX = 0x001F0000           # s1.h MT1_CONT_MAX: MT_WIN_END - MT1_CONT_AT (2 MiB - 64 KiB since stage 1 1.3.0;
                                # 3 MiB - 64 KiB in 1.1..1.2.x)
ROOM = CONT_MAX - 512           # the largest v1 container stage 1 stages whole (BEGIN's limit, slot_check's)
CONT_TABLE = 0x20               # stage1.c CONT_TABLE: a v1 container's header and table at least
V2_ROOM = CONT_MAX - 512        # s1.h MT1_V2_ROOM: the v2 ranges, each padded to 4
NOR_SPAN = 0x00400000 - 0x00080000
RANGES = 4
MIN_LEN = 0x20


def name_bytes(name: str) -> bytes:
    """printable ASCII, at most 31 characters, NUL-padded to 32 (anything else: '_')"""
    s = bytes(c if 0x20 <= c <= 0x7E else 0x5F for c in name.encode("latin-1", "replace")[:31])
    return s.ljust(32, b"\0")


def header_v1(cont: bytes, name: str = "", flags: int = 0) -> bytes:
    body = struct.pack(">6I", MAGIC_SLOT, 1, BASE, len(cont), crc32(cont), flags) + name_bytes(name) + bytes(4)
    return body + struct.pack(">I", crc32(body))


def room(img_len: int, ranges: list[tuple[int, int, int]], length: int) -> int:
    """s1.h mt1_slot2_room: the ranges' staged bytes, or 0 when stage 1 refuses the fields"""
    if not IMG_MIN <= img_len <= IMG_MAX or not 1 <= len(ranges) <= RANGES or ranges[0][0] != 0:
        return 0
    total = nxt = 0
    for off, ln, _ in ranges:
        if ln == 0 or off < nxt or ln > NOR_SPAN or off > NOR_SPAN - ln:
            return 0
        nxt = off + ln
        padded = (ln + 3) & ~3
        if padded > V2_ROOM - total:
            return 0
        total += padded
    return total if length == ((img_len + 511) & ~511) + total else 0


@dataclass(frozen=True)
class Slot2:
    img_len: int
    img_crc: int
    ranges: tuple[tuple[int, int, int], ...]        # (offset in the container, length, CRC-32)
    payload: bytes
    base: int = BASE                                # the stock OS the image is built on (base_of)

    def header(self, name: str = "", flags: int = 0) -> bytes:
        rr = list(self.ranges) + [(0, 0, 0)] * (RANGES - len(self.ranges))
        body = struct.pack(">6I", MAGIC_SLOT, 2, self.base, len(self.payload), crc32(self.payload), flags)
        body += name_bytes(name) + struct.pack(">3I", self.img_len, self.img_crc, len(self.ranges))
        body += b"".join(struct.pack(">3I", *r) for r in rr) + bytes(8)
        return body + struct.pack(">I", crc32(body))


def base_of(img: bytes) -> int:
    """the base word BEGIN2 sends for IMG: the stock OS whose every site and anchor it holds (what the receiver and
    the kernel check), else the one whose sectors it keeps (bases.of_image), else 1.12 (the receiver then names the
    site that differs)"""
    b = BS.by_sites(img) or BS.of_image(img)[0] or BS.B112
    return b.version


def slot_v2(cont: bytes) -> Slot2:
    """the container -> its v2 slot; ValueError when stage 1 would refuse it"""
    found = main_os(cont)
    if found is None:
        raise ValueError("no MAIN OS stage 1 takes (section 3: its table entry, stream length or byte sum)")
    stream, off, stored = found
    img = depack(stream, IMG_MAX)
    if img is None or len(img) < IMG_MIN:
        raise ValueError("section 3 does not unpack inside stage 1's bounds")
    parts = [(0, cont[:off])]
    if off + stored < len(cont):
        parts.append((off + stored, cont[off + stored:]))
    payload = bytearray(img) + bytes(-len(img) % 512)
    ranges = []
    for o, data in parts:
        ranges.append((o, len(data), crc32(data)))
        payload += data + bytes(-len(data) % 4)
    s = Slot2(len(img), crc32(img), tuple(ranges), bytes(payload), base_of(img))
    if not room(s.img_len, list(s.ranges), len(s.payload)):
        raise ValueError(f"out of stage 1's v2 bounds (image {s.img_len:,} B, ranges "
                         f"{sum(r[1] for r in s.ranges):,} B)")
    return s


@dataclass(frozen=True)
class Header:
    version: int                # 1 or 2; 0: not a valid header
    why: str                    # why not valid ("" when valid)
    length: int = 0
    crc: int = 0
    name: str = ""
    img_len: int = 0
    img_crc: int = 0
    ranges: tuple[tuple[int, int, int], ...] = ()
    base: int = BASE


def parse_header(h: bytes) -> Header:
    """a slot's header sector (at least 128 B for v2) -> what stage 1 makes of it"""
    if len(h) < 64 or be32(h, 0) != MAGIC_SLOT:
        return Header(0, "no 'MTSL' magic")
    ver, base, length, crc = be32(h, 4), be32(h, 8), be32(h, 12), be32(h, 16)
    name = h[24:56].split(b"\0")[0].decode("ascii", "replace")
    if ver == 1:
        if be32(h, 60) != crc32(h[:60]):
            return Header(0, "v1 header CRC differs")
        if base != BASE:
            return Header(0, f"base {base:#06x}, not 0x0112")
        if not CONT_TABLE <= length <= ROOM:          # stage1.c slot_check (1.3.0: the container part is smaller)
            return Header(0, f"v1 container {length:,} B outside stage 1's v1 room ({CONT_TABLE}..{ROOM:,} B): "
                             "stage 1 boots stock instead; reinstall it as v2")
        return Header(1, "", length, crc, name)
    if ver == 2:
        if len(h) < 128 or be32(h, 124) != crc32(h[:124]):
            return Header(0, "v2 header CRC differs")
        n = be32(h, 64)
        rr = tuple(tuple(be32(h, 68 + 12 * k + 4 * i) for i in range(3)) for k in range(min(n, RANGES)))
        if base not in BASES or n > RANGES or not room(be32(h, 56), list(rr), length):
            return Header(0, "v2 fields out of stage 1's bounds (mt1_slot2_room)")
        return Header(2, "", length, crc, name, be32(h, 56), be32(h, 60), rr, base)
    return Header(0, f"version {ver}")


def unpack_v2(h: Header, payload: bytes) -> tuple[bytes, list[tuple[int, bytes]]] | None:
    """a v2 slot's payload -> (the image, [(container offset, bytes)]), or None when a CRC differs, as stage 1 checks"""
    img = payload[:h.img_len]
    if len(img) != h.img_len or crc32(img) != h.img_crc:
        return None
    at, out = (h.img_len + 511) & ~511, []
    for off, ln, crc in h.ranges:
        data = payload[at:at + ln]
        if len(data) != ln or crc32(data) != crc:
            return None
        out.append((off, data))
        at += (ln + 3) & ~3
    return img, out
