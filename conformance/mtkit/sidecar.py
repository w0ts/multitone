"""The sample sidecar, format MTSP (spec/sample-sidecar.md): which samples a saved project uses, each named by its
identity (spec/sample-identity.md, mtkit/sampleid.py). Build, parse and check; the drive check (drive.py) ties a
sidecar to its project slot. Big-endian. Standard library only.
"""
from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass, field

from . import sampleid

MAGIC = b"MTSP"
LAYOUT = 1
H = 64                                      # the header's size
E = 32                                      # an entry's size
N_MAX = 768
L_MAX = 64 * 512
FIRST = 0x4D8100                            # place n = FIRST + 64 n .. + 63
PLACE_SECTORS = 64
PLACES = 129                                # 0..127 the project slots, 128 stock's temp slot
WHERE_NONE = 0xFFFF

# header flags (4.2)
POOLS, ENGINES, REFS, PENDING, MORE = 0x01, 0x02, 0x04, 0x08, 0x10
HEADER_FLAGS = POOLS | ENGINES | REFS | PENDING | MORE
# entry flags (4.3)
POOL, DIRECT, REFERENCED, NOHASH, NOTPCM16, LIBRARY = 0x01, 0x02, 0x04, 0x08, 0x10, 0x20
ENTRY_FLAGS = POOL | DIRECT | REFERENCED | NOHASH | NOTPCM16 | LIBRARY

HEAD = struct.Struct(">4sHHIIHHI8sIHHB3xI16x")      # 64 B
ENTRY = struct.Struct(">IIBBH20s")                  # 32 B


@dataclass(frozen=True)
class Entry:
    hash: int                               # the identity's hash (bit 0 set), 0 with NOHASH
    size: int                               # 64 + the frames' bytes as int16
    flags: int
    channels: int
    where: int = WHERE_NONE
    name: bytes = b""                       # the name hint, at most 20 ASCII bytes


@dataclass(frozen=True)
class Sidecar:
    tie: int
    place: int
    writer: int = 3
    flags: int = POOLS | ENGINES
    version: int = 0
    pid: bytes = bytes(8)
    saves: int = 1
    strong_tie: int = 0
    entries: tuple[Entry, ...] = field(default_factory=tuple)
    layout: int = LAYOUT


def place_sector(n: int) -> int:
    if not 0 <= n < PLACES:
        raise ValueError(f"place {n}: 0..{PLACES - 1}")
    return FIRST + PLACE_SECTORS * n


def length(n_entries: int) -> int:
    return H + n_entries * E + 4


def sectors(total: int) -> int:
    """the sectors a sidecar of TOTAL bytes takes (rule 4)"""
    return 1 + (total - 1) // 512


def entry_of(pcm_be: bytes, channels: int, flags: int = POOL, where: int = WHERE_NONE, name: str = "") -> Entry:
    """an int16 sample's entry, its identity computed from its frames"""
    h, size = sampleid.identity(pcm_be, channels)
    return Entry(h, size, flags, channels, where, name.encode("ascii")[:20])


def ordered(entries) -> tuple[Entry, ...]:
    """section 4.3's order: by `where` ascending, then the others by (hash, size)"""
    placed = sorted((e for e in entries if e.where != WHERE_NONE), key=lambda e: e.where)
    rest = sorted((e for e in entries if e.where == WHERE_NONE), key=lambda e: (e.hash, e.size))
    return tuple(placed + rest)


def build(sc: Sidecar) -> bytes:
    """the sidecar's bytes, the CRC last; the entries as given (ordered() puts them in the spec's order)"""
    if len(sc.entries) > N_MAX:
        raise ValueError(f"{len(sc.entries)} entries: at most {N_MAX} (the rest: the header's MORE)")
    total = length(len(sc.entries))
    head = HEAD.pack(MAGIC, sc.layout, H, total, sc.tie, sc.writer, sc.flags, sc.version, sc.pid, sc.saves,
                     len(sc.entries), E, sc.place, sc.strong_tie)
    body = b"".join(ENTRY.pack(e.hash, e.size, e.flags, e.channels, e.where, e.name.ljust(20, b"\0")[:20])
                    for e in sc.entries)
    out = head + body
    return out + struct.pack(">I", zlib.crc32(out) & 0xFFFFFFFF)


def header_problems(first: bytes) -> list[str]:
    """what makes the first sector unreadable as a sidecar's (check 1 without the CRC), [] when its header reads"""
    if len(first) < H or first[:4] != MAGIC:
        return ["no MTSP"]
    (_, layout, h, total, _, _, _, _, _, _, n, e, _, _) = HEAD.unpack_from(first)
    out = []
    if layout < 1:
        out.append(f"layout {layout}")
    if h < H:
        out.append(f"header size {h} < {H}")
    if e < E:
        out.append(f"entry size {e} < {E}")
    if n > N_MAX:
        out.append(f"{n} entries > {N_MAX}")
    if total != h + n * e + 4:
        out.append(f"L {total} is not H + N x E + 4 = {h + n * e + 4}")
    if total > L_MAX:
        out.append(f"L {total} > {L_MAX}")
    return out


def declared_length(first: bytes) -> int:
    return struct.unpack_from(">I", first, 8)[0]


def parse(b: bytes) -> Sidecar:
    """the sidecar in B (at least its L bytes), read as its layout says: a longer header or entry is read for what
    this layout knows. ValueError when it does not read (check 1)"""
    probs = header_problems(b)
    if probs:
        raise ValueError("; ".join(probs))
    (_, layout, h, total, tie, writer, flags, version, pid, saves, n, e, place, strong) = HEAD.unpack_from(b)
    if len(b) < total:
        raise ValueError(f"{len(b)} bytes, L says {total}")
    crc = struct.unpack_from(">I", b, total - 4)[0]
    if zlib.crc32(b[:total - 4]) & 0xFFFFFFFF != crc:
        raise ValueError("the CRC does not match")
    entries = tuple(Entry(*ENTRY.unpack_from(b, h + k * e)[:5], ENTRY.unpack_from(b, h + k * e)[5].rstrip(b"\0"))
                    for k in range(n))
    return Sidecar(tie, place, writer, flags, version, pid, saves, strong, entries, layout)


def _entry_problems(k: int, x: bytes, header_flags: int) -> list[str]:
    h, size, flags, ch, _, name = ENTRY.unpack_from(x)
    out, at = [], f"entry {k}"
    if not flags & (POOL | DIRECT):
        out.append(f"{at}: neither POOL nor DIRECT")
    if flags & ~ENTRY_FLAGS & 0xFF:
        out.append(f"{at}: flag bits {flags & ~ENTRY_FLAGS & 0xFF:#04x} are not zero")
    if ch not in (1, 2):
        out.append(f"{at}: {ch} channels")
    elif size < sampleid.HEADER or (size - sampleid.HEADER) % (2 * ch):
        out.append(f"{at}: size {size} is not 64 + whole {ch}-channel int16 frames")
    if flags & NOTPCM16 and not flags & NOHASH:
        out.append(f"{at}: NOTPCM16 without NOHASH")
    if flags & NOHASH:
        if h:
            out.append(f"{at}: NOHASH with a hash {h:#010x}")
        if not flags & NOTPCM16 and not header_flags & PENDING:
            out.append(f"{at}: NOHASH on an int16 sample, and the header is not PENDING")
    elif not h & 1:
        out.append(f"{at}: hash {h:#010x} without bit 0 (an identity has it set)")
    text = name.rstrip(b"\0")
    if b"\0" in text or any(not 0x20 <= c <= 0x7E for c in text):
        out.append(f"{at}: the name hint is not ASCII 0x20..0x7E then zeros")
    return out


def problems(b: bytes, place: int | None = None, numbers=None) -> list[str]:
    """every check of section 7 but the tie (2): [] when the sidecar in B is valid. PLACE: the place it was read
    from; NUMBERS: the registry's firmware numbers (None: not checked)"""
    try:
        sc = parse(b)
    except ValueError as e:
        return [str(e)]
    out = []
    h, e = struct.unpack_from(">H", b, 6)[0], struct.unpack_from(">H", b, 38)[0]
    if place is not None and sc.place != place:
        out.append(f"the place byte is {sc.place}, read from place {place}")
    if numbers is not None and sc.writer not in numbers:
        out.append(f"writer {sc.writer} is not a registry line")
    if sc.flags & ~HEADER_FLAGS & 0xFFFF:
        out.append(f"header flag bits {sc.flags & ~HEADER_FLAGS & 0xFFFF:#06x} are not zero")
    if not sc.flags & (POOLS | ENGINES) and sc.entries:
        out.append(f"POOLS and ENGINES both 0 with {len(sc.entries)} entries")
    if sc.layout == LAYOUT and (h != H or e != E or b[41:44] != bytes(3) or b[48:64] != bytes(16)):
        out.append("layout 1's zero bytes or sizes are not as written")
    for k in range(len(sc.entries)):
        out += _entry_problems(k, b[h + k * e:h + k * e + E], sc.flags)
    wheres = [x.where for x in sc.entries if x.where != WHERE_NONE]
    if wheres != sorted(set(wheres)) or any(x.where == WHERE_NONE for x in sc.entries[:len(wheres)]):
        out.append("order: the entries with a `where` are not first, ascending and once each")
    rest = [(x.hash, x.size) for x in sc.entries if x.where == WHERE_NONE]
    if rest != sorted(rest):
        out.append("order: the entries without a `where` are not by (hash, size)")
    return out
