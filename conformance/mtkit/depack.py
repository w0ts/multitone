"""Stage 1's MAIN OS reader and its bounded depacker, in Python.

Ported from Wishes' scripts/mt_slot.py (branch claude/mt-testA), which follows stage1.c main_os() and depack.S
mt1_depack step for step. A firmware whose MAIN OS fails here is refused by stage 1 too.
"""
from __future__ import annotations

from .syx import be32

IMAGE = 0x40000400              # mt.h MT_IMAGE: where MAIN OS runs
IMG_MIN = 0x00100000            # mt.h MT_IMG_MIN
IMG_MAX = 0x00500000            # s1.h MT1_IMG_MAX (5 MiB since stage 1 1.3.0; 4 MiB until 1.2.x)
GAMMA_MAX = 0x02000000
BIAS, REUSE, FAR = 767, 2, 3328


def main_os(c: bytes) -> tuple[bytes, int, int] | None:
    """stage1.c main_os(): the container -> (section 3's stream, its offset in c, its stored length), or None"""
    if len(c) < 0x20 or be32(c, 0) != 0x454C4533:
        return None
    count = be32(c, 0x1C)
    if count == 0 or count > 16 or 0x20 + 16 * count > len(c):
        return None
    for k in range(count):
        e = 0x20 + 16 * k
        sid, off, stored, dest = (be32(c, e + 4 * i) for i in range(4))
        if sid != 3:
            continue
        if dest != IMAGE or stored < 8 or off > len(c) or stored > len(c) - off:
            return None
        n, total = be32(c, off), be32(c, off + 4)
        if n > stored - 8:
            return None
        stream = c[off + 8:off + 8 + n]
        if sum(stream) & 0xFFFFFFFF != total:
            return None
        return stream, off, stored
    return None


class _Fail(Exception):
    pass


class _Bits:
    def __init__(self, src: bytes) -> None:
        self.src, self.p, self.tag, self.left = src, 0, 0, 0

    def byte(self) -> int:
        if self.p >= len(self.src):
            raise _Fail
        v = self.src[self.p]
        self.p += 1
        return v

    def bit(self) -> int:
        if self.left == 0:
            self.tag, self.left = self.byte(), 8
        self.left -= 1
        return (self.tag >> self.left) & 1

    def gamma(self) -> int:
        v = 1
        while True:
            v = (v << 1) | self.bit()
            if self.bit():
                return v
            if v > GAMMA_MAX:
                raise _Fail


def _copy(out: bytearray, off: int, n: int, out_max: int) -> None:
    if off == 0 or off > len(out) or n > out_max - len(out):
        raise _Fail
    if off >= n:
        at = len(out) - off
        out += out[at:at + n]
    else:                                   # overlapping copies run forward, byte by byte
        for _ in range(n):
            out.append(out[-off])


def depack(src: bytes, out_max: int = IMG_MAX) -> bytes | None:
    """depack.S mt1_depack, bounded: the output, or None where depack.S returns 0 (a byte past the stream, output past
    out_max, a gamma over 0x02000000, an offset of 0 or before the output, an end marker not at the stream's end)"""
    r = _Bits(src)
    out = bytearray()
    last = 1
    try:
        while True:
            if r.bit():
                v = r.byte()
                if len(out) >= out_max:
                    raise _Fail
                out.append(v)
                continue
            g = r.gamma()
            if g == REUSE:
                off = last
            else:
                raw = ((g << 8) + r.byte()) & 0xFFFFFFFF
                if raw == BIAS:
                    return bytes(out) if r.p == len(src) else None
                off = last = (raw - BIAS) & 0xFFFFFFFF
            n = 2 * r.bit()
            n += r.bit()
            if n == 0:
                n = r.gamma() + 2
            if off > FAR:
                n += 1
            _copy(out, off, n + 1, out_max)
    except _Fail:
        return None
