"""The stock-base check's table (guest.check_stock_base; docs/protocol-7d03.md 6): the CRC-32 of each whole 512-byte
sector of stock Digitone II OS 1.12's MAIN OS, unpacked with the kit's own unpacker. Only the CRCs are kept (25 KB, no
byte of Elektron's OS): a firmware built on stock 1.12 keeps most of those sectors as they are.

    python3 -m mtkit.stockbase /path/Digitone_II_OS1.12.syx       (or Elektron's .zip; writes stock112_sectors.crc)
"""
from __future__ import annotations

import pathlib
import struct
import sys

from . import guest as G
from .syx import crc32, read_file


def table(image: bytes) -> bytes:
    if len(image) != G.STOCK_MAIN_LEN:
        raise ValueError(f"MAIN OS is {len(image):,} B, not stock 1.12's {G.STOCK_MAIN_LEN:,}")
    return b"".join(struct.pack(">I", crc32(image[512 * i:512 * i + 512])) for i in range(G.STOCK_SECTORS))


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
    G.STOCK_TABLE.write_bytes(table(fw.image))
    print(f"wrote {G.STOCK_TABLE.name}: {G.STOCK_SECTORS} sector CRCs")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
