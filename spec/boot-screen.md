# The boot screen: the kernel's progress bar, and no logo of the firmware's own

Status: the User's decisions of 2026-11-25 ("info of what is booting, the name of the firmware and a progress bar
... wishes continues where multitone left the progress bar") and 2026-11-26 ("when booted from multitone
bootloader, a multitone firmware should not display the elektron logo, but just the toolbar"). Built in stage 1 and
in Wishes (the Wishes repository: `csrc/multitone/msg.c`, `progress.h`, `guestbar.c`). The wave (section 5) and the rows of section 3
since stage 1 1.3.1 (the User, 2027-01-01).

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
| 44 | wave | 0, or the wave stage 1 drew last (section 5): `'W'` (`0x57`), its shape, 0, its phase (a byte each). Stage 1 before 1.3.1 writes 0 |
| 48 | spare | 12 bytes, zero |
| 60 | crc | CRC-32 (zlib's) of the 60 bytes before it |

A firmware reads `split` and `late` from the record, never its own constants: stage 1 tunes them.

## 3. The bar on the glass

The frame stage 1 draws, every line centred (5x7 glyphs, 6 pixels apart):

| rows | stage 1 | Wishes |
|---|---|---|
| 2..8 | `MULTITONE` | its name |
| 12..18 | its version and date | its version and date |
| 24..31 (one 8-row page) | the bar | the bar, going on |
| 35..41 | `BOOTING SLOT n` | |
| 44..50 | the slot's name | |
| 53..59 | the wave (section 5) | the wave, going on |

The bar is a 1-pixel frame from column 13 to 114, the 100 columns inside one a percent, filled on rows 26..29. Until
stage 1 1.3.0 the lines were on rows 7, 17, 40 and 50, the bar on rows 28..35, and there was no wave. The
panel's layout: byte `page + 8 * column`, page 0 the bottom rows, bit n = row `8 * (7 - page) + n`.

## 4. The slot's name

The installer names the slot; the name is what the list and the bar show. A firmware may name itself in its build:
`'MTNM'` then 28 bytes of printable ASCII, NUL-padded, anywhere in its MAIN OS. Wishes writes
`WISHES <version> <MM-DD>` there (the date is the source commit's, so a rebuild is byte for byte), and the Wishes
installer (`scripts/mt_cli.py install`) uses it when no name is given.

## 5. The wave (optional)

A small wave moves under the text while a firmware loads. Its place and its speed are those of Digiwerk's own start
screen, so a boot into Digiwerk reads as one picture.

- **Place:** rows 53..59, centre 56; columns 8..119, one pixel a column; 32 columns a period.
- **Phase:** 256 a period. It grows by 10 every 30th of a second (300 a second). Column x is at `p = 8x + phase`.
- **Row:** `56 + round(3v / 127)`, where v is -127..127 and `sin` below is 127 times the sine, rounded.
- **Shapes:** m, 0..255, is how far the shape has changed.

| number | shape | v | m |
|---|---|---|---|
| 0 | sine to square (the default) | `sin(p) * 256 / (256 - m)`, cut off at -127 and 127; at m = 255 the full square | 0 at 20 % of the bar, 255 at 100 % |
| 1 | phase-modulated (Digiwerk) | `sin(p + d * sin(2p) / 127)`, d = `m * 102 / 255` | 0 at 20 %, 255 at 30 % (where stage 1 ends) |

**Which shape stage 1 draws:** the low byte of the flags in the slot's MTID record (`spec/identity.md` 3.1) when it is
not 0; a number stage 1 does not know gives shape 0. Flags 0 and the name `Digiwerk`: shape 1. A slot without a record:
stage 1 reads one sector of its image, and Digiwerk's own entry in place of stock 1.12's start-up animation gives
shape 1. Everything else, and a read that fails: shape 0.

**A firmware that goes on with it** starts at the record's phase (section 2), or at 0 when the word's first byte is not
`'W'`. It draws its own shape. It never waits for the panel: a redraw is 281 bytes, 18 ms of the panel's link.
**Evenly or not at all:** at least 25 frames a second, the longest time between two at most 40 ms; 30 is the aim. Where a
stretch of the loading cannot carry that, show the bar without the wave. Stage 1 sends it a byte at a time from inside its loading
loops (`csrc/multitone/wavepump.c`), each frame's show on a grid of 1/30 s, and shows none when it loads through stock's driver.
Wishes draws it from its first frame to its UI, from a task in the place of stock's skipped start-up animation
(`csrc/multitone/guestwave.c`).
