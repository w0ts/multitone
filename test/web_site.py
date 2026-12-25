"""The laid-out site, served as the User opens it, for the headless page checks (test_web_manager_tabs.py):
scripts/make_site.sh OUT, then python's http.server on a port the OS picks (never a reserved one), and the node +
Chrome checks of scripts/web_cdp.mjs. (Wishes' test/web_site.py, for Multitone's site.)"""
from __future__ import annotations

import contextlib
import json
import pathlib
import re
import shutil
import subprocess
import sys
import threading
from collections.abc import Iterator

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]


def build_site(out: pathlib.Path, *flags: str) -> pathlib.Path:
    r = subprocess.run(["bash", str(ROOT / "scripts" / "make_site.sh"), str(out), *flags],
                       capture_output=True, text=True, timeout=600, check=False)
    assert r.returncode == 0, r.stderr
    return out


# python -m http.server with room for a page's burst of requests: its own queue of 5 connections resets the rest, and a page
# whose module did not load never connected (test_web_fast.py failed about one run in three, 2026-12-25)
SERVER = "import runpy, socketserver; socketserver.TCPServer.request_queue_size = 128; runpy.run_module('http.server', run_name='__main__')"


@contextlib.contextmanager
def served(site: pathlib.Path) -> Iterator[str]:
    """-> the site's root URL ("http://127.0.0.1:PORT/") while the server runs"""
    srv = subprocess.Popen([sys.executable, "-u", "-c", SERVER, "0", "--bind", "127.0.0.1", "--directory", str(site)],
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        seen: list[str] = []
        m = None
        while m is None and len(seen) < 20:          # (a venv may print its own notes first)
            seen.append(srv.stdout.readline())
            m = re.search(r"port (\d+)", seen[-1])
        assert m, "".join(seen)
        # keep reading the server's request log: an undrained pipe fills (~64 KB) and blocks the server mid-request,
        # which hung a page load at random (about one run in three, 2026-11-25)
        threading.Thread(target=lambda: [None for _ in srv.stdout], daemon=True).start()
        yield f"http://127.0.0.1:{m.group(1)}/"
    finally:
        srv.terminate()
        srv.wait(timeout=10)


def run_check(script: str, *args: str) -> dict:
    """runs scripts/SCRIPT under node; skips without node or Chrome, fails on any failed check"""
    if not shutil.which("node"):
        pytest.skip("no node")
    r = subprocess.run(["node", str(ROOT / "scripts" / script), *args], capture_output=True, text=True, timeout=180, check=False)
    assert r.stdout, r.stderr
    rep = json.loads(r.stdout)
    if r.returncode == 2:
        pytest.skip(rep.get("skip", "no Chrome"))
    bad = [f"{c['name']}: {c['detail']}" for c in rep["checks"] if not c["ok"]]
    assert r.returncode == 0 and not bad, "\n".join(bad) or r.stderr
    return rep
