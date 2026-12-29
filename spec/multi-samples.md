# Multi-samples and a sample's musical data (`MTMS`, `MTSX`)

Status: **2026-12-29, used by one firmware.** The code is in the kit (`kit/csrc/mtlib/multi.c`, `multi.h`); Wishes 2.2.0 carries it
and stores what a host sends (commands 105, 106; it does not play multi-samples yet); shown in the emulator, not yet on a DN2.
Both formats are in `registry/formats.txt`. Written with Digiwerk 0.7's multi-samples in mind; every value of its zones has a
place here. A second firmware that uses it may still ask for a change; until then the layout is version 1 as written here.

## 1. The idea

**Every sound of a multi-sample is an ordinary sample of the shared library** (`spec/sample-library.md`). A separate table says
which samples belong together and which keys and velocities play each. So:

- the library's own format (`DN2L`, De-Pattern's) does not change;
- a firmware that knows nothing of multi-samples still shows and plays each sound, never noise;
- a sound used by two multi-samples is stored once;
- "used in" works as it does for any sample (section 5).

The table names a sample by content (`spec/sample-identity.md`: hash and size), so renaming, moving or sending it again breaks
nothing. The cost: a multi-sample of 60 sounds takes 60 of the library's 16,384 entries. Put them in a folder of their own.

Two ranges in Multitone's own part of the +Drive, free until now. Owner: the kernel (1). Every word **big-endian**; sectors of 512.

| sectors | what |
|---|---|
| 0x4DA140 | reserved, 0 |
| 0x4DA141..0x4DB940 | `MTMS`: 384 places of 16 sectors |
| 0x4DB941 | reserved, 0 |
| 0x4DB942..0x4DBD41 | `MTSX`: 1,024 sectors of 16 records |

ERASE SAMPLES of stage 1 erases both with the samples they name (from 1.3.0; before, it left them). Wishes' ERASE ALL MOD DATA
leaves them, as everything in the kernel's part: what they then name is gone, and section 4 says what a reader does.

## 2. A multi-sample (`MTMS`)

It takes 1 to 4 places in a row: 128 bytes, then 48 a zone. 1 place holds 168 zones, 4 hold the most, 640.

| at | bytes | what |
|---|---|---|
| 0 | 4 | `MTMS` |
| 4 | 2, 2 | 1 (version), 48 (a zone's bytes) |
| 8 | 4 | its id: random, not 0, kept for its whole life |
| 12 | 2, 2 | zones, 1..640; places, 1..4 |
| 16 | 4 | its generation: 1, one more at every change |
| 20 | 4 | CRC-32 of these 128 bytes with this field 0 |
| 24 | 4 | CRC-32 of the zones |
| 28 | 36 | name, 35 characters at most, zero-filled |
| 64 | 2 | the library folder it is shown in |
| 66 | 62 | 0 |

A zone:

| at | bytes | what |
|---|---|---|
| 0 | 4, 4 | the sample: hash, size |
| 8 | 1, 1 | lowest and highest key, 0..127 |
| 10 | 1, 1 | lowest and highest velocity, 0..127 |
| 12 | 2 | flags: bit 0 it loops; the rest 0 |
| 14 | 1 | root key |
| 15 | 1 | 0 |
| 16 | 4 | tune in semitones, float32 |
| 20 | 4 | how far the pitch follows the key, float32: 1 a semitone a key, 0 not at all |
| 24 | 4 | level, float32: 1 as recorded |
| 28 | 4, 4 | first frame played, and the frame after the last (0: the sample's end) |
| 36 | 4 | the frame a loop returns to, from the last |
| 40 | 1, 1 | round robin: its turn from 0, and how many take turns (0: none) |
| 42 | 1, 1 | random: from, to, of 255 (0, 0: always) |
| 44 | 4 | 0 |

The sample's rate is the library entry's. Finite floats only: tune -128..128, follow -16..16, level 0..16.

**Which zone plays:** the first in the table that holds the key and the velocity and whose turn or chance it is.

**Writing.** A new version goes to free places, its first sector last; then the old one's first sector is cleared. A power cut leaves
the old or the new one. A reader that finds two with one id takes the higher generation.

## 3. A sample's musical data (`MTSX`, 32 bytes a record)

For what the library's entry has no field for. Only samples that have some.

| at | bytes | what |
|---|---|---|
| 0 | 4, 4 | the sample: hash, size |
| 8 | 2 | its length in beats, 0: not known |
| 10 | 1 | its root key, 0xFF: not known |
| 11 | 1 | flags: bit 0 it has a loop |
| 12 | 4, 4 | the loop: first frame, the frame after its last |
| 20 | 8 | 0 |
| 28 | 4 | CRC-32 of bytes 0..27 |

The sector of identity H is (H >> 1) mod 1,024, else one of the next 3; any free record in it. All full: the value is not kept,
and the firmware says so.

## 4. Rules

- A zone whose sample is not in the library is silent and shown as missing. The multi-sample is kept: the sample may come back.
- Never write a multi-sample or a record you could not read whole.
- A project names a multi-sample by its **id**, in the firmware's own section of the sound's record (`spec/envelope.md`).
- Deleting a multi-sample leaves its samples. Ask before deleting a sample a multi-sample names.

## 5. "Used in"

A project that uses a multi-sample lists each of its samples in the project's sidecar (`spec/sample-sidecar.md`), like any
other sample it uses. Nothing in the sidecar changes.

## 6. Moving Digiwerk's library over

1. Each sample of `DWS5`: sent into the library, its `beats` into `MTSX`.
2. Each multi-sample ('DWM1' piece): each zone's sound a sample of its own (16-bit, mono), its row a zone here. Its rate word holds
   root, tune and sample rate in one number: keep the names block's rate and root where the piece has it, else root 60, the
   library entry at 48,000 Hz and the rest as tune. A looped zone has one extra frame at its end: leave it out, the loader adds it.
3. The old library is erased only after every sample's identity is read back from the new one, and only when the user says so.

## 7. The commands a host manages them with

Framing and statuses as `spec/sample-library.md` 8, and status 5: no room. Little-endian, but a zone is its 48 bytes as in
section 2. Status 4 also means the table is still being read after power-on: ask again.

| cmd | op | args | answer |
|---|---|---|---|
| 105 MULTI | 0 LIST | u16 from | u8 0, u16 next (0xFFFF none), then: u32 id, u32 generation, u16 zones, u16 folder, u8 length, name |
| | 1 GET | u32 id, u16 from zone | u8 1, u16 zones, u16 folder, u8 length, name, then as many zones as fit |
| | 2 BEGIN | u32 id, u16 folder, name | u8 2. A known id: its next version |
| | 3 ZONES | u16 how many were sent before, zones | u8 3, u16 how many it has now |
| | 4 END | | u8 4: stored whole, or not at all |
| | 5 DROP | u32 id | u8 5. Its samples stay |
| 106 SAMPLE DATA | 0 GET | u32 hash, u32 size | u8 0, u16 beats, u8 root, u8 loops, u32 loop, u32 end; status 1: none |
| | 1 PUT | the same, then those five | u8 1 |
| | 2 DROP | u32 hash, u32 size | u8 2 |

GET and BEGIN use the same memory: a GET ends a send that is under way.

## 8. To settle

- 640 zones and 384 multi-samples: enough?
- Loading reads each zone from its own place on the +Drive, not one run. Not measured on a unit.
- Folders: Digiwerk allows 512, the library has 224.
