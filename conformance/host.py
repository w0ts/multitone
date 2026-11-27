#!/usr/bin/env python3
"""Test a 7D 03 HOST (a page or a tool that installs firmwares into Multitone's slots) without a DN2.

    python3 conformance/host.py replay CAPTURE.syx [--firmware FIRMWARE.syx]
        CAPTURE: the SysEx your host sent, one message after the other (e.g. saved from a MIDI monitor).
        Each request goes to a fake DN2 built from docs/protocol-7d03.md; prints PASS/FAIL/INFO lines.
    python3 conformance/host.py serve [--no-drive]
        A fake DN2 on stdin/stdout: one request a line (hex), one reply a line (hex; an empty line: no reply).
    python3 conformance/host.py demo FIRMWARE.syx [--capture OUT.syx]
        The kit's reference host installs FIRMWARE in formats v1 and v2, picks it, forgets it and sets the reset route
        (ROUTE 0; ROUTE 1, the route without the reset, must be refused: withdrawn 2026-11-27), against the fake;
        --capture writes what it sent: a capture that passes 'replay', to compare with your own.

Exit 0 when nothing failed, 1 when a check failed, 2 when a file cannot be read.
"""
from __future__ import annotations

import argparse
import pathlib
import sys

KIT = pathlib.Path(__file__).resolve().parent


def _container(path: pathlib.Path) -> bytes:
    from mtkit.syx import container, decode, read_file
    return container(decode(read_file(path)).data).data


def cmd_replay(a: argparse.Namespace) -> int:
    from mtkit import proto
    from mtkit.guest import FAIL
    from mtkit.hostcheck import replay
    msgs = proto.split(a.capture.read_bytes())
    cont = _container(a.firmware) if a.firmware else None
    results = replay(msgs, cont)
    for r in results:
        print(f"{r.status:<5} {r.check:<9} {r.text}")
    failed = sum(r.status == FAIL for r in results)
    print(f"\n{a.capture.name}: " + (f"{failed} check(s) FAILED" if failed else "every check passed"))
    return 1 if failed else 0


def cmd_serve(a: argparse.Namespace) -> int:
    from mtkit.fake_dn2 import FakeDN2
    dn2 = FakeDN2(ready=not a.no_drive)
    for line in sys.stdin:
        try:
            msg = bytes.fromhex(line.strip())
        except ValueError:
            print("")
            continue
        rep = dn2.handle(msg)
        print(rep.hex(" ").upper() if rep else "", flush=True)
    return 0


def cmd_demo(a: argparse.Namespace) -> int:
    from mtkit.fake_dn2 import FakeDN2
    from mtkit.refhost import Host
    cont = _container(a.firmware)
    dn2, sent = FakeDN2(), []

    def transport(msg: bytes) -> bytes | None:
        sent.append(msg)
        return dn2.handle(msg)

    host = Host(transport)
    for n, fmt in ((1, 1), (2, 2)):
        host.install(cont, n, a.firmware.stem[:31], fmt)
        h = host.slot(n)
        print(f"PASS  install   slot {n}: format v{h.version}, {h.length:,} B, '{h.name}'")
    print(f"{'PASS' if host.pick(2) == 0 else 'FAIL'}  pick      slot 2 picked (INFO pick {host.info()['pick']})")
    print(f"{'PASS' if host.forget(2) == 0 else 'FAIL'}  forget    slot 2 forgotten (INFO pick {host.info()['pick']})")
    other = Host(FakeDN2().handle)          # (a second fake: ROUTE 1 is not in the capture, which must replay clean)
    st, flags = other.route(1), other.info()["root_flags"]
    ok = st == 1 and flags == 0
    print(f"{'PASS' if ok else 'FAIL'}  route     ROUTE 1 (without the reset, withdrawn 2026-11-27) refused, "
          f"status {st}, INFO root flags {flags:#x}")
    st, flags = host.route(0), host.info()["root_flags"]
    ok = st == 0 and flags == 0
    print(f"{'PASS' if ok else 'FAIL'}  route     ROUTE 0 (the reset route) status {st}, INFO root flags {flags:#x}")
    print(f"INFO  sent      {len(sent)} requests")
    if a.capture:
        a.capture.write_bytes(b"".join(sent))
        print(f"INFO  capture   written to {a.capture}")
    return 0


def main(argv: list[str]) -> int:
    sys.path.insert(0, str(KIT))            # the kit's own package (mtkit), beside this script
    ap = argparse.ArgumentParser(description="Test a 7D 03 host against a fake DN2.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("replay", help="check a capture of what your host sent")
    p.add_argument("capture", type=pathlib.Path)
    p.add_argument("--firmware", type=pathlib.Path, help="the firmware the capture installs")
    p = sub.add_parser("serve", help="a fake DN2 on stdin/stdout, hex lines")
    p.add_argument("--no-drive", action="store_true", help="answer status 4 (no +Drive) to everything")
    p = sub.add_parser("demo", help="the reference host against the fake DN2")
    p.add_argument("firmware", type=pathlib.Path)
    p.add_argument("--capture", type=pathlib.Path, help="write the requests sent to this file")
    a = ap.parse_args(argv)
    try:
        return {"replay": cmd_replay, "serve": cmd_serve, "demo": cmd_demo}[a.cmd](a)
    except (OSError, ValueError) as e:
        print(f"FAIL  read      {e}")
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
