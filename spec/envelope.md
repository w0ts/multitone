# The shared per-item record: the link, the envelope, the stamp

Status: the layout the firmwares write from 2026-11-25 (Wishes' record since 2026-11-11 is its first form, link
version 1). The rules are `docs/design.md` 2.4 and 2.5 with the User's decisions of 2026-11-25. Big-endian throughout.
Reference code: Wishes `csrc/mtdata/` (shared by Wishes and stage 1's stock 1.12); in Python, with the same answers:
`conformance/mtkit/mtdata.py` (`check.py --drive` reads a +Drive image with it).

## 1. Why

A stored Digitone II item (sound 359 B, kit, pattern, song, project settings) has a fixed size compiled into
Elektron's code, and exactly one free place for 14 bytes. Every Multitone firmware that wants data of its own per
item shares that place: it holds a **link** to one **record** on the +Drive, and the record holds one **section** per
firmware.

## 2. The link (14 B)

| offset | size | field |
|---|---|---|
| 0 | 1 | `W` (0x57) |
| 1 | 1 | link version: 1 (the record is Wishes' section alone) or 2 (the record is an envelope, section 3) |
| 2 | 4 | h0: xxHash32 of the record, seed `WISH` (0x57495348) |
| 6 | 4 | h1: xxHash32 of the record, seed `N2MX` (0x4E324D58) |
| 10 | 2 | the record's length, 1..488 |
| 12 | 2 | check: `x = xxHash32(empty, seed = head ^ h0 ^ rotl(h1, 7) ^ length << 16)`, then `(x ^ x >> 16) & 0xFFFF`, where head = 0x57 << 8 \| version |

Where it lives in each stored item (Wishes `docs/wishes-record.md`): a kit's bytes 10,416..10,429, a song's
2,900..2,913, the project settings' 544..557, a pattern's last unused lock record's body, and a sound's lane (ids 4..28:
stored bytes 36, 44, .. 84, two bytes each). Stock's savers write zeros there; a firmware without the kernel loses the
link at its next save (the record stays on the +Drive).

A reader that does not know a link version ignores the link (the item plays its stock part).

## 3. The record

**TLV**: fields of tag (u16), length (u16), value, **tags strictly ascending**, so one content has one spelling and
one hash. Tag bit 15 = **must understand** (a reader that does not know the field never edits the record: it keeps
and saves it as it is); bit 14 = tied to the stock part (dropped when the sound's machine changes).

- **Version 2, the envelope:** at the top level, one field per firmware: tag = the firmware's number (low 14 bits,
  `registry/firmwares.txt`; 1 = the kernel) with bits 15 / 14 as above; value = that firmware's own TLV.
- **Version 1** is read as an envelope holding section 3 (Wishes) alone.
- **A firmware edits only its own section** (and section 1, through the kernel's rules below) and keeps every other
  byte for byte. The hash then changes; the new record is filed; the link is rewritten.
- **Spelling:** a record whose only section is 3 is written as version 1 (the bytes of section 3's value, the link
  version 1), so builds that read only version 1 keep reading it. Any other section makes it version 2. A record that
  is not edited is never spelt again.
- The whole record is at most **488 B** (one cell). A firmware that cannot fit an edit refuses it.

### 3.1 A sound's wide machine type (WTYPE; 2026-12-17, `docs/wide-machine-types.md`)

A sound's machine is one stored byte (stored byte 244, live `sound+0xDE`). **Top bit 0** (0..127): the machine, as
always; 255 is stock's own value and is read the same way. **Top bit 1** (0x80..0xFE): a **wide type**,
`owner (14 bits) : machine (9 bits)`:

- **owner**: a registry number (an envelope section's 14 bits): a firmware (0x0000..0x1FFF, `registry/firmwares.txt`)
  or a lamp (0x2000..0x3F7F, `registry/lamps.txt`); 0x3F80..0x3FFF are never given (their byte would be stock's 0xFF).
  **machine**: the owner's own numbering, 0..511. A lamp's machine has the same wide type in every firmware that loads
  the lamp.
- **The byte** holds `0x80 | owner >> 7` (the owner's bits 13..7, so whether it is a lamp's).
- **WTYPE**, tag **0x4006** in the kernel's section (1) of the sound's record: a u16, `(owner & 0x7F) << 9 | machine`.
  Bit 14 is set (tied to the stock part: dropped when the sound's machine changes); it is never MUST.
- **Reading:** a byte below 0x80 or 255: that machine, WTYPE ignored. A wide byte with a WTYPE of 2 B: the wide type.
  A wide byte without it (the link lost, a version 1 record): an **unknown machine**: shown "?", silent, its values
  and its byte saved back as they came.
- **Writing:** a firmware that saves a sound on a wide machine writes both the byte and WTYPE; one that moves a sound
  to a narrow machine removes WTYPE (the tie does it).
- **Older readers:** stock's loader keeps a stored type only when `(type + 1) & 0xFF < 6`, so a wide byte loads as
  FM TONE with every other value kept (measured on 1.12, `kit/csrc/multitone/s1type.c`), on stock and on every
  firmware that only widens that bound (Wishes). Its save then writes 0: the flag is gone and the sound is an FM TONE
  sound. Stage 1's type guard puts the byte back on an untouched save; **from stage 1 1.3.0 the sound's link too**, so its
  record with WTYPE is found again and the sound comes back whole (emulator). Before, stock's saver had zeroed the link: the byte
  came back and WTYPE did not, an unknown machine with its values kept. Nothing that existed before has its meaning changed.
  The guard has a place for every sound a project holds (129 kits of 16, the pool's 128), so all of them come back, however many are
  on such machines. It keeps this in RAM alone: nothing of it is on the +Drive, and a saved sound is the bytes its own firmware wrote.
  **A sound copied in 1.12 takes its machine along** (2026-12-30; emulator): copy, paste, the track swap, a kit or a pattern copied, a
  preset or a track loaded again, and the UNDO of each. 1.12 moves live sounds whole, and the guard follows each of those copies; a sound
  cleared, or one without a machine of ours put in its place, is FM TONE, whatever its values.
  **What stays, silent (the DN2 shows nothing):** a sound with any value changed in 1.12 is saved as FM TONE. Copies outside the project
  (clipboards, UNDO) have 64 places, the oldest given up: a kit takes 16. A sound pasted from one that was given up is FM TONE, never on
  another sound's machine. That holds for every way found in which 1.12 fills such a buffer, not in principle: a place goes by its
  buffer's address, and a buffer filled again by a copy the guard does not follow (stock's memmove 0x40139034, the project copy at
  0x400F6C4C, slot number -1) keeps what its place said; if a second project buffer is ever found, the places inside the copy's target must be
  cleared at 0x400F6C4C.

Reference: `kit/csrc/mtdata/wtype.c` (`mt_wtype_read`, `mt_wtype_write`, `mt_wtype_clear`); in Python
`conformance/mtkit/wide.py`, checked against the C by `conformance/tests/test_wide.py`.

## 4. The cells (format `DN2W`, owner the kernel, sectors 0x5D8000..0x5EE7FF)

92,160 cells of one sector. A record is filed in cell `h0 mod 92,160`, or the next ones (at most 64), the first
that is empty or already holds it; a lookup walks the same cells and stops at the first empty one. **A cell that is damaged (its
magic, or all but two bits of it, and anything else wrong) or of a later version is not empty:** nothing is written there, and a
lookup goes on past it (2026-12-30; until then such a cell was written over, and hid the ones behind it). A cell is
written whole, once, and never rewritten while a link may name it.

| offset | size | field |
|---|---|---|
| 0 | 4 | `DN2W` |
| 4 | 1 | cell version, 1 |
| 5 | 1 | kind: 1 sound, 2 kit, 3 pattern, 4 song, 5 project settings |
| 6 | 2 | the record's length |
| 8 | 4 | h0 |
| 12 | 4 | h1 |
| 16 | 3 | 0 |
| 19 | 1 | the spelling: 2 = an envelope (link version 2); 0 or 1 = section 3 alone (version 1). Lets a reader with no link (an erase's look) tell them apart |
| 20 | 488 | the record, then zeros |
| 508 | 4 | check: `a = 1, b = 0; for each byte of 0..507: a += byte, b += a` (u32 wrap), then `(b << 16 ^ a) ^ 0x57495348` |

A member's reference code: `kit/csrc/mtdata/cell.c` (`mt_cell_read`, `mt_cell_write`; host-tested, `conformance/tests/test_cell_c.py`).

## 5. The kernel's section (number 1): the project stamp

In the project settings' record only. Every member writes it at every project save; none of its fields is MUST.

| tag | size | field | written |
|---|---|---|---|
| 0x0001 | 8 | **PID**, the project's id (random) | at the first stamped save, then kept |
| 0x0002 | 40 | **MADE**, the identity body (`spec/identity.md` 3.1) of the firmware that first stamped it | at the first stamped save, then kept |
| 0x0003 | 40 | **LAST**, the identity body of the firmware that saved it last | every save |
| 0x0004 | 16 + 2n | **USES**: 16 B, one bit per machine type the project's sounds use (type t: byte t / 8, bit 0x80 >> t % 8); then n u16, the firmware numbers whose sections are anywhere in the project, ascending, bit 15 set when one of its fields there is MUST | every save |
| 0x0005 | 8 + 4n | **WUSES** (3.1): the writer's number (u16) and version (u32), then n (u16; bit 15: more wide types than listed, at most 32 are), then n × (owner u16, machine u16), ascending. Counts only while LAST is its writer: a firmware without WUSES rewrites LAST and keeps it as it was | every save, when the project's sounds use a wide type; removed when they use none |

A field is written only when its value changed, so a project saved twice unchanged keeps its link.

## 6. The stamps on the +Drive (format `MTWS`, owner the kernel, sectors 0x4D8001..0x4D8082)

A firmware must know who last wrote a project **before** it loads it, cheaply. So the kernel keeps a copy of the
stamp per place, beside the place's own bytes:

| sector | the place |
|---|---|
| 0x4D8001 | the working project (stock's working state, banks at 0x040000 and 0x048000) |
| 0x4D8002 + n | project slot n, n = 0..128 (128: stock's temporary project) |

| offset | size | field |
|---|---|---|
| 0 | 4 | `MTWS` |
| 4 | 2 | layout, 1 |
| 6 | 2 | L, the section's length (at most 488) |
| 8 | 4 | the **tie** (below) |
| 12 | L | the kernel's section with LAST (the writer) and USES only (`mt_ksec_build`) |
| 12 + L | 4 | CRC-32 over bytes 0 .. 11 + L |

**A project slot's stamp** is written right after stock's slot write succeeds; its tie is the CRC-32 of the slot's
first sector (512 B), read back.

**The working project's stamp** is written ahead: stock 1.12 writes the working project only at power-off, into the
bank it did not read at power-on. The tie is that bank's first sector (0x040000 or 0x048000); the stamp is refreshed
while the project changes. At power-on, stock reads bank A when its header checks, else bank B (`mt_ws_current`).

A reader trusts a stamp only when its CRC checks and its tie matches now (the slot's first sector; the bank stock
reads). A place written since by a firmware without the kernel (stock alone, an upstream build, a Transfer upload)
no longer matches and reads as unstamped. Not caught: such a firmware running two sessions in a row after a member,
which lands on the same bank again.

## 7. Older readers

- A Wishes build before 2026-11-25 reads link version 1 only: it ignores a version 2 link (the item plays its stock
  part there) and its next save of that item writes no link. Only the project settings' record is version 2 until
  another firmware writes sections.
- A record larger than one cell is not defined; a firmware that needs one asks for a chain format first.
- A firmware without wide types (before 2026-12-17) loads a wide sound as FM TONE (3.1), keeps WTYPE and WUSES
  byte for byte (neither is MUST), and its stamp says nothing about wide types (WUSES then names another writer than
  LAST, so it no longer counts).
