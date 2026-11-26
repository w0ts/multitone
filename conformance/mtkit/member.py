"""A build checked against its own registry line (conformance/check.py --registry).

The build says which line it is with its MTFW descriptor (identity.py, spec/identity.md); this compares the
descriptor and the build's RAM use with that line of registry/firmwares.txt (registry.py).
"""
from __future__ import annotations

from . import identity as I
from . import registry as R
from .guest import FAIL, INFO, MT_LOAD, PASS, STOCK_MAIN_LEN, Result, _area
from .syx import be32


def _descriptor(img: bytes) -> tuple[I.Descriptor | None, list[Result]]:
    found, bad = I.find(img)
    if len(found) == 1:
        at, d = found[0]
        return d, [Result(PASS, "descriptor", f"MTFW at image +{at:#x}: {d.identity.text()}, number "
                                              f"{d.identity.number}")]
    if not found:
        why = f" ({bad} 'MTFW' bytes that do not check)" if bad else ""
        if len(img) <= STOCK_MAIN_LEN and not bad:
            return None, [Result(INFO, "descriptor", "no MTFW descriptor and no area: Elektron's stock firmware "
                                                     "(line 0) carries none")]
        return None, [Result(FAIL, "descriptor", "no MTFW descriptor: the build does not say which registry line "
                                                 f"it is{why}")]
    return None, [Result(FAIL, "descriptor", f"{len(found)} MTFW descriptors: a build carries exactly one")]


def _line(reg: R.Registry, d: I.Descriptor) -> tuple[R.Firmware | None, list[Result]]:
    f = reg.firmware(d.identity.number)
    if f is None:
        return None, [Result(FAIL, "line", f"number {d.identity.number} has no line in the registry")]
    same = f.brand == d.identity.brand and f.name == d.identity.name
    return f, [Result(PASS if same else FAIL, "line",
                      f"line {f.number} ({f.id}): {f.brand} . {f.name}"
                      + ("" if same else f", but the build says {d.identity.brand} . {d.identity.name}"))]


def _types(reg: R.Registry, f: R.Firmware, d: I.Descriptor) -> list[Result]:
    want = f.types[0] if len(f.types) == 1 else None
    if len(f.types) > 1:
        ok = d.own_types is not None and d.own_types in f.types
    else:
        ok = d.own_types == want
    own = "none" if d.own_types is None else f"{d.own_types[0]}..{d.own_types[1]}"
    out = [Result(PASS if ok else FAIL, "types", f"own machine types {own}"
                  + ("" if ok else f", the line's: {', '.join(f'{a}..{b}' for a, b in f.types) or 'none'}"))]
    if d.own_types is not None:
        missing = [t for t in range(d.own_types[0], d.own_types[1] + 1) if t not in d.types_run]
        runs = len(d.types_run)
        out.append(Result(INFO, "types-run", f"runs {runs} machine types"
                          + (f"; {len(missing)} of its own block reserved (no engine yet)" if missing else "")))
    if any(t > R.TYPES_MAX for t in d.types_run):
        out.append(Result(FAIL, "types-run", f"a machine type above {R.TYPES_MAX} (the DSP's lookup)"))
    owner = {t: g for g in reg.firmwares for a, b in g.types for t in range(a, b + 1)}
    stray = sorted(t for t in d.types_run if t <= R.TYPES_MAX and t not in owner)
    if stray:
        out.append(Result(FAIL, "types-line", "machine types in no registry line's block: "
                                             + ", ".join(map(str, stray))))
    else:
        lines = sorted({owner[t].id for t in d.types_run})
        out.append(Result(PASS, "types-line",
                          f"every type it runs is in a line's block ({', '.join(lines) or 'none'})"))
    return out


def _ranges(reg: R.Registry, f: R.Firmware, d: I.Descriptor) -> list[Result]:
    allowed = {f.id} | set(f.formats) | {m.id for m in reg.formats if m.owner == f.number}
    bad = []
    for r in d.ranges:
        if r.format not in allowed:
            bad.append(f"{r.format}: not its own and not a format its line implements")
            continue
        for sectors in R.DEVICE_SIZES:
            lo = R.Value(r.first_base, r.first).at(sectors)
            hi = R.Value(r.last_base, r.last).at(sectors)
            spans = [(a, b) for a, b, _who in R.writable(reg, f.number, sectors)]
            if lo > hi or not any(a <= lo and hi <= b for a, b in spans):
                bad.append(f"{r.format} {lo:#x}..{hi:#x} outside what line {f.number} may write "
                           f"({sectors:,}-sector device)")
                break
    if bad:
        return [Result(FAIL, "drive", "; ".join(bad))]
    return [Result(PASS, "drive", f"{len(d.ranges)} declared +Drive ranges, each inside the line's own ranges or "
                                  "a format it implements")]


def _ram(reg: R.Registry, f: R.Firmware, img: bytes) -> list[Result]:
    chunks, why = _area(img)
    if chunks is None:
        return [Result(INFO, "line-ram", f"RAM not compared with the line: {why}")]
    kernel = reg.firmware(R.KERNEL)
    bad = []
    for cid, c in chunks:
        if cid != b"CODE" or len(c) < 16:
            continue
        load, n, bss = be32(c, 0), be32(c, 4), be32(c, 8)
        span = (load, load + n + bss)
        if load == MT_LOAD and kernel is not None:
            ok = any(a <= span[0] and span[1] <= b for a, b in kernel.ram)       # the kernel's own chunk
        elif f.ram:
            ok = any(a <= span[0] and span[1] <= b for a, b in f.ram)
        else:
            ok = True
        if not ok:
            bad.append(f"{load:#010x}+{n + bss:,}")
    if bad:
        return [Result(FAIL, "line-ram", "CODE chunks outside line " + str(f.number) + "'s RAM: " + ", ".join(bad))]
    if not f.ram:
        return [Result(INFO, "line-ram", f"line {f.number} declares no RAM: the chunks are not compared")]
    return [Result(PASS, "line-ram", f"every CODE chunk inside line {f.number}'s RAM ranges")]


def _opens(reg: R.Registry, d: I.Descriptor) -> list[Result]:
    own = any(o.takes(d.identity) for o in d.opens)
    names = "; ".join(f"{o.brand} . {o.name} . {I.version_text(o.lo)} . {I.version_text(o.hi)}" for o in d.opens)
    why = [] if own else ["not its own projects (its identity is in no entry)"]
    lines = {(g.brand, g.name) for g in reg.firmwares}
    why += [f"{o.brand} . {o.name} is no registry line" for o in d.opens if (o.brand, o.name) not in lines]
    why += [f"{o.brand} . {o.name}: min above max" for o in d.opens if o.lo > o.hi]
    text = f"opens {names or 'nothing'}" + (": " + "; ".join(why) if why else "")
    return [Result(FAIL if why else PASS, "opens", text)]


def check_registry(img: bytes, reg: R.Registry) -> list[Result]:
    d, out = _descriptor(img)
    if d is None:
        return out
    f, res = _line(reg, d)
    out += res
    if f is None:
        return out
    return out + _types(reg, f, d) + _ranges(reg, f, d) + _ram(reg, f, img) + _opens(reg, d)
