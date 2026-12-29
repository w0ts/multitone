#!/usr/bin/env python3
"""Check Multitone's registry: registry/firmwares.txt, formats.txt, lamps.txt and foreign.txt.

    python3 registry/check.py [FOLDER]          (default: this file's folder)

Prints every fault, one a line, and exits 0 when there is none, 1 when there is one, 2 when a file cannot be read or
parsed. The rules: the files' headers, spec/data-rule.md. Runs on every pull request (.github/workflows/registry.yml).
Python 3.9+, standard library only.
"""
from __future__ import annotations

import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent


def main(argv: list[str]) -> int:
    sys.path.insert(0, str(HERE.parent / "conformance"))         # the kit's package (mtkit)
    from mtkit.registry import DEVICE_SIZES, RegistryError, ceiling, check, foreign_overlaps, load
    folder = pathlib.Path(argv[0]) if argv else HERE
    try:
        reg = load(folder)
    except (OSError, RegistryError) as e:
        print(f"FAIL  {e}")
        return 2
    faults = check(reg)
    for f in faults:
        print(f"FAIL  {f}")
    ceils = ", ".join(f"{s:,} sectors: {ceiling(s):#x}" for s in DEVICE_SIZES)
    print(f"\n{len(reg.firmwares)} firmwares, {len(reg.formats)} formats, {len(reg.lamps)} lamps, "
          f"{len(reg.foreign)} formats of firmwares that have not joined; "
          f"library ceiling {ceils}")
    for s in DEVICE_SIZES:
        for text in foreign_overlaps(reg, s):
            print(f"note  {text}")
    print(f"{len(faults)} fault(s)" if faults else "the registry is consistent")
    return 1 if faults else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
