# A multi-sample in one piece

Status: **proposed, waiting for the author's agreement** (2026-12-29). The format is Digiwerk's, designed and written by its author
(github.com/naturarum/elekloader, branch dn2-1.12, version 0.7.1; notes MSM1 and SMP16 of dn2-cfw). This page describes it in our
own words, from the author's public code, so that other firmwares on the same Digitone II can read the same multi-samples. Nothing
in it is ours to change. Only the number in section 5 is new. The kit has a reader (`kit/csrc/mtlib/multi.c`, tested on a computer);
**no firmware but Digiwerk plays one yet.**

## 1. The idea

One entry of the shared library (`spec/sample-library.md`), one run of sectors: a map in front that says which keys and velocities
play which sound, then the sounds, 16-bit mono. The library's own layout does not change: the entry's frames are the piece's 16-bit
words (its bytes / 2), its rate is 1.0, its sum is over the whole piece.

**All words and floats little-endian.** Every place is a byte offset from the piece's start.

## 2. The map

Header, 64 bytes:

| at | bytes | what |
|---|---|---|
| 0 | 4 | `DWM1` |
| 4 | 4 | the minor version, 0. A reader does not refuse another |
| 8 | 4 | zones, 1..512 |
| 12 | 4 | the piece's bytes, map and sounds |
| 16 | 16 | name: A..Z, 0..9, space, `+ - _ #`; zero-filled, no zero when it has 16 |
| 32 | 4, 4 | where a text about it starts and its bytes; 0, 0: none |
| 40 | 24 | 0 |

Then 32 bytes a zone, in the order of their lowest keys (the page that makes them sorts by lowest velocity and turn after that):

| at | bytes | what |
|---|---|---|
| 0 | 1 | lowest key, 0..127 |
| 1 | 1 | bits 0..6 highest key; bit 7: it loops |
| 2 | 1, 1 | lowest and highest velocity, 0..127 |
| 4 | 4 | its sound: the first byte. A multiple of 4 (as made: of 512), behind the map |
| 8 | 4 | its frames, 2 or more, all inside the piece |
| 12 | 4 | rate, float32, above 0 up to 65,536: frames of the sound a 48 kHz frame **at key 60** |
| 16 | 1, 1 | round robin: its turn, from 1, and of how many. 0 or 1 of them: always |
| 18 | 1, 1 | chance: it plays while from <= r < to, r a random number 0..254. 0, 0: always |
| 20 | 4 | level, float32, 0..16; 1 as recorded |
| 24 | 4 | loop: its first frame |
| 28 | 4 | key track, float32, -16..16: semitones a key. 1 the usual, 0 the same pitch on every key |

- **Rate** holds the root key and the tuning: (the sound's Hz / 48,000) x 2^(((60 - root) x track + tune in semitones) / 12). At key K
  the sound is read at rate x 2^((K - 60) x track / 12).
- **A loop** plays from its first frame to the last frame but one, then goes back. The last frame is a copy of the loop's first, so
  that a reader that interpolates meets the right neighbour.
- Two zones may name the same sound. No float is a NaN, infinite, or so small that it is denormal.
- **The text** lies right behind the zones, under 200,000 bytes, JSON: `v` 1; `s` a list of [file name, Hz], one a sound; `z` a list of
  [sound, root key], one a zone. It is there to edit the piece again. A player does not read it, and must not need it.
- **The sounds** follow, each on a multiple of 512 bytes, signed 16-bit.

There is no checksum in the piece. The entry's own sum (Adler-32, the library's) covers all of it. Digiwerk makes none larger than
419,364,864 bytes (0x19000000 - 0x10000).

## 3. Which zone a note plays

Key K is the note played, transposed, before any glide. V is its velocity.

1. From the first zone whose keys hold K, at most 64 zones are looked at. A maker must keep all zones of a key within those.
2. A zone counts when its keys hold K and its velocities hold V.
3. The first that counts and whose turn and chance it is plays. Turn: a count of the notes on this key, modulo "of how many", plus 1.
4. None: the first that counts. No zone counts: silence.

## 4. Reading one safely

`mt_multi_check` of the kit takes the first 16,448 bytes (33 sectors hold them) and the entry's bytes, and answers the zones or 0. It
refuses: another magic; 0 or more than 512 zones; a piece longer than the entry; keys or velocities the wrong way round or above
127; zones out of order; a sound that starts in the map, not on a multiple of 4, or ends behind the piece; under 2 frames; a rate,
level or track outside the ranges above. It lowers a loop that starts too late to frames - 2. What passed needs no further
check. Read the map again when the library changed: an entry's place can be used again.

## 5. The entry's format number

Digiwerk 0.7.1 writes these entries as **format 1**, int16 mono, in its folder `DIGIWERK MULTI`. A firmware that does not know better
plays the map as a click and then all sounds one after another. So the block has a number of its own for the entry's byte 12:
**0x4D** (`M`), given 2026-12-29 in `spec/sample-library.md` 4. With it the entry's +4 is the block's length in **bytes**, as for a lamp's
file, and +16 its true Adler-32 (0: not known yet). Only the author decides whether Digiwerk writes it. Its own tables would be 0x50, private.
Still free: 3..0x4B, 0x4E, 0x4F and 0x51..0xFE (0xFF is what empty flash holds: not to be given).

What firmwares do with an entry of a format they do not know, read from their code, not tried on a DN2:

| | Wishes up to 2.1 | dn2mk2 (`main`, 2026-12-27); RIFT the same (an old state, upstream's branch `rift` of 2026-11-07; its current one not read) | Wishes 2.2.0, the kit |
|---|---|---|---|
| list | as a sample | as a sample | with its name, size and format |
| preview | **plays it as int16: noise** | **the same** | refused |
| load into a slot | counts 4 bytes a frame, so it reads behind the entry and stops: nothing loaded (a very short one is, and the slot is silent) | loads it, 2 bytes a frame | refused |
| read back by a host | yes, as it lies | the same | yes, the raw file |
| rename, move | yes | yes | refused |
| delete | yes | yes | yes; one whose type it does not know only after a question that says so |
| its sectors | taken, never written over | the same | the same |

So a new number harms nothing on an older firmware, but does not stop its preview from making noise. Today's entries, of format 1,
are known by their first four bytes: Wishes 2.2.0 and the kit (`mt_lib_other`) read them before an entry is played, loaded, renamed
or moved. A reader should accept both, for the pieces that are there already.

## 6. What a player needs

Not built in any member. A machine that plays these needs: the map in RAM, checked once (section 4), for each piece the project
uses; section 3's choice for each note, with a count of notes a key and a random number; the zone's sound in the sample memory
before the note, or its first part there and the rest streamed (a piece can be larger than the whole pool, so loading all of it is no
plan; the zones the project's notes reach can be listed first); a voice that reads 16-bit mono at a rate that follows the key by
the zone's track, loops as section 2 says, and applies the zone's level; and the project's list of samples (`spec/sample-sidecar.md`)
naming the piece as one library sample, so that "used in" and backups hold.
