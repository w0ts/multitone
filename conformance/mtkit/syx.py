"""A Digitone II OS file (.syx) -> its OS container (ELE3) and section table.

The transport is Elektron's block stream (the same as the page's decodeSyx in site/multitone-fw.js and Wishes'
src/dnfw/syx/transport.py):
    start marker  F0 00 20 3C <dev> 00 7F <kind> <7 B info> F7    info[0] seeds the packet checksums
    data packet   F0 00 20 3C <dev> 00 7E <block:2> <seq> <116 B 8-in-7 payload> <checksum> F7   (101 bytes each)
The container is the decoded stream from its 'ELE3' magic to the end, as it sits in the SPI NOR at 0x80000.
"""
from __future__ import annotations

import io
import pathlib
import struct
import zipfile
import zlib
from dataclasses import dataclass

ELE3 = 0x454C4533
PRODUCT_DN2 = 52                # the ELE3 product code of the Digitone II (Digitakt II: 43)
PACKET_BODY = 126
MARKER_MIN = 14


def read_file(path: pathlib.Path) -> bytes:
    """a .syx, or a .zip holding one .syx (as Elektron ships its OS files) -> the .syx bytes"""
    raw = path.read_bytes()
    if not zipfile.is_zipfile(io.BytesIO(raw)):
        return raw
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        names = [n for n in z.namelist() if n.lower().endswith(".syx") and not n.startswith("__MACOSX")]
        if len(names) != 1:
            raise ValueError(f"{path.name}: a .zip must hold exactly one .syx ({len(names)} found)")
        return z.read(names[0])


def be32(b: bytes, at: int) -> int:
    return struct.unpack_from(">I", b, at)[0]


def crc32(b: bytes) -> int:
    return zlib.crc32(b) & 0xFFFFFFFF


def unpack7(src: bytes) -> bytes:
    """8-in-7: a leading byte, then up to 7 bytes; data byte k takes bit (6 - k) of the leading byte"""
    out = bytearray()
    for i in range(0, len(src), 8):
        top = src[i]
        for k, v in enumerate(src[i + 1:i + 8]):
            out.append(v | (0x80 if top & (0x40 >> k) else 0))
    return bytes(out)


def pack7(src: bytes) -> bytes:
    out = bytearray()
    for i in range(0, len(src), 7):
        group = src[i:i + 7]
        out.append(sum(0x40 >> k for k, v in enumerate(group) if v & 0x80))
        out += bytes(v & 0x7F for v in group)
    return bytes(out)


def _bodies(raw: bytes) -> list[bytes]:
    out, i = [], 0
    while True:
        s = raw.find(b"\xF0", i)
        if s < 0:
            return out
        e = raw.find(b"\xF7", s + 1)
        if e < 0:
            return out
        out.append(raw[s + 1:e])
        i = e + 1


@dataclass(frozen=True)
class Stream:
    data: bytes
    packets: int
    bad: int                    # data packets whose checksum is wrong


def decode(raw: bytes) -> Stream:
    """the .syx -> the decoded stream; ValueError when it has no start marker (not an Elektron OS file)"""
    bodies = _bodies(raw)
    base = next((b[7] for b in bodies if len(b) >= MARKER_MIN and b[5] == 0x7F), None)
    if base is None:
        raise ValueError("no SysEx start marker: not an Elektron OS file")
    data, packets, bad = bytearray(), 0, 0
    for b in bodies:
        if len(b) != PACKET_BODY or b[5] != 0x7E:
            continue
        packets += 1
        data += unpack7(b[9:125])
        acc = sum(b[6 + i] ^ ((base + i) & 0xFF) for i in range(119))
        if (base + acc) & 0x7F != b[125]:
            bad += 1
    return Stream(bytes(data), packets, bad)


@dataclass(frozen=True)
class Section:
    sid: int
    off: int
    stored: int
    dest: int


@dataclass(frozen=True)
class Container:
    data: bytes                 # from the ELE3 magic to the end of the stream
    product: int
    build: str
    version: str
    sections: tuple[Section, ...]

    def section(self, sid: int) -> Section | None:
        return next((s for s in self.sections if s.sid == sid), None)


def _text(b: bytes, start: int, end: int) -> str:
    """the header's text field (the page's text()): the first run of [0-9A-Za-z.] in b[start:end]"""
    ok = set(b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz.")
    i = start
    while i < end and b[i] not in ok:
        i += 1
    j = i
    while j < end and b[j] in ok:
        j += 1
    return b[i:j].decode("ascii")


def container(stream: bytes) -> Container:
    """the decoded stream -> its container; ValueError when there is none or its table is not plausible"""
    at = stream.find(b"ELE3")
    if at < 0:
        raise ValueError("no ELE3 container in the file")
    c = stream[at:]
    if len(c) < 0x20:
        raise ValueError("the container is shorter than its header")
    count = be32(c, 0x1C)
    if not 0 < count <= 16 or 0x20 + 16 * count > len(c):
        raise ValueError(f"an implausible section count ({count})")
    secs = tuple(Section(*struct.unpack_from(">4I", c, 0x20 + 16 * k)) for k in range(count))
    return Container(c, be32(c, 4), _text(c, 0x08, 0x13), _text(c, 0x13, 0x1C), secs)
