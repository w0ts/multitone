"""ERASE's plan and records (dn2-wishes docs/design/multitone/erase-split2.md 2.6; stage 1's csrc/multitone/s1erase.c,
the web manager's planErase in site/multitone-fw.js): what an erase names on a device, the plan's id both sides must
compute byte for byte, and the request / checkpoint / result records."""
from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass

from .registry import Registry

DRIVE_LO, PART = 0x4D8000, 0x4000
CANCEL, SAMPLES, DATA, SLOT, EVERYTHING = range(5)
CONFIRM = (b"STOP", b"SMPL", b"DATA", b"SLOT", b"EVRY")
SAMPLE_FORMATS = ("DN2L", "DN2X", "DN2F")
KEEP_FORMATS = ("DN2V",)
KERNEL = 1
REQ, CKA, CKB, RES = 0x4D80F0, 0x4D80F1, 0x4D80F2, 0x4D80F3
OUTCOME = {1: "DONE", 2: "CHANGED", 3: "HELD", 4: "UNKNOWN_NUMBER", 5: "FAILED", 6: "GAVE_UP", 7: "REFUSED", 8: "STOPPED"}
REASON = {0: "scheduled", 1: "OP", 2: "TARGET", 3: "OPEN", 4: "PENDING", 5: "IN_USE"}

Spans = list[tuple[int, int]]


def norm(spans: Spans) -> Spans:
    """sorted by first sector, overlapping and touching spans merged (2.6.2)"""
    out: list[list[int]] = []
    for a, b in sorted((a, b) for a, b in spans if a <= b):
        if out and a <= out[-1][1] + 1:
            out[-1][1] = max(out[-1][1], b)
        else:
            out.append([a, b])
    return [(a, b) for a, b in out]


def cut(spans: Spans, cuts: Spans) -> Spans:
    out = norm(spans)
    for ca, cb in norm(cuts):
        nxt: Spans = []
        for a, b in out:
            if cb < a or ca > b:
                nxt.append((a, b))
                continue
            if a < ca:
                nxt.append((a, ca - 1))
            if b > cb:
                nxt.append((cb + 1, b))
        out = nxt
    return out


def plan_id(op: int, target: int, spans: Spans, cells: int) -> int:
    b = struct.pack(">II", op, target) + b"".join(struct.pack(">II", a, z) for a, z in spans) + struct.pack(">I", cells)
    return zlib.crc32(b)


@dataclass(frozen=True)
class Plan:
    op: int
    target: int
    spans: tuple[tuple[int, int], ...]
    cells: int
    held: tuple[int, ...]
    kept: tuple[str, ...]
    id: int | None

    @property
    def total(self) -> int:
        return sum(b - a + 1 for a, b in self.spans)


def plan(reg: Registry, op: int, target: int, sectors: int, slots: dict[int, int | None] | None = None) -> Plan:
    """the plan of OP TARGET on a device of SECTORS sectors; SLOTS: slot -> its registry number (None: not
    identified). Raises ValueError for a number the registry does not know (stage 1: UNKNOWN_NUMBER)."""
    slots = slots or {}
    end = sectors - 1

    def fmt_spans(ids) -> Spans:
        return [r.at(sectors) for i in ids if reg.format(i) for r in reg.format(i).drive]

    kernel = [r.at(sectors) for r in reg.firmware(KERNEL).drive]
    samples, keep = fmt_spans(SAMPLE_FORMATS), fmt_spans(KEEP_FORMATS)
    cells, held, kept = 0, (), []
    if op == SAMPLES:
        spans = samples
    elif op == SLOT:
        spans = [(DRIVE_LO + target * PART, DRIVE_LO + target * PART + PART - 1)]
    elif op == EVERYTHING:
        spans = cut([(DRIVE_LO, end)], keep)
    elif op == DATA:
        me = reg.firmware(target)
        if me is None:
            raise ValueError(f"DATA {target}: a number the registry does not know")
        held = tuple(s for s, n in sorted(slots.items()) if n == target)
        if held:
            return Plan(op, target, (), 0, held, (), None)
        others = [n for n in slots.values() if n is not None and n != target]
        mine = [f for f in reg.formats if (f.owner == target or f.id in me.formats) and f.owner != KERNEL
                and f.id not in SAMPLE_FORMATS + KEEP_FORMATS]
        gone = []
        for f in mine:
            if any(n == f.owner or (reg.firmware(n) and f.id in reg.firmware(n).formats) for n in others):
                kept.append(f.id)
            elif f.owner != target:
                gone.append(f.id)
        spans = cut([r.at(sectors) for r in me.drive] + fmt_spans(gone), fmt_spans(kept) + kernel + samples)
        cells = 1
    else:
        raise ValueError(f"op {op}: no plan")
    spans = cut(spans, keep + [(0, DRIVE_LO - 1)])
    return Plan(op, target, tuple(spans), cells, held, tuple(kept), plan_id(op, target, spans, cells))


def record(magic: bytes, body: bytes) -> bytes:
    """a record at its sector's byte 0 (2.6.3): magic, layout 1, size, BODY, its CRC-32; the sector's rest zero"""
    head = magic + struct.pack(">HH", 1, 12 + len(body)) + body
    return (head + struct.pack(">I", zlib.crc32(head))).ljust(512, b"\0")


def request(op: int, target: int, pid: int, serial: int) -> bytes:
    return record(b"MTER", struct.pack(">III", op, target, pid) + CONFIRM[op] + struct.pack(">I", serial))


def parse(sector: bytes, magic: bytes, size: int) -> bytes | None:
    """the record's bytes when it is valid, else None"""
    if sector[:4] != magic or sector[4:8] != struct.pack(">HH", 1, size):
        return None
    return sector[:size] if struct.unpack(">I", sector[size - 4:size])[0] == zlib.crc32(sector[:size - 4]) else None


def check_args(op: int, target: int, pid: int, word: bytes) -> int:
    """2.6.1's rules -> the receiver's reason (0 taken; OPEN, PENDING and IN_USE are the receiver's state's)"""
    if op > 4 or word != CONFIRM[op]:
        return 1
    if op == CANCEL:
        return 0 if target == 0 and pid == 0 else 1
    if op == DATA:
        return 2 if target <= 1 else 1 if target > 0x3FFF else 0
    if op == SLOT:
        return 0 if 1 <= target <= 62 else 1
    return 0 if target == 0 else 1
