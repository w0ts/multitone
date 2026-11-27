"""The boot rule's drive check (spec/boot-rule.md): a firmware's guest boot must leave stock's +Drive as it was.

Given the +Drive before and after a guest boot (sparse files, `check.py --boot-drive`, or MemDrives):

  sector 0     still starts with 0xBEEFBACE. Stock 1.12 formats the whole +Drive at boot when it does not (2026-11-27:
               the route without the reset left a guest start-up that broke it; docs/research/storage/
               drive-wipe-2026-11-27.md in the Wishes repo);
  stock store  sectors 0..0x457FFF byte for byte as before, except the ranges the caller declares (stock's own
               saves, listed);
  outside      nothing else changed but Multitone's own ranges (the root and slots 0x4D8000..0x5D7FFF, the cells
               0x5D8000..0x5EE7FF) and the declared ones.

A sector one of the two images does not hold cannot be compared and is counted, not failed.

It also holds the kit's model of stage 1's decision (`decide`), so a failed guest boot can be checked to fall back
to stock without a format.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, Iterator

from . import mtdata as M
from .drive import CHUNK, Drive, ROOT_SECTOR
from .guest import FAIL, INFO, PASS, Result

STOCK_MAGIC = 0xBEEFBACE            # sector 0's first word: stock formats the +Drive at boot when it is not there
STOCK_STORE_END = 0x458000          # stock's store is sectors 0 .. 0x457FFF
MT_RANGE = (ROOT_SECTOR, 0x5D8000)  # [first, end): the root and the firmware slots (docs/protocol-7d03.md 4)
CELL_RANGE = (M.CELL0, M.CELL0 + M.CELLS)   # [first, end): the shared data rule's cells (spec/envelope.md 4)
TRIES_MAX = 2                       # docs/protocol-7d03.md 3: boots of a pick without a healthy report
LISTED = 8                          # changed ranges named one by one

Range = tuple[int, int]             # first, last sector, both included


def parse_ranges(text: str) -> list[Range]:
    """"0x100-0x1ff,0x300" -> [(0x100, 0x1ff), (0x300, 0x300)]"""
    out = []
    for part in filter(None, (p.strip() for p in text.split(","))):
        lo, _, hi = part.partition("-")
        a = int(lo, 0)
        b = int(hi, 0) if hi else a
        if b < a:
            raise ValueError(f"range {part!r}: the last sector is before the first")
        out.append((a, b))
    return out


def _extent(d: Drive) -> int:
    if hasattr(d, "count"):
        return d.base + d.count
    return max(d.s, default=-1) + 1


def changed_sectors(a: Drive, b: Drive) -> tuple[list[int], int]:
    """(the sectors both images hold and that differ, the count of sectors only one of them holds)"""
    changed, unknown = [], 0
    for first in range(0, max(_extent(a), _extent(b)), CHUNK):
        wa, wb = dict(a.span(first, CHUNK)), dict(b.span(first, CHUNK))
        for s in sorted(wa.keys() | wb.keys()):
            x, y = wa.get(s) or a.read(s), wb.get(s) or b.read(s)
            if x is None or y is None:
                unknown += 1
            elif x != y:
                changed.append(s)
    return changed, unknown


def _runs(xs: Iterable[int]) -> list[Range]:
    out: list[Range] = []
    for s in xs:
        if out and s == out[-1][1] + 1:
            out[-1] = (out[-1][0], s)
        else:
            out.append((s, s))
    return out


def _text(runs: list[Range]) -> str:
    shown = ", ".join(f"{a:#x}" if a == b else f"{a:#x}..{b:#x}" for a, b in runs[:LISTED])
    return shown + (f" and {len(runs) - LISTED} more ranges" if len(runs) > LISTED else "")


def _inside(s: int, ranges: Iterable[Range]) -> bool:
    return any(a <= s <= b for a, b in ranges)


def check_boot(before: Drive, after: Drive, declared: Iterable[Range] = ()) -> list[Result]:
    """the boot rule over a guest boot's before and after images -> PASS or FAIL lines"""
    declared = list(declared)
    out: list[Result] = []
    s0 = after.read(0)
    if s0 is None:
        out.append(Result(INFO, "sector0", "sector 0 is not in the after image: not checked"))
    elif M.be32(s0) != STOCK_MAGIC:
        out.append(Result(FAIL, "sector0", f"sector 0 starts with {M.be32(s0):#010x}, not {STOCK_MAGIC:#x}: stock "
                                           "formats the whole +Drive at the next boot"))
    else:
        out.append(Result(PASS, "sector0", f"sector 0 still starts with {STOCK_MAGIC:#x}"))
    changed, unknown = changed_sectors(before, after)
    store = [s for s in changed if s < STOCK_STORE_END and not _inside(s, declared)]
    outside = [s for s in changed if s >= STOCK_STORE_END and not _inside(s, declared)
               and not MT_RANGE[0] <= s < MT_RANGE[1] and not CELL_RANGE[0] <= s < CELL_RANGE[1]]
    if store:
        out.append(Result(FAIL, "store", f"{len(store):,} sectors of stock's store (0..{STOCK_STORE_END - 1:#x}) "
                                         f"changed, not declared: {_text(_runs(store))}"))
    else:
        out.append(Result(PASS, "store", f"stock's store (0..{STOCK_STORE_END - 1:#x}) is byte for byte as before"
                                         + (f" (declared: {_text(declared)})" if declared else "")))
    if outside:
        out.append(Result(FAIL, "outside", f"{len(outside):,} sectors outside Multitone's ranges and the declared "
                                           f"ones changed: {_text(_runs(outside))}"))
    else:
        out.append(Result(PASS, "outside", "nothing changed outside Multitone's ranges and the declared ones"))
    if unknown:
        out.append(Result(INFO, "compared", f"{unknown:,} sectors are in only one of the two images: not compared"))
    return out


# -- stage 1's decision (the kit's model) ------------------------------------------------------------------------

@dataclass(frozen=True)
class Decision:
    slot: int               # the slot stage 1 boots; 0: 1.12 + Multitone, from the flash
    falls_back: bool        # the pick is not booted because its tries are used up


def decide(pick: int, tries: int, tries_max: int = TRIES_MAX) -> Decision:
    """stage 1's pick at power-on (docs/protocol-7d03.md 3, TRIES_MAX): a pick whose boots without a healthy report
    reached TRIES_MAX gives stock 1.12 + Multitone, and writes nothing to stock's store"""
    if pick and tries >= tries_max:
        return Decision(0, True)
    return Decision(pick, False)
