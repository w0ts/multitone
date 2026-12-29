# The sample sidecar: which samples a project uses

Status: **written by Wishes and by stage 1 (its empty one), read by Wishes' USED IN and by the web manager.** Designed 2026-11-27, revised
2026-12-10 with the User's decisions (section 9) and 2026-12-29 (PID and SAVES taken out, the tie measured). The idea and
its frame are the User's decisions of 2026-11-27; the samples' identity is the Digitakt II's, the Multitone standard
(`spec/sample-identity.md`, the User, 2026-12-10). The kit reads and builds the format (`conformance/mtkit/sidecar.py`,
`check.py --drive`; in C `kit/csrc/mtdata/sidecar.c`, `ids.c`, `usedin.c`). Big-endian throughout, as `spec/identity.md` and `spec/envelope.md`.
Evidence: **[R]** read in code or docs, **[E]** seen in the emulator, **[I]** inferred (not measured).

## 1. Why

The web manager should say "this sample is used by these projects", and the DN2 should say "used in project X".
A project does not say it today: a stock project's `/projects/N/.metadata` is only `{"metaversion": 1,}`, and
`"sample_references"` exists in 1.12 only as a template string (0x4023640c) (both measured by the builder & manager
session). Wishes and upstream keep a pool list per project slot (`DN2K`, `DN2B`), but it names pool addresses, not
samples, and only a firmware that implements those formats may read it.

So every Multitone member, when it **saves** a project into a slot, writes a small **sidecar** for that slot, in one
shared format: the samples the project uses, each named by its content.

## 2. What a sidecar lists

**The project's implicit pool**: every sample in its pool, plus every sample one of the writer's engines plays from
outside the pool. P-locks pick only from the pool, so the pool covers them.

**Identity by content: the Multitone standard** (`spec/sample-identity.md`), the Digitakt II's own:

- **hash**: lookup3 over the DT2 sample header (H64), the frames as big-endian int16 and 16 zero bytes, `| 1`;
- **size**: 64 + the frames' bytes.

The same two numbers a DT2 writes in a project's `"sample_references"`, so a sample is named the same way by a DT2, a
Multitone member, the web manager and a host tool. **The identity is computed once, where a sample enters** (a library
import, a recording's save, a host's send) and stored with it; a writer copies it into the sidecar, it never hashes
at save and never while a pool loads (5.3).

A sample that is not stored as int16 (Wishes' older float32 pool slots, format 0 [R]) has no identity: it is listed
with no hash (flag NOHASH, section 4.3).

## 3. Where it lives: format `MTSP`, owner the kernel (1)

One **place** per stock project slot, in the free part of Multitone's part 0 (after the root `MTRO` 0x4D8000 and the
stamps `MTWS` 0x4D8001..0x4D8082; nothing else there [R: s1.h, formats.txt, a search of both repositories]):

    place n = sectors 0x4D8100 + 64 n .. 0x4D8100 + 64 n + 63      n = 0..127 the project slots, 128 stock's temp slot
    the range: 0x4D8100 .. 0x4DA13F (129 x 64 sectors, 4.03 MiB)

- 64 sectors (32 KiB) a place: room for the 768 entries of section 4 (49 sectors) and growth.
- Registry: `formats.txt` has `MTSP | 1 | 0x4D8100..0x4DA13F`, as its **last** line: ERASE's "formats kept" bits
  number the formats in the file's order, and stage 1 in the flash knows 21 of them (dn2-wishes
  `csrc/multitone/s1erase.c`), so a new format goes at the end. Lines 0 (STOK) and 3 (WISH) of `firmwares.txt` add
  `MTSP` when their writers exist (part 2); the kernel's formats are in no ERASE DATA plan, so no plan changes.
- Place 128 (the temp slot) is reserved: a writer may keep it as a copy of the loaded project's; readers ignore it.

### 3.1 Staying in step with the project: the tie

The sidecar is trusted only while the slot holds the save it describes. As the slot stamps (`spec/envelope.md` 6):

- **tie** = the CRC-32 of the slot's first sector (512 B), read back right after stock's slot write succeeded.
- A reader trusts a sidecar only when its own check holds and its tie equals the CRC-32 of the slot's first sector
  **now**. Anything that writes the slot without writing the sidecar (stock alone, a STOP boot, an upstream build,
  Transfer or DNX writing `/projects/N`, COPY/PASTE of a slot) changes the slot and so leaves the sidecar **stale**:
  read as unknown.
- **What the tie does not see (measured 2026-12-29 [E]):** the first sector holds the project's name and header, no counter and
  no sum of the rest. Setting a trig or changing a kit's value and saving again into the same slot left all 512 bytes the same (ten
  saves). So a save by a firmware that is **not a member** over a member's save of the same project passes as current: the list is then
  the older save's. Every member writes the sidecar with each save, so among members it is true. A reader therefore says "not in the list", and
  never deletes anything because of it. The slot stamps (`spec/envelope.md` 6) have the same limit. The header has room for a strong tie
  (+44, the CRC-32 of the whole payload); no firmware fills it: it would read 11 MB back at every save.

### 3.2 No project id and no save counter

The draft had both (+24 PID, +32 SAVES). Taken out 2026-12-29: no reader needs them (the tie alone says whether a sidecar is current,
and a project's id is in its settings record, `spec/envelope.md` 5), and no writer ever filled them truthfully: every sidecar written so far has
PID 0 and SAVES 1. The bytes are **reserved**: a writer writes 8 zeros and the number 1, a reader ignores them.

## 4. The binary format

### 4.1 Header (64 B), at the place's first byte

| offset | size | field |
|---|---|---|
| 0 | 4 | `MTSP` |
| 4 | 2 | layout, 1 |
| 6 | 2 | H, the header's size, 64 |
| 8 | 4 | L, the sidecar's whole length: H + N x E + 4 |
| 12 | 4 | **tie**: the CRC-32 of the slot's first sector after the write (3.1) |
| 16 | 2 | the writer's firmware number (`registry/firmwares.txt`; 0 stock) |
| 18 | 2 | flags (4.2) |
| 20 | 4 | the writer's version (`spec/identity.md` 3: major.minor.patch.build) |
| 24 | 8 | reserved, zeros (3.2) |
| 32 | 4 | reserved, 1 (3.2) |
| 36 | 2 | N, the entries' count, at most 768 |
| 38 | 2 | E, an entry's size, 32 |
| 40 | 1 | the place, n (0..128) |
| 41 | 3 | zero |
| 44 | 4 | the strong tie: CRC-32 of the slot's whole stored payload (its header's length), 0 = not given |
| 48 | 16 | zero |

Then the N entries (4.3), then **a CRC-32 (zlib's) over bytes 0 .. L - 5**. L is at most 64 x 512; with 768 entries
it is 24,644 (49 sectors).

### 4.2 Header flags

| bit | name | meaning |
|---|---|---|
| 0 | POOLS | the writer read the format the project's pool is kept in and listed it |
| 1 | ENGINES | the writer runs engines that play samples |
| 2 | REFS | the REFERENCED bits are complete: every sound, kit and p-lock was looked at |
| 3 | PENDING | some entries have no hash yet (NOHASH without NOTPCM16); the writer writes this sidecar again, same tie, when it has them |
| 4 | MORE | the project used more than 768 samples; the rest are not listed. A reader that does not find a sample in it says "not known", never "not used" |
| 5..15 | | zero |

A sidecar with POOLS 0 and ENGINES 0 says "this writer plays no samples and reads no pool": stock 1.12's (5.1).

### 4.3 An entry (32 B)

| offset | size | field |
|---|---|---|
| 0 | 4 | **hash**: the sample's identity (`spec/sample-identity.md`), bit 0 set; 0 with NOHASH |
| 4 | 4 | **size**: 64 + the frames' bytes as int16 (frames x channels x 2); for a sample not stored as int16, what it would be |
| 8 | 1 | flags (below) |
| 9 | 1 | channels, 1 or 2 |
| 10 | 2 | where: the writer's own place for it (Wishes: bank x 128 + slot, 0..511), 0xFFFF none |
| 12 | 20 | a name hint: ASCII, padded with zero bytes, not terminated when full; for display only |

| flag | name | meaning |
|---|---|---|
| 0x01 | POOL | in the project's pool |
| 0x02 | DIRECT | played by an engine from outside the pool |
| 0x04 | REFERENCED | named by a sound, a kit or a p-lock of the project (meaningful only with the header's REFS) |
| 0x08 | NOHASH | no identity (yet, with the header's PENDING; or never: NOTPCM16) |
| 0x10 | NOTPCM16 | stored as something else than int16 (NOHASH is then set too) |
| 0x20 | LIBRARY | the writer knows it came from the +Drive library |
| 0x40, 0x80 | | zero |

Every entry has POOL or DIRECT. **Order:** entries with a `where` by `where` ascending (each `where` once), then the
others by (hash, size). The same identity may appear more than once (two pool slots holding the same audio).

An entry is 32 bytes: a writer keeping entries in an array indexes it through a pointer or keeps the hash and size in
two arrays of u32 (an 8-byte-strided array indexed by a variable makes GCC emit a scale factor of 8, which the
ColdFire cannot run: dn2-wishes `scripts/check_coldfire.py`).

Modulation note: an LFO on Wishes' SAMP steps through the loaded slots of the voice's bank [R: dn2-wishes
`docs/design/system/banks.md`], so a pool sample can play without being REFERENCED.

### 4.4 Rules

1. **Written only after a slot write that succeeded**, by a member, never on a STOP boot. Places 0..127; 128 optional.
2. **Written from a settled view:** the entries describe the project that was just written into slot n. A writer whose
   pool follows the project in the background (Wishes' switch runs in the UI loop after a LOAD or NEW [R]) writes the
   sidecar only once its pool is that project's.
3. **Header last:** the sectors after the first are written first, the first sector last. A write cut anywhere leaves
   a sidecar whose CRC fails (read as unknown), never a wrong one. A sidecar of at most 13 entries is one sector.
4. **Only the sectors used** are written: 1 + (L - 1) / 512.
5. A writer that cannot list everything says so (PENDING, MORE, NOHASH); it never guesses a hash.
6. A PENDING rewrite first reads the slot's first sector again; it writes only if the tie still holds.
7. Fields only grow at the end (H and E grow; a reader reads what it knows). A reader that finds a higher layout reads
   what it knows and writes nothing.
8. **Erase:** ERASE MOD DATA and **ERASE ALL MOD DATA keep the sidecars** (the User, 2026-12-10: they describe projects
   in stock's store, which stays, and the manager can then list the samples to restore); 7D 03 ERASE DATA never
   names the kernel's formats; ERASE EVERYTHING erases them with the rest of part 0.

## 5. What each firmware writes

### 5.1 Stock 1.12 in stage 1 (number 0)

Stock 1.12 has **no pool**: its machines (FM TONE, WAVETONE, FM DRUM, SWARMER, MIDI; types 0..4) play no samples
[R: `registry/machines.txt`], its saved project has no sample list (1). The pools of Wishes' and upstream's projects
live in `DN2Q` / `DN2K` / `DN2B`, formats line 0 does not implement [R: `firmwares.txt`], so the data rule (1.3)
forbids stock to read them. Stock writes **N = 0, flags 0**: "saved by Elektron DN2 1.12, which plays no samples".

Hook: stage 1 already runs code after every successful slot write: `mt112_slot_tail` at 0x40040282 calls
`mt112_slot_written(slot, ok)`, which writes the slot stamp (dn2-wishes `csrc/mtdata/boot112.S`, `boot112.c`) [R].
The empty sidecar is one more sector written there, with the same tie. (The settings' SAVE hook,
`mt1_ps_save_stub` at 0x400df89e, runs before the slot is written, in stock's saver task: too early for a tie [R].)
**Stage 1 gets this part, and the SIDECAR command (6.1), in the same batch as Wishes' writer** (the User,
2026-12-10): one stage-1 update, one `ship_gate.py --profile stage1` for the batch.

### 5.2 Wishes (number 3)

- **The pool** [R: dn2-wishes `docs/design/system/banks.md`, `docs/design/sampling/project-pools.md`]: bank A's
  directory (128 entries: `u32 address, u32 frames, f32 rate, u8 format`, format 1 int16, 0 float32; the recorder's
  slots 123..126 among them) and banks B..D (127 slots each), mono. Up to 512 entries.
- **Outside the pool:** none today. LOAD TO TRK goes into the pool, the browser's preview is not a project's, FLEX's
  eight buffers are live takes that enter the pool only when saved [R]. DIRECT stays for later engines.
- **Flags:** POOLS | ENGINES | REFS (the scan of every kit's sounds and every pattern's p-locks at save is in the first
  version: the User, 2026-12-10); PENDING while some identities are missing (5.3).
- **When:** the slot write's hook (`mt112_slot_written`, shared with stage 1) notes (slot, tie); the UI loop writes
  the sidecar once `pools.c` says the slot is the pool's owner and no switch runs (rule 2). This handles SAVE, SAVE AS,
  and a LOAD of an empty slot (stock writes the new empty project before the pool switch) [R: the hook table in
  `project-pools.md`].
- **Identities** come from a RAM table per pool slot (512 x (u32 hash, u32 size), as two arrays: 4 KiB), filled
  from where each slot's sample came from (5.3); the sidecar is built from RAM at save.

### 5.3 The identity: computed where a sample enters, stored with it

**Decided (the User, 2026-12-10):** like the DT2, which hashes a file once when it is written and keeps the hash in
the file's record (`spec/sample-identity.md` 3) [R], a member computes a sample's identity **once, where it enters**,
and stores it with the sample. Nothing is hashed at save, nothing while a pool loads (the draft's hashing in the
loader and its question Q5 are dropped).

| where a sample enters (Wishes) | the frames pass through the ColdFire | the identity is stored |
|---|---|---|
| a library import from a host (the sample link's writes into `DN2L`) | yes, 64 KiB at a time [R: dn2-wishes `sampler.md`] | in a Wishes-owned table per library entry (below) |
| a recording saved to the library or the pool | yes [R] | the same table, and the pool slot's RAM entry |
| LOAD TO PROJECT / LOAD TO TRK from the library | — | copied from the library entry's identity into the pool slot's |
| a pool slot recorded and not saved to the library | yes, at the recording's save | the pool slot's RAM entry, kept with the project's pool (part 2) |

- **Cost**: DT2 1.17's routine runs 5.7 instructions a byte [E]; at about 105 M instructions a second [I], hashing a
  sample during its import over the link (about 0.7 MB/s [I]) takes about 4 % of the ColdFire while the import runs
  [I], and nothing at any other time.
- **Where the library's identities live:** `DN2L` is upstream's format, so Wishes may not add fields to it (data rule
  1.2), and nothing is proposed upstream (Q6). So a Wishes-owned table, 16,384 entries x 8 B = 128 KiB (as two u32
  arrays), in Wishes' own range: format `DN2H` (owner 3, `registry/formats.txt` line 23), sectors 0x5EF100..0x5EF1FF:
  the hashes at 0x5EF100 + k / 128, the ties at 0x5EF180 + k / 128 (16,384 big-endian u32 each). Entry k holds when its
  hash has bit 0 set and its tie equals the library entry's tie now (its frames' adler-32, first sector and frame
  count, mixed: a RENAME or a MOVE keeps it, a refilled entry does not); the hash's sector is written first, the tie's
  last [R: dn2-wishes `csrc/sampler/ident.c`].
- **A library sample imported before the table existed** has no identity: listed NOHASH (and the header PENDING)
  until Wishes' background pass has hashed it (`spec/sample-identity.md` 7, D2: a few sectors a UI pass).
- **Not an identity:** a float32 slot (format 0): NOTPCM16 | NOHASH, never PENDING for it.

## 6. The readers

### 6.1 The web manager: 7D 03 command 16, SIDECAR (no protocol bump)

No reader reaches part 0 today: Wishes' sample link READ serves sectors from 0x600000 only, stage 1 has no sample
link, and 7D 03 has no read command [R: dn2-wishes `sampler.md` "11 READ"; `docs/protocol-7d03.md`]. Stock's file API
has no route for it. So one new 7D 03 command, answered by every member's receiver (stage 1 and Wishes share
`guestrx.c` [R]):

| cmd | name | args | args bytes | reply data |
|---|---|---|---|---|
| 16 | SIDECAR | u8 place (0..128), u16 offset | 3 | u8 state, u32 L, then up to 128 bytes of the sidecar from offset |

- **state** (from the slot's first sector and the place's first sector, read for every request; nothing is cached):
  0 current (header reads, place byte n, tie equals the slot's first sector now), 1 none (no `MTSP`), 2 stale (tie
  differs), 3 the slot is empty (no stock project there), 4 does not read (layout 0, H < 64, E < 32, L out of bounds).
  L is 0 unless state 0 or 2.
- The CRC over the whole sidecar is the **host's** check, once it has all L bytes.
- Status 1 for place > 128; 3 a +Drive read failed; 4 while the receiver is held (as every command). Command 11 is
  LOCK and 1..15 are taken, so SIDECAR is 16, added as LOG (15) was: no protocol bump, INFO word 12 bit 5 (Wishes), a
  receiver without it answers status 2. Stage 1 answers SIDECAR from its debug chunk without setting bit 5 (its
  kernel has no room: dn2-wishes `csrc/multitone/s1sp.c`), so a host asks SIDECAR itself and takes status 2 as "none".
- Cost: offset 0 alone tells the state and N; a sidecar of 20 samples is 708 B, 6 requests. All 128 slots: about
  128 + 5 per used project requests [I].

The manager computes the identity of a computer sample itself (`site/manager/sampleid.js`; DNX, NoiseAndMatter's
project in `third_party/DNX`, is not changed) and then shows, per library or computer sample (matched by hash and
size): the projects whose current sidecar lists it, and "unknown" for each used slot whose sidecar is none, stale or
PENDING. It can also list a project's samples that are **missing** from the library, by identity, and restore them
from a computer copy.

### 6.2 The DN2: "used in project X" (Wishes)

In the +DRIVE browser, a library sample's SAMPLE ACTION gets a line **USED IN**. Chosen, the UI loop walks places
0..127 a few sectors a pass: the slot's first sector (empty slots skipped, its 16-byte name kept), the place's first
sector (tie), the entry sectors, the CRC; a match is (hash, size) with the library entry's identity (5.3). The screen:
`SEARCHING 37/128`, then the projects' names, `NOT USED`, and `n UNKNOWN` for slots with no current sidecar (or a
library entry with no identity yet). About 130 + 2 per used project sector reads for a full walk [I]. Stage 1 shows
nothing (no browser).

## 7. Conformance checks (the kit)

`conformance/mtkit/sidecar.py` (parse, build, check) and `check.py --drive IMAGE` (check `sidecar-pN`, places 0..128
against the slots):

1. magic, layout 1, H >= 64, E >= 32, L = H + N x E + 4, L <= 32,768, N <= 768, the CRC;
2. the place byte equals n; the tie equals the slot's first sector's CRC-32 (else: stale, reported, not an error;
   an empty slot: INFO);
3. the writer's number is a registry line; flags' zero bits zero; POOLS and ENGINES both 0 means N = 0;
4. each entry: POOL or DIRECT set; channels 1 or 2; size >= 64 and size - 64 a multiple of 2 x channels; a hash has
   bit 0 set; NOTPCM16 implies NOHASH; NOHASH implies hash 0, and the header's PENDING unless NOTPCM16; zero flag
   bits zero; the name hint ASCII 0x20..0x7E then zeros;
5. order: `where` ascending and unique, then (hash, size);
6. the identity: `spec/sample-identity.md` 6 (the vectors DT2 OS 1.17 computed, the Python, C and JS references).

## 8. Test plan

**Measure first (stage B, before code):**

- **M1, the tie's strength**: measured 2026-12-29, weak (3.1). The strong tie is not used: its cost is a read of the whole slot.
- **M2, the identity's pace on the ColdFire**: the C reference's instruction count over 1 MiB in the emulator (the
  DT2's own: 5.7 a byte [E]).

**Host (no emulator):** the C builder and parser (plain C, as `csrc/mtdata/`) against the Python kit: round trips,
every check of section 7 failing once, a write cut after each sector (never "current" with wrong bytes), MORE at 769
samples, PENDING then complete.

**Emulator, stage 1:** SAVE into slot 5 writes place 5 (N 0, flags 0, the tie of the slot's sector);
STOP boot writes nothing; 7D 03 SIDECAR answers 0 / 1 / 2 / 3, and status 1 / 4 at its bounds.

**Emulator, Wishes:** a library import computes the identity (equal to the Python's of the same frames); a pool of
int16 samples, one float32 slot and one recording: SAVE lists them with their identities; LOAD of another project then
SAVE AS; LOAD of an empty slot (N 0 after the switch, never the old pool); a library entry with no identity (NOHASH,
PENDING); a stock write of the slot afterwards (stale); ERASE ALL MOD DATA leaves the places; USED IN on a sample in
two projects; REFERENCED on a p-locked sample; the RAM guard and `rammap` on every step.

**Gates:** Wishes' side merges with its own steps (rule 1); a test build flashed on the DN2 needs the brick-risk steps
(rule 2); stage 1's part changes stage 1 (flash-resident): `ship_gate.py --profile stage1`, once for the batch.

## 9. Decisions (the User, 2026-12-10)

- **Identity:** the Digitakt II's, "the Multitone standard" (`spec/sample-identity.md`); entries carry its u32 hash
  and u32 size (replacing the draft's xxHash64 and adler-32).
- **Hashing:** once where a sample enters, stored with it, as the DT2 does; nothing hashed while a pool loads (the
  draft's Q5 dropped). Q3 (where the library's identities live) follows: a Wishes-owned table (5.3).
- **Q1, stage 1:** its part (the empty sidecar, 7D 03 SIDECAR) comes in the same batch as Wishes'.
- **Q2, ERASE ALL MOD DATA:** keeps the sidecars (4.4 rule 8).
- **Q4, REFERENCED:** in the first version (the kit's sounds and the p-lock scan at save).
- **Q6, upstream:** nothing proposed upstream; `MTSP` is for Multitone members.
- **DNX** (`third_party/DNX`, NoiseAndMatter's) is not changed; the web manager computes the identity itself.

- **`spec/sample-identity.md` 7** (2026-12-10): D1, a member's H64 carries loop 0, 0, 0x7F or the sample's real
  loop; D2, Wishes hashes the library's older samples in a background pass.

## 10. Size and risk

| part | size [I] | risk |
|---|---|---|
| the identity: Python, C (`lookup3_dt2.c`, 370 ColdFire instructions at -Os [R]), JS | done (part 1) | none on its own; checked against the DT2's routine [E] |
| `csrc/mtdata/sidecar.c` (build, parse, CRC; plain C) | ~250 lines | none on its own |
| stage 1: the empty sidecar, 7D 03 SIDECAR | ~120 lines | stage 1 is flash-resident: its gate; its code room not checked |
| Wishes: the identity at import and at a recording's save, the library table (128 KiB on the +Drive), the pool's RAM table (4 KiB), the sidecar job, the REFERENCED scan, USED IN | ~700 lines | a sidecar from the wrong pool (rule 2 and its emulator cases); the scan's time at save |
| the manager: SIDECAR reads, matching, missing samples | ~300 lines | none on the DN2 |
| the kit and its tests | done (part 1) | none |
| +Drive | 4.03 MiB reserved; 1..49 sectors a save, typically 2..4 | eMMC wear: one write per save, small |

The main risks: a weak tie (M1); the pool switch's timing in Wishes (rule 2); a writer in stock's task (only the
stage-1 sector; Wishes' work is in the UI loop); readers trusting PENDING or stale sidecars (the manager shows them as
unknown); and two H64s for the same frames (`spec/sample-identity.md` 2, D1).
