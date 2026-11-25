"""Replies are never dropped (the User's installer, 2026-11-25: "no answer to 0x1" after "ignored a reply 0x81 to request 1"):
two pages on one pretend DN2, a statechange while a port opens (as Chrome fires it) and one afterwards
(scripts/web_reply_check.mjs). Measured cause: that statechange started a second attach and a second probe with a new
session whose ids also began at 1, so the first probe's reply went to the second session and the first timed out.
Nothing opens a MIDI port. Needs node and Chrome (else skips)."""
from __future__ import annotations

from test.web_site import build_site, run_check, served


def test_two_pages_and_a_statechange_keep_their_replies(tmp_path):
    out = build_site(tmp_path / "site", "--no-dnx")
    with served(out) as base:
        rep = run_check("web_reply_check.mjs", base)
    names = {c["name"] for c in rep["checks"]}
    assert "both still connected after 2.5 s: no 'no answer'" in names
    assert "no ping twice with the same id from one page" in names
