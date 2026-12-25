"""Fast transfer over many samples (scripts/web_fast_many_check.mjs): the "still here" on its own clock, the mode or the
connection lost on the way, the failures listed, nothing sent twice. A fake DN2 in a headless Chrome (else skips)."""
from __future__ import annotations

import pytest

from test.web_site import build_site, run_check, served


@pytest.mark.parametrize("part, name", [
    ("keep", "many short samples: the page keeps saying it is still here"),
    ("lost", "back and OK: it goes on, everything there once, nothing by MIDI"),
])
def test_many_samples(tmp_path, part, name):
    out = build_site(tmp_path / "site", "--no-dnx")
    with served(out) as base:
        assert name in {c["name"] for c in run_check("web_fast_many_check.mjs", base, part)["checks"]}
