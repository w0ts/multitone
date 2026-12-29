"""A +Drive image or dump, read for Multitone's records (conformance/check.py --drive). Reads, never writes.

What it reads and checks, each against its spec:
  root          sector 0x4D8000, 'MTRO' (docs/protocol-7d03.md 4)
  fw-slot N     firmware slot N's header at 0x4D8000 + N x 0x4000, and its payload's CRC (docs/protocol-7d03.md 5)
  ws-stamp      the working project's stamp at 0x4D8001, tied to the bank stock reads at power-on (spec/envelope.md 6)
  stamp-sN      project slot N's stamp at 0x4D8002 + N, tied to that slot's header sector (spec/envelope.md 6)
  cells         every DN2W cell in 0x5D8000..0x5EE7FF (spec/envelope.md 4), the record it holds (3), and the project
                stamp a project settings' record carries (5)
  library       the shared sample library at 0x700000 (spec/sample-library.md), and a Digiwerk library inside its range
  sidecar-pN    place N's sample sidecar at 0x4D8100 + 64 N (spec/sample-sidecar.md 7), tied to slot N's header sector

A full image has sector n at byte n x 512; a dump starts at sector BASE. A sector outside it is "not in the image".
"""
from __future__ import annotations

import pathlib
from typing import Iterator

from . import library as L
from . import mtdata as M
from . import sidecar as SC
from .guest import FAIL, INFO, PASS, Result
from .slot import parse_header

ROOT_SECTOR, ROOT_MAGIC = 0x4D8000, 0x4D54524F       # 'MTRO'
FW_PART, FW_SLOTS = 0x4000, 62
SLOT_MAGIC = 0x4D54534C                              # 'MTSL'
CHUNK = 2048                                         # sectors per read while scanning (1 MiB)
FAIL_LINES = 40                                      # invalid cells listed one by one; the rest counted


class Drive:
    """sectors by number; None for a sector the image does not hold"""

    def read(self, sector: int) -> bytes | None:
        raise NotImplementedError

    def span(self, first: int, count: int) -> Iterator[tuple[int, bytes]]:
        """every sector of FIRST .. FIRST + COUNT - 1 the image holds"""
        for s in range(first, first + count):
            b = self.read(s)
            if b is not None:
                yield s, b

    def bytes_at(self, first: int, length: int) -> bytes | None:
        """LENGTH bytes from sector FIRST on, or None when any of them lies outside the image"""
        out = bytearray()
        for s in range(first, first + (length + 511) // 512):
            b = self.read(s)
            if b is None:
                return None
            out += b
        return bytes(out[:length])


class FileDrive(Drive):
    def __init__(self, path: pathlib.Path, base: int = 0):
        self.path, self.base = path, base
        self.f = open(path, "rb")
        self.f.seek(0, 2)
        self.count = self.f.tell() // 512

    def close(self) -> None:
        self.f.close()

    def read(self, sector: int) -> bytes | None:
        if not 0 <= sector - self.base < self.count:
            return None
        self.f.seek((sector - self.base) * 512)
        return self.f.read(512)

    def span(self, first: int, count: int) -> Iterator[tuple[int, bytes]]:
        lo, hi = max(first, self.base), min(first + count, self.base + self.count)
        for s in range(lo, hi, CHUNK):
            n = min(CHUNK, hi - s)
            self.f.seek((s - self.base) * 512)
            data = self.f.read(n * 512)
            for k in range(len(data) // 512):
                yield s + k, data[512 * k:512 * (k + 1)]

    def bytes_at(self, first: int, length: int) -> bytes | None:
        last = first + (length + 511) // 512 - 1
        if self.read(first) is None or self.read(last) is None:
            return None
        self.f.seek((first - self.base) * 512)
        return self.f.read(length)


class MemDrive(Drive):
    """sectors in a dict (the tests); a sector not in it reads as zeros, inside [LO, HI)"""

    def __init__(self, sectors: dict[int, bytes], lo: int = 0, hi: int = 1 << 32):
        self.s, self.lo, self.hi = sectors, lo, hi

    def read(self, sector: int) -> bytes | None:
        if not self.lo <= sector < self.hi:
            return None
        return self.s.get(sector, bytes(512)).ljust(512, b"\0")[:512]

    def span(self, first: int, count: int) -> Iterator[tuple[int, bytes]]:
        lo, hi = max(first, self.lo), min(first + count, self.hi)
        for s in sorted(k for k in self.s if lo <= k < hi):     # (the zeros between: empty, nothing to report)
            yield s, self.read(s)


def blank(b: bytes) -> bool:
    return b == bytes(len(b)) or b == b"\xff" * len(b)


def _ranges(xs: list[int]) -> str:
    out, k = [], 0
    while k < len(xs):
        j = k
        while j + 1 < len(xs) and xs[j + 1] == xs[j] + 1:
            j += 1
        out.append(str(xs[k]) if j == k else f"{xs[k]}..{xs[j]}")
        k = j + 1
    return ", ".join(out) or "none"


def describe(ksec: bytes) -> str:
    """a valid kernel's section in one line: LAST, the machine types, the sections"""
    _, at, _ = M.tlv_find(ksec, M.K_LAST)
    _, ut, n = M.tlv_find(ksec, M.K_USES)
    types = [t for t in range(128) if ksec[ut + (t >> 3)] & 0x80 >> (t & 7)] if n >= 16 else []
    secs = ", ".join(f"{k}{' MUST' if v else ''}" for k, v in sorted(M.uses_sections(ksec).items())) or "none"
    return f"LAST {M.body_text(ksec[at:at + M.ID_BODY])}; types {_ranges(types)}; sections {secs}"


# -- the root and the firmware slots ----------------------------------------------------------------------------

def check_root(d: Drive) -> list[Result]:
    r = d.read(ROOT_SECTOR)
    if r is None:
        return [Result(INFO, "root", f"sector {ROOT_SECTOR:#x} is not in the image")]
    if M.be32(r) != ROOT_MAGIC:
        return [Result(INFO, "root", "no root: Multitone has not written one (stage 1 reads it as pick 0)")]
    if M.be32(r, 4) != 1 or M.be32(r, 28) != M.crc32(r[:28]):
        return [Result(FAIL, "root", "'MTRO' but its version or CRC-32 does not check: stage 1 reads it as pick 0")]
    pick, pending, tries, why, flags = (M.be32(r, 8 + 4 * k) for k in range(5))
    out = [Result(PASS, "root", f"pick {pick}, pending {pending}, tries {tries}, last_why {why}")]
    if flags & 1:
        out.append(Result(INFO, "root", "flags bit 0 set (the route without the reset, withdrawn 2026-11-27: an "
                                        "older build wrote it; stage 1 ignores it, ROUTE 0 clears it)"))
    return out


def check_fw_slots(d: Drive) -> list[Result]:
    out = []
    for n in range(1, FW_SLOTS + 1):
        at = ROOT_SECTOR + n * FW_PART
        h = d.read(at)
        if h is None or M.be32(h) != SLOT_MAGIC:
            continue
        hd = parse_header(h)
        cid = f"fw-slot {n}"
        if not hd.version:
            out.append(Result(FAIL, cid, f"'MTSL' header that stage 1 refuses: {hd.why}"))
            continue
        what = f"v{hd.version} '{hd.name}', {hd.length:,} B"
        payload = d.bytes_at(at + 1, hd.length)
        if payload is None:
            out.append(Result(PASS, cid, f"{what}; header valid, payload not in the image"))
        elif M.crc32(payload) != hd.crc:
            out.append(Result(FAIL, cid, f"{what}; the payload's CRC-32 differs from its header's"))
        else:
            out.append(Result(PASS, cid, f"{what}; header and payload CRC-32 check"))
    return out or [Result(INFO, "fw-slot", "no firmware slot holds an 'MTSL' header")]


# -- the stamps ---------------------------------------------------------------------------------------------------

def _stamp(sec: bytes) -> tuple[int, bytes] | str:
    r = M.stamp_parse(sec)
    if isinstance(r, str):
        return r
    probs = M.section_problems(r[1], project=False)
    return "; ".join(probs) if probs else r


def check_ws_stamp(d: Drive) -> list[Result]:
    sec = d.read(M.STAMP_WS)
    if sec is None:
        return [Result(INFO, "ws-stamp", f"sector {M.STAMP_WS:#x} is not in the image")]
    if blank(sec):
        return [Result(INFO, "ws-stamp", "no working stamp: the working project reads as unstamped (1.12)")]
    r = _stamp(sec)
    if isinstance(r, str):
        return [Result(FAIL, "ws-stamp", r)]
    tie, ksec = r
    bank = {M.WS_BANK_A: "A", M.WS_BANK_B: "B"}.get(tie)
    if bank is None:
        return [Result(FAIL, "ws-stamp", f"tie {tie:#x}: neither bank (A {M.WS_BANK_A:#x}, B {M.WS_BANK_B:#x})")]
    a, b = d.read(M.WS_BANK_A), d.read(M.WS_BANK_B)
    if a is None or b is None:
        return [Result(PASS, "ws-stamp", f"valid, tied to bank {bank} (the banks are not in the image): "
                                          + describe(ksec))]
    cur = M.ws_current(a, b)
    if cur != tie:
        now = {M.WS_BANK_A: "A", M.WS_BANK_B: "B"}.get(cur, "none")
        return [Result(INFO, "ws-stamp", f"valid, tied to bank {bank} but stock reads bank {now}: written since "
                                          "by a firmware without the kernel, or never; reads as unstamped")]
    unsaved = ", unsaved changes" if M.ws_unsaved(a if cur == M.WS_BANK_A else b) else ""
    return [Result(PASS, "ws-stamp", f"valid, tied to bank {bank}, the one stock reads{unsaved}: {describe(ksec)}")]


def check_slot_stamps(d: Drive) -> list[Result]:
    out = []
    for sector, sec in d.span(M.STAMP_WS + 1, M.STAMP_SLOTS):
        if blank(sec):
            continue
        n = sector - M.STAMP_WS - 1
        cid = f"stamp-s{n}"
        r = _stamp(sec)
        if isinstance(r, str):
            out.append(Result(FAIL, cid, r))
            continue
        tie, ksec = r
        head = d.read(M.slot_sector(n))
        if head is None:
            out.append(Result(PASS, cid, f"valid (slot {n}'s header not in the image): {describe(ksec)}"))
        elif not M.slot_used(head):
            out.append(Result(INFO, cid, f"valid, but project slot {n} is empty: not read"))
        elif M.crc32(head[:512]) != tie:
            out.append(Result(INFO, cid, f"valid, not tied to slot {n}'s header: written since by a firmware "
                                         "without the kernel; reads as unstamped"))
        else:
            out.append(Result(PASS, cid, f"valid, tied to slot {n}: {describe(ksec)}"))
    return out or [Result(INFO, "stamp-s", "no project slot stamp")]


# -- the sample sidecars ----------------------------------------------------------------------------------------

def _registry_numbers():
    """the firmware numbers of the registry beside the kit (registry/firmwares.txt), None when it cannot be read"""
    from .registry import RegistryError, load
    try:
        return {f.number for f in load(pathlib.Path(__file__).resolve().parents[2] / "registry").firmwares}
    except (OSError, RegistryError):
        return None


def check_sidecars(d: Drive, numbers=None) -> list[Result]:
    out, none = [], 0
    numbers = _registry_numbers() if numbers is None else numbers
    for n in range(SC.PLACES):
        cid, first = f"sidecar-p{n}", d.read(SC.place_sector(n))
        if first is None:
            continue
        if blank(first):
            none += 1
            continue
        hp = SC.header_problems(first)
        if hp:
            out.append(Result(FAIL, cid, "; ".join(hp)))
            continue
        b = d.bytes_at(SC.place_sector(n), SC.declared_length(first))
        if b is None:
            out.append(Result(INFO, cid, "its sectors are not all in the image"))
            continue
        probs = SC.problems(b, n, numbers)
        if probs:
            out.append(Result(FAIL, cid, "; ".join(probs[:6]) + (f" (+{len(probs) - 6} more)" if len(probs) > 6 else "")))
            continue
        sc = SC.parse(b)
        what = (f"{len(sc.entries)} samples, writer {sc.writer}, saves {sc.saves}"
                + "".join(f", {k}" for k, bit in (("PENDING", SC.PENDING), ("MORE", SC.MORE), ("REFS", SC.REFS))
                          if sc.flags & bit))
        if n == 128:
            out.append(Result(PASS, cid, f"valid (the temp slot's: readers ignore it): {what}"))
            continue
        head = d.read(M.slot_sector(n))
        if head is None:
            out.append(Result(PASS, cid, f"valid (slot {n}'s header not in the image): {what}"))
        elif not M.slot_used(head):
            out.append(Result(INFO, cid, f"valid, but project slot {n} is empty: not read"))
        elif M.crc32(head[:512]) != sc.tie:
            out.append(Result(INFO, cid, f"valid, stale: slot {n} was written since without its sidecar; reads as "
                                         "unknown"))
        else:
            out.append(Result(PASS, cid, f"current, tied to slot {n}: {what}"))
    return out or [Result(INFO, "sidecar-p", "no sample sidecar")]


# -- the cells ----------------------------------------------------------------------------------------------------

def cell_problems(sector: int, p: bytes) -> tuple[list[str], int, bytes | None]:
    """what is wrong with the cell P at SECTOR -> (problems, its kind, the project stamp it carries or None)"""
    if M.be32(p, M.CELL_AT_CHECK) != M.cell_check(p):
        return ["its check does not match: it reads as empty (a write cut by a power-off leaves this)"], 0, None
    n, kind, spell = M.be16(p, 6), p[5], p[19]
    if not 1 <= n <= M.REC_MAX:
        return [f"length {n}, not 1..{M.REC_MAX}"], kind, None
    probs = []
    if kind not in M.KINDS:
        probs.append(f"kind {kind}, not 1..5")
    if any(p[16:19]):
        probs.append("bytes 16..18 are not 0")
    if spell not in (0, 1, 2):
        probs.append(f"byte 19 (the spelling) is {spell}, not 0, 1 or 2")
    rec = p[M.CELL_HEAD:M.CELL_HEAD + n]
    if any(p[M.CELL_HEAD + n:M.CELL_AT_CHECK]):
        probs.append("the bytes after the record are not 0")
    h0, h1 = M.record_hash(rec)
    if (M.be32(p, 8), M.be32(p, 12)) != (h0, h1):
        probs.append("h0, h1 are not the record's xxHash32")
    elif M.cell_home(h0, sector) >= M.PROBE:
        probs.append(f"{M.cell_home(h0, sector)} cells past its place (h0 mod {M.CELLS:,}): no lookup reaches it")
    version = 2 if spell == 2 else 1
    if not M.rec_valid(rec, version):
        return probs + [f"the record is not a valid version {version} (fields, tags ascending)"], kind, None
    if not M.spelt_right(rec, version):
        probs.append("an envelope holding section 3 alone: it is spelt as version 1 (spec/envelope.md 3)")
    secs = M.sections(rec, version)
    if M.SEC_KERNEL not in secs:
        return probs, kind, None
    if kind != 5:
        return probs + ["the kernel's section (1) outside a project settings' record"], kind, None
    ksec = secs[M.SEC_KERNEL][1]
    sp = M.section_problems(ksec, project=True)
    probs += [f"project stamp: {x}" for x in sp]
    if not sp:
        u = M.uses_sections(ksec)
        for num, must in M.must_anywhere(rec, version).items():
            if len(u) < M.USES_MAX and num not in u:
                probs.append(f"project stamp: USES does not name section {num} of this record")
            elif must and num in u and not u[num]:
                probs.append(f"project stamp: section {num} is MUST here, not in USES")
    return probs, kind, ksec


def check_cells(d: Drive, every: bool = False) -> list[Result]:
    if d.read(M.CELL0) is None and d.read(M.CELL0 + M.CELLS - 1) is None:
        return [Result(INFO, "cells", f"the cells {M.CELL0:#x}..{M.CELL0 + M.CELLS - 1:#x} are not in the image")]
    out, bad, ok, kinds, stamps, other, later = [], 0, 0, {}, 0, 0, 0
    for sector, p in d.span(M.CELL0, M.CELLS):
        if M.be32(p) != M.CELL_MAGIC:
            other += 0 if blank(p) else 1
            continue
        cid = f"cell {sector:#x}"
        if p[4] != M.CELL_VERSION:
            later += 1
            continue
        probs, kind, ksec = cell_problems(sector, p)
        if probs:
            bad += 1
            if bad <= FAIL_LINES:
                out.append(Result(FAIL, cid, "; ".join(probs)))
            continue
        ok += 1
        kinds[kind] = kinds.get(kind, 0) + 1
        if ksec is not None:
            stamps += 1
            out.append(Result(PASS, cid, "project stamp: " + describe(ksec)))
        elif every:
            out.append(Result(PASS, cid, f"{M.KINDS[kind]}'s record, {M.be16(p, 6)} B"))
    if bad > FAIL_LINES:
        out.append(Result(FAIL, "cells", f"and {bad - FAIL_LINES} more invalid cells"))
    by = ", ".join(f"{v:,} {M.KINDS[k]}" for k, v in sorted(kinds.items())) or "none"
    extra = (f"; {later} of a later cell version (not read)" if later else "") + \
            (f"; {other} sectors of other bytes (not cells)" if other else "")
    out.append(Result(INFO if bad else PASS, "cells", f"{ok:,} valid cells ({by}), {stamps} project stamps, "
                                                           f"{bad} invalid{extra}"))
    return out


def check(d: Drive, every: bool = False) -> list[Result]:
    """every record of Multitone's on the +Drive image D"""
    return (check_root(d) + check_fw_slots(d) + check_ws_stamp(d) + check_slot_stamps(d) + check_sidecars(d)
            + check_cells(d, every) + L.check_library(d, every))
