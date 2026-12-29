# The shared sample library (`DN2L`)

Status: **a description of the format as it is** (2026-12-29), so that a firmware or a tool can read it, and write it
without breaking the others. The format is upstream's (De-Pattern, dn2mk2); Wishes added the parts marked W. Its owner
alone changes its layout (`spec/data-rule.md` 1.2). Section 7 lists what is only proposed.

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

- No valid superblock: there is no library. A reader shows none; a writer makes one (section 6).
- No valid `DN2X` or `DN2F`: that part is empty. It is not an error, an older firmware made the library.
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
- **A new library:** the entries, the folders, both `DN2F` parts, an empty sector at 0x6F0000, the superblock last.
- One firmware runs at a time, so there is no lock. Read the index again at every power-on: another firmware may have
  changed it. A host asks the running firmware to write; it never writes behind its back.
- Sample identities (`DN2H`) are Wishes' own table. An entry you wrote is found and hashed by Wishes later.

## 7. Open: what the library cannot hold today

Proposals, none decided; each needs the format's owner (De-Pattern) and the firmwares that use it.

1. **Multi-samples** (Digiwerk 0.7 has them): several zones under one name. An entry of a new format whose run holds a
   zone table, then the frames. Today's firmwares would play such an entry as noise: they take an unknown format for a
   sample, except 0x4C. So this needs a release of each first.
2. **More folders:** Digiwerk has 512, this has 224.
3. **A library of another firmware on the same card.** Digiwerk 0.7 keeps its own (`DWS5` at sector 0x888000, its data up to
   the card's end; samples of 0.6 at 0x7C0000..0x887FFF), inside this library's range. Neither looks for the other yet: past
   the first sector of theirs, new samples overwrite each other. `check.py --drive` reports it.
