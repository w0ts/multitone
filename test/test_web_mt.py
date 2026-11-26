"""Multitone's firmware manager (site/multitone-fw.js; the protocol: docs/protocol-7d03.md; the DN2's side: Wishes'
csrc/multitone/guestrx.c). The checks run in node (scripts/web_mt_check.mjs) against a model of the receiver and
against the document; nothing opens a MIDI port.

The container tests need Elektron's Digitone II OS 1.12 file, which is not tracked: DN2_OS112 (.syx or Elektron's
.zip), or Digitone_II_OS1.12.syx beside the main checkout. Without it those tests say so and skip.
"""
from __future__ import annotations

import json
import os
import pathlib
import re
import shutil
import subprocess
import zipfile

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SITE = ROOT / "site"
DOC = ROOT / "docs" / "protocol-7d03.md"
HARNESS = ROOT / "scripts" / "web_mt_check.mjs"


def _node(*args: str, timeout: int = 300) -> dict:
    if not shutil.which("node"):
        pytest.skip("no node")
    r = subprocess.run(["node", str(HARNESS), *args], capture_output=True, text=True, timeout=timeout, check=False)
    assert r.stdout, r.stderr
    rep = json.loads(r.stdout)
    bad = [f"{c['name']}: {c['detail']}" for c in rep["checks"] if not c["ok"]]
    assert r.returncode == 0 and not bad, "\n".join(bad) or r.stderr
    return rep


def _main_checkout() -> pathlib.Path:
    common = subprocess.run(["git", "rev-parse", "--git-common-dir"], cwd=ROOT, capture_output=True, text=True, check=False)
    return (ROOT / common.stdout.strip()).resolve().parent if common.returncode == 0 else ROOT


def _stock_syx(tmp: pathlib.Path) -> pathlib.Path | None:
    for p in (os.environ.get("DN2_OS112"), _main_checkout().parent / "Digitone_II_OS1.12.syx"):
        if not (p and pathlib.Path(p).is_file()):
            continue
        p = pathlib.Path(p)
        if p.suffix == ".zip":
            out = tmp / "Digitone_II_OS1.12.syx"
            out.write_bytes(zipfile.ZipFile(p).read("Digitone_II_OS1.12.syx"))
            return out
        return p
    return None


def _stock_numbers() -> dict[str, str]:
    """the document's check:stock112 table"""
    text = DOC.read_text(encoding="utf-8")
    part = text[text.index("<!-- check:stock112 -->"):]
    return {m.group(1): m.group(2) for m in re.finditer(r"^\| (v[12] [a-z_0-9 ]+?) \| ([^|]+?) \|$", part, re.M)}


def test_the_module_against_the_document():
    """the commands, statuses, constants, INFO's words, BEGIN2's arguments, both headers and the example frames of
    docs/protocol-7d03.md, against the module"""
    rep = _node("doc")
    names = {c["name"] for c in rep["checks"]}
    assert "doc: BEGIN2's arguments: 108 bytes at the document's offsets" in names
    assert "doc: slot2: the module reads its fields" in names and "doc: seven example frames" in names


def test_the_protocol_against_a_model_of_the_receiver():
    """8-in-7 as guestrx.c packs it (and back), the .syx checks, and every path of a session: clean (header last),
    lost replies and requests, a wrong read-back, Abort, PICK / PICK 0 / FORGET, no receiver, no +Drive."""
    rep = _node("synthetic")
    names = {c["name"] for c in rep["checks"]}
    assert "pack7 is guestrx.c's (600 B)" in names and "unpack7(pack7) round trip (519 B)" in names
    assert "read back wrong: refused, slot empty" in names and "Abort: stopped, the slot (used before) stays empty" in names
    assert "an older receiver's refusal of the repeated short last sector: taken as done" in names


def test_stock_112_in_both_formats_as_the_document_says(tmp_path):
    """format v1 into a receiver of protocol 1, format v2 into one of protocol 2: the lengths, CRCs, image and ranges
    are the document's (measured with Wishes' mt_slot.py)"""
    syx = _stock_syx(tmp_path)
    if syx is None:
        pytest.skip("no Digitone II OS 1.12 file (DN2_OS112)")
    want = _stock_numbers()
    rep = _node("container", str(syx))
    assert rep["version"] == "1.12" and rep["product"] == 52 and 3 in rep["sections"]
    assert rep["len"] == int(want["v1 len"]) and rep["crc"] == want["v1 crc"]
    assert rep["install"]["writes"] == int(want["v1 sectors"]) and rep["install"]["readBack"] == want["v1 crc"].lstrip("0")
    v2 = rep["v2"]
    assert v2["len"] == int(want["v2 len"]) and f"{v2['crc']:08x}" == want["v2 crc"]
    assert v2["imgLen"] == int(want["v2 img_len"]) and f"{v2['imgCrc']:08x}" == want["v2 img_crc"]
    ranges = [want[k].split() for k in ("v2 range 0", "v2 range 1")]
    assert [[o, n, f"{c:08x}"] for o, n, c in v2["ranges"]] == [[int(o), int(n), c] for o, n, c in ranges]
    assert rep["install2"]["writes"] == int(want["v2 sectors"]) and rep["install2"]["readBack"] == want["v2 crc"].lstrip("0")


def test_the_manager_only_mounts_the_panel():
    """the panel is one module: the manager mounts it once, with the browser's MIDI; the module has no globals but its own"""
    main = (SITE / "manager" / "main.js").read_text()
    assert main.count("opts.fw.mount(") == 1 and main.count("opts.flash.mount(") == 1 and "fw: opts.fw || root.MultitoneFw" in (SITE / "multitone-manager.js").read_text()
    assert "busy: () => running !== null" in main                    # one user of the port at a time
    mod = (SITE / "multitone-fw.js").read_text()
    assert "requestMIDIAccess" not in mod and "document." not in mod and "window." not in mod
    assert 'addEventListener("midimessage"' in mod and ".onmidimessage =" not in mod and ".onstatechange =" not in mod
    assert "root.MultitoneFw = api" in mod and "WishesMultitone" not in mod
    go = mod.split('el("go").onclick = async () => {', 1)[1]
    assert go.index("ask(") < go.index(".install(")                  # clicked, then confirmed
    for fn in ("async function pickSlot(n) {", "async function forgetSlot(n) {", 'el("none").onclick = async () => {'):
        body = mod.split(fn, 1)[1]
        assert body.index("ask(") < body.index("await run(")
    assert "Unchecked file:" in mod and "STOCK_112_SHA256" in mod


def test_the_site_carries_the_module(tmp_path):
    out = tmp_path / "site"
    subprocess.run(["bash", str(ROOT / "scripts" / "make_site.sh"), str(out), "--no-dnx"], check=True, capture_output=True)
    assert (out / "multitone-fw.js").read_bytes() == (SITE / "multitone-fw.js").read_bytes()
    assert '<script src="multitone-fw.js"></script>' in (out / "manager.html").read_text(encoding="utf-8")
