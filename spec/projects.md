# Managing projects from a host

A firmware needs no code for this. Elektron's own file commands (SysEx 0x53..0x5E) list, read, write and delete projects,
presets and kits, and every firmware built on stock keeps them. Multitone's web manager uses them on any member.

| what | how the manager does it (`site/manager/dnx.js`) |
|---|---|
| list | the directory `/projects`: 128 slots, each with its name and whether it is write-protected |
| download | the slot in its stored form (compressed, about 100 KB where the unpacked image is 12.9 MB), as a `.dn2prj` |
| upload | a `.dn2prj` into a slot. Over a project: a copy of the old one first |
| rename | the name is inside the project: read, renamed, written back, read again and compared |
| delete | the slot's path, after the user's yes. A copy is the user's to make first |

The commands themselves are written by the DNX library (github.com/NoiseAndMatter/DNX, AGPL-3.0). It is part of the web
manager, not of the kit: a firmware links nothing of it, and a program under another licence cannot copy it.

## What a member does

1. **Leave stock's file commands alone.** A SysEx hook hands on every message that is not its own.
2. **Keep its project data inside the project**, in the records of `spec/envelope.md`. Then a download, an upload and a
   rename carry it along; data kept elsewhere on the +Drive is lost when the project moves to another DN2.
3. **Name samples by content** (`spec/sample-identity.md`), so a project finds them on another DN2.
4. **Answer 104 USED IN** (`kit/csrc/mtdata/usedin.c`), so a host can say which projects use a sample before deleting it.

A project together with its samples (`NNN NAME.wishesprj.zip`: the `.dn2prj`, its sample list and the samples) works with
Wishes only today: the manager asks Wishes for the project's sample list.
