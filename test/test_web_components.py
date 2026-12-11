"""The shared components' mount APIs (docs/embedding.md) in a real headless Chrome against the laid-out site
(scripts/web_components_check.mjs): the flasher's targets (only a stage 1 is flashed), its flags and setImage; the installer's host API; the manager's flags, base and
show(). Every MIDI access is a fake made in the page; nothing opens a MIDI port. Needs node and Chrome (else skips)."""
from __future__ import annotations

from test.web_site import build_site, run_check, served


def test_the_flasher_and_the_manager_mount_as_documented(tmp_path):
    out = build_site(tmp_path / "site", "--no-dnx")
    with served(out) as base:
        rep = run_check("web_components_check.mjs", base)
    names = {c["name"] for c in rep["checks"]}
    for want in ("no Multitone, a Wishes build: not flashed, no +Drive (install Multitone first)",
                 "Multitone answers, a Wishes build: Send to the +Drive",
                 "... Flash cannot be chosen for it",
                 "a guest runs: Flash off, the +Drive",
                 "Multitone answers, another firmware: the +Drive only",
                 "flags.flash false (the Firmwares tab): no Flash target, the +Drive",
                 "installer: the newest cleared build named, Build off without stock 1.12",
                 "installer API: the host's stock file is checked at mount, the state reported; no cleared build: blocked, build() refuses",
                 "manager.html: the Firmwares tab is the slot panel alone (no file box, no target choice, no Flash)",
                 "manager: flags.firmware false and no samples: Projects, Presets, Kits, Backup only"):
        assert want in names, want
