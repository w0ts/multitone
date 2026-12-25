"""Stereo samples in the manager (scripts/web_stereo_check.mjs): the page's sample code in node (left and right packed, one
gain, sizes, the question a firmware is asked), then the Samples tab in a headless Chrome against a fake DN2 that takes
stereo and one that does not: Keep stereo on, or off with its reason; what is sent and what the lists show.
Nothing opens a MIDI port. Needs node, the page Chrome too (else skips)."""
from __future__ import annotations

from test.web_site import build_site, run_check, served


def test_the_sample_code_and_the_question():
    names = {c["name"] for c in run_check("web_stereo_check.mjs")["checks"]}
    assert "packed left then right, 4 bytes a frame" in names
    assert "the question to a mono firmware: no, nothing kept" in names
    assert "the question to a stereo firmware whose library is full: yes" in names


def test_the_samples_tab_on_both_kinds_of_firmware(tmp_path):
    out = build_site(tmp_path / "site", "--no-dnx")
    with served(out) as base:
        names = {c["name"] for c in run_check("web_stereo_check.mjs", base)["checks"]}
    assert "stereo firmware: a file dropped on the library goes as format 2" in names
    assert "mono firmware: Keep stereo off, disabled, one reason" in names
