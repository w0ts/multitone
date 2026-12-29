# Wide machine types: more than 63, backward compatible

Status: **the format is in Multitone 1.2.0** (2026-12-17): the spec (`spec/envelope.md` 3.1), the kit's library
(`kit/csrc/mtdata/wtype.c`), the registry (`registry/lamps.txt`) and the conformance kit's checks
(`conformance/mtkit/wide.py`). Wishes reads and writes them since 2.0.0 (its lamps). Stage 1 never
writes one of its own; from 1.3.0 a wide sound loaded and saved again under 1.12 + Multitone keeps its link, so its WTYPE (`spec/envelope.md` 3.1).
Designed 2026-12-17. Asked by the User after Overtone 2.0's PRISM
needed a type and every number of 0..62 was assigned (complex-ping/overtone#25; PRISM took RIFT's spare 49 meanwhile).
**Hard requirement (the User): backward compatible.** Every project, firmware and +Drive that exists today keeps
working exactly as it does. **The scheme is the User's** (2026-12-17): the type byte's top bit says old or new format; 7 bits + 2 bytes (the
User, the same day).

Marks: **[M]** measured or read in code/spec this session, **[S]** a proposal, **[?]** not checked yet.

## 1. What is fixed

- A stored sound is 359 B, a size compiled into stock 1.12 and every firmware built on it. Its machine is one byte,
  stored byte 244 (live `sound+0xDE`) [M: `kit/csrc/multitone/s1type.c`; Wishes' `docs/design/machines/machine-types.md`].
  The bytes beside it are taken: 245 is the filter type (`sound+0xDF`), 246 another per-track setting (`sound+0xE0`)
  [M: Wishes' `scripts/emu_boot_engine.py`, `docs/design/machines/machine-list.md`]. The byte cannot grow.
- Every type ever registered is 0..62 [M: `registry/firmwares.txt`], so **the byte's top bit has always been 0**.
- Stock's loader keeps a stored type only when `(type + 1) & 0xFF < 6` (0..4 and 255); any other loads as 0, FM TONE,
  with every other value kept [M: s1type.c, measured on 1.12]. Wishes patches only that bound (`TYPES_LAST + 2`)
  [M: machine-types.md]. So 128..254 load as FM TONE on stock and on every firmware built this way. 255 is stock's own
  kept value and stays out.

## 2. The scheme

**The byte:** top bit 0 = the old format, exactly as today (0..127; the registry's blocks, 0..62 used). Top bit 1 =
the new format: a **wide type** of 23 bits,

    wide type = owner (14 bits) : machine (9 bits)

- **owner**: the registry number of whoever defines the machine, **a firmware or a lamp** (section 2.1):
  0x0000..0x1FFF firmwares, 0x2000..0x3F7F lamps. An owner is a section of the envelope (its own fields, e.g. a
  lamp's genie versions), and an envelope's section number is 14 bits (`MT_TAG_NUMBER` 0x3FFF [M:
  `kit/csrc/mtdata/mtdata.h`]); the registry's numbers are 0..0x3FFF already [M]. The byte's 7 bits are the owner's
  bits 13..7, so owner bit 13 (a lamp) is in the byte. The byte 255 is stock's: no owner of 0x3F80..0x3FFF is given.
- **machine**: the owner's own numbering, 512 machines each (a lamp file holds 64 entries at most [M: plugins.md 3.2]). Nobody hands out type blocks again; an owner's
  number is its block.
- **Where the bits go:** the byte holds `1` and the owner number's top 7 bits; the other 16 bits (the owner
  number's low 7 bits and the 9-bit machine) are a u16 field **WTYPE** of the kernel's section (number 1) of
  the sound's envelope (`spec/envelope.md`). WTYPE is never MUST (an older member keeps it byte for byte and does not go
  read-only) and is tied to the stock part (dropped when the sound's machine changes) [M: `spec/envelope.md` 3].
- **Reading a sound:** byte < 128: as today. Byte >= 128 with WTYPE: the wide type (the byte's 7 bits + WTYPE's 16).
  Byte >= 128 without WTYPE (the link was lost): an unknown machine, shown "?", silent, saved back as it came.
- **At run time** each firmware maps a wide type to one of its own engine slots, as Overtone already does (its
  machines run as 5..8 and are stored as 31..34) [M: firmwares.txt note]. Wishes' DSP lookup stays 0..62: the runtime
  index and the stored type become separate numbers.
- **Narrow types stay valid forever.** 0..62 keep their meaning; no machine is renumbered. A new machine may still take
  a narrow number while there is room.

### 2.1 Lamps: one machine id whatever firmware loads the lamp (the User, 2026-12-17)

The User: a lamp must be loadable and usable by another firmware. So a lamp's machine cannot be numbered by the
firmware that loads it: the same machine would get a different type in Wishes and in RIFT.

- **Today [M: Wishes' `docs/design/dsp-load/plugins.md` 3.1, 7]:** a lamp has an 8-character id in its `WLMP`
  header; a project keeps (lamp id, genie id, the genie's version) in the sound's **Wishes** record (section 3, which
  only Wishes reads); the type byte holds a narrow registry number (TRX-SD 58 from Wishes' block; RIFT's engines run as
  genies under RIFT's 35..47).
- **Proposed [S]:** each published lamp gets a registry number of its own, from 0x2000..0x3F7F, in a new file
  `registry/lamps.txt` (number, lamp id as in its header, publisher), never reused. Its machine genies' wide type is
  (the lamp's number : the genie's machine id), written in WTYPE by **whatever firmware** loaded the lamp. A project
  saved in Wishes with the MD lamp's TRX-SD opens with TRX-SD in RIFT when RIFT has the MD lamp installed, and as an
  unknown machine ("?", silent, kept) when it has not.
- **Owner bit 13 = a lamp:** it is one of the 7 bits in the byte, so even a sound whose WTYPE was lost still says
  "a lamp's machine" or "a firmware's machine".
- **The genie's version** stays in the owner's own section of the sound's record (a lamp's section, keyed by its
  number), not in WTYPE.
- **Genies that already have a narrow number** (TRX-SD 58, RIFT's) keep it for good; the lamp's description maps it.
  New genies take wide types.
- **Whether a project can play** (`spec/data-rule.md` 5.1) then depends on the lamps installed, not only on the
  firmware's descriptor: a lamp owner's wide type counts as "runs" when that lamp is installed. So the firmware answers
  it at run time (`mt_wide_compatible`'s RUNS callback: its own wide machines and its installed lamps'); the MTFW
  descriptor does not change.
- **Not this document [?]:** running a lamp's code in another firmware. A lamp is built against Wishes' base ABI (the
  DSP and ColdFire jump tables at fixed addresses, `plugins.md` 5). Another firmware needs the same ABI, or the lamp a
  build per host. That is the lamp ABI's design; this one only gives its machines a shared identity.

## 3. Backward compatibility, case by case

| the case | what happens |
|---|---|
| a project saved before this | read exactly as today, by every firmware (every byte < 128) |
| a project with only narrow types, saved by a new firmware | the same bytes as today; no WTYPE is written |
| a wide sound on a firmware that knows WTYPE | its machine |
| a wide sound on an older firmware (stock, Wishes, any member or not) | loads as FM TONE with its other values (section 1). Saved: the byte becomes 0, so the flag is gone and the sound is an FM TONE sound from then on. Stage 1's type guard B2 puts the byte back on an untouched save [M: s1type.c]; WTYPE is then still there on a member, lost on a firmware that drops links |
| a flagged byte whose WTYPE was lost | "?", silent, kept as it came (section 2) |
| a project from a new firmware opened by an older one | opens; its open-list and USES checks are unchanged (WUSES below is a new field) |

Nothing that exists today changes meaning. What an older firmware can lose is the wide machine, never the sound.
No hash or stand-in choice is needed: the older firmware's own load turns the byte into 0, which clears the flag.

## 4. What changes, by part (done in 1.2.0: parts 1, 2, 5 and most of 6)

1. **Spec** (`spec/envelope.md` 3.1, 5): WTYPE (kernel section, sound records, 2 B); a stamp field **WUSES** next to
   USES (its writer, then the wide types the project's sounds use, 4 B each), so USES is unchanged. WUSES names its
   writer (number and version): a reader honours it only when the stamp's LAST is that writer, because an older
   firmware's save rewrites LAST and USES but keeps WUSES as it was. `spec/data-rule.md` 5.1: a wide type the firmware
   does not run makes the project not compatible.
   **No descriptor change [M]:** stage 1 in the DN2's flash refuses an MTFW descriptor of any layout but 1 and 2
   (`kit/csrc/mtdata/stamp.c` `mt_desc_self`), although `spec/identity.md` 3.5 says a reader reads what it knows. A
   layout 3 would make every new member unreadable to it. What a firmware runs of wide types is answered at run time
   (2.1).
2. **Kernel library** (`kit/csrc/mtdata/wtype.c`, a new file, so stage 1's build, which does not compile it, keeps
   its bytes): read and write WTYPE, build WUSES, and `mt_wide_compatible` (`mt_compatible`, then WUSES).
3. **Each member's LOAD/SAVE hooks:** map a wide type to its engine slot at load and back at save. Members with no wide
   machine change nothing.
4. **Wishes:** stored type and DSP slot become separate numbers (a small table of the machines loaded); the PERC slot
   loop, the pages and the preset ENGINE filter look at the slot [?: each site to list]. Every place that reads
   `sound+0xDE` signed (`mvs.b`) must treat 128..254 as "wide", never as a negative index [?: list them].
5. **Registry:** no blocks for wide types. Firmware numbers 0..0x1FFF; a new `registry/lamps.txt` (2.1) with its check
   (no number or lamp id twice; numbers 0x2000..0x3F7F). `registry/machines.txt` gets wide entries (owner, machine, name) for the manager's
   Presets tab, lamps' machines included.
6. **The web manager and the conformance kit:** read the flag and WTYPE in presets and projects; the kit checks
   WTYPE and WUSES.

## 5. Not covered yet [?]

- Sounds in other places: the kit's sounds, the sound pool, sound locks in patterns, SysEx sound dumps, Overbridge,
  stock's preset index (it keeps byte 244 per preset [M: Wishes' `csrc/presets/engfilt.c`]).
- Stage 1's own saver (stock 1.12) zeroes a sound's link (measured in the emulator, 2026-12-29); since 1.3.0 stage 1 puts it back on a sound
  that was not edited, for up to 255 different records at a time. An edited one becomes FM TONE. Plain 1.12 loses the link.
- Cell room: a sound's record grows by WTYPE (2 B plus its tag and length: 6 B).

## 6. State and next

- **Done, Multitone 1.2.0:** part 1 (the spec), part 2 (the kit's library, tested against the conformance kit's own
  reader and writer: the same bytes both ways), part 5 (the registry: `lamps.txt` and its check; no lamp registered
  yet) and the conformance kit's WTYPE and WUSES checks (part 6).
- **The manager's Presets tab** (`site/manager/library.js`) names a preset's machine from its type byte alone: a wide
  byte shows as "a firmware's wide machine" (0x80..0xBF) or "a lamp's wide machine" (0xC0..0xFE). Naming the machine
  itself needs the sound's WTYPE, which a preset read does not carry [?: where a preset keeps its envelope].
- **Next, Wishes 2.0 (the User, 2026-12-17: "adopt it in Wishes 2.0"):** Wishes moves its Multitone submodule to 1.2.0,
  then part 4: the slot table (stored type and DSP slot apart) and the signed reads of `sound+0xDE`.
- **Members** (RIFT, DigiRust, Overtone) follow when they add a wide machine (part 3); until then they change nothing.
