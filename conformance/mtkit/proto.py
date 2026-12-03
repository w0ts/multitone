"""The 7D 03 frames (docs/protocol-7d03.md section 1): request F0 00 20 3C 7D 03 <8-in-7 of u16 seq, u8 cmd, args> F7;
reply the same with u8 cmd | 0x80, u8 status, data."""
from __future__ import annotations

import struct
from dataclasses import dataclass

from .syx import pack7, unpack7

HEADER = bytes.fromhex("F000203C7D03")
INFO, BEGIN, WRITE, END, PICK, FORGET, SLOT, BEGIN2, ROUTE, RESTART, LOCK, ERASE, ERASE_STATUS, NOTE = range(1, 15)
NAMES = {INFO: "INFO", BEGIN: "BEGIN", WRITE: "WRITE", END: "END", PICK: "PICK", FORGET: "FORGET", SLOT: "SLOT",
         BEGIN2: "BEGIN2", ROUTE: "ROUTE", RESTART: "RESTART", LOCK: "LOCK", ERASE: "ERASE",
         ERASE_STATUS: "ERASE_STATUS", NOTE: "NOTE"}
OK, REFUSED, UNKNOWN, DRIVE_ERROR, NO_DRIVE, NOT_EARLY = range(6)   # 5: ROUTE only, the jump asked and stage 1 does not decide early
MSG_MIN, MSG_MAX, BODY_MAX = 10, 692, 600
FIRST, LAST = 1, 62
SECTOR = 512
PROTO = 6                       # 2: BEGIN2; 3: ROUTE and INFO's 12th word (the root's flags); 4: the install checks;
                                # 5: LOCK (11); 6: ERASE (12), ERASE STATUS (13), INFO 16 words (dn2-wishes erase-split2.md)
ERASE_MIN = 6
CHECKS_MIN = 4                  # BEGIN refused (format v1), BEGIN / BEGIN2 / END answer a reason word (2.8)
ROUTE_MIN = 3                   # a host never sends ROUTE to a receiver below this
PAUSE = 0x8000                  # seq bit 15: pause the engine during a transfer; the reply echoes it (section 1, 2026-11-28)
SEQ_MASK = 0x7FFF               # a host counts its seq in bits 0..14
ROOT_NOBS = 0x1                 # the root's flags, bit 0: WITHDRAWN 2026-11-27 (the route without the reset wiped the +Drive);
                                # a receiver refuses ROUTE with it set, stage 1 ignores it (docs/protocol-7d03.md 2.6)


def u32(v: int) -> bytes:
    return struct.pack(">I", v & 0xFFFFFFFF)


def request(seq: int, cmd: int, args: bytes = b"") -> bytes:
    return HEADER + pack7(struct.pack(">HB", seq & 0xFFFF, cmd) + args) + b"\xF7"


def reply(seq: int, cmd: int, status: int, data: bytes = b"") -> bytes:
    return HEADER + pack7(struct.pack(">HBB", seq & 0xFFFF, cmd | 0x80, status) + data) + b"\xF7"


def frame_error(msg: bytes) -> str:
    """why the receiver ignores this message (no reply), or "" when it takes it"""
    if len(msg) < MSG_MIN:
        return f"{len(msg)} bytes, shorter than {MSG_MIN}"
    if len(msg) > MSG_MAX:
        return f"{len(msg)} bytes, longer than {MSG_MAX}"
    if msg[-1] != 0xF7:
        return "does not end with F7"
    if msg[:6] != HEADER:
        return "does not start with F0 00 20 3C 7D 03"
    if any(b & 0x80 for b in msg[1:-1]):
        return "a data byte with bit 7 set (not valid SysEx)"
    if len(unpack7(msg[6:-1])) < 3:
        return "a body shorter than 3 bytes"
    return ""


@dataclass(frozen=True)
class Body:
    seq: int
    cmd: int
    args: bytes


def parse_request(msg: bytes) -> Body | None:
    if frame_error(msg):
        return None
    b = unpack7(msg[6:-1])
    return Body((b[0] << 8) | b[1], b[2], b[3:])


@dataclass(frozen=True)
class Reply:
    seq: int
    cmd: int
    status: int
    data: bytes


def parse_reply(msg: bytes) -> Reply | None:
    if len(msg) < 8 or msg[-1] != 0xF7 or msg[:6] != HEADER:
        return None
    b = unpack7(msg[6:-1])
    if len(b) < 4 or not b[2] & 0x80:
        return None
    return Reply((b[0] << 8) | b[1], b[2] & 0x7F, b[3], b[4:])


def split(raw: bytes) -> list[bytes]:
    """a capture (SysEx messages one after the other, other bytes ignored) -> its F0..F7 messages"""
    out, i = [], 0
    while (s := raw.find(b"\xF0", i)) >= 0:
        e = raw.find(b"\xF7", s + 1)
        if e < 0:
            break
        out.append(raw[s:e + 1])
        i = e + 1
    return out
