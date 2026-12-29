"""The registry (registry/firmwares.txt, formats.txt, lamps.txt, foreign.txt): read, and checked for overlaps.

Used by registry/check.py (every pull request) and by conformance/check.py --registry (a build against its own line).
Standard library only. The rules are in the files' headers and in spec/data-rule.md.
"""
from __future__ import annotations

import pathlib
import re
from dataclasses import dataclass

# The device sizes known (sectors): the Kingston 32 GB part after Elektron's factory reconfigure, and before it
# (Wishes docs/drive-storage-research.md). A range written from END or CEIL is checked on both.
DEVICE_SIZES = (48_340_992, 61_120_512)
TOP_RESERVE = 0x200000          # 1 GiB of 512 B sectors above the library ceiling
CEIL_ALIGN = 0x800              # the ceiling is rounded down to 1 MiB
TYPES_MAX = 62                  # the DSP's machine lookup holds types 0..62
NUMBER_MAX = 0x3FFF             # an envelope section's number: 14 bits (spec/envelope.md 3)
FIRMWARE_MAX = 0x1FFF           # firmwares 0..0x1FFF, lamps 0x2000..0x3FFF (spec/envelope.md 3.1, wide types)
LAMP_MIN, LAMP_MAX = 0x2000, 0x3F7F   # 0x3F80..: a wide type's byte would be stock's 0xFF
STOCK, KERNEL = 0, 1


def ceiling(sectors: int) -> int:
    """the library ceiling on a device of SECTORS sectors: the first sector the library never takes"""
    return (sectors - TOP_RESERVE) & ~(CEIL_ALIGN - 1)


@dataclass(frozen=True)
class Value:
    """a sector number: absolute (base ""), or END / CEIL plus an offset"""
    base: str
    offset: int

    def at(self, sectors: int) -> int:
        if self.base == "END":
            return sectors - 1 + self.offset
        if self.base == "CEIL":
            return ceiling(sectors) + self.offset
        return self.offset


@dataclass(frozen=True)
class Range:
    lo: Value
    hi: Value               # included for the +Drive, excluded for RAM

    def at(self, sectors: int) -> tuple[int, int]:
        return self.lo.at(sectors), self.hi.at(sectors)


@dataclass(frozen=True)
class Firmware:
    number: int
    id: str
    brand: str
    name: str
    types: tuple[tuple[int, int], ...]      # inclusive blocks
    drive: tuple[Range, ...]
    ram: tuple[tuple[int, int], ...]        # [lo, hi)
    formats: tuple[str, ...]
    line: int


@dataclass(frozen=True)
class Format:
    id: str
    owner: int
    drive: tuple[Range, ...]
    what: str
    line: int


@dataclass(frozen=True)
class Lamp:
    number: int
    id: str                                 # as in the lamp file's header (8 characters at most)
    publisher: str
    what: str
    line: int


@dataclass(frozen=True)
class Foreign:
    """a +Drive format of a firmware that has not joined (foreign.txt)"""
    magic: str
    firmware: str
    drive: Range
    headers: tuple[int, ...]
    what: str
    line: int


@dataclass(frozen=True)
class Registry:
    firmwares: tuple[Firmware, ...]
    formats: tuple[Format, ...]
    lamps: tuple[Lamp, ...] = ()
    foreign: tuple[Foreign, ...] = ()

    def firmware(self, number: int) -> Firmware | None:
        return next((f for f in self.firmwares if f.number == number), None)

    def format(self, fid: str) -> Format | None:
        return next((f for f in self.formats if f.id == fid), None)


class RegistryError(ValueError):
    pass


_VALUE = re.compile(r"^(?:(END|CEIL)\s*(?:([+-])\s*(0x[0-9A-Fa-f]+|[0-9]+))?|(0x[0-9A-Fa-f]+))$")
_ID = re.compile(r"^[A-Z0-9]{4}$")
_FORMAT_ID = re.compile(r"^[A-Z0-9]{4}(?:-[A-Z0-9]{1,8})?$")


def _value(text: str, where: str) -> Value:
    m = _VALUE.match(text.strip())
    if not m:
        raise RegistryError(f"{where}: {text.strip()!r} is not a hex number, or END / CEIL with an optional +/- offset")
    if m.group(4):
        return Value("", int(m.group(4), 16))
    off = int(m.group(3), 0) if m.group(3) else 0
    return Value(m.group(1), -off if m.group(2) == "-" else off)


def _ranges(text: str, where: str) -> tuple[Range, ...]:
    text = text.strip()
    if text == "-":
        return ()
    out = []
    for part in text.split(","):
        lo, sep, hi = part.partition("..")
        if not sep:
            raise RegistryError(f"{where}: {part.strip()!r} is not a range LO..HI")
        out.append(Range(_value(lo, where), _value(hi, where)))
    return tuple(out)


def _ram(text: str, where: str) -> tuple[tuple[int, int], ...]:
    out = []
    for r in _ranges(text, where):
        if r.lo.base or r.hi.base:
            raise RegistryError(f"{where}: a RAM range is two addresses, not END or CEIL")
        if r.hi.offset <= r.lo.offset:
            raise RegistryError(f"{where}: RAM range {r.lo.offset:#x}..{r.hi.offset:#x} is empty")
        out.append((r.lo.offset, r.hi.offset))
    return tuple(out)


def _types(text: str, where: str) -> tuple[tuple[int, int], ...]:
    text = text.strip()
    if text == "-":
        return ()
    out = []
    for part in text.split(","):
        lo, sep, hi = part.partition("..")
        try:
            a = int(lo, 0)
            b = int(hi, 0) if sep else a
        except ValueError:
            raise RegistryError(f"{where}: machine types {part.strip()!r} are not numbers LO..HI") from None
        if not 0 <= a <= b <= TYPES_MAX:
            raise RegistryError(f"{where}: machine types {a}..{b} outside 0..{TYPES_MAX}")
        out.append((a, b))
    return tuple(out)


def _ascii(text: str, field: str, where: str, n: int = 16) -> str:
    text = text.strip()
    if not text or len(text) > n or not all(0x20 <= ord(c) < 0x7F for c in text):
        raise RegistryError(f"{where}: {field} {text!r} must be 1..{n} printable ASCII characters")
    return text


def _rows(text: str, cols: int, name: str) -> list[tuple[int, list[str]]]:
    rows = []
    for n, line in enumerate(text.splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        f = [x.strip() for x in line.split("|")]
        if len(f) != cols:
            raise RegistryError(f"{name}:{n}: {len(f)} fields, {cols} expected")
        rows.append((n, f))
    return rows


def parse_firmwares(text: str, name: str = "firmwares.txt") -> tuple[Firmware, ...]:
    out = []
    for n, f in _rows(text, 8, name):
        where = f"{name}:{n}"
        try:
            number = int(f[0], 0)
        except ValueError:
            raise RegistryError(f"{where}: number {f[0]!r} is not a number") from None
        if not 0 <= number <= NUMBER_MAX:
            raise RegistryError(f"{where}: number {number} outside 0..{NUMBER_MAX:#x}")
        if not _ID.match(f[1]):
            raise RegistryError(f"{where}: id {f[1]!r} must be 4 upper-case letters or digits")
        fmts = () if f[7] == "-" else tuple(x.strip() for x in f[7].split(","))
        out.append(Firmware(number, f[1], _ascii(f[2], "brand", where), _ascii(f[3], "name", where),
                            _types(f[4], where), _ranges(f[5], where), _ram(f[6], where), fmts, n))
    return tuple(out)


def parse_formats(text: str, name: str = "formats.txt") -> tuple[Format, ...]:
    out = []
    for n, f in _rows(text, 4, name):
        where = f"{name}:{n}"
        if not _FORMAT_ID.match(f[0]):
            raise RegistryError(f"{where}: format {f[0]!r} must be a 4-character magic, optionally -SUFFIX")
        try:
            owner = int(f[1], 0)
        except ValueError:
            raise RegistryError(f"{where}: owner {f[1]!r} is not a number") from None
        out.append(Format(f[0], owner, _ranges(f[2], where), f[3], n))
    return tuple(out)


_LAMP_ID = re.compile(r"^[!-~]{1,8}$")


def parse_lamps(text: str, name: str = "lamps.txt") -> tuple[Lamp, ...]:
    out = []
    for n, f in _rows(text, 4, name):
        where = f"{name}:{n}"
        try:
            number = int(f[0], 0)
        except ValueError:
            raise RegistryError(f"{where}: number {f[0]!r} is not a number") from None
        if not _LAMP_ID.match(f[1]):
            raise RegistryError(f"{where}: lamp id {f[1]!r} must be 1..8 printable ASCII characters, no space")
        out.append(Lamp(number, f[1], _ascii(f[2], "publisher", where), f[3], n))
    return tuple(out)


def parse_foreign(text: str, name: str = "foreign.txt") -> tuple[Foreign, ...]:
    out = []
    for n, f in _rows(text, 5, name):
        where = f"{name}:{n}"
        if not _ID.match(f[0]):
            raise RegistryError(f"{where}: magic {f[0]!r} must be 4 upper-case letters or digits")
        r = _ranges(f[2], where)
        if len(r) != 1:
            raise RegistryError(f"{where}: one +Drive range, not {len(r)}")
        heads = tuple(_value(x, where) for x in f[3].split(","))
        if r[0].lo.base or r[0].hi.base or any(h.base for h in heads):
            raise RegistryError(f"{where}: sectors, not END or CEIL: that firmware does not work them out as we do")
        out.append(Foreign(f[0], _ascii(f[1], "firmware", where, 32), r[0], tuple(h.offset for h in heads), f[4], n))
    return tuple(out)


def load(folder: pathlib.Path) -> Registry:
    fw = folder / "firmwares.txt"
    fm = folder / "formats.txt"
    lp = folder / "lamps.txt"
    fr = folder / "foreign.txt"
    return Registry(parse_firmwares(fw.read_text(encoding="utf-8"), fw.name),
                    parse_formats(fm.read_text(encoding="utf-8"), fm.name) if fm.exists() else (),
                    parse_lamps(lp.read_text(encoding="utf-8"), lp.name) if lp.exists() else (),
                    parse_foreign(fr.read_text(encoding="utf-8"), fr.name) if fr.exists() else ())


def _lamp_faults(reg: Registry) -> list[str]:
    out = []
    for key, label in ((lambda x: x.number, "number"), (lambda x: x.id, "lamp id")):
        seen: dict = {}
        for x in reg.lamps:
            k = key(x)
            if k in seen:
                out.append(f"lamps line {x.line}: {label} {k} is line {seen[k]}'s already")
            seen.setdefault(k, x.line)
    out += [f"lamps line {x.line}: number {x.number:#x} outside {LAMP_MIN:#x}..{LAMP_MAX:#x}"
            for x in reg.lamps if not LAMP_MIN <= x.number <= LAMP_MAX]
    out += [f"line {f.line} ({f.id}): number {f.number:#x} above {FIRMWARE_MAX:#x} (lamps take {LAMP_MIN:#x}..)"
            for f in reg.firmwares if f.number > FIRMWARE_MAX]
    return out


def _foreign_faults(reg: Registry) -> list[str]:
    out = []
    for i, f in enumerate(reg.foreign):
        lo, hi = f.drive.lo.offset, f.drive.hi.offset
        if lo > hi or not f.headers or not all(lo <= h <= hi for h in f.headers):
            out.append(f"foreign line {f.line}: {f.magic}'s headers are not inside {lo:#x}..{hi:#x}")
        if reg.format(f.magic):
            out.append(f"foreign line {f.line}: {f.magic} is in formats.txt: a firmware that joined has no line here")
        for g in reg.foreign[i + 1:]:
            if g.magic == f.magic or _overlap((lo, hi), (g.drive.lo.offset, g.drive.hi.offset)):
                out.append(f"foreign line {f.line}: {f.magic} {lo:#x}..{hi:#x} and line {g.line} ({g.magic}) overlap or share a magic")
    return out


def foreign_overlaps(reg: Registry, sectors: int) -> list[str]:
    """not faults, nobody can be asked to move: the registered ranges each line of foreign.txt reaches into"""
    out = []
    for f in reg.foreign:
        a = f.drive.lo.offset, min(f.drive.hi.offset, sectors - 1)
        hit = [m.id for m in reg.firmwares if any(_overlap(a, r.at(sectors)) for r in m.drive)]
        out.append(f"{f.magic} ({f.firmware}) {a[0]:#x}..{a[1]:#x} reaches into {', '.join(hit) or 'no registered range'} "
                   f"on a {sectors:,}-sector device")
    return out


def _overlap(a: tuple[int, int], b: tuple[int, int]) -> bool:
    return a[0] <= b[1] and b[0] <= a[1]


def _inside(r: tuple[int, int], within: list[tuple[int, int]]) -> bool:
    return any(w[0] <= r[0] and r[1] <= w[1] for w in within)


def _drive_faults(fw: tuple[Firmware, ...], sectors: int) -> list[str]:
    out = []
    spans = []
    for f in fw:
        for r in f.drive:
            lo, hi = r.at(sectors)
            if not 0 <= lo <= hi < sectors:
                out.append(f"line {f.line} ({f.id}): +Drive range {lo:#x}..{hi:#x} is not inside a "
                           f"{sectors:,}-sector device")
            spans.append((f, (lo, hi)))
    for i, (fa, a) in enumerate(spans):
        for fb, b in spans[i + 1:]:
            if _overlap(a, b):
                same = "itself" if fa is fb else f"line {fb.line} ({fb.id}) {b[0]:#x}..{b[1]:#x}"
                out.append(f"line {fa.line} ({fa.id}): +Drive {a[0]:#x}..{a[1]:#x} overlaps {same} "
                           f"on a {sectors:,}-sector device")
    return out


def _ram_faults(fw: tuple[Firmware, ...]) -> list[str]:
    out = []
    stock = next((f for f in fw if f.number == STOCK), None)
    kernel = next((f for f in fw if f.number == KERNEL), None)
    for f in fw:
        for r in f.ram:
            for other in (stock, kernel):
                if other is None or other is f:
                    continue
                for o in other.ram:
                    if r[0] < o[1] and o[0] < r[1]:
                        out.append(f"line {f.line} ({f.id}): RAM {r[0]:#x}..{r[1]:#x} overlaps {other.id}'s "
                                   f"{o[0]:#x}..{o[1]:#x}")
    return out


def check(reg: Registry) -> list[str]:
    """every rule of the files' headers -> the faults, one line each (empty: the registry is good)"""
    out = _lamp_faults(reg) + _foreign_faults(reg)
    fw, fm = reg.firmwares, reg.formats
    for key, label in ((lambda f: f.number, "number"), (lambda f: f.id, "id")):
        seen: dict = {}
        for f in fw:
            k = key(f)
            if k in seen:
                out.append(f"line {f.line}: {label} {k} is line {seen[k]}'s already")
            seen.setdefault(k, f.line)
    if not any(f.number == STOCK for f in fw):
        out.append("no line 0 (STOK, Elektron's stock firmware)")
    blocks = [(f, b) for f in fw for b in f.types]
    for i, (fa, a) in enumerate(blocks):
        for fb, b in blocks[i + 1:]:
            if _overlap(a, b):
                out.append(f"line {fa.line} ({fa.id}): machine types {a[0]}..{a[1]} overlap line {fb.line} "
                           f"({fb.id}) {b[0]}..{b[1]}")
    for sectors in DEVICE_SIZES:
        out += _drive_faults(fw, sectors)
    out += _ram_faults(fw)
    seen_fmt: dict = {}
    numbers = {f.number for f in fw}
    for m in fm:
        if m.id in seen_fmt:
            out.append(f"formats line {m.line}: format {m.id} is line {seen_fmt[m.id]}'s already")
        seen_fmt.setdefault(m.id, m.line)
        owner = reg.firmware(m.owner)
        if m.owner not in numbers or owner is None:
            out.append(f"formats line {m.line}: {m.id}'s owner {m.owner} has no line in firmwares.txt")
            continue
        for sectors in DEVICE_SIZES:
            own = [r.at(sectors) for r in owner.drive]
            for r in m.drive:
                span = r.at(sectors)
                if span[0] > span[1] or not _inside(span, own):
                    out.append(f"formats line {m.line}: {m.id} {span[0]:#x}..{span[1]:#x} is not inside its owner "
                               f"{owner.id}'s +Drive ranges on a {sectors:,}-sector device")
    for f in fw:
        for name in f.formats:
            m = reg.format(name)
            if m is None:
                out.append(f"line {f.line} ({f.id}): format {name} is not in formats.txt")
            elif m.owner == f.number:
                out.append(f"line {f.line} ({f.id}): format {name} is its own; list only the formats of others")
    return sorted(set(out), key=out.index)


def writable(reg: Registry, number: int, sectors: int) -> list[tuple[int, int, str]]:
    """the +Drive spans firmware NUMBER may write on a device of SECTORS: its own ranges and its formats' ranges"""
    f = reg.firmware(number)
    if f is None:
        return []
    out = [(*r.at(sectors), f.id) for r in f.drive]
    for name in f.formats:
        m = reg.format(name)
        if m is not None:
            out += [(*r.at(sectors), name) for r in m.drive]
    return out
