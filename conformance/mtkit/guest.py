"""The guest checks: what Multitone's stage 1 and kernel need from a firmware file, checked on the file alone.

Sources (Wishes repository, branch claude/mt-testA): csrc/multitone/kernel.c (vers[]: the two sites, the entry
check), s1.h and mt.h (the limits, the RAM), stage1.c / scripts/mt_slot.py (main_os, depack); this repository's
docs/protocol-7d03.md (the slot formats) and site/multitone-fw.js (stage 1 detection).
"""
from __future__ import annotations

import pathlib
import struct
from dataclasses import dataclass
from typing import Callable

from . import slot as sl
from .depack import IMAGE, IMG_MAX, IMG_MIN, depack, main_os
from .syx import PRODUCT_DN2, Container, be32, container, crc32, decode

PASS, FAIL, INFO = "PASS", "FAIL", "INFO"

STOCK_MAIN_LEN = 3196288        # stock 1.12's MAIN OS, unpacked
# kernel.c vers[] for base 0x0112 and csrc/multitone/fgsites.h (the Wishes repository; docs/design/multitone/
# format-guard.md 9.2): the sites the kernel patches in a guest -- the SPI NOR read routine's entry (R1), OsUpgradeStart's
# job call (U) and the boot task's +Drive state call with its whole format decision (FG: the kernel's jsr mt_fg_state at
# 0x4002ED5E, the format guard)
SITES = (
    ("R1", "the SPI NOR read routine's entry", 0x401353AE, bytes.fromhex("4FEFFFF448D7040C")),
    ("U", "OsUpgradeStart's job call", 0x4012681C, bytes.fromhex("4EB940129C56")),
    ("FG", "the boot task's +Drive state call and its format decision", 0x4002ED56,
     bytes.fromhex("4EB94018E0A82F004EB94012D484588F7201B280670E2A3940287A600805000467000E6878017A01")),
)
# the stock code the format guard relies on in a guest (fgsites.h ANCHOR 1..6): the flags word's store, MT_READY's
# setter and its test, the state routine mt_fg_state calls, the boot job's FORMAT and factory content calls
ANCHORS = (
    (1, "the start-up's store of the bootstrap's flags word (0x40287A60)", 0x400004E8,
     bytes.fromhex("41EF000423D040287A60")),
    (2, "the eMMC init's store of MT_READY (0x4461C68C)", 0x4012C3AE, bytes.fromhex("4461C6B0720123C14461C68C")),
    (3, "the test of MT_READY before the mount", 0x4012C48C, bytes.fromhex("4AB94461C68C56C071004480")),
    (4, "MmcFs's state routine (0x4012D484)", 0x4012D484, bytes.fromhex("4FEFFFEC48D7040C207C0001E030246F")),
    (5, "the boot job's FORMAT call", 0x4002EB40, bytes.fromhex("4EB94012F612")),
    (6, "the boot job's factory content call", 0x4002EBB2, bytes.fromhex("4EB94012F8E8")),
)
FORMAT_FN, FACTORY_FN = 0x4012F612, 0x4012F8E8       # stock's store writers (absolute calls: 2 and 1 in stock 1.12)
STOCK_CALLS = {FORMAT_FN: 2, FACTORY_FN: 1}
STOCK_SECTORS = 6242                                 # whole 512-byte sectors of stock 1.12's MAIN OS
STOCK_TABLE = pathlib.Path(__file__).with_name("stock112_sectors.crc")   # their CRC-32s (stockbase.py; no OS bytes)
STOCK_SHARE = 0.5                                    # a guest keeps at least half of them
# the receiver's reason words (protocol 4, docs/protocol-7d03.md 2.8): code << 8 | index
R_V1, R_HEADER, R_PRODUCT, R_VERSION, R_ENTRY, R_SITE, R_ANCHOR, R_RAM, R_SLOT, R_BASE, R_ROOM = range(1, 12)
VERSION_TEXT = bytes.fromhex("20312E313200000000")   # the container header's 0x13..0x1C: " 1.12"
MT_RAM = (0x47800000, 0x47F10000)        # mt.h: the window, then the kernel (code, data, the mark)
MT_LOAD = 0x47F00000
MAGIC_HEAD = b"MTKT"
SYSEX_7D03 = bytes.fromhex("F000203C7D03")


@dataclass(frozen=True)
class Result:
    status: str                 # PASS, FAIL or INFO
    check: str                  # a short id
    text: str                   # one plain line


@dataclass
class Firmware:
    raw: bytes
    cont: Container | None = None
    image: bytes | None = None


def _at(img: bytes, va: int, n: int) -> bytes:
    return img[va - IMAGE:va - IMAGE + n]


def check_file(fw: Firmware) -> list[Result]:
    out = []
    try:
        s = decode(fw.raw)
    except ValueError as e:
        return [Result(FAIL, "syx", str(e))]
    if not s.packets or s.bad:
        return [Result(FAIL, "syx", f"{s.bad} of {s.packets} data packets have a bad checksum (a damaged file)")]
    out.append(Result(PASS, "syx", f"{s.packets} data packets, every checksum right"))
    try:
        fw.cont = container(s.data)
    except ValueError as e:
        return out + [Result(FAIL, "container", str(e))]
    c = fw.cont
    ids = ", ".join(str(x.sid) for x in c.sections)
    out.append(Result(PASS, "container", f"ELE3 container, {len(c.data):,} B, sections {ids}"))
    out.append(Result(PASS if c.product == PRODUCT_DN2 else FAIL, "product",
                      f"product code {c.product} ({'Digitone II' if c.product == PRODUCT_DN2 else 'not a Digitone II: 52 expected'})"))
    out.append(Result(PASS if c.version == "1.12" else FAIL, "base",
                      f"built on OS {c.version or '?'} (stage 1 takes 1.12 only)"))
    return out


def check_main_os(fw: Firmware) -> list[Result]:
    c = fw.cont.data
    s3 = fw.cont.section(3)
    if s3 is None:
        return [Result(FAIL, "main-os", "no section 3 (MAIN OS)")]
    found = main_os(c)
    if found is None:
        return [Result(FAIL, "main-os", "section 3 is not what stage 1 reads (destination 0x40000400, stream length, byte sum)")]
    img = depack(found[0], IMG_MAX)
    if img is None:
        return [Result(FAIL, "depack", f"section 3 does not unpack within stage 1's bounds ({IMG_MAX:,} B, no read past "
                                       "the stream)")]
    fw.image = img
    out = [Result(PASS, "main-os", f"section 3 at {found[1]:#x}, {found[2]:,} B stored, byte sum right"),
           Result(PASS, "depack", f"MAIN OS unpacks to {len(img):,} B (CRC {crc32(img):08x})")]
    ok = IMG_MIN <= len(img) <= IMG_MAX
    out.append(Result(PASS if ok else FAIL, "image-size",
                      f"MAIN OS {len(img):,} B; stage 1 takes {IMG_MIN:,} .. {IMG_MAX:,} B"))
    entry = be32(img, 0) if len(img) >= 4 else 0
    ok = IMAGE + 4 <= entry < IMAGE + len(img) and not entry & 1
    out.append(Result(PASS if ok else FAIL, "entry", f"entry vector {entry:#010x} {'inside' if ok else 'outside'} the image"))
    return out


def check_sites(img: bytes) -> list[Result]:
    out = []
    for sid, what, va, stock in SITES:
        got = _at(img, va, len(stock))
        ok = got == stock
        out.append(Result(PASS if ok else FAIL, f"site-{sid}",
                          f"{what} at {va:#010x}: {got.hex(' ')}" + ("" if ok else f" (stock: {stock.hex(' ')})")))
    return out


def check_anchors(img: bytes) -> list[Result]:
    out = []
    for k, what, va, stock in ANCHORS:
        got = _at(img, va, len(stock))
        ok = got == stock
        out.append(Result(PASS if ok else FAIL, f"anchor-{k}",
                          f"{what} at {va:#010x}" + (": stock's bytes" if ok else f": {got.hex(' ')} (stock: {stock.hex(' ')})")))
    return out


def stock_table() -> list[int] | None:
    """the CRC-32 of each of stock 1.12's whole MAIN OS sectors (stockbase.py makes the file), or None"""
    if not STOCK_TABLE.exists():
        return None
    raw = STOCK_TABLE.read_bytes()
    if len(raw) != 4 * STOCK_SECTORS:
        return None
    return list(struct.unpack(f">{STOCK_SECTORS}I", raw))


def check_stock_base(img: bytes) -> list[Result]:
    t = stock_table()
    if t is None:
        return [Result(FAIL, "stock-base", f"{STOCK_TABLE.name} missing or damaged: run mtkit/stockbase.py")]
    same = sum(1 for i in range(STOCK_SECTORS) if crc32(img[512 * i:512 * i + 512]) == t[i])
    ok = same >= STOCK_SHARE * STOCK_SECTORS
    return [Result(PASS if ok else FAIL, "stock-base",
                   f"{same:,} of stock 1.12's {STOCK_SECTORS:,} MAIN OS sectors unchanged ({100 * same / STOCK_SECTORS:.1f} %, "
                   f"at least {int(100 * STOCK_SHARE)} % needed: a firmware built on stock 1.12)")]


def check_store_writers(img: bytes) -> list[Result]:
    """absolute calls of stock's FORMAT and factory content: no more than stock's own (a heuristic: a pc-relative or
    pointer call is not seen)"""
    got = {fn: img.count(bytes.fromhex("4EB9") + struct.pack(">I", fn)) for fn in STOCK_CALLS}
    ok = all(got[fn] <= n for fn, n in STOCK_CALLS.items())
    # INFO, never FAIL (2026-11-28): byte patterns cannot tell code from data. The receiver's own check table
    # (csrc/multitone/fgsites.h: ANCHOR 5 and 6 hold stock's call bytes to compare against) counted +1 and +1 in
    # every Wishes built with the format guard. A warning for the reader, not a refusal; the receiver never checks it.
    return [Result(PASS if ok else INFO, "store-writers",
                   f"absolute call patterns of FORMAT {got[FORMAT_FN]} (stock 2), of the factory content "
                   f"{got[FACTORY_FN]} (stock 1)" + ("" if ok else ": more than stock (a heuristic: data such as a "
                                                     "check table counts too); check what this firmware writes"))]


def receiver_reason(payload: bytes, img_len: int, r0_len: int) -> int:
    """the receiver's install checks at END (csrc/multitone/guestrx.c, protocol 4) on a v2 payload: 0 when they pass,
    else the reason word (code << 8 | index) of the first failure in its order: the sites past the image, the entry,
    then the sites and anchors, the container's header (magic and count, product, version), then the RAM"""
    img = payload[:img_len]
    p0 = (img_len + 511) & ~511
    table = [(va, stock, R_SITE << 8 | k) for k, (_, _, va, stock) in enumerate(SITES, 1)]
    table += [(va, stock, R_ANCHOR << 8 | k) for k, _, va, stock in ANCHORS]
    for va, stock, why in table:
        if va - IMAGE + len(stock) > img_len:
            return why
    e = be32(img, 0)
    if e & 1 or e < IMAGE + 4 or e - IMAGE >= img_len:
        return R_ENTRY << 8 | 1
    for va, stock, why in table:
        if _at(img, va, len(stock)) != stock:
            return why
    h = payload[p0:p0 + 0x20]
    count = be32(h, 0x1C)
    if h[:4] != b"ELE3" or not 1 <= count <= 16 or 0x20 + 16 * count > r0_len:
        return R_HEADER << 8 | 1
    if be32(h, 4) != PRODUCT_DN2:
        return R_PRODUCT << 8 | 1
    if h[0x13:0x1C] != VERSION_TEXT:
        return R_VERSION << 8 | 1
    if img_len > STOCK_MAIN_LEN:
        a = img[STOCK_MAIN_LEN:]
        if len(a) < 12:
            return R_RAM << 8 | 0x81
        if a[:4] == b"DNFW":
            total, n = be32(a, 4), be32(a, 8)
            if n > 64 or 12 + 12 * n > len(a) or total > len(a):
                return R_RAM << 8 | 0x82
            codes = []
            for i in range(n):
                cid, off, ln = struct.unpack_from(">4sII", a, 12 + 12 * i)
                if cid == b"CODE":
                    if len(codes) >= 16 or off > len(a) or 12 > len(a) - off or ln < 12:
                        return R_RAM << 8 | 0x83
                    codes.append(off)
            lo, hi = MT_RAM
            for j, off in enumerate(codes):
                load, n_, bss = struct.unpack_from(">3I", a, off)
                if load < hi and (load >= lo or n_ + bss > lo - load):
                    return R_RAM << 8 | (j + 1)
    return 0


def check_fit(fw: Firmware) -> list[Result]:
    c = fw.cont.data
    # a v2 slot (what every receiver since protocol 4 installs) stages only the ranges, so the container itself is
    # bound by the SPI NOR's span its offsets live in; a whole container is staged only in format v1 (stage 1 1.3.0)
    ok = sl.MIN_LEN <= len(c) <= sl.NOR_SPAN
    out = [Result(PASS if ok else FAIL, "container-size",
                  f"container {len(c):,} B; the OS container's span is {sl.NOR_SPAN:,} B")]
    if len(c) > sl.ROOM:
        out.append(Result(INFO, "slot-v1", f"format v1: {len(c):,} B, over stage 1's v1 room ({sl.ROOM:,} B): "
                                           "it installs as v2 only (receivers since protocol 4 take v2 only)"))
    else:
        h = sl.parse_header(sl.header_v1(c, "TEST") + bytes(64))
        ok = h.version == 1 and h.length == len(c) and h.crc == crc32(c)
        out.append(Result(PASS if ok else FAIL, "slot-v1",
                          f"format v1: {len(c):,} B, CRC {crc32(c):08x}, header reads back"))
    try:
        s2 = sl.slot_v2(c)
    except ValueError as e:
        return out + [Result(FAIL, "slot-v2", f"format v2: {e}")]
    h = sl.parse_header(s2.header("TEST"))
    got = sl.unpack_v2(h, s2.payload) if h.version == 2 else None
    ok = got is not None and got[0] == fw.image and all(c[o:o + len(d)] == d for o, d in got[1])
    s3 = fw.cont.section(3)
    ok = ok and sum(len(d) for _, d in got[1]) + s3.stored == len(c)
    ranges = ", ".join(f"{o:#x}+{n:,}" for o, n, _ in s2.ranges)
    out.append(Result(PASS if ok else FAIL, "slot-v2",
                      f"format v2: {len(s2.payload):,} B (image {s2.img_len:,} B, ranges {ranges}), unpacks back to the same bytes"))
    return out


def _area(img: bytes) -> tuple[list[tuple[bytes, bytes]] | None, str]:
    """the DNFW platform area appended after stock 1.12's MAIN OS -> its chunks, or (None, why)"""
    if len(img) <= STOCK_MAIN_LEN:
        return None, "no bytes after stock 1.12's MAIN OS"
    a = img[STOCK_MAIN_LEN:]
    if len(a) < 12 or a[:4] != b"DNFW":
        return None, "bytes after stock 1.12's MAIN OS that are not a DNFW platform area"
    total, count = be32(a, 4), be32(a, 8)
    if total > len(a) or 12 + 12 * count > total:
        return None, "a DNFW area that runs past its end"
    chunks = []
    for i in range(count):
        cid, off, n = struct.unpack_from(">4sII", a, 12 + 12 * i)
        if off + n > total:
            return None, "a DNFW chunk that runs past the area"
        chunks.append((cid, a[off:off + n]))
    return chunks, ""


def check_stage1(img: bytes) -> tuple[list[Result], bool]:
    chunks, why = _area(img)
    codes = [d for cid, d in (chunks or []) if cid == b"CODE" and len(d) >= 16]
    mt = [d for d in codes if be32(d, 0) == MT_LOAD and d[16:20] == MAGIC_HEAD]
    if mt and len(codes) == 1:
        return [Result(INFO, "stage1", f"this file is a Multitone stage 1 (kernel build {be32(mt[0], 20):08x}): "
                                       "it goes in the flash with the Installer, not in a slot")], True
    return [Result(INFO, "stage1", "not a Multitone stage 1 (no lone kernel CODE chunk at 0x47F00000)")], False


def check_ram(img: bytes) -> list[Result]:
    chunks, why = _area(img)
    if chunks is None:
        return [Result(INFO, "ram", f"RAM use not checked: {why}")]
    lo, hi = MT_RAM
    bad = []
    for cid, d in chunks:
        if cid != b"CODE" or len(d) < 16:
            continue
        load, n, bss = be32(d, 0), be32(d, 4), be32(d, 8)
        if load < hi and lo < load + n + bss:
            bad.append(f"{load:#010x}+{n + bss:,}")
    if bad:
        return [Result(FAIL, "ram", "CODE chunks inside Multitone's RAM 0x47800000..0x47F10000: " + ", ".join(bad))]
    n = sum(1 for cid, _ in chunks if cid == b"CODE")
    return [Result(PASS, "ram", f"{n} CODE chunks, none inside Multitone's RAM 0x47800000..0x47F10000")]


def check_extras(img: bytes) -> list[Result]:
    rx = SYSEX_7D03 in img
    return [
        Result(INFO, "receiver", "the 7D 03 header bytes are in the image: it may carry the receiver (run the "
                                 "emulator step to prove it)" if rx else
               "no 7D 03 header bytes in the image: no receiver (the firmware cannot manage slots itself; optional)"),
        Result(INFO, "not-checked", "not checkable on the file: the healthy report, no SPI NOR writes, "
                                    "+Drive sectors 0x4D8000..0x5D7FFF left alone"),
    ]


def run(raw: bytes,
        more: Callable[[bytes], list[Result]] | None = None) -> list[Result]:
    """every check on a firmware file; MORE(image) adds checks on the unpacked MAIN OS (e.g. member.check_registry)"""
    fw = Firmware(raw)
    out = check_file(fw)
    if fw.cont is None:
        return out
    out += check_main_os(fw)
    if fw.image is None:
        return out
    out += check_sites(fw.image)
    out += check_anchors(fw.image)
    out += check_stock_base(fw.image)
    out += check_store_writers(fw.image)
    out += check_fit(fw)
    res, is_stage1 = check_stage1(fw.image)
    out += res
    if not is_stage1:
        out += check_ram(fw.image)
    if more is not None:
        out += more(fw.image)
    return out + check_extras(fw.image)
