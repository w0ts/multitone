"""Multitone's shared data in Python: the same answers as the kernel's C (Wishes repository, csrc/mtdata: record.c,
stamp.c, boot.c, slotchk.c), so bytes can be checked without running a firmware.

spec/envelope.md: the link, the record, the cells, the project stamp, the +Drive stamps (MTWS).
spec/identity.md: the identity body, the open list, the MTFW descriptor.
spec/data-rule.md 5.1: compatible.

Each function names the C function it matches. Big-endian words. Standard library only.
"""
from __future__ import annotations

import struct
import zlib
from dataclasses import dataclass

M32 = 0xFFFFFFFF
REC_MAX = 488
TAG_MUST, TAG_MACHINE, TAG_NUMBER = 0x8000, 0x4000, 0x3FFF
SEC_KERNEL, SEC_WISHES = 1, 3
LINK_BYTES, LINK_MAGIC = 14, 0x57
SEED0, SEED1 = 0x57495348, 0x4E324D58          # 'WISH', 'N2MX'
ID_BODY, OPEN_ENTRY = 40, 48
K_PID, K_MADE, K_LAST, K_USES = 1, 2, 3, 4
USES_MAX = 32
OK, NOT_LISTED, MUST, TYPES = 0, 1, 2, 3       # mt_compatible's verdicts
VERDICT = {OK: "compatible", NOT_LISTED: "its LAST is in no open-list entry",
           MUST: "a MUST section of a firmware this one does not know",
           TYPES: "machine types this one runs no engine for"}

STAMP_MAGIC = 0x4D545753                       # 'MTWS'
STAMP_WS = 0x4D8001                            # the working project's stamp
STAMP_SLOTS = 129                              # project slots 0..127, 128 the temp slot
WS_BANK_A, WS_BANK_B = 0x40000, 0x48000        # stock 1.12's working project, its two banks' first sectors
SLOT_MAGICS = (0xBEEFBACE, 0x444E3150, 0x44543150)   # stock's project slot header, DN1P, DT1P
QLINE = 21                                     # a question line's characters (stock's window)

CELL0, CELLS, PROBE = 0x5D8000, 92160, 64      # the cells (format DN2W)
CELL_MAGIC, CELL_VERSION, CELL_XOR = 0x444E3257, 1, 0x57495348
CELL_HEAD, CELL_AT_CHECK = 20, 508
KINDS = {1: "sound", 2: "kit", 3: "pattern", 4: "song", 5: "project settings"}

P1, P2, P3, P4, P5 = 2654435761, 2246822519, 3266489917, 668265263, 374761393


def be16(b: bytes, at: int = 0) -> int:
    return b[at] << 8 | b[at + 1]


def be32(b: bytes, at: int = 0) -> int:
    return struct.unpack_from(">I", b, at)[0]


def crc32(b: bytes) -> int:
    """mt_crc32: zlib's CRC-32"""
    return zlib.crc32(b) & M32


def _rotl(x: int, r: int) -> int:
    return (x << r | x >> (32 - r)) & M32


# -- the hash and the link (record.c) ----------------------------------------------------------------------------

def xxh32(data: bytes, seed: int = 0) -> int:
    """mt_xxh32: xxHash32, the reference algorithm"""
    n, k = len(data), 0
    if n >= 16:
        v = [(seed + P1 + P2) & M32, (seed + P2) & M32, seed & M32, (seed - P1) & M32]
        while k + 16 <= n:
            for i in range(4):
                lane = struct.unpack_from("<I", data, k + 4 * i)[0]
                v[i] = _rotl((v[i] + lane * P2) & M32, 13) * P1 & M32
            k += 16
        h = (_rotl(v[0], 1) + _rotl(v[1], 7) + _rotl(v[2], 12) + _rotl(v[3], 18)) & M32
    else:
        h = (seed + P5) & M32
    h = (h + n) & M32
    while k + 4 <= n:
        h = _rotl((h + struct.unpack_from("<I", data, k)[0] * P3) & M32, 17) * P4 & M32
        k += 4
    while k < n:
        h = _rotl((h + data[k] * P5) & M32, 11) * P1 & M32
        k += 1
    h ^= h >> 15
    h = h * P2 & M32
    h ^= h >> 13
    h = h * P3 & M32
    return h ^ h >> 16


def record_hash(rec: bytes) -> tuple[int, int]:
    """mt_hash: a record's name, (h0, h1)"""
    return xxh32(rec, SEED0), xxh32(rec, SEED1)


def link_check(head: int, h0: int, h1: int, length: int) -> int:
    """mt_link_check"""
    x = xxh32(b"", (head ^ h0 ^ _rotl(h1, 7) ^ length << 16) & M32)
    return (x ^ x >> 16) & 0xFFFF


@dataclass(frozen=True)
class Link:
    h0: int
    h1: int
    length: int
    version: int                               # 1: the record is section 3 alone; 2: an envelope


def link_encode(k: Link) -> bytes:
    """mt_link_encode"""
    head = LINK_MAGIC << 8 | k.version
    return struct.pack(">HIIHH", head, k.h0, k.h1, k.length, link_check(head, k.h0, k.h1, k.length))


def link_decode(b: bytes) -> Link | None:
    """mt_link_decode: None when the 14 bytes are no link (stock's zeros, another format, a later version)"""
    if len(b) < LINK_BYTES or b[0] != LINK_MAGIC or b[1] not in (1, 2):
        return None
    head, h0, h1, n, chk = struct.unpack_from(">HIIHH", b)
    if not 1 <= n <= REC_MAX or chk != link_check(head, h0, h1, n):
        return None
    return Link(h0, h1, n, b[1])


# -- fields and sections (record.c) ------------------------------------------------------------------------------

def tlv(fields: dict[int, bytes]) -> bytes:
    """fields -> their one spelling: tags ascending"""
    return b"".join(struct.pack(">HH", t, len(v)) + v for t, v in sorted(fields.items()))


def tlv_valid(rec: bytes) -> bool:
    """mt_tlv_valid: whole fields, tags strictly ascending"""
    at, last = 0, -1
    while at < len(rec):
        if len(rec) - at < 4:
            return False
        tag, n = struct.unpack_from(">HH", rec, at)
        if n > len(rec) - at - 4 or tag <= last:
            return False
        last, at = tag, at + 4 + n
    return True


def tlv_fields(rec: bytes) -> list[tuple[int, bytes]]:
    """a valid TLV's fields, in order"""
    out, k = [], 0
    while k + 4 <= len(rec):
        t, n = struct.unpack_from(">HH", rec, k)
        out.append((t, rec[k + 4:k + 4 + n]))
        k += 4 + n
    return out


def tlv_find(rec: bytes, tag: int) -> tuple[bool, int, int]:
    """mt_tlv_find: (found, where its value is or its field would go, its length)"""
    k = 0
    while k + 4 <= len(rec):
        t, n = struct.unpack_from(">HH", rec, k)
        if t == tag:
            return True, k + 4, n
        if t > tag:
            break
        k += 4 + n
    return False, k, 0


def rec_valid(rec: bytes, version: int) -> bool:
    """mt_rec_valid: version 1 is whole fields; version 2 is whole fields of whole fields"""
    if version == 1:
        return tlv_valid(rec)
    return version == 2 and tlv_valid(rec) and all(tlv_valid(v) for _, v in tlv_fields(rec))


def sections(rec: bytes, version: int) -> dict[int, tuple[int, bytes]]:
    """a valid record's sections: firmware number -> (its top-level tag, its fields)"""
    if version == 1:
        return {SEC_WISHES: (SEC_WISHES, rec)} if rec else {}
    return {t & TAG_NUMBER: (t, v) for t, v in tlv_fields(rec)}


def spelt_right(rec: bytes, version: int) -> bool:
    """spec/envelope.md 3: a record whose only section is 3 (unflagged) is spelt as version 1 (record.c respell)"""
    return version == 1 or not (len(rec) == 0 or (len(rec) >= 4 and be16(rec) == SEC_WISHES
                                                   and be16(rec, 2) == len(rec) - 4))


def must_anywhere(rec: bytes, version: int) -> dict[int, bool]:
    """the sections of a valid record, each with whether it is MUST (its tag or one of its fields), as USES counts
    them (mt_uses_record: the kernel's own section not counted)"""
    out = {}
    for number, (tag, fields) in sections(rec, version).items():
        if number != SEC_KERNEL:
            out[number] = bool(tag & TAG_MUST) or any(t & TAG_MUST for t, _ in tlv_fields(fields))
    return out


# -- identity and compatible (stamp.c) ---------------------------------------------------------------------------

def body(number: int, version: int, brand: str, name: str) -> bytes:
    """an identity body (spec/identity.md 3.1); VERSION packed (identity.pack_version)"""
    return struct.pack(">HHI16s16s", number, 0, version, brand.encode("ascii"), name.encode("ascii"))


UNSTAMPED = body(0, 0x010C0000, "Elektron", "DN2")     # a project with no stamp counts as Elektron . DN2 . 1.12


def _text(b: bytes) -> str:
    return b.split(b"\0", 1)[0].decode("ascii", "replace")


def body_text(b: bytes) -> str:
    v = be32(b, 4)
    p = [v >> 24, v >> 16 & 255, v >> 8 & 255, v & 255]
    while len(p) > 2 and p[-1] == 0:
        p.pop()
    return f"{_text(b[8:24])} . {_text(b[24:40])} . {'.'.join(map(str, p))}"


@dataclass(frozen=True)
class Self:
    """struct mt_self: what a firmware's checks need, from its MTFW descriptor"""
    id: bytes                                  # its identity body
    opens: tuple[bytes, ...]                   # its open-list entries, 48 B each
    types_run: bytes                           # 16 B: a bit per machine type it has an engine for
    number: int


def desc_self(d: bytes) -> Self | None:
    """mt_desc_self: an MTFW descriptor's bytes -> its facts, or None when it does not check"""
    if len(d) < 76 or be32(d) != 0x4D544657 or be16(d, 4) != 1:
        return None
    size = be16(d, 6)
    if size < 76 or size > len(d) or be32(d, size - 4) != crc32(d[:size - 4]):
        return None
    n_range, n_open = be16(d, 50), be16(d, 68)
    if n_open > 16 or 72 + OPEN_ENTRY * n_open + 20 * n_range + 4 != size:
        return None
    return Self(d[8:48], tuple(d[72 + OPEN_ENTRY * k:120 + OPEN_ENTRY * k] for k in range(n_open)), d[52:68],
                be16(d, 8))


def opens(s: Self, who: bytes) -> bool:
    """mt_opens: WHO (an identity body) inside one of S's entries: brand and name byte for byte, version in min..max"""
    v = be32(who, 4)
    return any(e[:32] == who[8:40] and be32(e, 32) <= v <= be32(e, 36) for e in s.opens)


def _as_self(me) -> Self:
    if isinstance(me, Self):
        return me
    raw = me if isinstance(me, (bytes, bytearray)) else me.pack()       # an identity.Descriptor
    s = desc_self(bytes(raw))
    if s is None:
        raise ValueError("not an MTFW descriptor that checks")
    return s


def compatible(stamp: bytes, me) -> tuple[int, bytes]:
    """mt_compatible: STAMP (the kernel's section; b"": none) against ME (a Self, an MTFW descriptor's bytes, or an
    identity.Descriptor) -> (OK / NOT_LISTED / MUST / TYPES, the project's LAST identity body).

    As the C: a stamp that is not whole fields has its LAST ignored (it counts as unstamped). Its USES is then read
    only when its bytes lie inside the stamp; the C would read past the end, and no caller gives it such bytes
    (mt_stamp_read refuses them)."""
    s = _as_self(me)
    who = UNSTAMPED
    if stamp and tlv_valid(stamp):
        found, at, n = tlv_find(stamp, K_LAST)
        if found and n == ID_BODY:
            who = stamp[at:at + ID_BODY]
    if not opens(s, who):
        return NOT_LISTED, who
    found, at, n = tlv_find(stamp, K_USES) if stamp else (False, 0, 0)
    if not found or n < 16 or (n - 16) % 2 or at + n > len(stamp):
        return OK, who
    for k in range(16, n, 2):
        e = be16(stamp, at + k)
        number = e & TAG_NUMBER
        if e & TAG_MUST and number not in (SEC_KERNEL, s.number):
            return MUST, who
    if any(stamp[at + k] & ~s.types_run[k] & 0xFF for k in range(16)):
        return TYPES, who
    return OK, who


def uses(types=(), secs=()) -> bytes:
    """a USES value: the machine-type bits, then the section numbers ascending (bit 15: MUST)"""
    bits = bytearray(16)
    for t in types:
        if 0 <= t < 128:
            bits[t >> 3] |= 0x80 >> (t & 7)
    return bytes(bits) + b"".join(struct.pack(">H", e) for e in sorted(secs, key=lambda e: e & TAG_NUMBER))


def kernel_section(last: bytes, types=(), secs=(), pid: bytes | None = None, made: bytes | None = None) -> bytes:
    """the kernel's section: LAST and USES (what mt_ksec_build gives a +Drive stamp), with PID and MADE when given
    (what mt_stamp keeps in a project's settings record)"""
    f = {K_LAST: last, K_USES: uses(types, secs)}
    if pid is not None:
        f[K_PID] = pid
    if made is not None:
        f[K_MADE] = made
    return tlv(f)


def _ident_problems(b: bytes, what: str) -> list[str]:
    out = []
    if be16(b, 2):
        out.append(f"{what}: flags {be16(b, 2):#x}, not 0")
    for name, f in (("brand", b[8:24]), ("name", b[24:40])):
        txt, _, pad = f.partition(b"\0")
        if not txt or any(not 0x20 <= c < 0x7F for c in txt) or any(pad):
            out.append(f"{what}: its {name} is not printable ASCII padded with zero bytes")
    return out


def section_problems(ksec: bytes, project: bool) -> list[str]:
    """what is wrong with a kernel's section (spec/envelope.md 5); PROJECT: the one in a project settings' record,
    which also carries PID and MADE. [] when it is right"""
    if not tlv_valid(ksec):
        return ["not whole fields with tags ascending"]
    f = dict(tlv_fields(ksec))
    want = {K_LAST: ID_BODY} | ({K_PID: 8, K_MADE: ID_BODY} if project else {})
    out = []
    for t, n in sorted(want.items()):
        name = ("PID", "MADE", "LAST")[t - 1]
        if t not in f:
            out.append(f"field {t} ({name}) missing")
        elif len(f[t]) != n:
            out.append(f"field {t} ({name}) is {len(f[t])} B, not {n}")
    out += [f"field {t:#06x} is MUST (no field of the kernel's section is)" for t in f if t & TAG_MUST]
    for t, what in ((K_MADE, "MADE"), (K_LAST, "LAST")):
        if len(f.get(t, b"")) == ID_BODY:
            out += _ident_problems(f[t], what)
    u = f.get(K_USES)
    if u is None:
        out.append("field 4 (USES) missing")
    elif len(u) < 16 or (len(u) - 16) % 2 or (len(u) - 16) // 2 > USES_MAX:
        out.append(f"USES is {len(u)} B, not 16 + 2n (n at most {USES_MAX})")
    else:
        nums = [e & TAG_NUMBER for e in struct.unpack(f">{(len(u) - 16) // 2}H", u[16:])]
        if any(a >= b for a, b in zip(nums, nums[1:])):
            out.append("USES' section numbers are not strictly ascending")
        if SEC_KERNEL in nums:
            out.append("USES names section 1 (the kernel's own is not counted)")
    from . import wide                          # (wide.py builds on this module)
    return out + wide.wuses_problems(ksec)


def uses_sections(ksec: bytes) -> dict[int, bool]:
    """a valid section's USES: section number -> MUST"""
    _, at, n = tlv_find(ksec, K_USES)
    return {e & TAG_NUMBER: bool(e & TAG_MUST)
            for e in struct.unpack(f">{(n - 16) // 2}H", ksec[at + 16:at + n])} if n >= 16 else {}


# -- the +Drive stamps (stamp.c, boot.c, slotchk.c) ---------------------------------------------------------------

def stamp_sector(tie: int, ksec: bytes) -> bytes:
    """mt_stamp_sector: a stamp's 512 B"""
    if len(ksec) > REC_MAX:
        raise ValueError(f"a section of {len(ksec)} B: at most {REC_MAX}")
    head = struct.pack(">IHHI", STAMP_MAGIC, 1, len(ksec), tie) + ksec
    return (head + struct.pack(">I", crc32(head))).ljust(512, b"\0")


def stamp_parse(sec: bytes) -> tuple[int, bytes] | str:
    """a stamp sector -> (its tie, the section it carries), or why it is not a valid stamp (the checks of
    mt_stamp_read but the tie's)"""
    if be32(sec) != STAMP_MAGIC:
        return "no 'MTWS' magic"
    n = be16(sec, 6)
    if be16(sec, 4) != 1:
        return f"layout {be16(sec, 4)}, not 1"
    if n > REC_MAX:
        return f"length {n}, more than {REC_MAX}"
    if be32(sec, 12 + n) != crc32(sec[:12 + n]):
        return "its CRC-32 does not check"
    if not tlv_valid(sec[12:12 + n]):
        return "its section is not whole fields with tags ascending"
    return be32(sec, 8), sec[12:12 + n]


def stamp_read(sec: bytes, tie: int) -> bytes | None:
    """mt_stamp_read: the section when the stamp checks and its tie is TIE, else None"""
    r = stamp_parse(sec)
    return r[1] if isinstance(r, tuple) and r[0] == tie else None


def ws_header_ok(h: bytes) -> bool:
    """mt_ws_header_ok: stock's check of a working-project bank's first 256 B"""
    if be32(h) != 0x434F4B69 or be32(h, 12) > 240:             # 'COKi'
        return False
    n = (be32(h, 12) + 8) >> 2
    return sum(be32(h, 8 + 4 * (k - 1)) ^ k for k in range(1, n + 1)) & M32 == be32(h, 4)


def ws_unsaved(h: bytes) -> bool:
    """mt_ws_unsaved: the header's "unsaved changes" byte"""
    return h[0x3E] != 0


def ws_current(bank_a: bytes | None, bank_b: bytes | None) -> int:
    """mt_ws_current: the bank stock reads at power-on, from both banks' first sectors (None: not read) -> 0: none"""
    if bank_a is None:
        return 0
    if ws_header_ok(bank_a):
        return WS_BANK_A
    return WS_BANK_B if bank_b is not None and ws_header_ok(bank_b) else 0


def slot_sector(n: int) -> int:
    """mt_slot_sector: stock project slot N's first sector (0: not a slot)"""
    return (n + 11) * 0x8000 if n < 128 else 0x50000 if n == 128 else 0


def slot_used(head: bytes) -> bool:
    """mt_slot_used"""
    return be32(head) in SLOT_MAGICS


def slot_verdict(me, head: bytes | None, stamp: bytes | None) -> tuple[int, bytes]:
    """mt_slot_verdict: before project slot n loads, from its header and stamp sectors (None: not read)"""
    if head is None or not slot_used(head):
        return OK, bytes(ID_BODY)
    ksec = stamp_read(stamp, crc32(head[:512])) if stamp is not None else None
    return compatible(ksec or b"", me)


def slot_line(last: bytes) -> str:
    """mt_slot_line: "MADE WITH <NAME> <VER>", the name cut so the version always fits in 21 characters"""
    v = be32(last, 4)
    ver = f"{v >> 24}.{v >> 16 & 255}" + (f".{v >> 8 & 255}" if v >> 8 & 255 else "")
    out = "MADE WITH "
    room = QLINE - len(out) - len(ver) - 1 if QLINE - len(out) > len(ver) + 1 else 0
    for c in last[24:40][:room]:
        if not c:
            break
        ch = chr(c)
        out += ch.upper() if "a" <= ch <= "z" else ch if 0x20 <= c < 0x7F else "?"
    if len(out) < QLINE:
        out += " "
    return (out + ver)[:QLINE]


# -- the cells (spec/envelope.md 4) -------------------------------------------------------------------------------

def cell_check(p: bytes) -> int:
    """a cell's check word over its bytes 0..507"""
    a, b = 1, 0
    for x in p[:CELL_AT_CHECK]:
        a = (a + x) & M32
        b = (b + a) & M32
    return ((b << 16 ^ a) ^ CELL_XOR) & M32


def cell_make(kind: int, rec: bytes, version: int) -> bytes:
    """a cell for REC, as a firmware files it"""
    h0, h1 = record_hash(rec)
    p = bytearray(struct.pack(">IBBHII3xB", CELL_MAGIC, CELL_VERSION, kind, len(rec), h0, h1,
                              2 if version == 2 else 0) + rec).ljust(512, b"\0")
    struct.pack_into(">I", p, CELL_AT_CHECK, cell_check(p))
    return bytes(p)


def cell_home(h0: int, sector: int) -> int:
    """how many cells past its first place (h0 mod CELLS) a cell sits: a lookup reaches it below PROBE"""
    return (sector - CELL0 - h0 % CELLS) % CELLS
