#!/usr/bin/env python3
"""Check a Digitone II firmware file against what Multitone needs from a guest and against its registry line, or a
+Drive image against Multitone's record formats.

    python3 conformance/check.py FIRMWARE.syx [--registry registry/firmwares.txt]
    python3 conformance/check.py --drive IMAGE [--base SECTOR] [--all]
    python3 conformance/check.py --boot-drive BEFORE AFTER [--declare FIRST[-LAST],...]

(a .zip holding one .syx works too). --registry also reads the build's MTFW descriptor (spec/identity.md) and checks
it, and the build's RAM use, against its own line (registry/firmwares.txt, with formats.txt beside it).

--drive reads a +Drive image (sector n at byte n x 512) or a dump starting at sector BASE, and checks the root, the
firmware slots, the stamps (MTWS), the sample sidecars (MTSP, spec/sample-sidecar.md 7: each tied to its project
slot, or stale) and the cells (DN2W) with the project stamps they carry (spec/envelope.md);
--all also lists every valid cell.

--boot-drive checks the boot rule (spec/boot-rule.md) over the +Drive images from before and after a firmware's guest
boot (sparse files, sector n at byte n x 512): sector 0 still starts with 0xBEEFBACE, stock's store (sectors
0..0x457FFF) is byte for byte as before, and nothing outside Multitone's own ranges changed; --declare lists the
sector ranges allowed to change (stock's own saves).

Prints one line per check (PASS, FAIL or INFO) and exits 0 when nothing failed, 1 when a check failed, 2 when a file
cannot be read. Writes nothing. Python 3.9+, standard library only. What each check means: site/protocol.html.
"""
from __future__ import annotations

import argparse
import pathlib
import sys

KIT = pathlib.Path(__file__).resolve().parent


def _print(results) -> int:
    for r in results:
        print(f"{r.status:<5} {r.check:<15} {r.text}")
    return sum(r.status == "FAIL" for r in results)


def _firmware(a) -> int:
    from mtkit.guest import run
    from mtkit.member import check_registry
    from mtkit.registry import RegistryError, load
    from mtkit.syx import read_file
    try:
        raw = read_file(a.firmware)
        reg = load(a.registry.parent) if a.registry else None
    except (OSError, ValueError, RegistryError) as e:
        print(f"FAIL  read      {e}")
        return 2
    results = run(raw, (lambda img: check_registry(img, reg)) if reg is not None else None)
    failed = _print(results)
    stage1 = any(r.check == "stage1" and "is a Multitone stage 1" in r.text for r in results)
    print(f"\n{a.firmware.name}: " + (f"{failed} check(s) FAILED" if failed else "every check passed")
          + (" (a stage 1: for the flash, not a slot)" if stage1 else ""))
    return 1 if failed else 0


def _drive(a) -> int:
    from mtkit.drive import FileDrive, check
    try:
        d = FileDrive(a.drive, a.base)
    except OSError as e:
        print(f"FAIL  read      {e}")
        return 2
    try:
        failed = _print(check(d, a.all))
    finally:
        d.close()
    print(f"\n{a.drive.name}: "
          + ("invalid records found (the FAIL lines)" if failed else "every record found is valid"))
    return 1 if failed else 0


def _boot_drive(a) -> int:
    from mtkit.bootcheck import check_boot, parse_ranges
    from mtkit.drive import FileDrive
    try:
        declared = parse_ranges(a.declare)
        before, after = FileDrive(a.boot_drive[0]), FileDrive(a.boot_drive[1])
    except (OSError, ValueError) as e:
        print(f"FAIL  read      {e}")
        return 2
    try:
        failed = _print(check_boot(before, after, declared))
    finally:
        before.close()
        after.close()
    print(f"\n{a.boot_drive[1].name}: " + (f"{failed} check(s) FAILED: the boot rule is broken" if failed
                                         else "the boot left stock's +Drive as it was"))
    return 1 if failed else 0


def main(argv: list[str]) -> int:
    sys.path.insert(0, str(KIT))            # the kit's own package (mtkit), beside this script
    ap = argparse.ArgumentParser(description="Check a firmware .syx as a Multitone guest, or a +Drive image.")
    ap.add_argument("firmware", type=pathlib.Path, nargs="?", help="the firmware .syx")
    ap.add_argument("--registry", type=pathlib.Path, metavar="FIRMWARES_TXT",
                    help="registry/firmwares.txt: check the build against its own line")
    ap.add_argument("--drive", type=pathlib.Path, metavar="IMAGE", help="a +Drive image or dump: check its records")
    ap.add_argument("--base", type=lambda x: int(x, 0), default=0, metavar="SECTOR",
                    help="the dump's first sector (default 0: a whole image)")
    ap.add_argument("--boot-drive", type=pathlib.Path, nargs=2, metavar=("BEFORE", "AFTER"),
                    help="the +Drive images before and after a guest boot: check the boot rule")
    ap.add_argument("--declare", default="", metavar="RANGES",
                    help="with --boot-drive: sectors allowed to change, FIRST[-LAST],... (stock's own saves)")
    ap.add_argument("--all", action="store_true", help="with --drive: list every valid cell too, and check every sample's frames")
    a = ap.parse_args(argv)
    if a.firmware is None and a.drive is None and a.boot_drive is None:
        ap.error("give a firmware file, --drive IMAGE, --boot-drive BEFORE AFTER, or a mix")
    rc = _firmware(a) if a.firmware is not None else 0
    if a.drive is not None:
        if a.firmware is not None:
            print()
        rc = max(rc, _drive(a))
    if a.boot_drive is not None:
        if a.firmware is not None or a.drive is not None:
            print()
        rc = max(rc, _boot_drive(a))
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
