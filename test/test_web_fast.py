"""Fast transfer in the manager's Samples tab (scripts/web_fast_check.mjs): a headless Chrome against a fake DN2 with Wishes'
USB TRANSFER mode. Nothing opens a MIDI port or a USB device. Needs node and Chrome (else skips)."""
from __future__ import annotations

from test.web_site import build_site, run_check, served


def test_a_long_sample_goes_as_usb_blocks_and_everything_else_by_midi(tmp_path):
    out = build_site(tmp_path / "site", "--no-dnx")
    with served(out) as base:
        names = {c["name"] for c in run_check("web_fast_check.mjs", base)["checks"]}
    assert "sent as blocks: both sides byte for byte, no sample message by MIDI" in names
    assert "Cancel: the DN2 back in its mode, sent by MIDI" in names
