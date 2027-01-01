# Firmware identity and the open list

Status: the text parts (identity, open list, the rules) are the User's decisions of 2026-11-22 (`docs/design.md`,
"Multitone identity and the projects a firmware opens"). The binary forms (section 3) are the ones the kit reads
(`conformance/mtkit/identity.py`) and the firmwares write (2026-11-25): **big-endian**, as every other word of
Multitone on this CPU.

## 1. Identity: brand . name . version

Every firmware carries one identity:

    brand . name . version

| field | what | examples |
|---|---|---|
| brand | who makes it | `Elektron`, `w0ts`, `De-Pattern` |
| name | the firmware's name under that brand | `DN2`, `Wishes`, `dn2mk2` |
| version | dotted numbers, compared number by number (1.9 < 1.12) | `1.12`, `0.69.6` |

Examples: `Elektron . DN2 . 1.12`, `w0ts . Wishes . 0.69.6`. The brand and name are the firmware's line in
`registry/firmwares.txt`; its number comes with them.

A project records the identity of the firmware that **saved** it (`spec/envelope.md`: LAST).

## 2. The open list: brand . name . min version . max version

Every firmware also carries the list of project formats it can open, one entry per line:

    brand . name . min version . max version

A firmware opens a project only when the project's identity has the same brand and name as one entry and its version
lies between that entry's min and max (both included). Otherwise the firmware does not open it as it is and tells the
user which firmware made it (brand, name, version): `spec/data-rule.md` section 5 says what it asks.

### Examples

| firmware | its open list |
|---|---|
| `Elektron . DN2 . 1.12` | `Elektron . DN2 . 1.0 . 1.12` |
| `w0ts . Wishes . 0.69.6` | `Elektron . DN2 . 1.0 . 1.12`<br>`w0ts . Wishes . 0.1 . 0.69.6` |

So Wishes 0.69.6 opens stock projects up to 1.12 and Wishes projects up to its own version. It does **not** open
`De-Pattern . dn2mk2` projects: they are a different brand and name, even where the formats look alike.

### Stock firmware

Stock 1.12 inside Multitone's stage 1 is a full member (the User, 2026-11-25): the kernel carries its identity
(`Elektron . DN2 . 1.12`, number 0), its list (`Elektron . DN2 . 1.0 . 1.12`) and the machine types it runs (0..4).
A project with no stamp counts as:

    Elektron . DN2 . 1.12

(a stamp is missing on every project saved by a firmware without the kernel: Elektron's own, an upstream build today).

## 3. The binary forms

Big-endian. Text fields are ASCII, padded with zero bytes, not zero-terminated when full; matching is byte for byte
(case kept). A version is four bytes `major.minor.patch.build` (unused parts 0), so an unsigned compare of the u32
orders them: `1.12` = `01 0C 00 00`, `0.69.6` = `00 45 06 00`.

### 3.1 The identity body (40 B), inside every record below

| offset | size | field |
|---|---|---|
| 0 | 2 | firmware number (`registry/firmwares.txt`; 0 = stock) |
| 2 | 2 | flags: the low byte the number of the wave stage 1 draws while it boots this firmware (`spec/boot-screen.md` section 5; 0: the default), the high byte 0 |
| 4 | 4 | version |
| 8 | 16 | brand |
| 24 | 16 | name |

### 3.2 The identity record (64 B, `MTID`), where a record stands alone

| offset | size | field |
|---|---|---|
| 0 | 4 | `MTID` |
| 4 | 2 | layout, 1 |
| 6 | 2 | size, 64 |
| 8 | 40 | the identity body |
| 48 | 10 | the build date, ASCII `YYYY-MM-DD` (a slot's record: from its descriptor's layout 2; zeros when none) |
| 58 | 2 | zero |
| 60 | 4 | CRC-32 over bytes 0..59 |

### 3.3 An open-list entry (48 B)

| offset | size | field |
|---|---|---|
| 0 | 16 | brand |
| 16 | 16 | name |
| 32 | 4 | min version |
| 36 | 4 | max version |
| 40 | 8 | zero |

### 3.4 The MTFW descriptor: what a build says it is

Every member's build carries exactly one, anywhere in its unpacked MAIN OS (Wishes: a constant block in its C chunk).
The kit finds it by its magic and its CRC (`conformance/check.py --registry`); the firmware reads its own at run time.

| offset | size | field |
|---|---|---|
| 0 | 4 | `MTFW` |
| 4 | 2 | layout, 1 |
| 6 | 2 | size, all of it with the CRC |
| 8 | 40 | the identity body (3.1) |
| 48 | 1 | own machine types, first (0xFF: none) |
| 49 | 1 | own machine types, last (0xFF: none) |
| 50 | 2 | R, the declared ranges' count (at most 64) |
| 52 | 16 | **types run**: one bit per machine type it has an engine for (type t: byte t / 8, bit 0x80 >> t % 8) |
| 68 | 2 | O, the open list's count (at most 16) |
| 70 | 2 | zero |
| 72 | 48 × O | the open list (3.3) |
| then | 20 × R | the declared +Drive ranges: s32 first, s32 last, u8 first's base, u8 last's base (0 a sector, 1 END, 2 CEIL: the value is then an offset from it), u16 zero, 8 B the format id (`registry/formats.txt`, or the line's own id) |
| (layout 2) | 12 | the build date, ASCII `YYYY-MM-DD`, then 2 zero bytes (2026-11-28: the receiver copies it into the slot's `MTID` record at its bytes 48..57) |
| end | 4 | CRC-32 over everything before it |

"Types run" is what decides whether a project's sounds can play here (`spec/data-rule.md` 5.1): a firmware may run
engines of another line's block under that line's numbers (Wishes runs upstream's).

### 3.5 Rules

- A reader that finds a higher layout reads what it knows and writes nothing.
- Fields only grow at the end; a field is never given another meaning.
- The descriptor is made by the build from the firmware's registry line, never by hand; the kit checks it against
  the line.
