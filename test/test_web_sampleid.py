"""The manager's sample identity (site/manager/sampleid.js) against the Digitakt II's own values
(conformance/tests/sample-identity-vectors.json, computed by DT2 OS 1.17's routine in the emulator). Needs node (else
skips); no browser, no MIDI."""
from __future__ import annotations

from test.web_site import run_check


def test_the_dt2s_values_in_js():
    rep = run_check("web_sampleid_check.mjs")
    names = {c["name"] for c in rep["checks"]}
    assert "streaming: every vector in pieces of 1, 5, 13, 65536" in names
    assert sum(n.endswith(": one shot") for n in names) == 25
