#!/usr/bin/env python3
"""Make the manager page: python3 scripts/make_page.py site/manager.html site/parts/wishes-samples.html OUT/manager.html

site/manager.html is a template: Multitone's own content (what it is, the power-on keys, what each tab needs) and the
device manager (tabs Firmware, Projects, Presets, Kits, Backup, Samples; the WRITE switch; the dialog; manager/main.js).
Its Samples tab is Wishes' Sample import itself: each line "<!-- include:NAME -->" (and "/* include:style */" in its
<style>) is replaced by the part of site/parts/wishes-samples.html (scripts/vendor_samples.py) marked
"<!-- shared:NAME -->" ... "<!-- /shared:NAME -->" (the style: that file's <style> block).
A missing or doubled mark fails loudly; nothing is laid out half-made. (Wishes' scripts/make_multitone.py, as it was.)
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

PARTS = ("instrument", "samples", "scripts")


def part(src: str, name: str) -> str:
    a, b = f"<!-- shared:{name} -->\n", f"<!-- /shared:{name} -->"
    if src.count(a) != 1 or src.count(b) != 1:
        raise SystemExit(f"make_page: the parts file must mark {name} exactly once ({a.strip()} ... {b})")
    return src[src.index(a) + len(a):src.index(b)]


def build(template: str, parts: str) -> str:
    style = re.search(r"<style>\n(.*?)</style>", parts, re.S)
    if not style or "/* include:style */" not in template:
        raise SystemExit("make_page: no <style> in the parts file, or no /* include:style */ in the template")
    out = template.replace("/* include:style */\n", style.group(1), 1)
    for name in PARTS:
        line = f"<!-- include:{name} -->\n"
        if out.count(line) != 1:
            raise SystemExit(f"make_page: the template must hold {line.strip()} exactly once")
        out = out.replace(line, part(parts, name), 1)
    if re.search(r"<!-- include:[a-z]+ -->|/\* include:[a-z]+ \*/", out):
        raise SystemExit("make_page: an include was left unfilled")
    return out


def main(argv: list[str]) -> int:
    if len(argv) != 4:
        raise SystemExit(__doc__)
    template, parts, dest = (Path(p) for p in argv[1:])
    dest.write_text(build(template.read_text(encoding="utf-8"), parts.read_text(encoding="utf-8")), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
