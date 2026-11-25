"""The flasher (site/multitone-flash.js; Wishes' wishes-flash.js with a panel): its protocol half against a fake DN2
and against Elektron Transfer's recorded update (scripts/web_flash_check.mjs), and its panel's rules. Nothing opens a
MIDI port. The panel's mount API and both targets in a real headless Chrome: test_web_components.py.

The replay needs the recording and the .syx it carried. Neither is tracked (firmware is never committed): set
WEB_FLASH_CAPTURE (the midi_tap log) and WEB_FLASH_SYX (DN2wishes v0.65.1, sha256 starting 9b89e2b9). Without them
that test says so and skips.
"""
from __future__ import annotations

import json
import os
import pathlib
import shutil
import subprocess

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SITE = ROOT / "site"
HARNESS = ROOT / "scripts" / "web_flash_check.mjs"


def _node(*args: str, timeout: int = 120) -> dict:
    if not shutil.which("node"):
        pytest.skip("no node")
    r = subprocess.run(["node", str(HARNESS), *args], capture_output=True, text=True, timeout=timeout, check=False)
    assert r.stdout, r.stderr
    rep = json.loads(r.stdout)
    bad = [f"{c['name']}: {c['detail']}" for c in rep["checks"] if not c["ok"]]
    assert r.returncode == 0 and not bad, "\n".join(bad) or r.stderr
    return rep


def test_the_protocol_against_a_fake_dn2():
    """CRC variant, framing against recorded bytes, image checks, and every path of a session: clean,
    bad CRC (resend; too many: cancel), device error, timeout, start refused, Abort before and after the
    last chunk, a lost port, the wrong device or OS, an image over 2 MiB, a broken file."""
    rep = _node("synthetic")
    assert len(rep["checks"]) >= 30


def test_the_flasher_replays_transfers_recorded_update_byte_for_byte():
    cap, syx = os.environ.get("WEB_FLASH_CAPTURE"), os.environ.get("WEB_FLASH_SYX")
    if not (cap and syx and pathlib.Path(cap).is_file() and pathlib.Path(syx).is_file()):
        pytest.skip("the recording or its .syx is not here (set WEB_FLASH_CAPTURE and WEB_FLASH_SYX)")
    rep = _node("replay", cap, syx, timeout=300)
    assert rep["writes"] == 1245


def test_the_panel_never_starts_by_itself():
    """MIDI only on a click; Flash only after a device answered, the risks ticked, the host's verify and a confirm"""
    mod = (SITE / "multitone-flash.js").read_text(encoding="utf-8")
    panel = mod.split("function mount(el, opts = {}) {", 1)[1]
    assert panel.count("requestMIDIAccess({ sysex: true })") == 1 and "async function access()" in panel
    assert panel.count(".flash(") == 1
    go = panel.split('r("go").onclick = async () => {', 1)[1]
    assert go.index("opts.verify") < go.index("ask(") < go.index(".flash(")
    assert "!(S.dev && S.dev.ok) || !ticked" in panel
    for tick in ("+Drive", "Stable power", "Transfer, Overbridge", "DIN MIDI cable", "UPGRADE OS NOW?"):
        assert tick in mod.split('data-r="risk"', 1)[0].rsplit("<label", 1)[1], tick


def test_the_panel_warns_about_multitone_and_checks_for_a_guest():
    """(a) says what a stock OS update does to Multitone (docs/embedding.md: the design's rule); a firmware Multitone
    booted from a slot (7D 03 INFO, booted as a guest) keeps Flash off"""
    mod = (SITE / "multitone-flash.js").read_text(encoding="utf-8")
    assert "replaces Multitone's stage 1 in the flash" in mod and "stay on the +Drive" in mod and "STOP held" in mod
    assert "await bootedAsGuest()" in mod and "{ ok: false }" in mod


def test_the_module_has_no_globals_but_its_own():
    mod = (SITE / "multitone-flash.js").read_text(encoding="utf-8")
    assert "root.MultitoneFlash = api" in mod and "WishesFlash" not in mod
    assert ".onmidimessage =" not in mod and ".onstatechange =" not in mod and "document." not in mod and "window." not in mod


def test_the_site_carries_the_flasher(tmp_path):
    out = tmp_path / "site"
    subprocess.run(["bash", str(ROOT / "scripts" / "make_site.sh"), str(out), "--no-dnx"], check=True, capture_output=True)
    assert (out / "multitone-flash.js").read_bytes() == (SITE / "multitone-flash.js").read_bytes()
    page = (out / "flash.html").read_text(encoding="utf-8")
    assert page.index('<script src="multitone-fw.js"></script>') < page.index('<script src="multitone-flash.js"></script>')
    assert "MultitoneFlash.mount(" in page
