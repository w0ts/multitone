# Embedding Multitone's web components

This repository owns the web components that both Multitone's site and Wishes' site show (the User, 2026-11-25:
"manager moves in multitone and Wishes just embeds it as submodule to display on its site. flasher the same, only
difference is the builder recipe"):

| component | file | global | what |
|---|---|---|---|
| connection | `site/multitone-midi.js` | `MultitoneMidi` | finds the Digitone II's ports and connects by itself; an icon to connect/eject, a gear with the port choice |
| manager | `site/multitone-manager.js` + `site/manager/*.js` + DNX | `MultitoneManager` | the tabs Firmwares, Projects, Presets, Kits, Samples, Backup; the confirm dialog (no WRITE switch: writing is always on) |
| flasher | `site/multitone-flash.js` | `MultitoneFlash` | a `.syx` to a Multitone slot on the +Drive, or (the Installer only) a Multitone stage 1 to the flash |
| slot panel | `site/multitone-fw.js` | `MultitoneFw` | Multitone's slots (the protocol: [protocol-7d03.md](protocol-7d03.md)); the flasher's +Drive target |
| installer | `site/multitone-install.js` + `site/install-worker.js` | `MultitoneInstall` | builds stage 1 from the user's stock 1.12 (picked, or handed over by the host), checks it, hands it to a flasher, reports its state |

Multitone's own site (`site.json`, through the shared w0ts site builder; `scripts/make_site.sh`): `about.html`, `installer.html`, `manager.html`, `protocol.html`. There is no
flash page: the flasher is the manager's **Firmwares** tab (the tab's id and flag stay `firmware`). Wishes keeps only its
builder recipe; its builder hands its result to the flasher (`setImage`).

## 1. Getting the files

    git submodule add https://github.com/w0ts/multitone.git third_party/multitone
    git submodule update --init --recursive third_party/multitone
    bash third_party/multitone/scripts/make_components.sh OUT/mt [--no-dnx]

or, with the shared w0ts site builder, in the host's `site.json`:
`{"use": "third_party/multitone", "group": "components", "to": "mt/"}` (the same files, from this repository's `site.json`).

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
| `lamps` | the page's `#lampsHold` | Wishes 2.0 lamps (`site/parts/lamps.html`): moved into the Lamps tab (needs `samples`: it uses its link); `null`: no Lamps tab. The tab shows only while the running firmware answers LAMPS STATUS (Wishes' command 84), never on stock or another member |
| `lampsShown` | false | true: the Lamps tab shows without waiting for LAMPS STATUS |
| `help` | none | the host's notes element, behind the (?) beside the tabs, in a popover |
| `link` | `() => window.WishesLink` | the host's sample link `{call, dev, midi, inName}` (Wishes' page) |
| `firmware` | `{}` | the Firmwares tab's flasher options: `stage1(sha)`, `verify(bytes, sha)`, `known(sha)` |
| `connection` | its own | a `MultitoneMidi` connection to share |
| `storageKey` | `multitone.manager.tab` | the last tab shown |

One manager per page (ids `writeSw`, `mgrState`, `mgrDlg`, `mgrPop`, `mtPanel`, `p-<tab>`).

**Lamps of several Wishes versions** (the User, 2026-12-25). The Lamps tab lists the lamps by the lamp ABI they need,
each group named by the Wishes versions of that ABI ("For Wishes 2.0.0, 2.0.1 · lamp ABI 1.0"), the selected slot's
group first and marked. A lamp of another ABI ("for another Wishes", LAMPS STATUS state 10) is normal: another slot's
Wishes loads it; it is never shown as an error. The host page may give its releases:

    window.WishesLampReleases = {
      rows: () => Promise<[{ release, mod_version, lamp_abi, lamps }]>,   // newest first (Wishes' wishes.json)
      fetch: (row) => Promise<{ files, abi, lamps }>,                    // each file checked (Wishes' fetchLamps)
    };

With it the tab names each ABI's Wishes versions and shows **Add this release's lamps…**: the lamps of the Wishes in
the selected slot (Multitone's INFO pick and its identity, `createManager().picked()`), else of the Wishes running.
They replace only their own older copies (the same id and the same lamp ABI); lamps for other Wishes versions stay.
A slot whose Wishes is not a listed release, or has no lamps, or a file of another ABI than its release's, is refused
with a plain line. Without the hook: no such button, the groups named by their ABI only.

**Projects**: each project has **Download** (the `.dn2prj`) and **Download with samples** (a `.wishesprj.zip`: the
`.dn2prj` and `wishes/`: `list.bin`, `pool.json`, a WAV a sample), read back over Wishes' sample link 8 (HELLO protocol
≥ 8: dn2-wishes main since 2026-11-25, in no released build yet; off with a short tooltip otherwise). Uploading a
`.wishesprj.zip` puts its list back with POOL PUT, behind a confirm (`site/manager/samplesback.js`).

## 5. The flasher

    const fl = MultitoneFlash.mount(el, { connection, midi, flags, pick, fw, stage1, verify, known, busy, confirm, log });
    await fl.setImage(bytes, name);   fl.target("drive" | "flash");   fl.state();   fl.busy;   fl.destroy();

**What may be flashed** (the User, 2026-11-25: "we dont offer to flash wishes, only to drive+"): a Multitone stage 1
whose sha256 is on the host's list (`stage1`; on Multitone's site `multitone.json`; the structure is checked too: stock
1.12's MAIN OS and an area with one CODE chunk at 0x47F00000 starting 'MTKT', no other CODE chunk), and only where the
host offers Flash (the Installer). Nothing else is ever flashed: a Wishes build and every other firmware go to the
+Drive only, and a stage 1 never goes to the +Drive. An empty list refuses everything. `verify` and `known` only name
a file the host knows.

**Defaults**: Multitone answers (7D 03 INFO): Send to the +Drive; for a stage 1, Flash with a plain "Updating Multitone
(stage 1)." A firmware from the +Drive runs (booted as a guest): "Multitone is protecting the flash…", Flash off. No
Multitone: no +Drive (install Multitone first). Without a Flash target (`flags.flash: false`, the manager's Firmwares
tab): the +Drive only, and a stage 1 points to the Installer.

| option | default | what |
|---|---|---|
| `connection` | none | a `MultitoneMidi`: it connects, the panel follows it, no Connect button of its own |
| `midi` | `requestMIDIAccess` on Connect | without `connection` |
| `flags.drive` | `true` | `false` hides Send to the +Drive |
| `flags.flash` | `true` | `false` hides Flash (the manager's Firmwares tab) |
| `pick` | `true` | `false` hides the file picker (the host hands the file) |
| `stage1` | none | the cleared stage-1 builds (above) |
| `verify`, `known` | none | a name for a file the host knows (never a reason to flash) |
| `busy` | none | the host's own use of the port |

## 6. The installer

    const ins = MultitoneInstall.mount(el, { flasherEl | flasher, cleared, connection, worker, stock, onState });
    ins.build();   ins.state();   ins.setInput(bytes, name);   ins.flasher;

Stock 1.12 by sha256 → Pyodide build (`install-worker.js`, the code bundle multitone.json lists; mod list
`["multitone"]`) → the result's sha256 must be a cleared stage 1's, its sections 2 and 4 byte for byte stock's, a stage
1 by structure → the flasher. Pending on Multitone's side: `web_bundle.py --multitone` and dn2patch's mod list; until
then multitone.json is empty and the page says there is no cleared build.

A host that already holds the user's stock 1.12 (the Wishes builder: "install Multitone first") passes it as `stock:
{bytes, name}`, so the user is not asked twice, and follows `onState({step, ok, text})`: `stock` (the file checked),
`build` (building, built, stopped), `result` (the stage 1 checked: ok, it is in the flasher), `blocked` (no cleared
Multitone build: Build stays off). `build()` starts the build as the Build button does. The flash itself stays the
flasher's, behind its risk box and confirm; the host learns it is done when Multitone answers on the DN2 after its
restart (7D 03 INFO).

## 7. Flags for a host before Multitone is released (Wishes)

    MultitoneManager.mount(el, { flags: { firmware: false }, samples, link: () => window.WishesLink });

Wishes installs only as a Multitone guest, into a +Drive slot (the User, 2026-11-25: "wishes does not recommend to
flash multitone. we force it"): its builder sends its build with MultitoneFw (INFO, install, PICK) when Multitone
answers, and otherwise mounts the installer with the user's stock 1.12 first.

## 8. Tests

`test/test_web_connect.py` (the connection, fake Web MIDI), `test_web_components.py` (the flasher's rules and defaults
with a pretend DN2, the installer, the manager's options), `test_web_manager_tabs.py` (every tab, also with DNX or
`main.js` held), `test_web_install.py` (stage 1 checks, real files when given), `test_web_samplesback.py` (link 8
against a fake), `test_web_mt.py` (7D 03 against [protocol-7d03.md](protocol-7d03.md)), `test_web_flash.py` (the OS
update against a fake DN2 and Transfer's recording).
