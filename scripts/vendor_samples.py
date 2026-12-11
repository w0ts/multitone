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


# Multitone's site carries no explanatory text (the User, 2026-11-25: "i am tired of the your text"; "1 · Instrument =>
# remove"): what is cut from Wishes' parts, by regular expression, each one required to match exactly once. Labels,
# status and error lines, and the replace warnings stay.
TRIMS = (
    (r"\n    <h2>1 · Instrument</h2>", ""),
    (r'(<p id="devInfo" class="note">)Allow MIDI \(with SysEx\) when the browser asks\..*?(</p>)', r"\1\2"),
    (r"\n    <h2>2 · Transfer</h2>", ""),
    (r' title="Your system\'s folder dialog shows folders only;[^"]*"', ""),
    (r'\n    <p class="note">Select samples on the left and press Send,.*?</p>', ""),
    (r"<h2>3 · Memory</h2>", "<h2>Memory</h2>"),
    (r"<h2>4 · Transfers</h2>", "<h2>Transfers</h2>"),
    (r"\n  <section>\n    <h2>5 · Firmware</h2>.*?</section>\n", ""),
    (r"<h2>6 · Diagnostics</h2>\n    <p class=\"note\" style=\"margin-top:0\">For bug reports:.*?</p>", "<h2>Diagnostics</h2>"),
    # Wishes cd4fa3cd (2026-12-10): ERASE MOD DATA became "Erase this firmware's data"
    (r"<h2>7 · Erase this firmware's data</h2>\n    <p class=\"note\" style=\"margin-top:0\">Erases what Wishes keeps.*?</p>", "<h2>Erase this firmware's data</h2>"),
    (r'(lib: dev && dev\.proto < 5 \? "The library needs v0\.31 or later on the instrument\."\n        : )"The \+Drive library is shared by every project;[^"]*"', r'\1""'),
    (r'(\$\("sendNote"\)\.textContent = mode === "lib"\n      \? )"Each sample goes into the \+Drive library[^"]*"', r'\1""'),
    (r'(      : mode === "add"\n      \? )"Sends the new samples and the slot list only\.[^"]*"', r'\1""'),
    (r'(\n      : )"Sending replaces your samples on the instrument with this list;[^"]*";', r'\1"";'),
    # the connection is Multitone's (multitone-midi.js, the User: "automatically find the ports and automatically
    # connect"): the ports it found (window.MultitoneMidiPorts), and no MIDI request at load (it would prompt)
    (r'out = midi\.outputs\.get\(\$\("outSel"\)\.value\); inp = midi\.inputs\.get\(\$\("inSel"\)\.value\);',
     'const mp = window.MultitoneMidiPorts ? window.MultitoneMidiPorts() : null; '
     'out = midi.outputs.get(mp ? mp.out : $("outSel").value); inp = midi.inputs.get(mp ? mp.in : $("inSel").value);'),
    # no blame on Overbridge (the User, 2026-11-25: "midi works in overbridge")
    (r'no answer from the instrument \(USB CONFIG: USB MIDI or Overbridge\?\)', 'no answer from the instrument'),
    (r'  if \(navigator\.requestMIDIAccess\) navigator\.requestMIDIAccess\(\{ sysex: true \}\)\.then\(m => \{ midi = m; m\.onstatechange = fillPorts; fillPorts\(\); \}\)\.catch\(\(\) => \{\}\);\n  else \{',
     '  if (!navigator.requestMIDIAccess) {'),
)


def trim(text: str) -> str:
    for pattern, new in TRIMS:
        text, n = re.subn(pattern, new, text, count=0, flags=re.S)
        if n != 1:
            raise SystemExit(f"vendor_samples: trim {pattern[:60]!r} matched {n} times, not once")
    return text


def vendor(index: str, commit: str) -> str:
    style = re.search(r"<style>\n(.*?)</style>", index, re.S)
    if not style:
        raise SystemExit("vendor_samples: no <style> block in the page")
    head = (f"<!-- Wishes' Sample import page (github.com/w0ts/dn2-wishes tools/web/index.html), commit {commit}: its style\n"
            "     and its marked parts, taken by scripts/vendor_samples.py. Do not edit here: change Wishes, then take it again. -->\n")
    body = "".join(part(index, name) for name in PARTS)
    return head + "<style>\n" + style.group(1) + "</style>\n" + trim(absolute_links(body))


def main(argv: list[str]) -> int:
    if len(argv) != 3 or not re.fullmatch(r"[0-9a-f]{7,40}", argv[2]):
        raise SystemExit(__doc__)
    DEST.parent.mkdir(parents=True, exist_ok=True)
    DEST.write_text(vendor(Path(argv[1]).read_text(encoding="utf-8"), argv[2]), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
