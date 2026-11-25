"""The shared components' mount APIs (docs/embedding.md) in a real headless Chrome against the laid-out site
(scripts/web_components_check.mjs): the flasher's two targets, its flags and setImage; the manager's flags, base and
show(). Every MIDI access is a fake made in the page; nothing opens a MIDI port. Needs node and Chrome (else skips)."""
from __future__ import annotations

from test.web_site import build_site, run_check, served


def test_the_flasher_and_the_manager_mount_as_documented(tmp_path):
    out = build_site(tmp_path / "site", "--no-dnx")
    with served(out) as base:
        rep = run_check("web_components_check.mjs", base)
    names = {c["name"] for c in rep["checks"]}
    for want in ("target (a): the Multitone warning shows (stage 1 replaced, slots kept, STOP to flash)",
                 "target (b): Multitone's slot panel mounts", "target (b): the panel gets the same file",
                 "flags.drive false: no target (b)",
                 "manager: flags.firmware false and no samples: Projects, Presets, Kits, Backup only"):
        assert want in names, want
