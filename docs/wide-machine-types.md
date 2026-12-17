# Wide machine types: more than 63, backward compatible (design, stage 1)

Status: **design for the User's go; nothing is built.** 2026-12-17. Asked by the User after Overtone 2.0's PRISM
needed a type and every number of 0..62 was assigned (complex-ping/overtone#25; PRISM took RIFT's spare 49 meanwhile).
**Hard requirement (the User): backward compatible.** Every project, firmware and +Drive that exists today keeps
working exactly as it does.

Marks: **[M]** measured or read in code/spec this session, **[S]** a proposal, **[?]** not checked yet.

## 1. Why the byte cannot grow

- A stored sound is 359 B, a size compiled into stock 1.12 and every firmware built on it; its machine type is one
  byte, stored byte 244 (live 222) [M: `kit/csrc/multitone/s1type.c`].
- Stock's loader reads it signed and keeps only 0..4 and 255; any other type loads as 0 (FM TONE) with the values
  kept [M: s1type.c, measured on 1.12]. Stage 1's type guard B2 puts the stored type back when an untouched sound is
  saved [M].
- The registry stops at 62 because Wishes' DSP machine lookup holds 63 words (`TYPES_MAX`,
  `conformance/mtkit/registry.py`) [M]. The protocol's own bitmaps already hold 128 types: the descriptor's
  "types run" and the stamp's USES are 16 B each [M: `spec/identity.md` 3.4, `spec/envelope.md` 5].
- So the byte gives at most ~126 types for all firmwares together. A byte of 2 or 4 would change Elektron's format:
  every other firmware reads one byte there, so every existing project would break. **The byte stays as it is.**

## 2. The idea: a wide type in the envelope, the byte as a stand-in [S]

Each saved sound already has one link to a shared record, the envelope, with one section per firmware number
(`spec/envelope.md` 2-3) [M]. A wide type goes there:

- **WIDE** = (owner u16, id u16): the owner is the registry number of the firmware that defines the machine, the id is
  that firmware's own numbering. Each firmware gets 65,536 types of its own and nobody hands out blocks again.
- **Where:** a field of the kernel's section (number 1) of the sound's envelope, so every member reads it the same
  way, whoever the owner is. **Never MUST** (bit 15 clear): an older member keeps it byte for byte and does not go
  read-only. **Tied to the stock part** (bit 14 set): it is dropped when the sound's machine changes, a rule every
  member already follows [M: `spec/envelope.md` 3].
- **A check against edits by firmwares that do not know it:** WIDE also holds the stand-in byte and a hash of the
  stored values (bytes 94..241, the bytes a stock round trip keeps, as B2 does [M]). A reader honours WIDE only if
  both still match; otherwise the sound is what its byte says. A sound edited elsewhere stays a valid, playable sound.
- **The byte** keeps a narrow type, the stand-in, that older firmwares show and play (choice in section 6).
- **Narrow types stay valid forever.** 0..62 keep their meaning; no machine is ever renumbered. A new machine may still
  take a narrow number while there is room; wide is for the rest.

At run time each firmware maps a wide type to one of its own engine slots, as Overtone already does (its machines
run as 5..8 and are stored as 31..34) [M: `registry/firmwares.txt` note]. Wishes' DSP lookup stays 0..62: the runtime
index and the stored type become separate numbers.

## 3. Backward compatibility, case by case [S]

| the case | what happens |
|---|---|
| a project saved before this (no WIDE anywhere) | read exactly as today, by every firmware |
| a project with only narrow types, saved by a new firmware | the same bytes as today; no WIDE is written |
| a wide sound on a member that knows WIDE | its machine |
| a wide sound on an older member (knows envelopes, not WIDE) | the stand-in; WIDE is kept byte for byte; untouched, saved back unchanged; edited, the hash no longer matches and the sound is the stand-in from then on |
| a wide sound on stock 1.12 inside stage 1 | the stand-in; [?] whether its saver keeps the sound's link (if not, WIDE is lost at the next save, as below) |
| a wide sound on a non-member (plain stock, upstream without the kernel library), or a Wishes build before 2026-11-25 (link version 1 only) | the stand-in; its save writes no link, so WIDE is lost and the sound stays the stand-in. The same loss every per-item record has there today (`docs/design.md` 2.4) |
| a project from a new firmware opened by an older one | opens; the open-list and USES checks are unchanged (WIDE adds a field, see 4) |

Nothing that exists today changes meaning; what is lost on older firmwares is only the wide machine, never the sound.

## 4. What changes, by part [S]

1. **Spec** (`spec/envelope.md`): the WIDE field (kernel section, sound records); a new stamp field **WUSES** next to
   USES (the wide types the project's sounds use, as (owner, id) pairs), so USES itself is unchanged.
   (`spec/identity.md`): a descriptor layout 3 that adds **wide types run** at the end (fields only grow at the end,
   and a reader of an older layout reads what it knows [M: 3.5]). `spec/data-rule.md` 5.1: "runs no engine for" also
   counts WUSES.
2. **Kernel library** (`kit/csrc/mtdata`): read and write WIDE at sound LOAD/SAVE, WUSES in the stamp,
   `mt_compatible` with wide types.
3. **Each member's LOAD/SAVE hooks:** map WIDE to its engine slot at load and back at save. Members that do not add
   wide machines change nothing (they keep the field byte for byte already).
4. **Wishes:** stored type and DSP slot become separate numbers (a small table of the machines loaded); the PERC slot
   loop, the pages and the preset ENGINE filter look at the slot, not the stored byte [?: each site to list].
5. **Registry:** no blocks for wide types (the owner's number is the block). `registry/machines.txt` gets wide entries
   (owner, id, name) for the manager's Presets tab.
6. **The web manager and the conformance kit:** read WIDE in presets and projects; the kit checks layout 3.

## 5. Not covered yet [?]

- Sounds in other places: the kit's sounds, the sound pool, sound locks in patterns, SysEx sound dumps and
  Overbridge. Each needs a look at where its record lives.
- Stage 1: whether its own saver (stock 1.12 inside Multitone) keeps sound links.
- Cell room: WIDE is about 12 B per sound; a kit of 16 sounds adds 16 records, not 16 fields to one record.

## 6. Decisions for the User

1. **The stand-in byte.** (a) one shared reserved narrow type, e.g. 62 "WIDE": older members show "?" and play
   silence, as they do for any reserved type today (stock still loads it as FM TONE, and B2 keeps it on an untouched
   save); (b) the owner picks a stock machine (0..4) per wide machine: older firmwares play something, but foreign
   values on FM TONE may sound wrong. Claude's leaning: (a).
2. **Where the first wide machine comes from:** the next machine that does not fit 0..62. Nothing has to move.
3. **Stage 2 (after the go):** the spec change and the kernel library with their conformance tests; then Wishes'
   slot table; members follow when they add a wide machine.
