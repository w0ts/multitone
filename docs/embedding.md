# Embedding Multitone's web components

This repository owns two web components that more than one site shows (the User, 2026-11-25: "manager moves in
multitone and Wishes just embeds it as submodule to display on its site. flasher the same, only difference is the
builder recipe. and the flasher must allow in both sites, to send to flash or send to drive using manager"):

1. **The device manager** (`site/multitone-manager.js` + `site/manager/*.js` + DNX): tabs Firmware, Projects,
   Presets, Kits, Backup, Samples, the WRITE switch and its confirm dialog.
2. **The flasher** (`site/multitone-flash.js`): given a `.syx`, either **(a) Flash** it (the Digitone II's own USB OS
   update, as Elektron Transfer sends it) or **(b) Send it to the +Drive**, into a Multitone slot, through the
   manager's Firmware panel (`site/multitone-fw.js`; the protocol: [protocol-7d03.md](protocol-7d03.md)).

Multitone's own site (`scripts/make_site.sh`: `manager.html`, `flash.html`) mounts them exactly as a host does. Wishes
keeps only its **builder recipe** (building Wishes from Elektron's stock files) and its sample import; the builder hands
its result to the shared flasher.

## 1. Getting the files

The host adds this repository as a git submodule (with its own submodule, DNX):

    git submodule add https://github.com/w0ts/multitone.git third_party/multitone
    git submodule update --init --recursive third_party/multitone

and, in its site build, lays the components out beside its pages:

    bash third_party/multitone/scripts/make_components.sh OUT/mt [--no-dnx]

| file in OUT/mt | what |
|---|---|
| `multitone-fw.js` | the firmware receiver's panel and its protocol (global `MultitoneFw`) |
| `multitone-manager.js` | the device manager (global `MultitoneManager`) |
| `multitone-flash.js` | the flasher (global `MultitoneFlash`) |
| `manager/*.js` | the manager's ES modules (`main.js` and one per tab) |
| `manager/dnx/` | DNX (NoiseAndMatter/DNX, AGPL-3.0, pinned in `third_party/DNX`) compiled for the browser by `scripts/build_dnx.sh`, with its `LICENSE` and `DNX-COMMIT`. Needs node; `--no-dnx` leaves it out and the Projects, Presets, Kits and Backup tabs then say DNX did not load |

Nothing is fetched from another site: everything a component loads is in that folder.

## 2. What the host page gives

- **The header and the style.** The components draw no page header and set no accent. The page loads the shared
  w0ts style first (`https://w0ts.github.io/site-style/common.css`), then its own accent; the components use its
  tokens (`--accent`, `--line`, `--err`, `--sp-*`, ...) and classes (`.tabs`, `.msg`, `.check`, `.row`, `.note`, ...).
- **The import map** (manager only), in `<head>`, before any module script, pointing at the folder above:

      <script type="importmap">{ "imports": { "@noiseandmatter/dnx-core/": "./mt/manager/dnx/packages/core/src/" } }</script>

- **The scripts, in this order** (plain scripts, no `type="module"`): `mt/multitone-fw.js`, then
  `mt/multitone-manager.js` and/or `mt/multitone-flash.js`, then the page's own mount calls.

## 3. The manager

    const mgr = MultitoneManager.mount(element, { base, flags, samples, link, midi, storageKey });
    mgr.show("kits");        // -> true, or false for a tab this mount does not have
    mgr.tabs;                // the tabs this mount shows, in order

| option | default | what |
|---|---|---|
| `base` | the folder `multitone-manager.js` was loaded from | where `manager/` (and `manager/dnx/`) is served; relative to the page |
| `flags.firmware` | `true` | `false` hides the Firmware tab (a host before Multitone is released) |
| `samples` | none | an element the host owns (its sample import): moved into the Samples tab and shown. Without it there is no Samples tab |
| `link` | `() => window.WishesLink` | the host's sample link (`{inName, midi, dev}`), for samples inside projects and backups |
| `midi` | the link's, else `navigator.requestMIDIAccess({sysex: true})` when the Firmware tab first shows | a `MIDIAccess`, or a function returning a promise of one |
| `storageKey` | `"multitone.manager.tab"` | the localStorage key of the last tab shown |

`mount` builds the tab bar, the panels, the WRITE switch (a red edge round the page while on) and the dialog inside
`element`, and **switches the tabs itself, synchronously**: the tabs work before, and without, `manager/main.js` and
DNX (2026-11-25, the User: "none of the tabs work", when the tab code waited behind the DNX import). The panels are
filled by `manager/main.js` when their tab first shows (the `manager-tab` event on `document`). **One manager per
page**: it uses the ids `writeSw`, `mgrState`, `mgrDlg`, `mgrDlgBody`, `mtPanel` and `p-<tab>`, and listens to the
host's `connectBtn` (the sample link's Connect) when there is one.

## 4. The flasher

    const fl = MultitoneFlash.mount(element, { midi, flags, pick, fw, known, verify, confirm, log });
    await fl.setImage(bytes, "DN2wishes_v0.72.1.syx");   // -> the OS-file check {ok, errors, packets, ...}
    fl.target("drive");                                     // "flash" or "drive" -> false when not offered
    fl.busy; fl.destroy();

| option | default | what |
|---|---|---|
| `midi` | `navigator.requestMIDIAccess({sysex: true})` on the first Connect | a `MIDIAccess`, or a function returning a promise of one |
| `flags.drive` | `true` | `false` hides target (b), Send to the +Drive (a host before Multitone is released) |
| `pick` | `true` | `false` hides the file picker: the host hands the file with `setImage` (Wishes' builder) |
| `fw` | `window.MultitoneFw` | the firmware panel's module, for target (b); without it there is no target (b) |
| `known` | none | `(sha256) => name` for a file the host lists (Elektron's stock 1.12 is known already); any other file is marked **Unchecked file** |
| `verify` | none | `async (bytes) => boolean`: the host's last check of the exact bytes before (a) sends them (Wishes: the build is the cleared file) |
| `confirm`, `log` | `window.confirm`, none | the confirm question; a log line sink |

**Target (a), Flash.** Connect probes the DN2 (Ping, SoftwareVersion: a Digitone II on OS 1.12 with the update
opcodes), then asks Multitone's receiver (7D 03 INFO) whether this firmware was booted from a slot. Flash stays off until
the DN2 answered, the risks are ticked, the host's `verify` passed and the user confirmed; the DN2 itself asks
UPGRADE OS NOW? at the end, and its YES is the only commit. The panel always shows what an OS update does to
Multitone (Wishes' `docs/design/multiboot.md`, "Stage 1 = stock 1.12 + the Multitone kernel only" and 1.3; its
`csrc/multitone/kernel.c` site U):

- Multitone's stage 1 **is** the OS in the flash (stock 1.12 and the boot loader). An OS update replaces it with the
  file sent: the DN2 then starts that file directly, with no FIRMWARE list (PLAY) and no stock 1.12 recovery (STOP).
- The firmwares in Multitone's slots are on the +Drive and stay; installing Multitone again brings them back.
- While a firmware Multitone booted from a slot runs, Multitone closes the update (stock's own "Could not initiate OS
  upgrade"); the user powers on with STOP held (stock 1.12, recovery) to flash. When INFO says "booted as a guest",
  the panel says so and keeps Flash off.

These come from the design and the emulator; none of them has been tried on a DN2 yet.

**Target (b), Send to the +Drive.** The firmware panel of `multitone-fw.js` (the manager's Firmware tab) is mounted
inside the flasher and given the same file; it checks it as a container (built on OS 1.12, a Digitone II MAIN OS),
stores it in a slot (format v2 to a receiver of protocol 2, else v1) and picks the slot. The flash is not written.

## 5. Flags for a host before Multitone is released

Wishes, until the User releases Multitone:

    MultitoneManager.mount(el, { flags: { firmware: false }, samples: wishesSampleImport, link: () => window.WishesLink });
    const fl = MultitoneFlash.mount(el2, { flags: { drive: false }, pick: false, verify: isTheClearedBuild });
    fl.setImage(built.syx, name);                         // the builder's result

and later the same calls without the flags. Multitone's own site uses the defaults (everything on, any `.syx` may be
picked, unknown files marked Unchecked).

## 6. Tests

`scripts/web_components_check.mjs` (pytest `test/test_web_components.py`) mounts both components in a headless Chrome
against the laid-out site with a fake MIDIAccess: setImage, both targets, the Multitone warning, `flags.drive`,
`pick`, the manager's `flags.firmware`, no Samples without `samples`, `base` and `show()`.
`test/test_web_manager_tabs.py` clicks every tab of `manager.html`, also with `manager/dnx.js`,
`manager/dnx/web/src/devicesource.js` or `manager/main.js` held unanswered. The protocols: `test/test_web_mt.py`
(against [protocol-7d03.md](protocol-7d03.md)) and `test/test_web_flash.py` (against a fake DN2 and Elektron
Transfer's recorded update).
