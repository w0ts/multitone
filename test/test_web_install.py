"""The installer's checks (site/multitone-install.js) and the stage-1 rules (site/multitone-fw.js stage1Info,
multitone-flash.js policy), in node: what may be flashed, the defaults, and a stage 1 told apart from stock and from
a Wishes build. Nothing opens a MIDI port.

The checks on real files need, untracked: DN2_OS112 (Elektron's OS 1.12 .syx), MT_STAGE1_SYX (a Multitone stage 1
build, e.g. Wishes' DN2multitone_s1speed2 test build) and WEB_FLASH_SYX (a Wishes build). Without them those tests skip.
"""
from __future__ import annotations

import json
import re
import os
import pathlib
import shutil
import subprocess

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SITE = ROOT / "site"

JS = r"""
const fs = require("fs"), crypto = require("crypto");
const I = require(process.argv[1] + "/multitone-install.js"), W = require(process.argv[1] + "/multitone-fw.js");
const [stockP, resultP, list] = process.argv.slice(2);
const stock = new Uint8Array(fs.readFileSync(stockP)), result = new Uint8Array(fs.readFileSync(resultP));
const sha = crypto.createHash("sha256").update(result).digest("hex");
const c = W.checkFirmware(result);
const cleared = list === "listed" ? [{ sha256: sha, version: "test" }] : [];
console.log(JSON.stringify({ stage1: W.stage1Info(c.bytes), errors: I.checkResult({ stock, result, sha256: sha, cleared }),
  stockErrors: I.checkStock(stock, crypto.createHash("sha256").update(stock).digest("hex")) }));
"""


def _node_rules() -> dict:
    if not shutil.which("node"):
        pytest.skip("no node")
    r = subprocess.run(["node", str(ROOT / "scripts" / "web_flash_check.mjs"), "rules"], capture_output=True, text=True, timeout=60, check=False)
    rep = json.loads(r.stdout)
    bad = [f"{c['name']}: {c['detail']}" for c in rep["checks"] if not c["ok"]]
    assert r.returncode == 0 and not bad, "\n".join(bad) or r.stderr
    return rep


def _files(*names: str) -> list[pathlib.Path]:
    paths = [os.environ.get(n) for n in names]
    if not all(p and pathlib.Path(p).is_file() for p in paths):
        pytest.skip("needs " + ", ".join(names))
    return [pathlib.Path(p) for p in paths]


def _check(stock: pathlib.Path, result: pathlib.Path, listed: bool) -> dict:
    if not shutil.which("node"):
        pytest.skip("no node")
    r = subprocess.run(["node", "-e", JS, str(SITE), str(stock), str(result), "listed" if listed else "empty"],
                       capture_output=True, text=True, timeout=120, check=True)
    return json.loads(r.stdout)


def test_what_may_be_flashed_and_the_defaults():
    """only a stage 1 flashes (the User, 2026-11-25: "we dont offer to flash wishes, only to drive+"); a Wishes build and
    any other file go to the +Drive; Multitone found: the +Drive by default; a
    guest: refused; no Multitone: Flash only; the User's texts word for word"""
    names = {c["name"] for c in _node_rules()["checks"]}
    assert "rules: only a stage 1 may be flashed" in names and "rules: a Wishes build and any other file go to the +Drive" in names
    assert "rules: no Multitone: no +Drive; only a stage 1 flashes" in names


def test_the_stage_1_check_on_synthetic_areas():
    """the 'MTKT' kernel CODE chunk at 0x47F00000 alone passes; with another CODE chunk, or a Wishes-style area, fails"""
    names = {c["name"] for c in _node_rules()["checks"] if c["ok"]}
    assert "stage 1: the 'MTKT' kernel CODE chunk at 0x47F00000, alone: a stage 1, its build id read" in names
    assert "stage 1: the kernel and another CODE chunk: refused" in names
    assert "stage 1: a Wishes-style area (code elsewhere, no MTKT): refused" in names
    assert "stage 1: an empty list refuses everything" in names


def test_a_real_stage_1_passes_only_when_listed():
    stock, s1 = _files("DN2_OS112", "MT_STAGE1_SYX")
    ok = _check(stock, s1, listed=True)
    assert ok["stockErrors"] == [] and ok["stage1"]["ok"] and ok["errors"] == [], ok
    empty = _check(stock, s1, listed=False)
    assert empty["errors"] == ["its sha256 is not a cleared Multitone build's (multitone.json)"], empty


def test_stock_and_a_wishes_build_are_not_a_stage_1():
    stock, wishes = _files("DN2_OS112", "WEB_FLASH_SYX")
    w = _check(stock, wishes, listed=True)
    assert not w["stage1"]["ok"] and "without Multitone's kernel" in w["stage1"]["why"]
    assert any(e.startswith("not a Multitone stage 1") for e in w["errors"])
    s = _check(stock, stock, listed=True)
    assert not s["stage1"]["ok"] and "no Multitone kernel" in s["stage1"]["why"]


def test_the_lists_hold_cleared_stage1_only():
    """multitone.json lists the cleared stage-1 builds only, newest first, each named by its sha256 and its code zip
    (Wishes' scripts/web_bundle.py --multitone); nothing else ever flashes from this site (no list of Wishes builds:
    Wishes goes to the +Drive only)"""
    builds = json.loads((SITE / "multitone.json").read_text())
    for b in builds:
        assert set(b) >= {"version", "file", "sha256", "zip", "zipSha"}, b
        assert re.fullmatch(r"[0-9a-f]{64}", b["sha256"]) and b["file"] == f"Multitone_{b['version']}.syx"
        assert b["zip"] == f"stage1/code-{b['zipSha'][:12]}.zip"
    vers = [tuple(int(x) for x in b["version"].split(".")) for b in builds]
    assert vers == sorted(vers, reverse=True) and len({b["sha256"] for b in builds}) == len(builds)
    assert not (SITE / "wishes-builds.json").exists()


def _install_check(*files: str) -> dict:
    if not shutil.which("node"):
        pytest.skip("no node")
    r = subprocess.run(["node", str(ROOT / "scripts" / "web_install_check.mjs"), *files], capture_output=True, text=True, timeout=180, check=False)
    rep = json.loads(r.stdout)
    bad = [f"{c['name']}: {c['detail']}" for c in rep["checks"] if not c["ok"]]
    assert r.returncode == 0 and not bad, "\n".join(bad) or r.stderr
    return rep


def test_the_input_zip_rules():
    """a .zip with exactly one .syx (stored or deflated, CRC checked, __MACOSX ignored); two, none, a bad CRC: refused"""
    names = {c["name"] for c in _install_check()["checks"]}
    assert "zip: two .syx: refused" in names and "zip: a CRC that differs: refused" in names


def test_the_input_is_the_right_file_as_syx_and_zip():
    """stock 1.12 (its .syx, Elektron's own zip) and a listed stage 1 (.syx, .zip) are taken; an unlisted stage 1 and
    a Wishes build are not the right file"""
    stock, stage1, wishes = _files("DN2_OS112", "MT_STAGE1_SYX", "WEB_FLASH_SYX")
    dist = os.environ.get("DN2_OS112_ZIP") or str(stock.with_name("Digitone_II_OS1.12_dist.zip"))
    if not pathlib.Path(dist).is_file():
        pytest.skip("needs Elektron's Digitone_II_OS1.12_dist.zip beside DN2_OS112 (or DN2_OS112_ZIP)")
    rep = _install_check(str(stock), dist, str(stage1), str(wishes))
    assert rep.get("files") and len(rep["checks"]) >= 15
