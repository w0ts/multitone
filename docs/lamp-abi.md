# Lamps in any firmware: a host-neutral lamp ABI (design, stage 1)

Status (2026-12-29): **the ABI is built in Wishes** (1.0 in 2.0.0, 1.1 in 2.1.0: imports by number, a lamp of the same major version fits); **no other
firmware hosts lamps yet**, and the rest of this design (2026-12-17) is not built. The User: a lamp must be loadable and usable by
another firmware than Wishes. The machine ids are settled (`docs/wide-machine-types.md` 2.1: a lamp's registry number
: the genie's machine id). This document is about running a lamp's **code** in another firmware.

Marks: **[M]** measured or read this session (Wishes' `docs/design/dsp-load/plugins.md`, `rift-lamp.md`), **[S]** a
proposal, **[?]** not checked yet. Wishes' lamp work is the main Wishes session's; this design is for it to review.

## 1. What ties a lamp to Wishes today [M]

- **The base key.** The lamp header (`WLMP`, format 1) carries the checksum of the exact base tables it was built for,
  and the tables end with `BSID`, a CRC of the code a unit binds to (PERC's spans, the insert pass). A lamp built for
  another base is refused ("another base"). Until the freeze (plugins.md Q7) this is an exact match by design.
- **Absolute addresses.** A unit reaches the base through `wr_in_abi` (one JUMP per service, at a fixed address),
  the RIFT walk's genie table `wr_rift_gtab`, the frame header's raw type word, the slot buffers `BUFFERS + 4 t`.
- **What is already host-neutral:** voice state and tables are areas the loader grants (L1 / L2 / DDR / CONST,
  PERVOICE, data relocations `AREA_LINK`), lib calls are patched through a relocation list, a genie's page is a
  description (class 2 / 3) the base draws, and a genie is refused alone (silent, "?") when anything does not fit.

So most of the format is already relocatable. What is not: the base's own addresses and the exact-base check.

## 2. The idea [S]

A lamp is built once against a **lamp ABI** (a version, major.minor), not against a base. Any firmware that implements
that ABI (a **lamp host**) loads it.

1. **Imports instead of fixed addresses.** Every call or reference a unit makes into the host (frame services, the
   silence stub, maths leaves) is an **import**: an entry number of the ABI's service list, in the unit's relocation
   list, like a lib call today. The host's loader writes the address of its own copy. The host places its table
   wherever it likes; nothing in a lamp names a host address.
2. **The ABI version replaces the base key.** The header says the ABI major and the lowest minor it needs. A host takes
   a lamp whose major it implements and whose minor is at most its own. Services are only appended (as `ABI_DSP` is
   today), so an older lamp keeps working on a newer host.
3. **One voice contract for machine genies:** what a genie gets each block and what it writes. The RIFT walk is that
   contract already, for one host [M: rift-lamp.md]: the host walks the 16 slots, reads each sound's machine, calls the
   genie's entry for a lamp machine, and frames the call in its own frame guard. Proposed v1, from RIFT's walk:
   - in: the voice's state area (PERVOICE), the sound's parameter block (the values the genie's description names,
     copied by the host from the sound), a trigger / note word, the output buffer (32 samples, 48 kHz, the host's
     slot buffer);
   - out: 32 samples written to that buffer; its life words in its state;
   - entries: `voice`, `off` (the slot's machine changed: clear the life words), `init`;
   - the host's job: the walk, the guard (the cost declared in the unit, reserved by the host), routing the buffer on
     like any other voice, silence when the genie is not LIVE.
   Insert genies and FX genies get their own contracts later (v1: machines only) [S].
4. **The pages are data.** A class 2 / 3 description (labels, ranges, widgets, record slots, choice names) is drawn by
   each host with its own page code. A host without a page drawer can still play the genie with a generic list page.
   ColdFire code units (kind 3) stay host-specific: not in v1.
5. **Where lamps live:** as today, lamp files in the +Drive's library (an entry of format 0x4C) [M]. Every host reads
   the same entries, so one installed lamp serves every firmware on the DN2.
6. **Identity:** the header carries the lamp's registry number (`registry/lamps.txt`); its machine genies are stored as
   wide types (lamp number : genie id). A lamp without a registry number loads only as a test lamp (not saved as a
   wide type) [S].

## 3. What a host needs [S]

| part | Wishes | RIFT (our port, built from source) | Overtone (binary packs, post-patched) |
|---|---|---|---|
| DSP loader: pools, states, CRC, relocations, imports | has it (stage 3), imports to add | to add (the same loader, generated for its image) | to patch into its DSP image: the heaviest part |
| the ABI's service table | `wr_in_abi`, to number as the ABI list | to add | to patch |
| the machine walk (3.3) | the RIFT walk, generalised to every lamp machine | its own walk is the model (`wr_fsc` there) | a hook in its voice loop |
| ColdFire: read lamps, send units, the type map | `lamps.c` | to add (kit code) | to patch |
| pages from descriptions | has it | generic list first | generic list first |
| LAMPS STATUS / ORDER (link 84 / 85) for the manager | has it | to add | to add |

**Shared code [S]:** the ColdFire side (reading and checking lamp files, the type map, the link commands) goes into the
firmware kit (`kit/csrc/`), as the shared data rule did, so every host compiles the same files. The DSP loader is
generated per host image by Wishes' tools (`dnfw`); RIFT is built with the same Python, so it can take it. Overtone
has no source here: hosting lamps there is a patch of its DSP, possible but last.

## 4. Order of work [S]

1. **The spec** (`spec/lamp.md`, this repository): the lamp file (format 2: lamp number, ABI version, imports), the
   ABI v1 service list, the machine voice contract, the rules (refused alone, append-only services). The conformance kit
   checks a lamp file (format, CRCs, imports only from the list, a registered number).
2. **Wishes as the first host of format 2** (the main Wishes session's call: before or after its freeze, plugins.md
   Q7). Format 1 lamps keep loading by base key until then.
3. **RIFT as the second host**: proves a lamp built once plays in two firmwares (the test: the same `md` lamp file, a
   project saved in Wishes opened in RIFT, the same machine heard).
4. Overtone or others only when asked.

## 5. Open questions

1. **For the User:** does v1 cover machines only (inserts and FX later), as proposed?
2. **For the Wishes session:** can the freeze (Q7) take the ABI as an import list rather than fixed addresses? Is the
   32-sample, 48 kHz buffer contract right for PERC-style genies too, or do they keep PERC's 44.1 kHz stream inside
   Wishes only?
3. **[?]** The DSP room in RIFT's image for the loader and the pools; the frame budget left there.
