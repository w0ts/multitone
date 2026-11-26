"""The guest checks: what Multitone's stage 1 and kernel need from a firmware file, checked on the file alone.

Sources (Wishes repository, branch claude/mt-testA): csrc/multitone/kernel.c (vers[]: the two sites, the entry
check), s1.h and mt.h (the limits, the RAM), stage1.c / scripts/mt_slot.py (main_os, depack); this repository's
docs/protocol-7d03.md (the slot formats) and site/multitone-fw.js (stage 1 detection).
"""
from __future__ import annotations

import hashlib
import struct
from dataclasses import dataclass
from typing import Callable

from . import slot as sl
from .depack import IMAGE, IMG_MAX, IMG_MIN, depack, main_os
from .syx import PRODUCT_DN2, Container, be32, container, crc32, decode

PASS, FAIL, INFO = "PASS", "FAIL", "INFO"

STOCK_112_SHA256 = "7e5b8a733d4ab1fdf7e5d22757f7d8eddaa3cbf71d0858874a791844c02ceb35"
STOCK_MAIN_LEN = 3196288        # stock 1.12's MAIN OS, unpacked
# kernel.c vers[] for base 0x0112: the SPI NOR read routine's entry (8 B) and OsUpgradeStart's job call (6 B)
SITES = (
    ("R1", "the SPI NOR read routine's entry", 0x401353AE, bytes.fromhex("4FEFFFF448D7040C")),
    ("U", "OsUpgradeStart's job call", 0x4012681C, bytes.fromhex("4EB940129C56")),
)
# stock 1.12's start-up as stage 1 compares it before the chain without the reset (Wishes csrc/multitone/nobs_ref.h,
# nobs.c startup_is_stock): 596 bytes in four ranges (va, length)
STARTUP = ((0x4000045C, 140),            # data_init and bss_clear
           (0x400004E8, 138),            # the entry through the return after main's call
           (0x40001992, 126),            # the vector table fill, VBR, the two software-interrupt handlers
           (0x40001C14, 192))            # EPORT IRQ2, GPIO, the software interrupts' set-up
LOADER_CALL = (0x4000053E, 0x40000546)   # jsr data_init; jsr bss_clear: stock's two calls, or the platform loader's
LOADER_BYTES = bytes.fromhex("4EB94028DFB04E71")     # jsr 0x4028DFB0; nop: the platform loader's call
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
        return [Result(FAIL, "depack", "section 3 does not unpack within stage 1's bounds (4 MiB, no read past the stream)")]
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


def check_fit(fw: Firmware) -> list[Result]:
    c = fw.cont.data
    ok = sl.MIN_LEN <= len(c) <= sl.ROOM
    out = [Result(PASS if ok else FAIL, "container-size", f"container {len(c):,} B; a slot takes up to {sl.ROOM:,} B")]
    h = sl.parse_header(sl.header_v1(c, "TEST") + bytes(64))
    ok = h.version == 1 and h.length == len(c) and h.crc == crc32(c)
    out.append(Result(PASS if ok else FAIL, "slot-v1", f"format v1: {len(c):,} B, CRC {crc32(c):08x}, header reads back"))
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


def check_stock(img: bytes, stock_raw: bytes) -> list[Result]:
    sha = hashlib.sha256(stock_raw).hexdigest()
    if sha != STOCK_112_SHA256:
        return [Result(FAIL, "stock", f"--stock is not Elektron's OS 1.12 file (sha256 {sha[:16]}...)")]
    st = depack(main_os(container(decode(stock_raw).data).data)[0])
    diff = startup_diff(img, st)
    if diff:
        text = (f"start-up differs from stock at {len(diff)} bytes (first {diff[0]:#010x}): stage 1 chains it with "
                "the reset")
    else:
        text = ("start-up is stock's (the 596 bytes stage 1 compares; at 0x4000053E stock's calls or the platform "
                "loader's): eligible for the chain without the reset")
    return [Result(INFO, "startup", text)]


def startup_diff(img: bytes, stock_img: bytes) -> list[int]:
    """nobs.c startup_is_stock: the addresses where IMG's start-up is not stock's ([]: stage 1 may skip the reset)"""
    lo, hi = LOADER_CALL
    diff = []
    for start, n in STARTUP:
        got, want = _at(img, start, n), _at(stock_img, start, n)
        if len(got) != n:
            return [start]
        diff += [start + k for k in range(n) if not lo <= start + k < hi and got[k] != want[k]]
    calls = _at(img, lo, hi - lo)
    if calls not in (_at(stock_img, lo, hi - lo), LOADER_BYTES):
        diff += [lo + k for k in range(hi - lo)]
    return sorted(set(diff))


def check_extras(img: bytes) -> list[Result]:
    rx = SYSEX_7D03 in img
    return [
        Result(INFO, "receiver", "the 7D 03 header bytes are in the image: it may carry the receiver (run the "
                                 "emulator step to prove it)" if rx else
               "no 7D 03 header bytes in the image: no receiver (the firmware cannot manage slots itself; optional)"),
        Result(INFO, "not-checked", "not checkable on the file: the healthy report, no SPI NOR writes, "
                                    "+Drive sectors 0x4D8000..0x5D7FFF left alone"),
    ]


def run(raw: bytes, stock_raw: bytes | None = None,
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
    out += check_fit(fw)
    res, is_stage1 = check_stage1(fw.image)
    out += res
    if not is_stage1:
        out += check_ram(fw.image)
    if stock_raw is not None:
        out += check_stock(fw.image, stock_raw)
    else:
        out.append(Result(INFO, "startup", "start-up not compared: give --stock Digitone_II_OS1.12.syx"))
    if more is not None:
        out += more(fw.image)
    return out + check_extras(fw.image)
