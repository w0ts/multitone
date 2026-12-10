# A sample's identity: the Multitone standard

Status: **decided by the User on 2026-12-10**: a sample's identity is the Digitakt II's own, and every Multitone member
and tool names a sample this way. Big-endian throughout. Evidence: **[R]** read in code or docs, **[E]** seen in the
emulator, **[I]** inferred (not measured).

## 1. The standard

A sample is named by two 32-bit numbers, **hash** and **size**:

    message = H64 || PCM || 16 zero bytes
    hash    = lookup3(message) | 1
    size    = 64 + PCM bytes

- **PCM**: the interleaved int16 frames (L, R, L, R ... for stereo), **big-endian**. A WAV's little-endian data
  chunk is byte-swapped first.
- **H64**: the DT2's 64-byte sample header (section 2).
- **16 zero bytes**: the DT2 file's trailer (section 4).
- **lookup3**: Bob Jenkins' public-domain `lookup3.c` (burtleburtle.net/bob/c/lookup3.c) as its `hashbig` reads the
  message: 32-bit **big-endian** words, 12 bytes a `mix()` round, the last 1..12 bytes (missing low bytes zero) added
  to a, b, c and `final()`. Two differences from `hashbig` itself:
  - the start: **a = b = c = 0x43FA243A** (0xDEADBEEF + 0x654C654B, "eLeK"), and **no length term** (`hashbig` adds
    the length and an initval);
  - none other. A message of 0 bytes returns c without `final()`, as `hashbig` does (a sample's message has at least
    80 bytes, so it never happens to a sample).
- **`| 1`**: bit 0 set means "hashed". A hash field of 0 means "no identity".
- The JSON the DT2 writes for a project's samples has the same two numbers: `"sample_references":[{"hash":%u,"size":%u}]`
  [R].

The identity is **computed once, where a sample enters** (a library import, a recording's save, a host's send) and
**stored with it**, as the DT2 stores it in its file record. Nothing is hashed while a pool loads.

## 2. H64

| offset | size | field | the DT2's recorder | elektroid's upload |
|---|---|---|---|---|
| 0 | 1 | type | 0 | 0 |
| 1 | 1 | stereo = channels - 1 | 0 / 1 | 0 / 1 |
| 2 | 2 | reserved | 0 | 0 |
| 4 | 4 | PCM byte count | n | n |
| 8 | 4 | rate | 48000 | 48000 |
| 12 | 4 | loop start (frames) | 0 | the WAV's `smpl` loop, else 0 |
| 16 | 4 | loop end (frames) | 0 | the WAV's `smpl` loop, else frames - 1 |
| 20 | 1 | loop type (MIDI SDS: 0x00 forward, 0x7F none) | 0x7F | 0x00 forward with a loop and no loop count, else 0x7F; no `smpl`: 0x00 |
| 21 | 3 | reserved | 0 | 0 |
| 24 | 40 | zero | 0 | 0 |

- The recorder's column [R]: DT2 1.17's "save recording" writer, 0x40153cfa..0x40153d36 (memset 64, +4 the byte count,
  +1 the stereo flag, +0xC 0, +8 `#$bb80`, +0x10 0, +0x14 `#$7f`; the file sized `pea $50(a0)`: PCM + 80). The same
  bytes as 1.16's, read in an earlier study of DT2 1.16's +Drive (which also matched its own lookup3 against 44 calls
  of 1.16's routine in the emulator, and was matched here by `sampleid.py` on 46 lengths).
- Elektroid's column [R]: `src/connectors/elektron.c` (commit cf7374e, 2026-12-09), the upload's `seq == 0` block;
  the loop values come from `src/sample.c` (no `smpl` chunk: start 0, end frames - 1, forward).
- **The loop fields are part of the identity.** The same frames uploaded by elektroid and recorded on a DT2 get two
  different hashes [E: the vectors "loop 0..99 forward" and "no loop", section 6, differ]. A Multitone member that
  makes an H64 for its own sample uses **the recorder's values (loop 0, 0, 0x7F)** unless it holds a DT2 file whose
  header it keeps as it is (the User, 2026-12-10: section 7, D1).

## 3. Where the DT2 computes it (OS 1.17 MAIN OS) [R]

| what | address |
|---|---|
| hash a file by record id: a = b = c = 0x43fa243a, read 32 KiB pieces, update, final, `| 1`, store at record +0x0C and in the hash table (sector 0x5ee980 + (id >> 13) x 64, word id & 0x1fff) | 0x4015b1e8 |
| its locked entries | 0x4015b2f2, 0x4015b32c, 0x4015b3aa |
| update: buffers up to 1200 bytes, mixes them all only when more would overflow | 0x4015acfc |
| final: mixes while more than 12 bytes are left, then the tail switch (0..12), `final()` (0 bytes: returns c) | 0x4015a9b8 |
| the one-shot form (data, length, initval): initval + 0xdeadbeef into a, b, c, update, final | 0x4015ae8e |
| a file's size as the reference's: the file's length - 16 (0 below 16) | 0x40158da4, 0x401592ba |
| a written file closed: hashed again (0x4015b3aa) when it was changed | 0x40159374 -> 0x40158cc4 |
| the recorder writes H64, the frames, then 16 bytes from 0x405a50a0, then calls 0x4015b3aa | 0x40153c70.. |

So the DT2 hashes **every byte of the file** and its size leaves the 16-byte trailer out: size = 64 + PCM.

## 4. The trailer: 16 zero bytes

The recorder copies the trailer from 0x405a50a0 [R]. That address is past the MAIN OS image (which ends at
0x4031ff60), so it is RAM the boot clears, and the only literal reference to it in 1.17's MAIN OS is that copy
(0x40153dd6) [R]; nothing else writes it as far as a search of literal addresses shows, so it reads zero [I]. The
256-byte buffer before it (0x405a4fa0, a path) ends exactly at 0x405a50a0 [R].

## 5. Cost [E][I]

DT2 1.17's routine runs **5.7 ColdFire instructions a byte** (5,938,132 instructions over a 1,048,656-byte file in
the emulator, its memcpy into the 1200-byte buffer included) [E]. The C reference (`lookup3_dt2.c`, gcc 13.3
`-mcpu=5475 -Os`: 370 instructions in all, no multiply) reads the caller's buffer directly [R]. At about 105 M
instructions a second [I], hashing costs about 18 MB/s: a 1 MB sample about 60 ms, while its import over the link
(about 0.7 MB/s [I]) takes 1.4 s, so hashing at import adds about 4 % of the ColdFire while it runs [I].

## 6. Conformance: the vectors

`conformance/tests/sample-identity-vectors.json`: 25 messages and the hash **DT2 OS 1.17's own routine 0x4015b1e8
computed** for each, called in the emulator on the bytes (dn2-wishes `scripts/dt2_sample_identity.py`: unicorn,
the ColdFire V4e model, the MAIN OS image; the file's record, its reads and the hash table's sector I/O stubbed,
the hashing and memcpy run as the DT2's code; the one-shot 0x4015ae8e gives the same 25 values, and 0x43fa243a for
0 bytes) [E]:

- mono and stereo, 0 to 50,000 frames, a file of exactly 32 KiB and one of 32 KiB + 80 B (the read loop's ends);
- the loop fields: 10..90 forward, 0..99 forward (elektroid's default), none;
- raw messages of 80..93 bytes (every tail length 1..12 and both block boundaries).

Bytes: `pattern(n, seed)`, byte i = ((i x 151 + seed) ^ (i >> 8)) & 0xFF. The three references pass all of them:

| reference | where | test |
|---|---|---|
| Python | `conformance/mtkit/sampleid.py` | `conformance/tests/test_sampleid.py` (also in pieces of 1..65536) |
| C | dn2-wishes `csrc/mtdata/lookup3_dt2.c` | dn2-wishes `test/test_lookup3_dt2_c.py` (ctypes, the host's cc) |
| JS | `site/manager/sampleid.js` | `scripts/web_sampleid_check.mjs`, `test/test_web_sampleid.py` (node) |

**Not verified:** no hash has been compared with a real DT2's (the emulator ran the DT2's code, not the DT2); an
elektroid upload's file on a DT2 was not read (whether the DT2 appends the same 16 bytes to an uploaded file, as
its size rule assumes, is [I]); whether the DT2 rewrites a file's H64 when its loop points change in a sound (they
are a sound's parameters, not the file's, as far as read [I]).

## 7. Decisions (the User, 2026-12-10)

- **D1, the loop fields of an H64 a member makes:** the recorder's: loop 0, 0, 0x7F, or whatever the sample's real
  loop is (a member that knows one writes it).
- **D2, a library sample imported before the identity existed:** Wishes hashes it once in a background pass over the
  library (a few sectors a UI pass), so every library sample gets its identity; until then it is listed NOHASH and the
  header PENDING.
