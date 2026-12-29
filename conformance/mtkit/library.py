"""The shared sample library on a +Drive image (spec/sample-library.md): read, and checked. Never writes."""
from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass

from .guest import FAIL, INFO, PASS, Result

LIB, INDEX, FOLDERS_LO, DATA = 0x700000, 0x700001, 0x700101, 0x700105
EXT, FOLD_HI, FOLD_H2 = 0x6F0000, 0x6FF800, 0x6FF808
CAP_LO, CAP, N_FOLDERS = 2048, 16384, 224
MAGIC, MAGIC_X, MAGIC_F = 0x444E324C, 0x444E3258, 0x444E3246          # 'DN2L', 'DN2X', 'DN2F'
KEY = {MAGIC: 0x5AA5C33C, MAGIC_X: 0xA55AC33C, MAGIC_F: 0x3CC35AA5}
FRAME_BYTES = {0: 4, 1: 2, 2: 4, 0x4C: 1}
LAMP = 0x4C
DEPTH = 6
DIGIWERK, DIGIWERK_MAGIC = 0x888000, b"DWS5"
LINES = 20


@dataclass(frozen=True)
class Entry:
    index: int
    sector: int
    frames: int
    rate: float
    fmt: int
    folder: int
    adler: int
    sectors: int
    name: str

    @property
    def end(self) -> int:
        return self.sector + self.sectors


@dataclass(frozen=True)
class Folder:
    index: int
    name: str
    parent: int                                     # -1: at the top


def header(magic: int, capacity: int) -> bytes:
    check = ~magic & 0xFFFFFFFF ^ 1 ^ capacity ^ KEY[magic]
    return struct.pack(">4I", magic, 1, capacity, check) + bytes(496)


def _part(d, at: int, magic: int, capacity: int, sectors: int) -> bytes:
    """a part's sectors when its header is right, else zeros"""
    if d.read(at) == header(magic, capacity):
        return d.bytes_at(at + 1, sectors * 512) or bytes(sectors * 512)
    return bytes(sectors * 512)


def _text(b: bytes) -> str:
    return b.split(b"\0")[0].decode("latin-1")


def read_folders(raw: bytes) -> dict[int, Folder]:
    recs = [raw[32 * k:32 * k + 32] for k in range(N_FOLDERS)]
    named = {k for k, r in enumerate(recs) if r[0]}
    parent = {}
    for k in named:
        tag = recs[k][31]
        p = -1 if not tag or recs[k][30] else tag & 0x7F if tag & 0x80 else tag + 127
        parent[k] = p if p in named and p != k else -1
    for k in sorted(named):                         # a loop, or too deep: at the top
        p, depth = parent[k], 1
        while p >= 0 and depth <= DEPTH:
            p, depth = parent[p], depth + 1
        if p >= 0 or depth > DEPTH:
            parent[k] = -1
    return {k: Folder(k, _text(recs[k][:31]), parent[k]) for k in sorted(named)}


def read_entry(k: int, e: bytes, folders: dict[int, Folder]) -> Entry | None:
    sector, frames, rate, fmt, lo, hi, _, adler, sectors = struct.unpack("<IIfBBBBII", e[:24])
    if sector < DATA or lo >= 128 or struct.unpack("<I", e[60:])[0] != zlib.adler32(e[:60]) ^ 0x4C494245:
        return None
    folder = hi if not lo and 128 <= hi < N_FOLDERS and hi in folders else lo
    return Entry(k, sector, frames, rate, fmt, folder, adler, sectors, _text(e[24:60]))


def read_library(d) -> tuple[list[Entry], dict[int, Folder]] | None:
    """the entries that count and the folders, or None: no library"""
    if d.read(LIB) != header(MAGIC, CAP_LO):
        return None
    folders = read_folders((d.bytes_at(FOLDERS_LO, 4 * 512) or bytes(2048)) + _part(d, FOLD_HI, MAGIC_F, 128, 4)
                           + _part(d, FOLD_H2, MAGIC_F, N_FOLDERS, 6))
    raw = (d.bytes_at(INDEX, CAP_LO * 64) or bytes(CAP_LO * 64)) + _part(d, EXT, MAGIC_X, CAP, 1792)
    found = (read_entry(k, raw[64 * k:64 * k + 64], folders) for k in range(CAP) if any(raw[64 * k:64 * k + 4]))
    return [e for e in found if e], folders


def ceiling(device_sectors: int) -> int:
    return (device_sectors - 0x200000) & ~0x7FF


def free_run(entries: list[Entry], sectors: int, ceil: int) -> int | None:
    """the first free run of SECTORS below CEIL"""
    at = DATA
    for e in sorted(entries, key=lambda e: e.sector):
        if e.sector >= at + sectors:
            break
        at = max(at, e.end)
    return at if at + sectors <= ceil else None


def problems(entries: list[Entry]) -> list[str]:
    out = []
    for e in entries:
        per = FRAME_BYTES.get(e.fmt)
        if per is None:
            out.append(f"entry {e.index} '{e.name}': format {e.fmt:#x} is not one of the spec's")
        elif not e.frames or e.sectors != (e.frames * per + 511) // 512:
            out.append(f"entry {e.index} '{e.name}': {e.frames} frames of format {e.fmt} are not {e.sectors} sectors")
    last = None
    for e in sorted(entries, key=lambda e: e.sector):
        if last and e.sector < last.end:
            out.append(f"entries {last.index} '{last.name}' and {e.index} '{e.name}' share sectors from {e.sector:#x}")
        last = e if last is None or e.end > last.end else last
    return out


def check_library(d, frames: bool = False) -> list[Result]:
    """the library's records; FRAMES: every sample's bytes against its check too"""
    if d.read(LIB) is None:
        return [Result(INFO, "library", f"sector {LIB:#x} is not in the image")]
    lib = read_library(d)
    out = []
    if lib is None:
        out.append(Result(INFO, "library", "none on this +Drive"))
        entries: list[Entry] = []
    else:
        entries, folders = lib
        bad = problems(entries)
        for e in entries if frames else ():
            body = d.bytes_at(e.sector, e.frames * FRAME_BYTES.get(e.fmt, 0))
            if body is not None and e.fmt != LAMP and zlib.adler32(body) != e.adler:
                bad.append(f"entry {e.index} '{e.name}': its frames are not those it was written with")
        out += [Result(FAIL, "library", b) for b in bad[:LINES]]
        if len(bad) > LINES:
            out.append(Result(FAIL, "library", f"and {len(bad) - LINES} more"))
        lamps = sum(e.fmt == LAMP for e in entries)
        mb = sum(e.sectors for e in entries) * 512 / 1e6
        out.append(Result(INFO if bad else PASS, "library",
                          f"{len(entries) - lamps:,} samples and {lamps} lamps in {len(folders)} folders, {mb:,.1f} MB"))
    if (d.read(DIGIWERK) or b"")[:4] == DIGIWERK_MAGIC:
        hit = [e for e in entries if e.end > DIGIWERK]
        out.append(Result(FAIL if hit else INFO, "library-digiwerk",
                          f"a Digiwerk library at {DIGIWERK:#x}, inside this library's range; "
                          + (f"{len(hit)} samples of this one reach into it, the first '{hit[0].name}'" if hit
                             else "no sample of this one reaches it")))
    return out
