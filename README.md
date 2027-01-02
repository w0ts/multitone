# Multitone

> ## [→ w0ts.github.io/multitone](https://w0ts.github.io/multitone/)
> **What Multitone is, the installer, the manager, the manual and the protocol: on the site.**
> This README is for developers.

Multitone is a shared way for several Digitone II firmwares to live on one unit and to share its +Drive.

In plain words: it is (1) a small boot kernel that can start a firmware kept on the +Drive instead of the one in
flash, and fall back to a safe one when that fails; and (2) one shared rule for where each firmware keeps its extra
data, how a firmware is named (brand, name, version), and how a project made with another firmware is recognised and
shown to the user.

## Status

Stage 1, "1.12 + Multitone", chains the picked firmware on the DN2 (always through the reset: the route without it is withdrawn, 2026-11-27, `spec/boot-rule.md`), falls back after two
failed boots, and STOP held gives plain 1.12 + Multitone (2026-11-25, 2026-11-26). The shared data rule is built
and tested in the emulator gates: stamps, checks and questions in Wishes and stage 1, the erases in both (stage 1 runs them at power-on).
`site/protocol.html` marks each rule. The design study: [docs/design.md](docs/design.md) (2026-11-22).

## What is in this repository

| path | what |
|---|---|
| `docs/design.md` | the full design study (multi-boot, the shared data rule, the kernel as a component) |
| `spec/identity.md` | the firmware identity, the open list, and their binary record |
| `spec/envelope.md`, `spec/data-rule.md`, `spec/boot-rule.md` | the shared records and stamps, who may write where, how a firmware is booted |
| `spec/remote-control.md` | REMOTE CONTROL, one setting for every firmware in the slots |
| `spec/sample-library.md` | the shared sample library, its entry formats, what a writer keeps out of |
| `spec/sample-sidecar.md`, `spec/sample-identity.md` | which samples a project uses, and how a sample is named |
| `spec/sample-analysis.md` | each sample's stored waveform and transients |
| `spec/multi-samples.md` | a multi-sample in one library entry: Digiwerk's format, described (a proposal) |
| `spec/projects.md` | managing projects from a host: stock's own file commands, and what a member does for them |
| `registry/firmwares.txt` | the firmware registry: one line per firmware; `formats.txt` the +Drive formats, `foreign.txt` firmwares that have not joined |
| `site/about.html` | the About page (shared w0ts style, teal accent) |
| `site/manager.html` | the device manager page (firmwares, projects, presets, kits, backups, samples over USB) |
| `site/installer.html` | the Installer: Multitone built from the user's own stock 1.12, checked, flashed (`multitone-install.js`, `install-worker.js`) |
| `site/multitone.json` | what the Installer may flash: the cleared stage-1 builds, by sha256 (empty: nothing). Nothing else is ever flashed: every other firmware, Wishes included, goes to the +Drive |
| `site/multitone-manager.js`, `site/manager/` | the device manager component |
| `site/multitone-flash.js` | the flasher component: the Installer's flash (Multitone stage 1 only) and the manager's Firmwares tab (any .syx to a Multitone slot; no Flash) |
| `site/multitone-midi.js` | the connection component: finds the Digitone II and connects by itself (eject, settings) |
| `site/protocol.html` | Protocol: what a firmware must do to run as a Multitone guest and to share projects and data (each rule marked built on the DN2 or in the emulator), how to check a build or a +Drive |
| `conformance/` | the conformance kit: `check.py` (a firmware file as a guest; `--registry` against its line; `--drive` a +Drive image's root, slots, stamps and cells), `host.py` (a 7D 03 host against a fake DN2), `mtkit/mtdata.py` (the kernel's shared data in Python: `compatible()`, the link, the stamps, the cells), its tests |
| `kit/` | the firmware kit: Multitone's shared C (stage 1, the guest receiver, the shared data rule, the test channel) in one copy, which Wishes and the member ports reference through a submodule (`kit/README.md`: the files, the build switches) |
| `site/multitone-fw.js` | the firmware receiver's panel and protocol (the manager's Firmwares tab, the flasher's target (b)) |
| `site/parts/samples.html` | the manager's Samples tab (Wishes' sample link), filled into `site/manager.html` by `scripts/make_page.py` |
| `site/parts/lamps.html` | the manager's Lamps tab (Wishes 2.0 lamps: LAMPS STATUS, LAMP ORDER, install and delete over Wishes' sample link), filled in the same way; shown only while the firmware answers LAMPS STATUS |
| `docs/protocol-7d03.md` | the 7D 03 protocol (frames, commands, slot formats v1 and v2) |
| `docs/embedding.md` | how a site (Multitone's, Wishes') embeds the manager and the flasher |
| `third_party/DNX` | DNX (NoiseAndMatter, AGPL-3.0), a submodule; `scripts/build_dnx.sh` compiles it for the manager |

The site: `site.json`, laid out by the shared w0ts site builder ([w0ts.github.io](https://github.com/w0ts/w0ts.github.io),
`builder/w0ts_site.py`; the Pages workflow `.github/workflows/pages.yml` runs it): `git submodule update --init`, then
`bash scripts/make_site.sh OUT` (needs python3, node and the builder), served at https://w0ts.github.io/multitone/. Tests: `python -m pytest test` (node and a Chrome; Elektron's OS 1.12 file in
`DN2_OS112` for the container tests). The kit: `python3 -m unittest discover -s conformance/tests` (standard library
only; `DN2_OS112` and `MT_GUEST_SYX` for its file tests).

## How a firmware adopts it

Wishes, RIFT, Overtone and DigiRust did (`kit/README.md` has the steps in full):

1. Add this repository as a git submodule (`w0ts/multitone`); Wishes first.
2. Run the build glue that places the kernel as the first code chunk of the firmware and fills its descriptor
   (number, 4-letter id, name, version, ranges, machine-type block, open list). A guest from the +Drive needs only the descriptor and the receiver.
3. Take a registry line (number, machine-type block, +Drive and RAM ranges) by pull request.
4. Build against the per-stock-version address table (1.12 first); on a stock version without a table the kernel
   switches itself off and the firmware boots normally.

## Licence

AGPL-3.0-or-later (`LICENSE`; the User's answer to the design's Q1, 2026-11-24). The firmware kit (`kit/`) alone is AGPL-3.0-or-later OR MIT (`kit/LICENSE`, the User, 2026-12-13). DNX is AGPL-3.0
(`third_party/DNX/LICENSE`, copied into the built site).
