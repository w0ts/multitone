"""The shared REMOTE CONTROL sector (spec/remote-control.md; kit/csrc/multitone/remote.c)."""
from __future__ import annotations

import binascii
import struct

SECTOR, MAGIC, VERSION = 0x4D80D0, 0x4D545243, 1      # 'MTRC'
NEVER, ON, OFF = 0, 1, 2


def parse(sector: bytes) -> tuple[int, int]:
    """(the version, 0 when there is none or it does not check; the value, NEVER unless version 1 says ON or OFF)"""
    magic, version, value = struct.unpack_from(">III", sector)
    if len(sector) != 512 or magic != MAGIC or binascii.crc32(sector[:508]) != struct.unpack_from(">I", sector, 508)[0]:
        return 0, NEVER
    return version, value if version == VERSION and value in (ON, OFF) else NEVER


def make(value: int, old: bytes = b"", version: int = VERSION) -> bytes:
    """the sector with VALUE; OLD, one that checks: its bytes from 12 on are kept"""
    if value not in (NEVER, ON, OFF):
        raise ValueError(f"no value {value}")
    rest = old[12:508] if old and parse(old)[0] == VERSION else bytes(496)
    body = struct.pack(">III", MAGIC, version, value) + rest
    return body + struct.pack(">I", binascii.crc32(body))


def effective(sector: bytes | None, own: bool, guest: bool) -> bool:
    """REMOTE CONTROL of a firmware (GUEST: booted from a slot by the kernel); SECTOR None: it cannot be read"""
    value = parse(sector)[1] if guest and sector is not None else NEVER
    return own if value == NEVER else value == ON
