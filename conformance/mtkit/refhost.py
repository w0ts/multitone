"""A reference host for the 7D 03 protocol: the order of messages a page or tool sends (docs/protocol-7d03.md).

Its transport is any function that takes a request and returns the reply (or None: lost). Used by the kit's
tests against the fake DN2, and readable as an example: INFO first, BEGIN or BEGIN2, WRITE sector by sector, END;
INFO before ROUTE too (protocol 3 and later only).
"""
from __future__ import annotations

from typing import Callable

from . import proto as P
from . import slot as sl
from .syx import be32, crc32

Transport = Callable[[bytes], "bytes | None"]


class HostError(Exception):
    pass


class Host:
    def __init__(self, transport: Transport, tries: int = 4) -> None:
        self.t, self.tries, self.seq = transport, tries, 0

    def ask(self, cmd: int, args: bytes = b"") -> P.Reply:
        """one request, a new seq each try; the reply is taken only when its seq and cmd match"""
        for _ in range(self.tries):
            self.seq = (self.seq + 1) & 0xFFFF
            r = self.t(P.request(self.seq, cmd, args))
            rep = P.parse_reply(r) if r else None
            if rep and rep.seq == self.seq and rep.cmd == cmd:
                return rep
            if cmd in (P.BEGIN, P.BEGIN2, P.END):        # never sent again (section 1)
                break
        raise HostError(f"{P.NAMES.get(cmd, cmd)}: no reply")

    def info(self) -> dict[str, int]:
        r = self.ask(P.INFO)
        keys = ("proto", "receiving", "rx_slot", "next", "pick", "pending", "tries", "booted_as_guest", "slots",
                "health_state", "health_calls", "root_flags")      # (root_flags: protocol 3)
        if r.status != P.OK or len(r.data) < 36:
            raise HostError(f"INFO: status {r.status}")
        return {k: be32(r.data, 4 * i) for i, k in enumerate(keys) if 4 * i + 4 <= len(r.data)}

    def install(self, cont: bytes, n: int, name: str, fmt: int | None = None) -> int:
        """the container into slot n; format v2 when the receiver speaks protocol 2 (or fmt says so)"""
        proto = self.info()["proto"]
        fmt = fmt or (2 if proto >= 2 else 1)
        head = P.u32(n)
        if fmt == 2:
            s2 = sl.slot_v2(cont)
            payload = s2.payload
            rr = list(s2.ranges) + [(0, 0, 0)] * (sl.RANGES - len(s2.ranges))
            args = (head + P.u32(len(payload)) + P.u32(crc32(payload)) + P.u32(sl.BASE) + sl.name_bytes(name)
                    + P.u32(s2.img_len) + P.u32(s2.img_crc) + P.u32(len(s2.ranges))
                    + b"".join(P.u32(v) for r in rr for v in r))
            r = self.ask(P.BEGIN2, args)
        else:
            payload = cont
            r = self.ask(P.BEGIN, head + P.u32(len(cont)) + P.u32(crc32(cont)) + P.u32(sl.BASE) + sl.name_bytes(name))
        if r.status != P.OK:
            why = be32(r.data, 0) if len(r.data) >= 4 else 0
            raise HostError(f"BEGIN: status {r.status}, reason {why:#06x}")
        for off in range(0, len(payload), P.SECTOR):
            r = self.ask(P.WRITE, P.u32(off) + payload[off:off + P.SECTOR])
            if r.status != P.OK:
                raise HostError(f"WRITE {off:#x}: status {r.status}")
        r = self.ask(P.END)
        if r.status != P.OK:
            why = be32(r.data, 4) if len(r.data) >= 8 else 0          # (protocol 4: the reason word, 2.8)
            raise HostError(f"END: status {r.status}, CRC read back {be32(r.data, 0):08x}, reason {why:#06x}")
        return fmt

    def pick(self, n: int) -> int:
        return self.ask(P.PICK, P.u32(n)).status

    def forget(self, n: int) -> int:
        return self.ask(P.FORGET, P.u32(n)).status

    def route(self, flags: int = 0) -> int:
        """ROUTE with FLAGS: 0 the reset route (the only route since 2026-11-27: a receiver refuses bit 0, the
        route without the reset). INFO first: a receiver below protocol 3 has no ROUTE, and the host does not send
        it (HostError)."""
        proto = self.info()["proto"]
        if proto < P.ROUTE_MIN:
            raise HostError(f"ROUTE: the receiver speaks protocol {proto} (ROUTE needs {P.ROUTE_MIN})")
        return self.ask(P.ROUTE, P.u32(flags)).status

    def restart(self) -> int:
        """RESTART (protocol 3): the DN2 restarts; refused unless REMOTE CONTROL is on. For debugging only."""
        proto = self.info()["proto"]
        if proto < P.ROUTE_MIN:
            raise HostError(f"RESTART: the receiver speaks protocol {proto} (RESTART needs {P.ROUTE_MIN})")
        return self.ask(P.RESTART).status

    def slot(self, n: int) -> sl.Header:
        r = self.ask(P.SLOT, P.u32(n))
        if r.status != P.OK:
            raise HostError(f"SLOT {n}: status {r.status}")
        return sl.parse_header(r.data)
