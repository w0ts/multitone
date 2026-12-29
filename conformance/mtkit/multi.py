"""A multi-sample in one piece (spec/multi-samples.md; the format is Digiwerk's): made and read back, for the tests and check.py."""
from __future__ import annotations

import struct
from dataclasses import dataclass

MAGIC, ZONES, TRIES = b"DWM1", 512, 64
RATE_MAX, LEVEL_MAX, TRACK_MAX, TINY = 65536.0, 16.0, 16.0, 2.0 ** -126


@dataclass(frozen=True)
class Zone:
    keys: tuple[int, int] = (0, 127)
    velocities: tuple[int, int] = (0, 127)
    at: int = 0
    frames: int = 2
    rate: float = 1.0
    turn: tuple[int, int] = (0, 0)
    random: tuple[int, int] = (0, 0)
    level: float = 1.0
    loop: int | None = None
    track: float = 1.0


def build(zones: list[tuple[Zone, bytes]], name: str = "MULTI", about: bytes = b"") -> bytes:
    """each zone with its sound (16-bit little-endian frames); a zone's AT and FRAMES are worked out here"""
    table = 64 + 32 * len(zones)
    at = -(-(table + len(about)) // 512) * 512
    rows, sounds = b"", b""
    for z, body in zones:
        rows += struct.pack("<4BIIf4BfIf", z.keys[0], z.keys[1] | (z.loop is not None) << 7, *z.velocities, at + len(sounds), len(body) // 2,
                            z.rate, *z.turn, *z.random, z.level, z.loop or 0, z.track)
        sounds += body.ljust(-(-len(body) // 512) * 512, b"\0")
    head = MAGIC + struct.pack("<3I", 0, len(zones), at + len(sounds)) + name.encode()[:16].ljust(16, b"\0")
    head += (struct.pack("<2I", table, len(about)) if about else b"").ljust(32, b"\0")
    return (head + rows + about).ljust(at, b"\0") + sounds


def _fine(x: float, most: float) -> bool:
    return x == 0 or TINY <= abs(x) <= most


def read(b: bytes, size: int | None = None) -> list[Zone] | None:
    """the zones of a piece of SIZE bytes from its first bytes B, or None: not one, or one that makes no sense"""
    size = len(b) if size is None else size
    if len(b) < 96 or b[:4] != MAGIC:
        return None
    n, end = struct.unpack("<2I", b[8:16])
    table = 64 + 32 * n
    if not 1 <= n <= ZONES or end > size or table > min(len(b), end):
        return None
    out: list[Zone] = []
    for i in range(n):
        lo, hi, v0, v1, at, frames, rate, t, ts, r0, r1, level, loop, track = struct.unpack("<4BIIf4BfIf", b[64 + 32 * i:96 + 32 * i])
        if lo < (out[-1].keys[0] if out else 0) or lo > hi & 127 or v0 > v1 or v1 > 127:
            return None
        if at % 4 or not table <= at <= end or frames < 2 or 2 * frames > end - at:
            return None
        if not (0 < rate and _fine(rate, RATE_MAX) and 0 <= level and _fine(level, LEVEL_MAX) and _fine(track, TRACK_MAX)):
            return None
        out.append(Zone((lo, hi & 127), (v0, v1), at, frames, rate, (t, ts), (r0, r1), level, min(loop, frames - 2) if hi >> 7 else None, track))
    return out


def pick(zones: list[Zone], key: int, velocity: int, turn: int = 0, random: int = 0) -> int:
    """the zone a note plays, or -1"""
    held = [i for i, z in enumerate(zones) if z.keys[0] <= key <= z.keys[1]]
    fits = [i for i in held if i < held[0] + TRIES and zones[i].velocities[0] <= velocity <= zones[i].velocities[1]]
    for i in fits:
        z = zones[i]
        if (z.turn[1] < 2 or turn % z.turn[1] + 1 == z.turn[0]) and (z.random == (0, 0) or z.random[0] <= random < z.random[1]):
            return i
    return fits[0] if fits else -1
