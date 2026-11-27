# The boot screen: the kernel's progress bar, and no logo of the firmware's own

Status: the User's decisions of 2026-11-25 ("info of what is booting, the name of the firmware and a progress bar
... wishes continues where multitone left the progress bar") and 2026-11-26 ("when booted from multitone
bootloader, a multitone firmware should not display the elektron logo, but just the toolbar"). Built in stage 1 and
in Wishes (the Wishes repository: `csrc/multitone/msg.c`, `progress.h`, `guestbar.c`).

## 1. The rule

**A firmware booted by the kernel draws no boot logo of its own and keeps the kernel's progress bar until its UI,
advancing it.**

1. Booted by the kernel means: the kernel's head is at `0x47F00000` (`'MTKT'`, then its build id and a pointer to
   its state) and its state's `why` is 1 (booted) this boot. A firmware booted any other way (from the flash, after a reset with no handover) keeps its own
   boot screen.
2. No logo of its own: on 1.12, stock's start-up animation (the Elektron logo, 175 frames the UI waits for) is
   skipped. Stock's own skip is used: the boot routine's test at `0x400cf118` (`jsr 0x400cedc6`, the boot flags'
   bit 5) answers "skip". The boot flags word itself is not changed (bit 5 is also the maintenance mode's).
3. The bar stays on the glass: the firmware draws nothing over it before its UI's first frame.
4. It advances: the firmware takes the bar from where the record says (below, `late`) to 100 % at its first UI
   pass, in steps through its own start-up, so it visibly moves. It sends only the bar's row (8 rows, 102 columns),
   never waits for the panel, and sends nothing when stock's panel UART ring has no room.
5. At its first UI pass the firmware wipes the record, so a stale bar never shows on a later boot.

What is still drawn, and by whom:

| route | before the firmware's own start-up | what the firmware shows |
|---|---|---|
| the reset route (the kernel's soft reset) | the bootstrap's boot screen (section 2: a fixed image and the OS version, drawn at every boot before MAIN OS starts; it cannot be changed) | the bar again from its decision point, then the UI |
| ~~the no-reset route~~ (the jump without the reset): **WITHDRAWN 2026-11-27**, `spec/boot-rule.md`: a firmware always boots through the reset. | history only: none, the bootstrap did not run, stage 1's frame stayed | history only: the bar on stage 1's frame, then the UI |

The reset route is the only one: every boot of a firmware shows the bootstrap's boot screen first (`spec/boot-rule.md`).

## 2. The progress record (64 B at `0x47F0FFC0`, through the uncached alias `0x4FF0FFC0`)

Written by stage 1 before it hands over, kept by the kernel (it takes `pct` to `split` when it boots a firmware and
wipes the record on every other boot). Big-endian, as every word of Multitone.

| offset | field | what |
|---|---|---|
| 0 | magic | `'MTPG'` (`0x4D545047`) |
| 4 | version | 1 |
| 8 | pct | reached, 0..100 |
| 12 | split | where the firmware's start-up begins (the kernel's half ends) |
| 16 | late | the firmware's decision point (the eMMC-ready point on 1.12) |
| 20 | name | the slot's name, 24 bytes, NUL-terminated |
| 44 | spare | 16 bytes, zero |
| 60 | crc | CRC-32 (zlib's) of the 60 bytes before it |

A firmware reads `split` and `late` from the record, never its own constants: stage 1 tunes them.

## 3. The bar on the glass

The frame stage 1 draws: `BOOTING` and the slot's name, centred above the bar; the bar on rows 40..47 (one 8-row
page), a 1-pixel frame from column 13 to 114, the 100 columns inside one a percent, filled on rows 42..45. The
panel's layout: byte `page + 8 * column`, page 0 the bottom rows, bit n = row `8 * (7 - page) + n`.

## 4. The slot's name

The installer names the slot; the name is what the list and the bar show. A firmware may name itself in its build:
`'MTNM'` then 28 bytes of printable ASCII, NUL-padded, anywhere in its MAIN OS. Wishes writes
`WISHES <version> <MM-DD>` there (the date is the source commit's, so a rebuild is byte for byte), and the Wishes
installer (`scripts/mt_cli.py install`) uses it when no name is given.
