"""The manager's sample read-back (site/manager/samplesback.js) against a fake DN2 answering Wishes' sample link 8
(scripts/web_samplesback_check.mjs, after dn2-wishes test/test_linkread.py's FakeDN2). Nothing opens a MIDI port."""
from __future__ import annotations

import json
import pathlib
import shutil
import subprocess

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]


def test_read_back_and_put_back_against_a_fake_link_8():
    if not shutil.which("node"):
        pytest.skip("no node")
    r = subprocess.run(["node", str(ROOT / "scripts" / "web_samplesback_check.mjs")], capture_output=True, text=True, timeout=120, check=False)
    rep = json.loads(r.stdout)
    bad = [f"{c['name']}: {c['detail']}" for c in rep["checks"] if not c["ok"]]
    assert r.returncode == 0 and not bad, "\n".join(bad) or r.stderr
    assert len(rep["checks"]) >= 15
