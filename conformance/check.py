#!/usr/bin/env python3
"""Check a Digitone II firmware file against what Multitone needs from a guest, and against its registry line.

    python3 conformance/check.py FIRMWARE.syx [--stock Digitone_II_OS1.12.syx] [--registry registry/firmwares.txt]

(a .zip holding one .syx works too). --registry also reads the build's MTFW descriptor (spec/identity.md) and checks
it, and the build's RAM use, against its own line (registry/firmwares.txt, with formats.txt beside it).

Prints one line per check (PASS, FAIL or INFO) and exits 0 when nothing failed, 1 when a check failed, 2 when a file
cannot be read. Writes nothing. Python 3.9+, standard library only. What each check means: site/protocol.html.
"""
from __future__ import annotations

import argparse
import pathlib
import sys

KIT = pathlib.Path(__file__).resolve().parent


def main(argv: list[str]) -> int:
    sys.path.insert(0, str(KIT))            # the kit's own package (mtkit), beside this script
    from mtkit.guest import FAIL, run
    from mtkit.member import check_registry
    from mtkit.registry import RegistryError, load
    from mtkit.syx import read_file
    ap = argparse.ArgumentParser(description="Check a firmware .syx as a Multitone guest.")
    ap.add_argument("firmware", type=pathlib.Path, help="the firmware .syx")
    ap.add_argument("--stock", type=pathlib.Path, help="Elektron's Digitone_II_OS1.12.syx (for the start-up compare)")
    ap.add_argument("--registry", type=pathlib.Path, metavar="FIRMWARES_TXT",
                    help="registry/firmwares.txt: check the build against its own line")
    a = ap.parse_args(argv)
    try:
        raw = read_file(a.firmware)
        stock = read_file(a.stock) if a.stock else None
        reg = load(a.registry.parent) if a.registry else None
    except (OSError, ValueError, RegistryError) as e:
        print(f"FAIL  read      {e}")
        return 2
    results = run(raw, stock, (lambda img: check_registry(img, reg)) if reg is not None else None)
    for r in results:
        print(f"{r.status:<5} {r.check:<15} {r.text}")
    failed = sum(r.status == FAIL for r in results)
    stage1 = any(r.check == "stage1" and "is a Multitone stage 1" in r.text for r in results)
    print(f"\n{a.firmware.name}: " + (f"{failed} check(s) FAILED" if failed else "every check passed")
          + (" (a stage 1: for the flash, not a slot)" if stage1 else ""))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
