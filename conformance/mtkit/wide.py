"""Wide machine types in Python: the same answers as kit/csrc/mtdata/wtype.c (spec/envelope.md 3.1 and 5,
docs/wide-machine-types.md). Each function names the C function it matches. Standard library only."""
from __future__ import annotations

import struct

from . import mtdata as M

WIDE_FLAG = 0x80                    # the stored machine byte's top bit (0x80..0xFE; 0xFF is stock's own value)
OWNER_LAMP, OWNER_MAX = 0x2000, 0x3FFF
K_WTYPE, K_WUSES = 0x4006, 0x0005   # a sound's kernel field (tied to the stock part); the stamp's field
WUSES_MAX = 32
NARROW, WIDE, WIDE_LOST = 0, 1, 2


def is_wide(byte: int) -> bool:
    return WIDE_FLAG <= (byte & 0xFF) < 0xFF


def wtype_value(owner: int, machine: int) -> tuple[int, bytes]:
    """(the stored byte, WTYPE's value) for OWNER : MACHINE"""
    if not 0 <= owner <= OWNER_MAX or not 0 <= machine <= 0xFFFF:
        raise ValueError(f"owner {owner:#x} : machine {machine:#x} is not a wide type")
    return WIDE_FLAG | owner >> 8, struct.pack(">BH", owner & 0xFF, machine)


def wtype_read(byte: int, rec: bytes, version: int) -> tuple[int, int, int]:
    """mt_wtype_read -> (NARROW / WIDE / WIDE_LOST, owner, machine); for WIDE_LOST the owner's bits 14..8 only"""
    byte &= 0xFF
    if not is_wide(byte):
        return NARROW, 0, 0
    hi = (byte & 0x7F) << 8
    if not rec or not M.rec_valid(rec, version):
        return WIDE_LOST, hi, 0
    sec = M.sections(rec, version).get(M.SEC_KERNEL)
    found, at, n = M.tlv_find(sec[1], K_WTYPE) if sec else (False, 0, 0)
    if not found or n != 3:
        return WIDE_LOST, hi, 0
    return WIDE, hi | sec[1][at], M.be16(sec[1], at + 1)


def sound_record(owner: int, machine: int, others: dict[int, bytes] | None = None) -> tuple[int, bytes]:
    """a version 2 sound record whose kernel section holds only WTYPE, with OTHERS' sections (number -> fields)
    beside it -> (the stored byte, the record)"""
    byte, v = wtype_value(owner, machine)
    secs = {M.SEC_KERNEL: M.tlv({K_WTYPE: v})} | dict(others or {})
    return byte, M.tlv(secs)


def wuses(writer: bytes, types, more: bool = False) -> bytes:
    """mt_wuses_bytes: WRITER (an identity body: its number and version are kept), then TYPES ((owner, machine)
    pairs; ascending, each once), MORE: listed in part"""
    t = sorted({(o & 0xFFFF, m & 0xFFFF) for o, m in types})
    if len(t) > WUSES_MAX:
        t, more = t[:WUSES_MAX], True
    head = writer[0:2] + writer[4:8] + struct.pack(">H", len(t) | (0x8000 if more else 0))
    return head + b"".join(struct.pack(">HH", o, m) for o, m in t)


def wuses_parse(v: bytes) -> tuple[int, int, bool, list[tuple[int, int]]] | None:
    """WUSES' value -> (writer number, writer version, listed in part, the wide types), or None when it is not one"""
    if len(v) < 8:
        return None
    number, version, count = struct.unpack_from(">HIH", v, 0)
    if 8 + 4 * (count & 0x7FFF) != len(v):
        return None
    return number, version, bool(count & 0x8000), [struct.unpack_from(">HH", v, 8 + 4 * k)
                                                     for k in range(count & 0x7FFF)]


def wide_compatible(stamp: bytes, me, runs) -> tuple[int, bytes]:
    """mt_wide_compatible: mt_compatible, then WUSES when the stamp's LAST is its writer; RUNS(owner, machine) says
    whether this firmware plays that wide type (its own and its installed lamps')"""
    r, last = M.compatible(stamp, me)
    if r != M.OK or not stamp or not M.tlv_valid(stamp):
        return r, last
    found, at, n = M.tlv_find(stamp, K_WUSES)
    p = wuses_parse(stamp[at:at + n]) if found and at + n <= len(stamp) else None
    if p is None or (p[0], p[1]) != (M.be16(last), M.be32(last, 4)):
        return r, last
    if p[2] or any(not runs(o, m) for o, m in p[3]):
        return M.TYPES, last
    return M.OK, last


def wuses_problems(ksec: bytes) -> list[str]:
    """what is wrong with a kernel section's WUSES ([] when it has none, or a right one)"""
    if not M.tlv_valid(ksec):
        return []
    found, at, n = M.tlv_find(ksec, K_WUSES)
    if not found:
        return []
    p = wuses_parse(ksec[at:at + n])
    if p is None:
        return [f"WUSES is {n} B, not 8 + 4n"]
    out = []
    if len(p[3]) > WUSES_MAX:
        out.append(f"WUSES lists {len(p[3])} wide types (at most {WUSES_MAX})")
    if any(a >= b for a, b in zip(p[3], p[3][1:])):
        out.append("WUSES' wide types are not strictly ascending")
    if any(o > OWNER_MAX for o, _ in p[3]):
        out.append("WUSES names an owner above 0x3FFF")
    if not p[3] and not p[2]:
        out.append("WUSES is empty (a project with no wide type carries none)")
    return out
