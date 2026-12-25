"""The Samples tab's "Used in" (scripts/web_uses_check.mjs) and folders and names (scripts/web_folders_check.mjs): New folder, Rename, Move, the folders a send needs counted
before it. A fake DN2 in a headless Chrome (else skips)."""
from __future__ import annotations

from test.web_site import build_site, run_check, served


def test_folders_and_names(tmp_path):
    out = build_site(tmp_path / "site", "--no-dnx")
    with served(out) as base:
        names = {c["name"] for c in run_check("web_folders_check.mjs", base)["checks"]}
    assert "OK: what fits is sent, the rest listed" in names


def test_used_in(tmp_path):
    out = build_site(tmp_path / "site", "--no-dnx")
    with served(out) as base:
        names = {c["name"] for c in run_check("web_uses_check.mjs", base)["checks"]}
    assert "one there already: told only when the DN2 does not know it" in names
