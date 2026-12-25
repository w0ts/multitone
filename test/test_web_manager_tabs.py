"""The device manager's tabs (manager.html), clicked in a real headless Chrome against the laid-out site.

scripts/make_site.sh OUT lays the site out as Pages serves it; python's http.server serves it, as the User opens it;
scripts/web_manager_tabs_check.mjs clicks every tab with a real mouse event and asserts that its panel, and only its
panel, shows (2026-11-25, the User: "none of the tabs work": the tab code waited behind the DNX import, so one pending
DNX request, or a click before DNX had loaded, left every tab but Samples dead with no error).
Nothing opens a MIDI port: the browser is never granted MIDI. Needs node and Chrome (else it says so and skips).
"""
from __future__ import annotations

import re

import pytest

from test.web_site import ROOT, build_site, run_check, served

TABS = ("firmware", "projects", "presets", "kits", "samples", "backup", "system")


@pytest.fixture(scope="module")
def site(tmp_path_factory):
    out = build_site(tmp_path_factory.mktemp("site") / "site")
    with served(out) as base:
        yield base + "manager.html", out


def test_every_tab_shows_its_panel(site):
    """each tab, clicked at once after the load, shows its panel; each DNX tab fills it; the banks are buttons A..H;
    WRITE puts the red edge on; no error, no failed request, nothing from the Wishes site"""
    url, out = site
    assert (out / "manager" / "dnx" / "packages" / "core" / "src").is_dir()
    rep = run_check("web_manager_tabs_check.mjs", url, "--dnx")
    names = {c["name"] for c in rep["checks"]}
    assert {f"click {t}: its panel shows" for t in TABS} <= names
    assert {"presets: bank buttons A..H, no dropdown", "kits: bank buttons A..H, no dropdown"} <= names


def test_presets_two_panes(site):
    """the Presets tab's two-pane browser against a fake instrument (scripts/fake_dnx.js served as manager/dnx.js) and a
    folder of the browser's private file system: panes, the arrows' states, → and ←, drops, the folder after a reload,
    and one line without the File System Access API"""
    url, _ = site
    rep = run_check("web_manager_panes_check.mjs", url)
    names = {c["name"] for c in rep["checks"]}
    assert "→ writes the ticked files into the empty slots A003 and A005, in order" in names
    assert "← saves A001 as 'A001 KICK.dn2pst' in the folder" in names
    # the Projects tab's rename (the same pencil as presets): on the fake DN2 and on files in the folder
    assert any(n.startswith("a new name is written: the row shows it") for n in names)
    assert any(n.startswith("the .wishesprj.zip is renamed inside") for n in names)


def test_project_rename_files(site):
    """the Projects tab's rename on files (manager/projname.js, run in node on the laid-out site's own DNX modules): the name
    rules (upper case, 15 characters, never empty), a .dn2prj renamed inside (only its name field changes, the header and
    manifest follow), and a .wishesprj.zip with its .dn2prj replaced and its samples kept"""
    _, out = site
    rep = run_check("web_projname_check.mjs", str(out))
    names = {c["name"] for c in rep["checks"]}
    assert "only the 16-byte name field changed" in names
    assert len(rep["checks"]) >= 15


def test_load_in_current_track_preview(site):
    """the Presets tab's "Load in current track" button and the Keep / Discard banner (manager/preview.js) against a fake
    sample link answering Wishes' commands 44 and 72: the button's states, LOAD's bytes, the banner over every tab, YES / NO,
    the DN2 answering first, a link drop, a pending preview after a reload, errors on the top line, the layout"""
    url, _ = site
    rep = run_check("web_preview_check.mjs", url)
    names = {c["name"] for c in rep["checks"]}
    assert "NO sends DISCARD (72, 2) and hides the banner" in names


def test_the_lamps_tab_shows_only_with_lamps_status(site):
    """the Lamps tab (site/parts/lamps.html) against a fake sample link: hidden without LAMPS STATUS (84) and shown with it;
    the summary, each lamp's state and why, install (BEGIN / WRITE / END with the lamp format), files refused before
    sending, LAMP ORDER, DELETE after the confirm, and hidden again when the link goes; the lamps grouped by lamp ABI with
    their Wishes versions, and "Add this release's lamps…" for the selected slot's Wishes"""
    url, _ = site
    rep = run_check("web_lamps_check.mjs", url)
    names = {c["name"] for c in rep["checks"]}
    assert "no LAMPS STATUS (command 84 unknown): the Lamps tab stays hidden" in names
    assert "LAMPS STATUS answers: the Lamps tab shows" in names
    assert "WRITE: every byte, in 512-byte pieces; END: the bytes' Adler-32" in names
    # several Wishes versions (the User, 2026-12-25): grouped by lamp ABI, another ABI's lamp never an error, the button
    assert "2.0's lamp: for another Wishes, shown neutrally, never as an error" in names
    assert "only the release's own copy (same id, same lamp ABI) deleted: 931, not 2.0's 930" in names


def test_tabs_switch_while_dnx_never_answers(site):
    """one DNX module request held unanswered for the whole run: every tab still switches (the User's report)"""
    url, _ = site
    run_check("web_manager_tabs_check.mjs", url, "--hang", "manager/dnx/web/src/devicesource.js")


def test_tabs_switch_while_the_manager_module_never_answers(site):
    """manager/dnx.js itself held: the tabs still switch, and the Firmwares tab still mounts"""
    url, _ = site
    run_check("web_manager_tabs_check.mjs", url, "--hang", "manager/dnx.js")


def test_tabs_switch_while_main_never_answers(site):
    """manager/main.js itself held: the component's own plain script still switches every tab"""
    url, _ = site
    run_check("web_manager_tabs_check.mjs", url, "--hang", "manager/main.js")


def test_the_built_site(site):
    """the laid-out site: DNX's licence and commit beside it (the same pin as Wishes), every local file a page names
    present, the samples parts filled in, no relative link to a Wishes page"""
    _, out = site
    assert (out / "manager" / "dnx" / "DNX-COMMIT").read_text().strip() == "5deedb309ead00ced3b99f7b4a1756c5cb072a53"
    assert "GNU AFFERO GENERAL PUBLIC LICENSE" in (out / "manager" / "dnx" / "LICENSE").read_text()
    page = (out / "manager.html").read_text(encoding="utf-8")
    assert "include:style" not in page and "<!-- include:" not in page and 'id="xfer"' in page and "window.WishesLink" in page
    assert 'id="lampsPart"' in page and "DN2Lamps" in page
    for ref in re.findall(r'(?:src|href)="([^"#:]+)"', page):
        assert (out / ref).is_file(), ref
    assert 'href="builder.html"' not in page and "https://w0ts.github.io/dn2-wishes/" in page
    assert (out / "index.html").read_bytes() == (out / "about.html").read_bytes()


def test_the_manager_without_dnx(tmp_path):
    """--no-dnx: no DNX in the site, and the tabs still switch (the DNX tabs say DNX did not load)"""
    out = build_site(tmp_path / "site", "--no-dnx")
    assert not (out / "manager" / "dnx").exists()
    with served(out) as base:
        run_check("web_manager_tabs_check.mjs", base + "manager.html")


def test_no_wishes_paths_in_the_sources():
    """the page's modules load from Multitone's site only"""
    for f in [ROOT / "site" / "manager.html", *sorted((ROOT / "site" / "manager").glob("*.js"))]:
        text = f.read_text(encoding="utf-8")
        assert "wishes-multitone.js" not in text and "wishes-mtflag.js" not in text and "wishes.css" not in text, f.name
