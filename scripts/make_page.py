#!/usr/bin/env python3
"""Make the manager page: python3 scripts/make_page.py site/manager.html site/parts/samples.html [MORE PARTS] OUT/manager.html

site/manager.html is a template: Multitone's own content (what it is, the power-on keys, what each tab needs) and the
device manager (tabs Firmwares, Projects, Presets, Kits, Samples, Backup; the confirm dialog; manager/main.js).
Its Samples tab (Wishes' sample link) is site/parts/samples.html: each line "<!-- include:NAME -->" (and "/* include:style */" in its
<style>) is replaced by the part of site/parts/samples.html marked
"<!-- shared:NAME -->" ... "<!-- /shared:NAME -->" (the style: that file's <style> block).
More parts files (site/parts/lamps.html: the Lamps tab, its part "lamps") each fill their own include lines the same
way, their <style> after the first's; the template must hold each such include line exactly once. A missing or doubled
mark fails loudly; nothing is laid out half-made. Wishes' site runs this same script on this same
file (its scripts/make_manager.py, through the submodule), so both sites show the same manager.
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


def build(template: str, parts: str, *more: str) -> str:
    """TEMPLATE filled with PARTS (instrument, samples, scripts) and each of MORE (its own parts, by their marks)"""
    styles = [re.search(r"<style>\n(.*?)</style>", x, re.S) for x in (parts, *more)]
    if not all(styles) or "/* include:style */" not in template:
        raise SystemExit("make_page: no <style> in a parts file, or no /* include:style */ in the template")
    out = template.replace("/* include:style */\n", "".join(st.group(1) for st in styles), 1)
    for src, names in ((parts, PARTS), *((x, tuple(re.findall(r"^<!-- shared:([a-z]+) -->$", x, re.M))) for x in more)):
        if not names:
            raise SystemExit("make_page: a parts file without a <!-- shared:NAME --> part")
        for name in names:
            line = f"<!-- include:{name} -->\n"
            if out.count(line) != 1:
                raise SystemExit(f"make_page: the template must hold {line.strip()} exactly once")
            out = out.replace(line, part(src, name), 1)
    if re.search(r"<!-- include:[a-z]+ -->|/\* include:[a-z]+ \*/", out):
        raise SystemExit("make_page: an include was left unfilled")
    return out


def main(argv: list[str]) -> int:
    if len(argv) < 4:
        raise SystemExit(__doc__)
    template, dest, parts = Path(argv[1]), Path(argv[-1]), [Path(p) for p in argv[2:-1]]
    dest.write_text(build(template.read_text(encoding="utf-8"), *(p.read_text(encoding="utf-8") for p in parts)),
                    encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
