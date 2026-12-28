"""The stock-base tables (bases.py; guest.check_base; docs/protocol-7d03.md 6): the CRC-32 of each whole 512-byte sector
of a stock Digitone II OS's MAIN OS (1.12, 1.11), unpacked with the kit's own unpacker. Only the CRCs are kept (25 KB
each, no byte of Elektron's OS): a firmware built on a stock OS keeps most of its sectors as they are.

    python3 -m mtkit.stockbase /path/Digitone_II_OS1.12.syx   (or Elektron's .zip; writes stock112_sectors.crc)
    python3 -m mtkit.stockbase /path/Digitone_II_OS1.11.syx   (writes stock111_sectors.crc)

The stock OS is told by its MAIN OS's length (each base's main_len), never by the header's text.
"""
from __future__ import annotations

import pathlib
import struct
import sys

from . import bases as BS
from . import guest as G
from .syx import crc32, read_file


def table(image: bytes) -> tuple[BS.Base, bytes]:
    b = next((b for b in BS.BASES if len(image) == b.main_len), None)
    if b is None:
        raise ValueError(f"MAIN OS is {len(image):,} B, no stock OS's ("
                         + ", ".join(f"{x.name}: {x.main_len:,}" for x in BS.BASES) + ")")
    return b, b"".join(struct.pack(">I", crc32(image[512 * i:512 * i + 512])) for i in range(b.sectors))


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        print(__doc__)
        return 2
    fw = G.Firmware(read_file(pathlib.Path(argv[0])))
    G.check_file(fw)
    if fw.cont is None:
        raise SystemExit("not a firmware file")
    G.check_main_os(fw)
    if fw.image is None:
        raise SystemExit("its MAIN OS does not unpack")
    b, t = table(fw.image)
    b.table.write_bytes(t)
    print(f"wrote {b.table.name}: {b.sectors} sector CRCs of stock {b.name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
