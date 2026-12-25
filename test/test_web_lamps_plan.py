"""The shared lamp installer (site/multitone-lamps.js: its sample-link client, plan, LAMP ORDER, verify) in node against a
model of Wishes' firmware (scripts/web_lamps_plan_check.mjs). No browser, no port. Needs node (else skips)."""
from __future__ import annotations

import json
import pathlib
import shutil
import subprocess

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]


def test_the_lamp_installer_against_a_model_of_the_firmware():
    if not shutil.which("node"):
        pytest.skip("no node")
    r = subprocess.run(["node", str(ROOT / "scripts" / "web_lamps_plan_check.mjs")], capture_output=True, text=True,
                       timeout=120, check=False)
    rep = json.loads(r.stdout)
    bad = [f"{c['name']}: {c['detail']}" for c in rep["checks"] if not c["ok"]]
    assert not bad and r.returncode == 0, bad
    assert len(rep["checks"]) >= 39          # (Wishes 2.0: the lamp ABI cases; 2.1: several lamp ABIs, the releases)


def test_the_manager_and_the_components_carry_the_lamp_file():
    """the Lamps tab's parsers come from the component: the template loads it before the part, the part no longer
    holds them, and both layouts (site.json's group, make_components.sh) copy it"""
    page = (ROOT / "site" / "manager.html").read_text(encoding="utf-8")
    assert page.index('<script src="multitone-lamps.js"></script>') < page.index("<!-- include:lamps -->")
    assert "const DN2Lamps" not in (ROOT / "site" / "parts" / "lamps.html").read_text(encoding="utf-8")
    group = json.loads((ROOT / "site.json").read_text())["groups"]["components"][0]["copy"]
    assert "site/multitone-lamps.js" in group
    assert '"$site/multitone-lamps.js"' in (ROOT / "scripts" / "make_components.sh").read_text()
