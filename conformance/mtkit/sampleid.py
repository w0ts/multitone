"""A sample's identity, the Multitone standard (spec/sample-identity.md): the Digitakt II's own.

    hash = lookup3(H64 || PCM || 16 zero bytes) | 1      size = 64 + PCM bytes

H64 is the 64-byte DT2 sample header, PCM the interleaved int16 frames, big-endian. lookup3 is Bob Jenkins' public
domain lookup3.c over big-endian 32-bit words (its `hashbig`), with every state word set to 0x43FA243A
(0xDEADBEEF + 0x654C654B, "eLeK") and NO length term; a message of 0 bytes returns c without the final mix (never the
case here: a sample's message is at least 80 bytes). Bit 0 of the result is set: it says "hashed".

The reference for the C (dn2-wishes csrc/mtdata/lookup3_dt2.c) and the JS (site/manager/sampleid.js). Standard
library only.
"""
from __future__ import annotations

import struct
from typing import Iterable

M32 = 0xFFFFFFFF
STATE = 0x43FA243A                  # a = b = c at the start: (0xDEADBEEF + 0x654C654B) & M32
HEADER = 64                         # H64
TRAILER = 16                        # the 16 zero bytes after the frames
RATE = 48000
LOOP_NONE = 0x7F                    # the header's loop type: 0x7F no loop, 0x00 forward (MIDI SDS)
H64 = struct.Struct(">BBHIIIIB3x40x")


def _rot(x: int, k: int) -> int:
    return (x << k | x >> (32 - k)) & M32


def _mix(a: int, b: int, c: int) -> tuple[int, int, int]:
    a = (a - c) & M32; a ^= _rot(c, 4);  c = (c + b) & M32
    b = (b - a) & M32; b ^= _rot(a, 6);  a = (a + c) & M32
    c = (c - b) & M32; c ^= _rot(b, 8);  b = (b + a) & M32
    a = (a - c) & M32; a ^= _rot(c, 16); c = (c + b) & M32
    b = (b - a) & M32; b ^= _rot(a, 19); a = (a + c) & M32
    c = (c - b) & M32; c ^= _rot(b, 4);  b = (b + a) & M32
    return a, b, c


def _final(a: int, b: int, c: int) -> int:
    c ^= b; c = (c - _rot(b, 14)) & M32
    a ^= c; a = (a - _rot(c, 11)) & M32
    b ^= a; b = (b - _rot(a, 25)) & M32
    c ^= b; c = (c - _rot(b, 16)) & M32
    a ^= c; a = (a - _rot(c, 4)) & M32
    b ^= a; b = (b - _rot(a, 14)) & M32
    c ^= b; c = (c - _rot(b, 24)) & M32
    return c


class Lookup3:
    """the streaming form, as the DT2 runs it: feed any pieces (a 64 KiB chunk, a sector), then value().

    Twelve bytes are always held back until more arrive, so the last 1..12 bytes go through the tail and final(),
    whatever the pieces were; only a message of 0 bytes returns c unmixed."""

    def __init__(self, state: int = STATE):
        self.a = self.b = self.c = state & M32
        self.held = b""
        self.length = 0

    def update(self, data: bytes) -> "Lookup3":
        buf = self.held + bytes(data)
        self.length += len(data)
        whole = max(0, (len(buf) - 1) // 12) * 12          # keep 1..12 bytes back (0 only when nothing came)
        a, b, c = self.a, self.b, self.c
        for off in range(0, whole, 12):
            k0, k1, k2 = struct.unpack_from(">III", buf, off)
            a, b, c = _mix((a + k0) & M32, (b + k1) & M32, (c + k2) & M32)
        self.a, self.b, self.c, self.held = a, b, c, buf[whole:]
        return self

    def value(self) -> int:
        """lookup3 of everything fed so far (bit 0 as it comes: the identity's `| 1` is identity()'s)"""
        if not self.held:
            return self.c
        k0, k1, k2 = struct.unpack(">III", self.held.ljust(12, b"\0"))
        return _final((self.a + k0) & M32, (self.b + k1) & M32, (self.c + k2) & M32)


def lookup3(data: bytes, state: int = STATE) -> int:
    return Lookup3(state).update(data).value()


def header(channels: int, pcm_bytes: int, loop_start: int = 0, loop_end: int = 0, loop_type: int = LOOP_NONE,
           rate: int = RATE) -> bytes:
    """H64: type 0, stereo = channels - 1, PCM byte count, rate, loop start, loop end, loop type; the rest zero.
    The defaults are what the DT2's own recorder writes (loop 0..0, no loop)."""
    if channels not in (1, 2):
        raise ValueError(f"channels {channels}: 1 or 2")
    if pcm_bytes < 0 or pcm_bytes % (2 * channels):
        raise ValueError(f"{pcm_bytes} PCM bytes: not whole {channels}-channel int16 frames")
    return H64.pack(0, channels - 1, 0, pcm_bytes, rate, loop_start & M32, loop_end & M32, loop_type & 0xFF)


def identity(pcm_be: bytes, channels: int, loop_start: int = 0, loop_end: int = 0,
             loop_type: int = LOOP_NONE) -> tuple[int, int]:
    """(hash, size) of the interleaved big-endian int16 frames PCM_BE"""
    h = Lookup3().update(header(channels, len(pcm_be), loop_start, loop_end, loop_type))
    h.update(pcm_be).update(bytes(TRAILER))
    return h.value() | 1, HEADER + len(pcm_be)


def identity_of_file(data: bytes) -> tuple[int, int]:
    """(hash, size) of a whole DT2 sample file (H64, the frames, the 16-byte trailer), as the DT2 hashes it"""
    if len(data) < HEADER + TRAILER:
        raise ValueError(f"{len(data)} bytes: a sample file has at least {HEADER + TRAILER}")
    return lookup3(data) | 1, len(data) - TRAILER


def pcm_be(samples: Iterable[int]) -> bytes:
    """interleaved int16 values -> the big-endian bytes the identity hashes"""
    vals = list(samples)
    return struct.pack(f">{len(vals)}h", *vals)


def pcm_be_from_le(pcm_le: bytes) -> bytes:
    """little-endian int16 bytes (a WAV's data chunk) -> big-endian"""
    if len(pcm_le) % 2:
        raise ValueError("odd PCM byte count")
    out = bytearray(pcm_le)
    out[0::2], out[1::2] = pcm_le[1::2], pcm_le[0::2]
    return bytes(out)
