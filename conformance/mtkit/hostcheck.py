"""Check what a host sent: a capture of its 7D 03 requests, replayed into the fake DN2.

Each request must be a frame the DN2 takes and get status 0; INFO must come before any BEGIN2 or ROUTE (the host reads
the protocol before it picks a format, and sends ROUTE only to protocol 3 or later); every install must end with END, and every slot written must be one stage 1
boots (checked as END leaves it). With the firmware the host sent, the slot's bytes must be the kit's own pack of it (v1 or v2).
"""
from __future__ import annotations

from . import proto as P
from . import slot as sl
from .fake_dn2 import FakeDN2
from .guest import FAIL, INFO, PASS, Result
from .syx import crc32


def _printable(name: bytes) -> bool:
    text = name.split(b"\0")[0]
    return len(text) <= 31 and all(0x20 <= c <= 0x7E for c in text) and not any(name[len(text):])


def _request_results(k: int, b: P.Body, status: int, seen_info: bool) -> list[Result]:
    what = f"message {k} ({P.NAMES.get(b.cmd, f'cmd {b.cmd}')})"
    out = []
    if b.cmd in (P.BEGIN2, P.ROUTE) and not seen_info:
        out.append(Result(FAIL, "order", f"{what}: {P.NAMES[b.cmd]} before any INFO (read the protocol first: section 2)"))
    if b.cmd == P.ROUTE and len(b.args) >= 4 and b.args[3] & P.ROOT_NOBS:
        out.append(Result(FAIL, "route", f"{what}: bit 0 set, the route without the reset, withdrawn 2026-11-27 "
                                         "(a receiver refuses it)"))
    if b.cmd in (P.BEGIN, P.BEGIN2) and len(b.args) >= 48 and not _printable(b.args[16:48]):
        out.append(Result(FAIL, "name", f"{what}: the name is not printable ASCII, 31 characters, NUL-padded"))
    if status != P.OK:
        out.append(Result(FAIL, "status", f"{what}: status {status} from the DN2"))
    return out


def _slot_results(dn2: FakeDN2, n: int, cont: bytes | None) -> list[Result]:
    h = dn2.header(n)
    if not h.version:
        return [Result(FAIL, "slot", f"slot {n}: no header stage 1 takes ({h.why})")]
    payload = dn2.payload(n, h.length)
    if crc32(payload) != h.crc:
        return [Result(FAIL, "slot", f"slot {n}: the payload's CRC differs from the header's")]
    if h.version == 2 and sl.unpack_v2(h, payload) is None:
        return [Result(FAIL, "slot", f"slot {n}: format v2, the image or a range CRC differs")]
    out = [Result(PASS, "slot", f"slot {n}: format v{h.version}, '{h.name}', {h.length:,} B; stage 1 boots it")]
    if cont is not None:
        want = cont if h.version == 1 else sl.slot_v2(cont).payload
        same = payload == want
        out.append(Result(PASS if same else FAIL, "same",
                          f"slot {n}: {'the same bytes as' if same else 'NOT the same bytes as'} the kit's v{h.version} pack of the firmware"))
    return out


def replay(messages: list[bytes], cont: bytes | None = None, proto: int = P.PROTO) -> list[Result]:
    """PROTO: the receiver replayed against (4: the install checks; a host that sends format v1 to it fails)"""
    dn2 = FakeDN2(proto=proto)
    out: list[Result] = []
    seen_info, last_seq = False, None
    for k, msg in enumerate(messages, 1):
        why = P.frame_error(msg)
        if why:
            out.append(Result(FAIL, "frame", f"message {k}: the DN2 ignores it: {why}"))
            continue
        b = P.parse_request(msg)
        if b.seq == last_seq:
            out.append(Result(INFO, "seq", f"message {k}: the same seq as the message before ({b.seq:#06x})"))
        last_seq = b.seq
        open_slot = dn2.rx.slot if dn2.rx else None
        rep = P.parse_reply(dn2.handle(msg))
        out += _request_results(k, b, rep.status, seen_info)
        seen_info |= b.cmd == P.INFO
        if b.cmd == P.END and rep.status == P.OK:
            out += _slot_results(dn2, open_slot, cont)          # the slot as END left it
    if dn2.rx is not None:
        out.append(Result(FAIL, "end", f"an install into slot {dn2.rx.slot} was left open (no END)"))
    if not any(r.status == FAIL for r in out):
        out.insert(0, Result(PASS, "requests", f"{len(messages)} requests, every one taken with status 0"))
    return out
