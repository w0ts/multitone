#!/usr/bin/env python3
"""Take the Samples tab from Wishes' Sample import page: python3 scripts/vendor_samples.py WISHES_INDEX COMMIT

WISHES_INDEX is Wishes' tools/web/index.html (github.com/w0ts/dn2-wishes) at COMMIT. Its first <style> block and the
parts it marks "<!-- shared:NAME -->" ... "<!-- /shared:NAME -->" (instrument, samples, scripts) are written to
site/parts/wishes-samples.html, with the commit they came from; scripts/make_page.py fills site/manager.html's
include lines from that file. Links to other Wishes pages (relative there) become absolute links to the Wishes site,
so nothing on Multitone's site is fetched from, or depends on, the Wishes site. A missing or doubled mark fails.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / "site" / "parts" / "wishes-samples.html"
PARTS = ("instrument", "samples", "scripts")
WISHES = "https://w0ts.github.io/dn2-wishes/"
WISHES_PAGES = ("about.html", "builder.html", "samples.html", "presets.html", "help.html", "index.html")


def part(src: str, name: str) -> str:
    a, b = f"<!-- shared:{name} -->\n", f"<!-- /shared:{name} -->"
    if src.count(a) != 1 or src.count(b) != 1:
        raise SystemExit(f"vendor_samples: the page must mark {name} exactly once ({a.strip()} ... {b})")
    return src[src.index(a):src.index(b) + len(b)] + "\n"


def absolute_links(text: str) -> str:
    for page in WISHES_PAGES:
        text = text.replace(f'href="{page}"', f'href="{WISHES}{page}" target="_blank" rel="noopener"')
    return text


def vendor(index: str, commit: str) -> str:
    style = re.search(r"<style>\n(.*?)</style>", index, re.S)
    if not style:
        raise SystemExit("vendor_samples: no <style> block in the page")
    head = (f"<!-- Wishes' Sample import page (github.com/w0ts/dn2-wishes tools/web/index.html), commit {commit}: its style\n"
            "     and its marked parts, taken by scripts/vendor_samples.py. Do not edit here: change Wishes, then take it again. -->\n")
    body = "".join(part(index, name) for name in PARTS)
    return head + "<style>\n" + style.group(1) + "</style>\n" + absolute_links(body)


def main(argv: list[str]) -> int:
    if len(argv) != 3 or not re.fullmatch(r"[0-9a-f]{7,40}", argv[2]):
        raise SystemExit(__doc__)
    DEST.parent.mkdir(parents=True, exist_ok=True)
    DEST.write_text(vendor(Path(argv[1]).read_text(encoding="utf-8"), argv[2]), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
