"""The shared connection (site/multitone-midi.js) in a headless Chrome with a fake Web MIDI (scripts/web_connect_check.mjs):
auto-connect on a granted permission, connect on statechange, unplug and replug, eject turning the automatic connection off
(remembered), nothing asked without the permission, the port choice only with two Digitone IIs, and the row order.
Nothing opens a MIDI port. Needs node and Chrome (else skips)."""
from __future__ import annotations

from test.web_site import build_site, run_check, served


def test_the_connection_finds_and_follows_the_digitone(tmp_path):
    out = build_site(tmp_path / "site", "--no-dnx")
    with served(out) as base:
        rep = run_check("web_connect_check.mjs", base)
    names = {c["name"] for c in rep["checks"]}
    assert "permission granted, a Digitone II there: connected at load" in names
    assert "eject: disconnected, the automatic connection off (remembered)" in names
    assert "two Digitone IIs: the port choice, with both" in names
