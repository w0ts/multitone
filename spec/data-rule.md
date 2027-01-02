# The shared data rule

Status: the rules Multitone's members follow from 2026-11-25 (`docs/design.md` section 2, with the User's decisions
of 2026-11-25). The layouts: `spec/identity.md`, `spec/envelope.md`; the numbers and ranges: `registry/`.

## 1. Who writes where

1. A firmware writes only stock's store (through stock's own code), its own ranges, and the ranges of the formats its
   registry line implements (`registry/formats.txt`).
2. A format's owner alone changes its layout. A reader that finds a version it does not know leaves the range alone.
3. A firmware that does not implement a format never reads it as anything else and never erases it, except through
   ERASE ALL MOD DATA (5).
4. A range moves only by its owner, with a one-time copy on the unit (copy whole records, set a bit in a move record,
   never write the old place).
5. **One sector, one owner:** no sector holds data of two owners. (Wishes' settings bits left upstream's settings
   sector `DN2S` for a sector of their own, `WSET`, 2026-11-25.) One exception, by its own page: the kernel's sector
   `MTRC`, the shared REMOTE CONTROL, which any member writes as `spec/remote-control.md` 4 says.

## 2. The library ceiling

Upstream's sample library (`DN2L`) runs from 0x700000 up. The **ceiling** is the first sector it never takes:

    CEIL = (the device's sectors - 0x200000) rounded down to a multiple of 0x800

(the device's size less 1 GiB, rounded down to 1 MiB; computed from the device, never a constant: 0x2C1A000 on a
48,340,992-sector unit). The library places new samples below it; samples already above it stay where they are and
stay readable. The top 1 GiB is for registered ranges, assigned from the device's end down (`END-...`); a firmware
uses its top range only after reading `DN2L`'s index and finding no sample there, and never takes a sector a sample
names. Wishes' copy of the library keeps the ceiling; an upstream build's own copy does not (yet): while one runs as a
guest, the top may hold its samples.

## 3. Machine types

A sound's machine is one byte. Each line has a block for its own engines; a firmware may also run engines of another
line under that line's numbers (its "types run", `spec/identity.md` 3.4). A sound whose type a firmware runs no engine
for is changed by stock's loader when it is loaded, and the change is saved at the next save: that is why such a
project is asked about (5).

## 4. Erase

| | what it erases |
|---|---|
| **ERASE MOD DATA** | this firmware's own formats and its own sections only |
| **ERASE ALL MOD DATA** | every registered range of every firmware on this unit (stock's store excepted, Multitone's root and slots excepted) |
| **REMOVE FIRMWARE <slot>** | one slot: its header first, then its sectors; the firmware's data stays |

A firmware that has not joined (`registry/foreign.txt`) is no firmware of this registry, so no erase means it: an erase of
the shared samples leaves its library and says so. ERASE ALL MOD DATA is the exception: it erases the
registered ranges whole, that library inside them too, and its question must say so.

Records shared in the cells hold sections of several firmwares; ERASE MOD DATA erases the cells only while no cell
holds another firmware's section (otherwise it says so and leaves them to ERASE ALL MOD DATA).

## 5. Opening a project made elsewhere

### 5.1 Compatible

A project is **compatible** with this firmware when its stamp (`spec/envelope.md` 5, 6):

- is missing (it counts as `Elektron . DN2 . 1.12`), or its LAST lies inside one of this firmware's open-list entries;
- and names no MUST section of a firmware whose fields this firmware does not know (it knows the kernel's, 1, and its
  own);
- and uses only machine types this firmware runs;
- and, when its stamp's WUSES counts (`spec/envelope.md` 5: LAST wrote it), uses only wide types this firmware
  plays: its own and its installed lamps'. A WUSES listed in part (more than 32) counts as not compatible.

Reference: `mt_compatible` (Wishes `csrc/mtdata/stamp.c`); in Python `compatible(stamp, me)` in
`conformance/mtkit/mtdata.py`, with the C's test cases.
Wide types: `mt_wide_compatible` (`kit/csrc/mtdata/wtype.c`, with a callback for what the firmware plays); in
Python `wide_compatible` in `conformance/mtkit/wide.py`.

### 5.2 At power-on: the working project

Before stock reads the working project, the firmware reads the working project's stamp. Not compatible: stock is told
to start with an empty project (it does not read the working project) and not to write anything over it; at the
first screen the firmware asks, with a two-row list in stock's own window (UP/DOWN and YES; the kit since Multitone
1.2.1, a YES/NO question before):

    <NAME> <VERSION> PROJECT:
      LOAD A PROJECT
      START NEW (DROPS IT)

or, when the held project has unsaved changes (its bank's header says so), with the title:

    <NAME> <VERSION> LEFT AN
    UNSAVED PROJECT:

LOAD A PROJECT (lit first): the window closes and the project stays held until the user loads or creates a project from
stock's PROJECT menu. Until then nothing is written over the held project: power off, and it is still there for its own
firmware. START NEW: the empty project is the working project from now on. NO does nothing: the question stays until a
row is taken.

### 5.3 Loading a project from a slot

Before stock loads it, the firmware reads the slot's stamp. Not compatible: stock's own YES/NO window

    MADE WITH <NAME> <VERSION>
    OPEN READ-ONLY? Y/N

YES opens it, and saving it over its slot is refused ("SAVE AS NEW PROJECT"); NO does not open it.

**The refusal outlives a power-off.** The working project is saved at power-off with this firmware's stamp, so the next
power-on opens it without a question (5.2), and it still belongs to the slot it came from. So once at power-on, when the
working project is open and before the user can save, the firmware reads the stamp of that slot (stock 1.12: the signed byte
at 0x405CE899, -1 for no slot) and refuses saving over it again when it is not compatible. A stamp that cannot be read
counts as not compatible until it can be read; it is tried again. Nothing more is stored for this. SAVE AS onto a slot
stamps the slot as this firmware's, so a slot the user chose to write over is not refused later. Kit: `mtdata/roboot.c`,
`mt_ro_boot_poll`, called from the UI loop next to `mt_slotchk_poll`.

### 5.4 Before a switch

When a new firmware is picked while one runs (the web manager's PICK over USB, a pick in stage 1's PLAY list),
nothing is asked: there is no save question before a switch. The pick takes effect at the next power-on (a RESTART
command for 7D 03 is a follow-up).

The project stays safe without one. The working project, its unsaved changes included, stays in its bank on the
+Drive. At the next power-on the new firmware's check (5.2) holds it when it is not compatible, and says UNSAVED when
it has unsaved changes. A compatible firmware opens it as it is.

### 5.5 Recovery

**STOP held at power-on boots 1.12 + Multitone (Elektron OS 1.12 with the Multitone kernel) acting exactly as
Elektron's 1.12: no stamp is read or written, nothing is asked**
(the recovery path stays the simplest one there is).

## 6. The reference implementation

Stock 1.12 in Multitone's stage 1 implements all of section 5 (with its identity `Elektron . DN2 . 1.12`, number 0,
types 0..4) from the kernel's code: Wishes `csrc/mtdata/` (the record, the stamp, the checks: plain C, commented for
firmware authors) and stage 1's hooks in stock (`csrc/multitone/`).
