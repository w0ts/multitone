# The shared sample library (`DN2L`)

Status: **a description of the format as it is** (2026-12-29), so that a firmware or a tool can read it, and write it
without breaking the others. The format is upstream's (De-Pattern, dn2mk2); Wishes added the parts marked W. Its owner
alone changes its layout (`spec/data-rule.md` 1.2). Section 7 lists what is only proposed; section 9 what a writer keeps out of.

A firmware that joins it can take the kit's code: `kit/csrc/mtlib/` (AGPL or MIT, at your choice).

Read from dn2-wishes' `csrc/sampler/lib.c`; checked by `conformance/check.py --drive` (`mtkit/library.py`).

One library for every firmware on the unit: a sample is sent once, every member can load it. A project does not hold
its samples; it names them (`spec/sample-sidecar.md`).

## 1. Where

Sectors of 512 bytes, on the +Drive.

| sectors | what | magic | capacity word |
|---|---|---|---|
| 0x700000 | the superblock | `DN2L` | 2,048 |
| 0x700001..0x700100 | entries 0..2,047 | | |
| 0x700101..0x700104 | folders 0..63 | | |
| 0x700105..CEIL-1 | the samples' frames | | |
| 0x6F0000 | header of the entries past 2,047 | `DN2X` | 16,384 |
| 0x6F0001..0x6F0700 | entries 2,048..16,383 | | |
| 0x6FF800 | header of folders 64..127 | `DN2F` | 128 |
| 0x6FF801..0x6FF804 | folders 64..127 | | |
| 0x6FF808 | header of folders 128..223 (W) | `DN2F` | 224 |
| 0x6FF809..0x6FF80E | folders 128..223 (W) | | |

`CEIL` is computed from the device (`spec/data-rule.md` 2). Nothing new is placed at or above it; a sample already there
stays readable.

## 2. The four headers

Big-endian words, the rest of the sector zero:

    +0 magic   +4 version (1)   +8 capacity   +12 check = ~magic ^ version ^ capacity ^ K

`K` is 0x5AA5C33C for `DN2L`, 0xA55AC33C for `DN2X`, 0x3CC35AA5 for both `DN2F`.

A header alone never makes its part empty (2026-12-29; before, whatever was not right counted as never made, and one wrong bit
let the next sample be written over up to 14,336 entries and their samples). A power cut in a header's own write can leave the
sector blank, so a blank one is judged by what is behind it too:

| the sector | the superblock | `DN2X`, `DN2F` |
|---|---|---|
| **right** (magic, version, capacity, check) | the library | that part counts |
| **another version's:** magic and check right, version or capacity not | refuse: nothing is written | the same |
| **anything else**, all zeros and all ones too | a good entry among the first 2,048, or folder 0 `INCOMING`: the library, its header **damaged**. For a sector that is not blank a good entry past 2,047 is enough. Else: **never made**, no library: a reader shows none, a writer makes one (section 6) | a record that counts: the part, its header **damaged**. Else: **never made**, that part is empty; not an error, an older firmware made the library |

- **A record that counts.** An entry: section 3, by its own check. A folder's record has no check: one or more bytes 0x20..0xFE
  from byte 0, then zeros to byte 30; with 31 of them, byte 31 is 0.
- **`DN2X` over an older library's entries.** Until 2026-12-29 a new library was made over an old one with `DN2X` blanked and its
  entries left. So under a damaged `DN2X` an entry that shares a sector with one of the first 2,048 is not a sample: a reader
  drops it, and a writer writes its sector without it before the header is right again. One on free sectors is the old
  sample, still whole, and is kept.
- A damaged header is written again, one sector, before the next new sample or folder, never at power-on.
- A sector that cannot be read is **not known**: nothing new is stored, the host or the user gets the refusal, and it is read
  again. Never take it for empty.
- The superblock says 2,048 for ever. `DN2X`'s header says whether there are more.

## 3. An entry (64 bytes, **little-endian**)

| offset | size | what |
|---|---|---|
| 0 | 4 | first sector of the frames; below 0x700105: the entry is free |
| 4 | 4 | frames |
| 8 | 4 | rate: a float32, 1.0 = 48,000 Hz |
| 12 | 1 | format (section 4) |
| 13 | 1 | folder, 0..127 |
| 14 | 1 | folder past 127 (W): 128..223 with byte 13 = 0, else 0 |
| 15 | 1 | 0 |
| 16 | 4 | Adler-32 of the frames' bytes, without the zeros that fill the last sector |
| 20 | 4 | sectors |
| 24 | 36 | name, 35 characters at most, zero-filled |
| 60 | 4 | Adler-32 of bytes 0..59, XOR 0x4C494245 |

An entry counts when its first sector is 0x700105 or more, its check is right and byte 13 is below 128. Every other
entry is **free**: a sector cut half way through a write leaves no sample, never a wrong one.

Byte 14 counts only when it names a folder that has a name; otherwise the sample is in folder 0.

An entry has no field to spare that every firmware keeps: do not put data of your own in it.

## 4. Formats

| byte 12 | frames |
|---|---|
| 0 | float32, 4 bytes |
| 1 | int16, 2 bytes |
| 2 | int16 stereo, 4 bytes: left, then right |
| 0x4C (W) | not a sample: a lamp's file. +4 is its length in bytes, +8 its order |

Little-endian. One sample is one run of whole sectors, the last one filled with zeros.

**A format you do not know is not a free entry.** Do not show it, do not play it, and leave its sectors alone.

## 5. A folder (32 bytes)

Bytes 0..30 the name, zero-filled; a first byte of 0: no folder. Byte 31 names the parent:

| byte 31 | parent |
|---|---|
| 0 | none: a folder at the top (its name may have 31 characters) |
| 0x80 + p | folder p, 0..127 (the name then has 30 characters at most, byte 30 is 0) |
| 1..96 (W) | folder 127 + that number |

Folder 0 is `INCOMING`, 1 is `RECORDED`. Folders go six deep at most. Whatever the records hold, a reader makes a tree of
them: a folder whose parent has no name, is itself, or whose parents do not reach the top within six, is shown at the top.

## 6. Writing

A power cut at any point must leave the library whole.

- **A new sample:** find a free entry and a free run of sectors, write the frames, then the entry's one sector. Until
  then nothing names those sectors.
- **A free run** lies between 0x700105 and `CEIL`, and overlaps no entry that counts, **of any format**, in both halves
  of the index.
- **A delete** clears the entry and leaves the frames.
- **The first entry past 2,047, the first folder past 63 or 127:** all sectors of that part first, its header last.
- **A new library:** the first 2,048 entries, both `DN2F` parts, the `DN2X` part (all of it zeros, then its header: 896 KB; since
  2026-12-29, a blank header alone before), folders 0..63, the superblock last. `INCOMING` in folder 0 makes a library (section
  2), so everything else is there before it.
- One firmware runs at a time, so there is no lock. Read the index again at every power-on: another firmware may have
  changed it. A host asks the running firmware to write; it never writes behind its back.
- Sample identities (`DN2H`) are Wishes' own table. An entry you wrote is found and hashed by Wishes later.

## 7. Open: what the library cannot hold today

Proposals, none decided; each needs the format's owner (De-Pattern) and the firmwares that use it.

1. **Multi-samples and beats** (Digiwerk 0.7 has both): proposed in `spec/multi-samples.md`, in tables of their own. Each sound
   stays an ordinary entry here, so this format does not change.
2. **More folders:** Digiwerk has 512, this has 224.
3. **One library with Digiwerk.** Its own lies inside this one's range. Members keep out of it (section 9); it does not look for
   this one yet, so it can still write over samples placed there earlier, or put its first library where samples already lie.

## 8. The commands a host manages it with

Bodies `u16 seq, u8 cmd, args` on a member's sample link (Wishes: `F0 00 20 3C 7D 01`; framing: `docs/protocol-7d03.md` 1),
**little-endian**. Answers: status 0 done, 1 refused, 2 no room or no such command, 3 the +Drive refused, 4 busy. `k` is a
u16 entry number, `f` a u8 folder; parent 0xFF is the top. The web manager's Samples tab uses these.

| cmd | | args | answer |
|---|---|---|---|
| 11 | READ | u32 sector (0x600000 or later), u8 0..3 its quarter, or 0x81..0x83 so many whole sectors | u32 sector, u8, the 128 bytes or the sectors. For a backup |
| 15 | ENTRY | k | k, its 64 bytes |
| 16 | INFO | | u32 each: state (1 none, 2 ready), 16,384, samples, CEIL, 0x700105, 224 |
| 17 | FOLDER | a path `A/B/C`, made where new | f |
| 18 | BEGIN | u32 frames, u8 format, f, u32 rate, name | u32 entry, u32 first sector |
| 19 | WRITE | u32 at, bytes, in order | u32 where the next one goes |
| 20 | END | u32 Adler-32 of all the frames | u32 entry |
| 21 | LIST | k | u32 samples; four times k, u32 frames, f (0xFF none), 24 letters; four formats |
| 22 | DELETE | k | |
| 23 | FOLDERS | f | four names' first 24 letters |
| 26 | DROP FOLDER | f, empty and not 0 or 1 | |
| 30 | FOLDER IN | parent, name | f, u8: 1 made, 2 the parent is at the sixth level (f is the parent) |
| 31 | TREE | f | u8 6, 64 parents |
| 77 | MOVE | k, f | |
| 78 | MOVE FOLDER | f, parent | |
| 81 | LIST's names' ends | k | u32 samples; four times k, 12 letters |
| 82 | FOLDERS' names' ends | f | four times 7 letters |
| 102 | PAGE | u8 0 samples or 1 folders, u16 from | u8 what, u16 next (0xFFFF none), u16 samples, then as many as fit: k, u32 frames, f, u8 format, u8 length, name; or f, parent, u8 length, name |
| 103 | RENAME | u8 0 a sample or 1 a folder, u16 which, name | |
| 107 | FREE | | u32 free sectors, u32 the longest run of them (the largest sample that fits); what is kept out (section 9) is not free |

375 sectors are a second of int16 stereo or float mono at 48 kHz, two seconds of int16 mono. Wishes 2.2.0 does not answer 107
(status 2): a host then adds up the free runs from READ's index itself.

Which projects use a sample (104 USED IN): `kit/csrc/mtdata/usedin.h`, `mt_usedin_rx`. Multi-samples and beats (105, 106):
`spec/multi-samples.md` 7. Raw blocks instead of WRITE: `spec/fast-transfer.md`.

## 9. What a writer keeps out of

A firmware that has not joined may keep a library of its own inside 0x700105..CEIL-1. `registry/foreign.txt` lists those known.
Before a writer places anything new (a sample; the library's other parts lie below them all) it looks for each:

| there | means | kept out, [first, end) |
|---|---|---|
| `DWS5` at 0x888000 or 0x888008, version 5, CRC-32 of bytes 0..507 at +508 right, +8 zero | Digiwerk 0.7 | 0x888000 .. 0x2E1A000 |
| the same with +8 not zero | 0.7, which took 0.6's samples over where they lie | 0x7C0000 .. 0x2E1A000 |
| `DWS5` with a wrong CRC or another version | a write cut short, or a later one | 0x7C0000 .. 0x2E1A000 |
| `DWS4` at 0x7C0000 or 0x7C0030, no `DWS5` | Digiwerk 0.6 | 0x7C0000 .. 0x888000 |
| one of the four sectors cannot be read | not known, so taken as there | as if it held its magic, damaged |

(the end: the device's, when that is smaller.) Words big-endian.

- **The whole range, not the sectors in use.** Digiwerk puts a new sample in the first free place of its own range and does not
  look for this library, so a free place there today is not free tomorrow. The cost: beside a 0.7 library this one has
  0x700105..0x887FFF, 822 MB; beside 0.6's samples 402 MB. Then "no room".
- **Only new samples.** One already in such a range stays listed, is read and played, and may be renamed, moved to another folder
  or deleted. Its frames are not moved.
- **Look when it matters:** the kit looks at every `mt_lib_read`; Wishes only when the place found reaches past 0x7C0000, so a
  smaller library costs nothing. Four sectors read, nothing written, nothing remembered on the +Drive.
- **Erasing.** An erase of the shared samples (stage 1's ERASE SAMPLES) leaves the range and says so. ERASE ALL MOD DATA and
  ERASE EVERYTHING erase it with the rest; their question says so.

In C: `kit/csrc/mtlib/foreign.c`; in Python: `foreign()` in `conformance/mtkit/library.py` (`check.py --drive` reports it).
