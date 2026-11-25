# Embedding Multitone's web components

This repository owns the web components that both Multitone's site and Wishes' site show (the User, 2026-11-25:
"manager moves in multitone and Wishes just embeds it as submodule to display on its site. flasher the same, only
difference is the builder recipe"):

| component | file | global | what |
|---|---|---|---|
| connection | `site/multitone-midi.js` | `MultitoneMidi` | finds the Digitone II's ports and connects by itself; an icon to connect/eject, a gear with the port choice |
| manager | `site/multitone-manager.js` + `site/manager/*.js` + DNX | `MultitoneManager` | the tabs Firmwares, Projects, Presets, Kits, Samples, Backup; the confirm dialog (no WRITE switch: writing is always on) |
| flasher | `site/multitone-flash.js` | `MultitoneFlash` | a `.syx` to the flash (the OS update; only a Multitone stage 1 or a cleared Wishes build) or to a Multitone slot on the +Drive |
| slot panel | `site/multitone-fw.js` | `MultitoneFw` | Multitone's slots (the protocol: [protocol-7d03.md](protocol-7d03.md)); the flasher's +Drive target |
| installer | `site/multitone-install.js` + `site/install-worker.js` | `MultitoneInstall` | builds stage 1 from the user's stock 1.12, checks it, hands it to a flasher |

Multitone's own site (`scripts/make_site.sh`): `about.html`, `installer.html`, `manager.html`, `protocol.html`. There is no
flash page: the flasher is the manager's **Firmwares** tab (the tab's id and flag stay `firmware`). Wishes keeps only its
builder recipe; its builder hands its result to the flasher (`setImage`).

## 1. Getting the files

    git submodule add https://github.com/w0ts/multitone.git third_party/multitone
    git submodule update --init --recursive third_party/multitone
    bash third_party/multitone/scripts/make_components.sh OUT/mt [--no-dnx]

`OUT/mt` then holds the five components, `manager/*.js` and `manager/dnx/` (DNX, AGPL-3.0, compiled by
`scripts/build_dnx.sh`, with its `LICENSE` and `DNX-COMMIT`; `--no-dnx` leaves it out and the DNX tabs say so).
Nothing is fetched from another site.

## 2. What the host page gives

- **The header and the style**: the shared w0ts style first (`https://w0ts.github.io/site-style/common.css`), then its
  accent. The components draw no header and no explanatory text.
- **The import map** (the manager), before any module script:
  `<script type="importmap">{ "imports": { "@noiseandmatter/dnx-core/": "./mt/manager/dnx/packages/core/src/" } }</script>`
- **The scripts, in this order** (plain scripts): `multitone-midi.js`, `multitone-fw.js`, `multitone-flash.js`, then
  `multitone-manager.js` and/or `multitone-install.js`, then the page's mount calls.

## 3. The connection

    const c = MultitoneMidi.mount(el, { storageKey, match });

At load, only when the browser already holds the MIDI permission with SysEx (`navigator.permissions.query`), it asks
for MIDI and connects to the Digitone II's input and output (by name, `/Digitone II/i`); with no port yet it waits and
connects when one shows up (statechange); unplugged is disconnected, replugged connects again. The main icon connects
(a first visit needs that click for the browser's prompt) or, connected, ejects, which turns the automatic connection
off in this browser (`localStorage[storageKey]`, default `multitone.midi.auto`). The gear opens the port choice, shown
only with more than one Digitone II. State: the icon's (`aria-pressed`), plus a few words (`waiting`, `port busy`,
`SysEx refused`, `no Web MIDI`). API: `access()`, `connect()`, `disconnect()`, `on(fn)` (fn gets `{connected, input,
output, access}`), `ports`, `connected`. Jank's pattern (`page/src/jank.html` `#c-midi`, `autoConnect`, `waitForJank`).

## 4. The manager

    const mgr = MultitoneManager.mount(el, { base, flags, samples, help, link, firmware, connection, storageKey });
    mgr.show("kits"); mgr.tabs; mgr.connection;

One row, nothing above it: the connection (its own, unless `connection` is given), the tabs (text links, the Optimist
manual's sub-navigation style; `role="tab"`, `aria-selected`, `aria-current`), the (?) when `help` is given, WRITE at
the right end. The tabs switch in this plain script, before and without `manager/main.js` and DNX.

| option | default | what |
|---|---|---|
| `base` | this script's folder | where `manager/` is served |
| `flags.firmware` | `true` | `false` hides the Firmwares tab (a host before Multitone is released) |
| `samples` | none | the host's sample import element, moved into the Samples tab; none: no Samples tab |
| `help` | none | the host's notes element, behind the (?) beside the tabs, in a popover |
| `link` | `() => window.WishesLink` | the host's sample link `{call, dev, midi, inName}` (Wishes' page) |
| `firmware` | `{}` | the Firmwares tab's flasher options: `stage1(sha)`, `verify(bytes, sha)`, `known(sha)` |
| `connection` | its own | a `MultitoneMidi` connection to share |
| `storageKey` | `multitone.manager.tab` | the last tab shown |

One manager per page (ids `writeSw`, `mgrState`, `mgrDlg`, `mgrPop`, `mtPanel`, `p-<tab>`).

**Projects**: each project has **Download** (the `.dn2prj`) and **Download with samples** (a `.wishesprj.zip`: the
`.dn2prj` and `wishes/`: `list.bin`, `pool.json`, a WAV a sample), read back over Wishes' sample link 8 (HELLO protocol
≥ 8: dn2-wishes main since 2026-11-25, in no released build yet; off with a short tooltip otherwise). Uploading a
`.wishesprj.zip` puts its list back with POOL PUT, behind a confirm (`site/manager/samplesback.js`).

## 5. The flasher

    const fl = MultitoneFlash.mount(el, { connection, midi, flags, pick, fw, stage1, verify, known, busy, confirm, log });
    await fl.setImage(bytes, name);   fl.target("drive" | "flash");   fl.state();   fl.busy;   fl.destroy();

**What may be flashed** (the User, 2026-11-25: "we only allow to flash multitone and wishes to flash, other firmware
must go on drive+"): a Multitone stage 1 whose sha256 is on the host's list (`stage1`; on Multitone's site
`multitone.json`; the structure is checked too: stock 1.12's MAIN OS and an area with one CODE chunk at 0x47F00000
starting 'MTKT', no other CODE chunk), or a Wishes build the host clears (`verify`; on Multitone's site
`wishes-builds.json`, by sha256; Wishes passes its own check). Anything else goes to the +Drive only. An empty list
refuses everything.

**Defaults**: Multitone answers (7D 03 INFO): Send to the +Drive; Flash stays behind the warnings ("This replaces
Multitone in the DN2's flash…"; for a stage 1 a plain "Updating Multitone (stage 1)."). A firmware from the +Drive runs
(booted as a guest): "Multitone is protecting the flash…", Flash off. No Multitone: Flash only, Send greyed out.

| option | default | what |
|---|---|---|
| `connection` | none | a `MultitoneMidi`: it connects, the panel follows it, no Connect button of its own |
| `midi` | `requestMIDIAccess` on Connect | without `connection` |
| `flags.drive` | `true` | `false` hides Send to the +Drive |
| `pick` | `true` | `false` hides the file picker (the host hands the file) |
| `stage1`, `verify`, `known` | none | what may be flashed (above) |
| `busy` | none | the host's own use of the port |

## 6. The installer

    MultitoneInstall.mount(el, { flasherEl | flasher, cleared, connection, worker });

Stock 1.12 by sha256 → Pyodide build (`install-worker.js`, the code bundle multitone.json lists; mod list
`["multitone"]`) → the result's sha256 must be a cleared stage 1's, its sections 2 and 4 byte for byte stock's, a stage
1 by structure → the flasher. Pending on Multitone's side: `web_bundle.py --multitone` and dn2patch's mod list; until
then multitone.json is empty and the page says there is no cleared build.

## 7. Flags for a host before Multitone is released (Wishes)

    MultitoneManager.mount(el, { flags: { firmware: false }, samples, link: () => window.WishesLink });
    const fl = MultitoneFlash.mount(el2, { flags: { drive: false }, pick: false, verify: isTheClearedBuild });

## 8. Tests

`test/test_web_connect.py` (the connection, fake Web MIDI), `test_web_components.py` (the flasher's rules and defaults
with a pretend DN2, the installer, the manager's options), `test_web_manager_tabs.py` (every tab, also with DNX or
`main.js` held), `test_web_install.py` (stage 1 checks, real files when given), `test_web_samplesback.py` (link 8
against a fake), `test_web_mt.py` (7D 03 against [protocol-7d03.md](protocol-7d03.md)), `test_web_flash.py` (the OS
update against a fake DN2 and Transfer's recording).
