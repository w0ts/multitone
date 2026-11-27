# The sample sidecar: which samples a project uses

Status: **draft (stage A, design only), 2026-11-27.** The idea and its frame are the User's decisions of 2026-11-27;
the layout below is a proposal for the User's approval. Nothing here is built. Big-endian throughout, as
`spec/identity.md` and `spec/envelope.md`. Evidence: **[R]** read in code or docs, **[E]** seen in the emulator,
**[I]** inferred (not measured).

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

**Identity by content**, DNX's (`third_party/DNX/packages/core/src/sample/identity.ts`) [R]:

- **hash**: xxHash64 of the **canonical bytes**, seeded with the **channel count** (1 mono, 2 stereo);
- **size**: the canonical bytes' length;
- the canonical bytes are the interleaved samples as **little-endian int16**, and nothing else (no header, no rate,
  no name). Rate and name are not part of the identity.

A sample that is not stored as int16 (Wishes' older float32 pool slots, format 0 [R]) has no canonical bytes: it is
listed with no hash (flag NOHASH, section 4.3).

Each entry also carries the **adler-32** of the same bytes (zlib's, seed 1) when the writer has it. It is not the
identity: it lets a device match its own library (Wishes' library entries carry this adler-32 at +16 [R:
dn2-wishes `csrc/sampler/lib.c`]) without computing 64-bit hashes.

## 3. Where it lives: format `MTSP`, owner the kernel (1)

One **place** per stock project slot, in the free part of Multitone's part 0 (after the root `MTRO` 0x4D8000 and the
stamps `MTWS` 0x4D8001..0x4D8082; nothing else there [R: s1.h, formats.txt, a search of both repositories]):

    place n = sectors 0x4D8100 + 64 n .. 0x4D8100 + 64 n + 63      n = 0..127 the project slots, 128 stock's temp slot
    the range: 0x4D8100 .. 0x4DA13F (129 x 64 sectors, 4.03 MiB)

- 64 sectors (32 KiB) a place: room for 768 entries (section 4) and growth.
- Registry: `formats.txt` gains `MTSP | 1 | 0x4D8100..0x4DA13F | the per-project sample sidecars (spec/sample-sidecar.md)`;
  lines 0 (STOK) and 3 (WISH) add `MTSP` to their formats. (Not done in this draft.)
- Place 128 (the temp slot) is reserved: a writer may keep it as a copy of the loaded project's; readers ignore it.

### 3.1 Staying in step with the project: the tie

The sidecar is trusted only while the slot holds the save it describes. As the slot stamps (`spec/envelope.md` 6):

- **tie** = the CRC-32 of the slot's first sector (512 B), read back right after stock's slot write succeeded.
- A reader trusts a sidecar only when its own check holds and its tie equals the CRC-32 of the slot's first sector
  **now**. Anything that writes the slot without writing the sidecar (stock alone, a STOP boot, an upstream build,
  Transfer or DNX writing `/projects/N`, COPY/PASTE of a slot) changes the slot and so leaves the sidecar **stale**:
  read as unknown.
- **Not known yet:** which bytes of the slot's first sector change on every save (a magic, a length word, a 16-byte
  name and one more word [R: dn2-wishes `docs/research/storage/drive-storage-research.md`]). If two different saves can
  leave that sector identical, a stale sidecar would pass. The slot stamps have the same weakness ("to measure" in
  dn2-wishes' shared-data plan 5.3). Stage B measures it first (section 8, M1). The header also carries an optional
  strong tie (the CRC-32 of the slot's whole payload) that a reader holding the bytes may check.

### 3.2 The project's save counter and id

- **PID**: the project's id from the kernel's section (`spec/envelope.md` 5, tag 0x0001), zeros when the writer has
  none.
- **SAVES**: 1 at the first sidecar of a PID; each later save of the same PID adds 1 (the writer takes the count from
  the sidecar of the project it loaded, or from the place it writes when that holds the same PID; else 1). SAVE AS
  into another slot keeps counting. A reader uses PID and SAVES only to tell two copies of a project apart; the tie
  decides whether a sidecar is current.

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
| 24 | 8 | PID (3.2), zeros when none |
| 32 | 4 | SAVES (3.2) |
| 36 | 2 | N, the entries' count, at most 768 |
| 38 | 2 | E, an entry's size, 40 |
| 40 | 1 | the place, n (0..128) |
| 41 | 3 | zero |
| 44 | 4 | the strong tie: CRC-32 of the slot's whole stored payload (its header's length), 0 = not given |
| 48 | 16 | zero |

Then the N entries (4.3), then **a CRC-32 (zlib's) over bytes 0 .. L - 5**. L is at most 64 x 512.

### 4.2 Header flags

| bit | name | meaning |
|---|---|---|
| 0 | POOLS | the writer read the format the project's pool is kept in and listed it |
| 1 | ENGINES | the writer runs engines that play samples |
| 2 | REFS | the REFERENCED bits are complete: every sound, kit and p-lock was looked at |
| 3 | PENDING | some entries have no hash yet (NOHASH); the writer writes this sidecar again, same tie, when it has them |
| 4 | MORE | the project used more than 768 samples; the rest are not listed |
| 5..15 | | zero |

A sidecar with POOLS 0 and ENGINES 0 says "this writer plays no samples and reads no pool": stock 1.12's (5.1).

### 4.3 An entry (40 B)

| offset | size | field |
|---|---|---|
| 0 | 8 | hash: xxHash64 of the canonical bytes, seed = channels; 0 with NOHASH |
| 8 | 4 | size: the canonical bytes' length (frames x channels x 2); for a sample not stored as int16, what it would be as int16 |
| 12 | 4 | adler-32 of the canonical bytes (zlib's, seed 1), 0 = not given |
| 16 | 1 | flags (below) |
| 17 | 1 | channels, 1 or 2 |
| 18 | 2 | where: the writer's own place for it (Wishes: bank x 128 + slot, 0..511), 0xFFFF none |
| 20 | 20 | a name hint: ASCII, padded with zero bytes, not terminated when full; for display only |

| flag | name | meaning |
|---|---|---|
| 0x01 | POOL | in the project's pool |
| 0x02 | DIRECT | played by an engine from outside the pool |
| 0x04 | REFERENCED | named by a sound, a kit or a p-lock of the project (meaningful only with the header's REFS) |
| 0x08 | NOHASH | hash not known (yet, or never: not int16) |
| 0x10 | NOTPCM16 | stored as something else than int16 (NOHASH is then set too) |
| 0x20 | LIBRARY | the writer knows it came from the +Drive library |
| 0x40, 0x80 | | zero |

Every entry has POOL or DIRECT. **Order:** entries with a `where` by `where` ascending (each `where` once), then the
others by (hash, size). The same identity may appear more than once (two pool slots holding the same audio).

Modulation note: an LFO on Wishes' SAMP steps through the loaded slots of the voice's bank [R: dn2-wishes
`docs/design/system/banks.md`], so a pool sample can play without being REFERENCED.

### 4.4 Rules

1. **Written only after a slot write that succeeded**, by a member, never on a STOP boot. Places 0..127; 128 optional.
2. **Written from a settled view:** the entries describe the project that was just written into slot n. A writer whose
   pool follows the project in the background (Wishes' switch runs in the UI loop after a LOAD or NEW [R]) writes the
   sidecar only once its pool is that project's.
3. **Header last:** the sectors after the first are written first, the first sector last. A write cut anywhere leaves
   a sidecar whose CRC fails (read as unknown), never a wrong one. A sidecar of at most 11 entries is one sector.
4. **Only the sectors used** are written: 1 + (L - 1) / 512.
5. A writer that cannot list everything says so (PENDING, MORE, NOHASH); it never guesses a hash.
6. A PENDING rewrite first reads the slot's first sector again; it writes only if the tie still holds.
7. Fields only grow at the end (H and E grow; a reader reads what it knows). A reader that finds a higher layout reads
   what it knows and writes nothing.
8. **Erase:** ERASE MOD DATA leaves the sidecars (the kernel's format). ERASE ALL MOD DATA: see the open question
   (section 9, Q2); Wishes' code today never erases part 0 [R: `csrc/sampler/eraseall.c`].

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

### 5.2 Wishes (number 3)

- **The pool** [R: dn2-wishes `docs/design/system/banks.md`, `docs/design/sampling/project-pools.md`]: bank A's
  directory (128 entries: `u32 address, u32 frames, f32 rate, u8 format`, format 1 int16, 0 float32; the recorder's
  slots 123..126 among them) and banks B..D (127 slots each), mono. Up to 512 entries.
- **Outside the pool:** none today. LOAD TO TRK goes into the pool, the browser's preview is not a project's, FLEX's
  eight buffers are live takes that enter the pool only when saved [R]. DIRECT stays for later engines.
- **Flags:** POOLS | ENGINES, PENDING while hashes are missing; REFS only once the p-lock scan exists (Q4).
- **When:** the slot write's hook (`mt112_slot_written`, shared with stage 1) notes (slot, tie); the UI loop writes
  the sidecar once `pools.c` says the slot is the pool's owner and no switch runs (rule 2). This handles SAVE, SAVE AS,
  and a LOAD of an empty slot (stock writes the new empty project before the pool switch) [R: the hook table in
  `project-pools.md`].
- **Hashes** come from a RAM table per global slot, filled while the slot's frames pass through the ColdFire anyway
  (5.3); the sidecar is built from RAM at save.

### 5.3 The cost of hashing, and where it is done

| | figure | grade |
|---|---|---|
| xxHash64 on the ColdFire V4e (no 32x32->64 multiply): one 8-byte lane | 123 instructions, 14 multiplies (gcc 13 -O2 -mcpu=5475, a 64-bit product built from mulu.w and muls.l) | [R] static count of the compiled code |
| so about | 16 instructions a byte | [R] |
| the ColdFire's pace | about 105 M instructions/s (dn2-wishes `docs/design/multitone/multiboot.md`, a rough reading) | [I] |
| xxHash64's speed | about 4..7 MB/s | [I] |
| reading the +Drive | about 16.5 MB/s (same source) | [I] |
| the pool | up to 400 MB (`POOL_BYTES`) in the DSP's memory, not the ColdFire's | [R] |

**Hashing at save is too slow:** the frames must be read back from the +Drive and hashed: about 4.6 MB/s together,
so 20 MB of pool takes about 4 s, 400 MB about 90 s [I]. **Proposed instead: hash as the frames pass.** Every pool
slot's frames already pass through the ColdFire, 64 KB at a time, when they enter the DSP: the power-on and
project-switch loader, LOAD TO PROJECT, a recording's save, a host send [R: dn2-wishes `docs/design/sampling/sampler.md`
v0.16, v0.31]. Hashing there costs no read; the loader runs at the link's 0.7 MB/s, so xxHash64 there adds about
11 M instructions/s, about 10 % of the ColdFire, while a pool loads [I]. A slot kept resident on a switch (its span)
keeps the identity it had. A save made before the loader has finished gets PENDING entries, written again when done.

**The alternative the User named, hash at import, kept in the library:** a table of identities per library entry
(16,384 entries x 16 B = 256 KB). The library (`DN2L`) is upstream's format: Wishes may not add fields (data rule 1.2),
so it would be a Wishes-owned table in Wishes' free range (0x5EF001.. [R: dn2-wishes memory map]) or a field upstream
adds. It helps the manager name library samples without reading frames; the sidecar does not need it, because
device-side matching can use (adler-32, size) (2). Proposed for a later phase (Q3).

## 6. The readers

### 6.1 The web manager: 7D 03 command 11, SIDECAR (protocol 4)

No reader reaches part 0 today: Wishes' sample link READ serves sectors from 0x600000 only, stage 1 has no sample
link, and 7D 03 has no read command [R: dn2-wishes `sampler.md` "11 READ"; `docs/protocol-7d03.md`]. Stock's file API
has no route for it. So one new 7D 03 command, answered by every member's receiver (stage 1 and Wishes share
`guestrx.c` [R]):

| cmd | name | args | args bytes | reply data |
|---|---|---|---|---|
| 11 | SIDECAR | u8 place (0..128), u16 offset | 3 | u8 state, u32 L, then up to 128 bytes of the sidecar from offset |

- **state** (from the slot's first sector and the place's first sector, read for every request; nothing is cached):
  0 current (header reads, place byte n, tie equals the slot's first sector now), 1 none (no `MTSP`), 2 stale (tie
  differs), 3 the slot is empty (no stock project there), 4 does not read (layout 0, H < 64, E < 40, L out of bounds).
  L is 0 unless state 0 or 2.
- The CRC over the whole sidecar is the **host's** check, once it has all L bytes.
- Status 1 for place > 128; 3 a +Drive read failed; 4 while the receiver is held (as every command). A receiver of
  protocol 3 or less answers status 2.
- Cost: offset 0 alone tells the state and N; a sidecar of 20 samples is 868 B, 7 requests. All 128 slots: about
  128 + 6 per used project requests [I].

The manager then shows, per library or computer sample (matched by hash and size; a device library entry also by
adler-32 and size): the projects whose current sidecar lists it, and "unknown" for each used slot whose sidecar is
none, stale or PENDING. It can also list a project's samples that are **missing** from the library, by identity, and
restore them from a computer copy.

### 6.2 The DN2: "used in project X" (Wishes)

In the +DRIVE browser, a library sample's SAMPLE ACTION gets a line **USED IN**. Chosen, the UI loop walks places
0..127 a few sectors a pass: the slot's first sector (empty slots skipped, its 16-byte name kept), the place's first
sector (tie), the entry sectors, the CRC; a match is (adler-32, size) with the library entry's own, or (hash, size)
once a library identity table exists. The screen: `SEARCHING 37/128`, then the projects' names, `NOT USED`, and
`n UNKNOWN` for slots with no current sidecar. About 400 sector reads for a full walk [I]. Stage 1 shows nothing (no
browser).

## 7. Conformance checks (the kit)

`conformance/mtkit/sidecar.py` (parse, build, check) and `check.py --drive IMAGE` reading places 0..128 against the
slots:

1. magic, layout 1, H >= 64, E >= 40, L = H + N x E + 4, L <= 32,768, N <= 768, the CRC;
2. the place byte equals n; the tie equals the slot's first sector's CRC-32 (else: stale, reported, not an error);
3. the writer's number is a registry line; flags' zero bits zero; POOLS and ENGINES both 0 means N = 0;
4. each entry: POOL or DIRECT set; channels 1 or 2; size even and a multiple of 2 x channels; NOTPCM16 implies
   NOHASH; NOHASH implies hash 0 and the header's PENDING or NOTPCM16 on that entry; zero flag bits zero; the name
   hint ASCII 0x20..0x7E then zeros;
5. order: `where` ascending and unique, then (hash, size);
6. vectors: xxHash64 against DNX's published vectors and DNX's `identify()` on the same samples (one mono, one
   stereo, one odd-length), and the C builder's bytes equal the Python builder's.

## 8. Test plan

**Measure first (stage B, before code):**

- **M1, the tie's strength** [to measure]: in the emulator, save one project twice unchanged, then once with one
  change; compare the slot's first sector each time. If it does not change, the tie becomes the strong tie
  (header + payload CRC) and its cost is measured.
- **M2, xxHash64's real pace on the ColdFire**: the emulator's instruction count over 1 MiB, and the cycle model's
  figure for the multiplies.
- **M3, the loader with hashing**: the UI pass and the frame's ColdFire share while a 50 MB pool loads, against today.

**Host (no emulator):** the C builder and parser (plain C, as `csrc/mtdata/`) against the Python kit: round trips,
every check of section 7 failing once, a write cut after each sector (never "current" with wrong bytes), MORE at 769
samples, PENDING then complete.

**Emulator, stage 1:** SAVE into slot 5 writes place 5 (N 0, flags 0, the tie of the slot's sector, PID and SAVES);
STOP boot writes nothing; SAVE AS keeps counting; 7D 03 SIDECAR answers 0 / 1 / 2 / 3, and status 1 / 4 at its bounds.

**Emulator, Wishes:** a pool of int16 samples, one float32 slot and one recording: SAVE lists them (hashes equal to
the Python xxHash64 of the image's frames); LOAD of another project then SAVE AS; LOAD of an empty slot (N 0 after
the switch, never the old pool); a save during a power-on load (PENDING, then the rewrite with the same tie); a stock
write of the slot afterwards (stale); USED IN on a sample in two projects; the RAM guard and `rammap` on every step.

**Gates:** Wishes' side merges with its own steps (rule 1); a test build flashed on the DN2 needs the brick-risk steps
(rule 2); stage 1's part changes stage 1 (flash-resident): `ship_gate.py --profile stage1`.

## 9. Open questions for the User

- **Q1, stage 1 now or later?** Stage 1 is in the flash; its empty sidecar and the SIDECAR command mean a stage-1
  update and its full gate. Proposed: Wishes first (writer, command, USED IN); stage 1 at its next update. Until then
  a slot saved by stage 1 reads stale, so "unknown".
- **Q2, ERASE ALL MOD DATA:** keep the sidecars (they describe projects in stock's store, which stays; the manager
  can then list the samples to restore), or erase them with the pools?
- **Q3, the library identity table:** later in Wishes' own range, or ask upstream for a field in `DN2L`?
- **Q4, REFERENCED:** in the first version (a scan of every kit's sounds and every pattern's p-locks at save), or
  later?
- **Q5, the loader's 10 % [I]:** acceptable while a pool loads, or hash in the background after the load (one more
  read of the frames)?
- **Q6, upstream:** propose `MTSP` to De-Pattern for dn2mk2 (it owns the pool formats), or leave it to Multitone
  members?

## 10. Size and risk

| part | size [I] | risk |
|---|---|---|
| `csrc/mtdata/sidecar.c` (build, parse, CRC; plain C) | ~250 lines | none on its own |
| xxHash64 for the ColdFire | ~100 lines | CPU (5.3, M2) |
| stage 1: the empty sidecar, 7D 03 SIDECAR | ~120 lines | stage 1 is flash-resident: its gate; its code room not checked |
| Wishes: hashes in the loader, the RAM table (512 x 24 B), the sidecar job, USED IN | ~600 lines | a sidecar from the wrong pool (rule 2 and its emulator cases) |
| the kit and its tests | ~450 lines | none |
| +Drive | 4.03 MiB reserved; 1..61 sectors a save, typically 2..4 | eMMC wear: one write per save, small |

The main risks: a weak tie (M1); the pool switch's timing in Wishes (rule 2); a writer in stock's task (only the
stage-1 sector; Wishes' work is in the UI loop); and readers trusting PENDING or stale sidecars (the manager shows
them as unknown).
