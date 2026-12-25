"""The manager's long lists (scripts/web_lists_check.mjs): the sample library by Wishes' PAGE command, the same as by LIST in a
tenth of the questions; the presets' machines and tags from the DN2's directory, and by reading each file on a firmware without
it. Nothing opens a MIDI port. Needs node, the Presets tab Chrome too (else skips)."""
from __future__ import annotations

from test.web_site import build_site, run_check, served


def test_the_sample_library_in_long_pages():
    names = {c["name"] for c in run_check("web_lists_check.mjs")["checks"]}
    assert "the same library as LIST gives: samples, folders, parents, room" in names


def test_the_presets_machines_and_tags(tmp_path):
    out = build_site(tmp_path / "site", "--no-dnx")
    with served(out) as base:
        names = {c["name"] for c in run_check("web_lists_check.mjs", base + "manager.html")["checks"]}
    assert "machines and tags from the directory: no preset's file read" in names
    assert "a firmware without the list: each file read once, as before" in names
