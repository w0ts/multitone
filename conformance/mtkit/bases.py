"""The stock bases a guest may be built on: Digitone II OS 1.12 and 1.11 (MT111, 2026-12-28; the Wishes repository's
docs/design/multitone/mt111-1.11-guests.md).

A guest's base is read from its code, never from the container header's version text (Digiwerk 0.6.0, built on 1.12,
says "DW07" there): it is the stock OS whose whole 512-byte MAIN OS sectors the guest keeps the most of, when that is
at least half of them (stock_share, of_image). Then that base's sites and anchors must hold its stock bytes (the
kernel's patches and the format guard's anchors, fgsites.h: 1.12's table and its 1.11 copy), and the slot header and
BEGIN2 carry the base (0x0112 or 0x0111) for stage 1's receiver and kernel, which check the same sites again.

Only CRC-32s of stock sectors are kept (stockXXX_sectors.crc, written by stockbase.py), never a byte of Elektron's OS;
the site bytes are the few instruction words Multitone patches or relies on, as before.
"""
from __future__ import annotations

import pathlib
import struct
from dataclasses import dataclass

from .syx import crc32

IMAGE = 0x40000400
SHARE = 0.5                                       # a guest keeps at least half of its base's sectors


@dataclass(frozen=True)
class Base:
    version: int                                  # the slot header's / BEGIN2's base word: 0x0112, 0x0111
    name: str                                     # "1.12"
    main_len: int                                 # stock's MAIN OS, unpacked: a DNFW platform area follows it
    sites: tuple[tuple[str, str, int, bytes], ...]
    anchors: tuple[tuple[int, str, int, bytes], ...]
    format_fn: int                                # stock's store writers (absolute calls: 2 and 1 in stock)
    factory_fn: int
    table: pathlib.Path                           # the CRC-32 of each whole MAIN OS sector (stockbase.py)

    @property
    def sectors(self) -> int:
        return self.main_len // 512


_HERE = pathlib.Path(__file__).parent

B112 = Base(
    0x0112, "1.12", 3196288,
    (("R1", "the SPI NOR read routine's entry", 0x401353AE, bytes.fromhex("4FEFFFF448D7040C")),
     ("U", "OsUpgradeStart's job call", 0x4012681C, bytes.fromhex("4EB940129C56")),
     ("FG", "the boot task's +Drive state call and its format decision", 0x4002ED56,
      bytes.fromhex("4EB94018E0A82F004EB94012D484588F7201B280670E2A3940287A600805000467000E6878017A01"))),
    ((1, "the start-up's store of the bootstrap's flags word (0x40287A60)", 0x400004E8,
      bytes.fromhex("41EF000423D040287A60")),
     (2, "the eMMC init's store of MT_READY (0x4461C68C)", 0x4012C3AE, bytes.fromhex("4461C6B0720123C14461C68C")),
     (3, "the test of MT_READY before the mount", 0x4012C48C, bytes.fromhex("4AB94461C68C56C071004480")),
     (4, "MmcFs's state routine (0x4012D484)", 0x4012D484, bytes.fromhex("4FEFFFEC48D7040C207C0001E030246F")),
     (5, "the boot job's FORMAT call", 0x4002EB40, bytes.fromhex("4EB94012F612")),
     (6, "the boot job's factory content call", 0x4002EBB2, bytes.fromhex("4EB94012F8E8"))),
    0x4012F612, 0x4012F8E8, _HERE / "stock112_sectors.crc")

# 1.11: the same sites where scripts/port_os112.py's alignment of the two OSes puts them, read off stock 1.11 (fgsites.h
# mt_fg_d111 and MT_FG_LOW111: R1, U and anchors 2-4 sit 0x2E0 lower; 17 operand bytes differ)
B111 = Base(
    0x0111, "1.11", 3192192,
    (("R1", "the SPI NOR read routine's entry", 0x401350CE, bytes.fromhex("4FEFFFF448D7040C")),
     ("U", "OsUpgradeStart's job call", 0x4012653C, bytes.fromhex("4EB940129976")),
     ("FG", "the boot task's +Drive state call and its format decision", 0x4002ED56,
      bytes.fromhex("4EB94018DDC82F004EB94012D1A4588F7201B280670E2A39402875200805000467000E6878017A01"))),
    ((1, "the start-up's store of the bootstrap's flags word (0x40287520)", 0x400004E8,
      bytes.fromhex("41EF000423D040287520")),
     (2, "the eMMC init's store of MT_READY (0x4461B68C)", 0x4012C0CE, bytes.fromhex("4461B6B0720123C14461B68C")),
     (3, "the test of MT_READY before the mount", 0x4012C1AC, bytes.fromhex("4AB94461B68C56C071004480")),
     (4, "MmcFs's state routine (0x4012D1A4)", 0x4012D1A4, bytes.fromhex("4FEFFFEC48D7040C207C0001E030246F")),
     (5, "the boot job's FORMAT call", 0x4002EB40, bytes.fromhex("4EB94012F332")),
     (6, "the boot job's factory content call", 0x4002EBB2, bytes.fromhex("4EB94012F608"))),
    0x4012F332, 0x4012F608, _HERE / "stock111_sectors.crc")

BASES = (B112, B111)


def by_version(v: int) -> Base | None:
    return next((b for b in BASES if b.version == v), None)


def table(b: Base) -> list[int] | None:
    """B's sector CRCs, or None when its file is missing or damaged"""
    if not b.table.exists():
        return None
    raw = b.table.read_bytes()
    if len(raw) != 4 * b.sectors:
        return None
    return list(struct.unpack(f">{b.sectors}I", raw))


def stock_share(img: bytes, b: Base) -> int | None:
    """how many of B's whole MAIN OS sectors IMG keeps unchanged, at the same offsets (None: no table)"""
    t = table(b)
    if t is None:
        return None
    return sum(1 for i in range(b.sectors) if crc32(img[512 * i:512 * i + 512]) == t[i])


def of_image(img: bytes) -> tuple[Base | None, dict[int, int | None]]:
    """-> (the base IMG is built on, or None; {version: sectors kept}). The base keeps the most sectors, and at least
    SHARE of its own"""
    kept = {b.version: stock_share(img, b) for b in BASES}
    best = max((b for b in BASES if kept[b.version] is not None), key=lambda b: kept[b.version] / b.sectors,
               default=None)
    if best is None or kept[best.version] < SHARE * best.sectors:
        return None, kept
    return best, kept


def holds(img: bytes, b: Base) -> bool:
    """every site and anchor of B holds its stock bytes in IMG"""
    rows = [(va, stock) for _, _, va, stock in b.sites] + [(va, stock) for _, _, va, stock in b.anchors]
    return all(img[va - IMAGE:va - IMAGE + len(stock)] == stock for va, stock in rows)


def by_sites(img: bytes) -> Base | None:
    """the first base whose every site and anchor holds (what stage 1's receiver and kernel check), or None"""
    return next((b for b in BASES if holds(img, b)), None)
