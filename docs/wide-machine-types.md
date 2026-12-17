# Wide machine types: more than 63, backward compatible (design, stage 1)

Status: **design for the User's go; nothing is built.** 2026-12-17. Asked by the User after Overtone 2.0's PRISM
needed a type and every number of 0..62 was assigned (complex-ping/overtone#25; PRISM took RIFT's spare 49 meanwhile).
**Hard requirement (the User): backward compatible.** Every project, firmware and +Drive that exists today keeps
working exactly as it does. **The scheme is the User's** (2026-12-17): the type byte's top bit says old or new format.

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

## 2. The scheme [S]

**The byte:** top bit 0 = the old format, exactly as today (0..127; the registry's blocks, 0..62 used). Top bit 1 =
the new format: a **wide type** of 31 bits,

    wide type = firmware (15 bits) : machine (16 bits)

- **firmware**: the registry number of the firmware that defines the machine (the registry's numbers are already
  0..0x3FFF [M: firmwares.txt header]): 32,768 firmwares.
- **machine**: that firmware's own numbering, 65,536 machines each. Nobody hands out type blocks again; a firmware's
  number is its block.
- **Where the bits go:** the byte holds `1` and the firmware number's top 7 bits; the other 24 bits (the firmware
  number's low 8 bits and the 16-bit machine) are 3 bytes in a field **WTYPE** of the kernel's section (number 1) of
  the sound's envelope (`spec/envelope.md`). WTYPE is never MUST (an older member keeps it byte for byte and does not go
  read-only) and is tied to the stock part (dropped when the sound's machine changes) [M: `spec/envelope.md` 3].
- **Reading a sound:** byte < 128: as today. Byte >= 128 with WTYPE: the wide type (the byte's 7 bits + WTYPE's 24).
  Byte >= 128 without WTYPE (the link was lost): an unknown machine, shown "?", silent, saved back as it came.
- **At run time** each firmware maps a wide type to one of its own engine slots, as Overtone already does (its
  machines run as 5..8 and are stored as 31..34) [M: firmwares.txt note]. Wishes' DSP lookup stays 0..62: the runtime
  index and the stored type become separate numbers.
- **Narrow types stay valid forever.** 0..62 keep their meaning; no machine is renumbered. A new machine may still take
  a narrow number while there is room.

## 3. Backward compatibility, case by case [S]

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

## 4. What changes, by part [S]

1. **Spec** (`spec/envelope.md`): WTYPE (kernel section, sound records, 3 B); a stamp field **WUSES** next to USES
   (the wide types the project's sounds use, 4 B each), so USES is unchanged. (`spec/identity.md`): descriptor layout 3
   adds **wide types run** at the end (fields only grow at the end; a reader of an older layout reads what it knows
   [M: 3.5]). `spec/data-rule.md` 5.1: "runs no engine for" also counts WUSES.
2. **Kernel library** (`kit/csrc/mtdata`): WTYPE at sound LOAD/SAVE, WUSES in the stamp, `mt_compatible` with wide
   types.
3. **Each member's LOAD/SAVE hooks:** map a wide type to its engine slot at load and back at save. Members with no wide
   machine change nothing.
4. **Wishes:** stored type and DSP slot become separate numbers (a small table of the machines loaded); the PERC slot
   loop, the pages and the preset ENGINE filter look at the slot [?: each site to list]. Every place that reads
   `sound+0xDE` signed (`mvs.b`) must treat 128..254 as "wide", never as a negative index [?: list them].
5. **Registry:** no blocks for wide types. `registry/machines.txt` gets wide entries (firmware, machine, name) for the
   manager's Presets tab.
6. **The web manager and the conformance kit:** read the flag and WTYPE in presets and projects; the kit checks
   layout 3.

## 5. Not covered yet [?]

- Sounds in other places: the kit's sounds, the sound pool, sound locks in patterns, SysEx sound dumps, Overbridge,
  stock's preset index (it keeps byte 244 per preset [M: Wishes' `csrc/presets/engfilt.c`]).
- Stage 1: whether its own saver (stock 1.12 inside Multitone) keeps sound links.
- Cell room: a sound's record grows by WTYPE (3 B plus its tag and length).

## 6. Next (after the User's go)

Stage 2: the spec change and the kernel library with their conformance tests. Then Wishes' slot table and the signed
reads. Members follow when they add a wide machine.
