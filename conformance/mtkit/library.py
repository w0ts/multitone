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
TABLES = 0x5000                                               # the sectors of DWS5's own tables, and of their entry (0.7.1)
OLD_AT, NEW_AT, NEW_END = 0x7C0000, 0x888000, 0x2E1A000       # Digiwerk's libraries: DWS4 (0.6), DWS5 (0.7)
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


def is_folder(r: bytes) -> bool:
    """R reads as a folder's record: letters, then zeros to byte 30, where a name of 31 has no parent (spec 2)"""
    n = next((k for k, c in enumerate(r[:31]) if c < 0x20 or c == 0xFF), 31)
    return n > 0 and not any(r[n:31]) and (n < 31 or not r[31])


def blank(b: bytes) -> bool:
    return b in (bytes(512), b"\xff" * 512)


def _other(b: bytes, magic: int, key: int) -> bool:
    w = struct.unpack(">4I", b[:16])
    return w[0] == magic and w[3] == (~w[0] & 0xFFFFFFFF ^ w[1] ^ w[2] ^ key)


def _records(d, at: int, secs: int, size: int) -> list[bytes]:
    raw = b"".join(d.read(at + k) or bytes(512) for k in range(secs))
    return [raw[k:k + size] for k in range(0, len(raw), size) if any(raw[k:k + size])]


def _behind(d, at: int) -> bool:
    """a record that counts lies behind the header at AT (spec 2)"""
    if at in (FOLD_HI, FOLD_H2):
        return any(is_folder(r) for r in _records(d, at + 1, 4 if at == FOLD_HI else 6, 32))
    if at == LIB and (d.read(FOLDERS_LO) or b"")[:8] == b"INCOMING":
        return True
    if at == LIB and any(read_entry(0, e, {}) for e in _records(d, INDEX, CAP_LO // 8, 64)):
        return True
    return (at == EXT or not blank(d.read(LIB))) and any(read_entry(0, e, {}) for e in _records(d, EXT + 1, 1792, 64))


def damaged(d) -> list[str]:
    """the headers that are not right over records that count, and those of another version (spec 2). One not in the image: not
    one"""
    heads = {LIB: (MAGIC, CAP_LO), EXT: (MAGIC_X, CAP), FOLD_HI: (MAGIC_F, 128), FOLD_H2: (MAGIC_F, N_FOLDERS)}
    out = []
    for at, (magic, cap) in heads.items():
        h = d.read(at)
        if h in (None, header(magic, cap)):
            continue
        if _other(h, magic, KEY[magic]):
            out.append(f"the header at {at:#x} is another version's")
        elif _behind(d, at):
            out.append(f"the header at {at:#x} is damaged")
    return out


def ceiling(device_sectors: int) -> int:
    return (device_sectors - 0x200000) & ~0x7FF


def tables(d, at: int) -> tuple[int, int] | None:
    """Digiwerk's own tables at sector AT (0.7: TABLES sectors): (1 right, 2 damaged or 3 a later version's, the 0.6 catalog they took over), or None"""
    new = [b for b in (d.read(at + k) or b"" for k in (0, 8)) if b[:4] == b"DWS5"]
    whole = [struct.unpack(">2I", b[4:12]) for b in new if b[508:] == struct.pack(">I", zlib.crc32(b[:508]))]
    good = [took for version, took in whole if version == 5]
    return (1, max(good)) if good else (3 if whole else 2, 0) if new else None


TABLES_NAME = "DIGIWERK LIBRARY - DO NOT DELETE"


def tables_entry(e: Entry) -> bool:
    """an entry is Digiwerk's tables by what it says itself (the sum 1 it gives them, or the name), whatever lies there"""
    return e.sectors == TABLES and (e.adler == 1 or e.name.startswith(TABLES_NAME))


def _bare(d, end: int, spans: list[tuple[int, int]], at: int) -> list[tuple[int, int]]:
    """what of the samples in Digiwerk's tables at AT has no entry in the shared library"""
    out = []
    for s in range(2048):
        b = d.read(at + 0x400 + s) or bytes(512)
        for e in (b[k:k + 64] for k in range(0, 512, 64)):
            kind, _folder, first, frames = struct.unpack(">2H2I", e[:12])
            secs = (frames + 255) // 256
            if (kind and 0 < frames <= 0x7FFFFF00 and first < end and secs <= end - first and e[60:] == struct.pack(">I", zlib.crc32(e[:60]))
                    and not any(a == first and z >= first + secs for a, z in spans)):
                out.append((first, first + -(-secs // 16) * 16))
    return out


def _joined(runs: list[tuple[int, int]]) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    for a, z in sorted(runs):
        if out and a <= out[-1][1]:
            out[-1] = (out[-1][0], max(z, out[-1][1]))
        else:
            out.append((a, z))
    return out


def foreign(d, device_sectors: int, entries: list[Entry] | tuple = ()) -> list[tuple[int, int]]:
    """the sectors [lo, hi) to keep out of beside ENTRIES, the shared library's: those of a library of a firmware that has not
    joined (spec/sample-library.md 9; the kit's mtlib/foreign.c). A sector that is not in the image counts as one without a
    header; the kit keeps at most 32 ranges and joins the nearest past that, this keeps all"""
    end = min(device_sectors, NEW_END)
    top = ceiling(end) - TABLES
    spans, out, took, seen, later = [(e.sector, e.end) for e in entries], [], 0, set(), False
    for e in sorted(entries, key=lambda e: e.sector):
        a, n = e.sector, e.end - e.sector
        t = tables(d, a) if n == TABLES or (n > TABLES and a in (NEW_AT, top)) else None
        if t or tables_entry(e):
            seen.add(a)
            later, took = later or (t or (2,))[0] == 3, max(took, t[1] if t else 0)
            out += _bare(d, end, spans, a)
    for a in (NEW_AT, top) if seen else ():
        if a >= NEW_AT and a not in seen and (t := tables(d, a)):
            later, took = later or t[0] == 3, max(took, t[1])
            out += [(a, a + TABLES), *_bare(d, end, spans, a)]
    if later:
        return [(OLD_AT, end)]
    if seen:
        old = [b for b in (d.read(OLD_AT + k) or bytes(512) for k in (0, 48)) if b[:4] == b"DWS4" and struct.unpack(">I", b[8:12])[0] > took]
        return _joined(out + [(OLD_AT, NEW_AT)] * bool(old))
    old = any((d.read(OLD_AT + k) or b"")[:4] == b"DWS4" for k in (0, 48))
    new = [b for b in (d.read(at + k) or b"" for at in (NEW_AT, top) if at >= NEW_AT for k in (0, 8)) if b[:4] == b"DWS5"]
    for b in new:                                   # one that took a DWS4 over, or is damaged: that range too
        version, took, check = *struct.unpack(">2I", b[4:12]), struct.unpack(">I", b[508:])[0]
        old = old or version != 5 or took != 0 or check != zlib.crc32(b[:508])
    if not old and not new:
        return []
    return [(OLD_AT if old else NEW_AT, end if new else NEW_AT)]


def free_run(entries: list[Entry], sectors: int, ceil: int, keep: tuple[tuple[int, int], ...] = ()) -> int | None:
    """the first free run of SECTORS below CEIL, outside every range [lo, hi) of KEEP"""
    at = DATA
    for lo, hi in sorted([(e.sector, e.end) for e in entries] + list(keep)):
        if lo >= at + sectors:
            break
        at = max(at, hi)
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
    out = [Result(FAIL, "library", b) for b in damaged(d)]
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
    entered = [e for e in entries if tables_entry(e) or (e.sectors == TABLES and tables(d, e.sector))]
    entries = [e for e in entries if e not in entered]
    theirs = foreign(d, NEW_END, entries + entered)
    if entered:
        out.append(Result(INFO, "library-digiwerk", f"Digiwerk's own tables have an entry ({entered[0].index}): it goes round everyone's samples"))
    if theirs:
        hit = [e for e in entries if any(e.end > a and e.sector < z for a, z in theirs)]
        out.append(Result(FAIL if hit else INFO, "library-digiwerk",
                          ("samples of Digiwerk's without an entry" if entered else "a Digiwerk library") + ", sectors "
                          + ", ".join(f"{a:#x}..{z - 1:#x}" for a, z in theirs[:LINES]) + (f" and {len(theirs) - LINES} more" if len(theirs) > LINES else "")
                          + ", inside this library's range; "
                          + (f"{len(hit)} samples of this one reach into it, the first '{hit[0].name}'" if hit
                             else "no sample of this one reaches it")))
    return out
