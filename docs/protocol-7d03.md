# The 7D 03 protocol: Multitone's firmware receiver

This is the one description of the SysEx channel the device manager's Firmware tab speaks to the Digitone II, to
store a firmware in one of Multitone's slots on the +Drive, pick the slot stage 1 boots, forget a slot and list them.
**Protocol 4** (2026-11-28: the install checks, section 2.8; format v1 refused); a page speaks protocol 1, 2, 3 and 4.
Protocol 3 added the route, 2 format v2. **Protocol 7** (2026-11-29, dn2-wishes branch `claude/slotnote`) adds the
slot's NOTE: command 14 and BEGIN2's note (section 2.9), INFO's capabilities bit 3.

- The DN2's side: `csrc/multitone/guestrx.c`, with `s1.h` (the root and slot structures) and `mt.h`, in the Wishes
  repository (github.com/w0ts/dn2-wishes, branch `claude/mt-testB`, commit be5d9ee0; protocol 2 was `claude/mt-speed2`,
  90647050); `scripts/mt_slot.py` there makes a format v2 slot on the Mac, `scripts/mt_cli.py` is its command-line
  host. Stage 1 answers with the same code (`csrc/multitone/s1rx.c` includes `guestrx.c`; section 1.1).
- The page's side: `site/multitone-fw.js` in this repository.
- The checks: `scripts/web_mt_check.mjs doc` reads the tables and examples marked `<!-- check:NAME -->` below and
  tests the page's module against them (`test/test_web_mt.py`). The receiver is checked against the same file from
  the Wishes side. **A change to the protocol is made here first**, then in both implementations.
- The conformance kit (`conformance/`, Python): a fake receiver written from this document, to test a host
  (`conformance/host.py`); its tests read the `frames`, `status`, `commands` and `stock112` blocks below.
  `conformance/check.py --drive IMAGE` reads the root and the slots (section 4) from a +Drive image.

All numbers are big-endian (the ColdFire's own order): `u32` is 4 bytes, most significant first. Offsets are in bytes.

## 1. Frames

    request  F0 00 20 3C 7D 03  <8-in-7 of BODY>  F7      BODY = u16 seq, u8 cmd, args
    reply    F0 00 20 3C 7D 03  <8-in-7 of BODY>  F7      BODY = u16 seq, u8 cmd | 0x80, u8 status, data

- `F0 00 20 3C` is Elektron's SysEx header; `7D` is the mods' private space; `03` is this channel (`7D 00` the probe,
  `7D 01` Wishes' sample link, `7D 02` SAFE MODE's copy).
- **8-in-7**: the body is cut in groups of 7 bytes (the last group may be shorter). Each group is sent as one leading
  byte and then its bytes with bit 7 cleared; bit 7 of the group's byte k (k = 0..6) is bit (6 - k) of the leading
  byte. A group of n bytes takes n + 1 bytes on the wire.
- The receiver takes requests from USB only. A message is ignored (no reply) when it is shorter than 10 bytes,
  longer than 7 + 600 × 8 / 7 = 692 bytes (the unpacked body is at most 600 bytes), does not end with `F7`, or does
  not start with the six header bytes. A body shorter than 3 bytes is swallowed with no reply.
- Every other request gets exactly one reply, with the request's seq and its cmd | 0x80. One request at a time: the
  page sends the next one only after the reply (or a time-out), and takes a reply only when its seq and cmd match.
- A lost request or reply is the page's to handle: it sends the same request again (same seq rules, a new seq).
  WRITE is safe to repeat (section 3); END and BEGIN are not sent again by the page.
- **PAUSE, seq bit 15 (2026-11-28).** A request whose seq has bit 15 set (`seq | 0x8000`) asks the firmware to pause
  its heavy background work while a transfer runs; the reply echoes the seq, bit 15 included, so the flag travels in
  both directions with no extra field. The page counts its seq in bits 0..14 only (0x0000..0x7FFF, wrapping) and sets
  bit 15 on every message of a transfer when its per-transfer attribute "pause engine" is on (the default). The
  firmware pauses while such messages arrive and resumes **2 s after the last one**; there is no start or end command.
  A receiver that does not use the flag still echoes the seq unchanged, so the bit is safe for every receiver and
  every protocol number. Stage 1 echoes it and pauses nothing (it runs stock 1.12, nothing of ours to pause).
  The same rule holds on Wishes' sample link `7D 01` (same body layout: u16 seq, u8 cmd), where Wishes pauses its
  heavy pollers and shows "ENGINE PAUSED DURING TRANSFERS".

<!-- check:status -->
| status | meaning |
|---|---|
| 0 | ok |
| 1 | refused (the request breaks a rule below; nothing was written). Digiwerk (number 7) also answers it, with no data, to BEGIN, BEGIN2, WRITE, END, FORGET, ROUTE, RESTART, ERASE (except CANCEL) and LOCK with state 0 while its user has not pressed YES to FIRMWARE CONTROL? on the Digitone II. An install ends with the YES it began with: start again from BEGIN2; the page asks for that over 7D 01 (`allowed()` in `site/multitone-fw.js`) |
| 2 | unknown command |
| 3 | a +Drive error (a read or write failed, or the read-back CRC differs) |
| 4 | no +Drive, ERASE MOD DATA running, or stage 1 held (section 1.1) |
| 5 | ROUTE only: the jump (bit 0) asked, and the stage 1 in the flash does not decide early (section 2.6); nothing written |

**Status 4 comes first**: while the +Drive is not ready (or has fewer than 0x5D8000 sectors), or Wishes' ERASE MOD
DATA runs, or stage 1 is held, every command answers status 4 with no data, and an open install is closed.

### 1.1 Who answers: Wishes and stage 1

Two firmwares carry the receiver, with the same code and the same protocol:

- **Wishes**, as the firmware stage 1 booted from a slot (a guest) or as the firmware in the flash.
- **Stage 1 itself** (protocol 3 and later): 1.12 + Multitone (Elektron OS 1.12 with the Multitone kernel), in the
  flash, while it runs as itself (nothing picked, STOP held at power-on, PLAY to `1.12 + MULTITONE`, or a fallback). There INFO's word 7 (booted as a
  guest) and words 9 and 10 (the healthy report) are always 0, and there is no ERASE MOD DATA. **Stage 1 is held**
  until its decision point has passed: while it reads the root and the slots at power-on, and from its write of the
  root for a chained boot to its own reset. Held, it answers status 4 to everything and reads and writes nothing.

A firmware without the receiver (stock alone, another build) does not answer at all: the page times out.

## 2. Commands

`args` start at BODY offset 3. "data" is what the reply carries after its status byte.

<!-- check:commands -->
| cmd | name | args | args bytes | reply data |
|---|---|---|---|---|
| 1 | INFO | none | 0 | 12 × u32 (section 2.1) |
| 2 | BEGIN | u32 slot, u32 length, u32 CRC-32, u32 base, 32 B name | 48 | protocol 4: u32 the reason (2.8) |
| 3 | WRITE | u32 offset, the sector's bytes (512, the last: the rest) | 4 + n | u32 next offset |
| 4 | END | none | 0 | u32 the CRC-32 read back; protocol 4: then u32 the reason (2.8) |
| 5 | PICK | u32 slot (0: none) | 4 | none |
| 6 | FORGET | u32 slot | 4 | none |
| 7 | SLOT | u32 slot | 4 | 128 B: the first 128 bytes of the slot's header sector |
| 8 | BEGIN2 | BEGIN's 48 bytes, then u32 img_len, u32 img_crc, u32 nranges, 4 × (u32 off, u32 len, u32 crc) | 108 | protocol 4: u32 the reason (2.8) |
| 9 | ROUTE | u32 flags (bit 0: 0 the reset route; 1 the jump, taken only under a stage 1 that decides early, else status 5; section 2.6) | 4 | none |
| 10 | RESTART | none | 0 | none (status 0, then the DN2 restarts 200 ms later; section 2.7) |
| 11 | LOCK | u32 kind, u32 state, u32 bank, u32 count, count x u32 n | 16 + 4 count | u32 count, count x u8 item (protocol 5; dn2-wishes docs/design/multitone/lock.md 4) |
| 12 | ERASE | u32 op, u32 target, u32 plan id, u32 confirm | 16 | u32 reason (protocol 6; dn2-wishes docs/design/multitone/erase-split2.md 2.1, 2.6) |
| 13 | ERASE_STATUS | none | 0 | 96 B (protocol 6; erase-split2.md 2.6.4) |
| 14 | NOTE | u32 slot, 0..32 bytes of text | 4 + n | none (protocol 7; section 2.9) |

Older receivers: one of protocol 2 has no ROUTE (status 2) and sends INFO's first 11 words; one of protocol 1 has no
BEGIN2 either (status 2), answers SLOT with 64 bytes and sends INFO's first 9 words. A host reads INFO's protocol
first: it sends format v1 to protocol 1, and **never sends ROUTE or RESTART to a receiver below protocol 3**.

### 2.1 INFO

<!-- check:info -->
| word | offset | field | page (parseInfo) |
|---|---|---|---|
| 0 | 0 | the protocol: 4 | proto |
| 1 | 4 | an install is open: 1, else 0 | receiving |
| 2 | 8 | the open install's slot | rxSlot |
| 3 | 12 | the open install's next offset | next |
| 4 | 16 | the root's pick (0: none) | pick |
| 5 | 20 | the root's pending | pending |
| 6 | 24 | the root's tries | tries |
| 7 | 28 | 1: this firmware was booted by stage 1 from a slot | bootedAsGuest |
| 8 | 32 | the number of parts: 63 (slots 1..62) | slots |
| 9 | 36 | what the healthy report did (below) | healthState |
| 10 | 40 | how many times the healthy report ran | healthCalls |
| 11 | 44 | the root's flags (section 4; bit 0: the route without the reset, section 2.6) | rootFlags |

The page needs words 0..8 (36 bytes), takes 9 and 10 when they are there, and 11 from a receiver of protocol 3 or
later. A root that does not read valid (section 4) is shown as a fresh one: pick 0, pending 0, tries 0, flags 0.
Stage 1 sends 0 in words 7, 9 and 10 (section 1.1).

The healthy report runs in the guest after 30 s of UI: when stage 1 booted this firmware, the root's pending and tries
are cleared, so stage 1 keeps booting the pick. Its state: 0 not run, 1 not booted as a guest, 2 no +Drive or ERASE MOD
DATA, 3 the root not read, 4 nothing pending, 5 the root written (pending 0, tries 0), 6 the write failed.

**A host does not start an install while that report is due** (booted as a guest 1, pending 1, healthy state 0): it asks
INFO every 3 s until the state is no longer 0, for 75 s at most. In firmwares with a kit before 1.3.0 the report and
the receiver use one sector buffer without looking at each other: a WRITE in the middle of the report can leave zeros
in the root, and the pick is gone (seen on a DN2 on 2026-12-31, repeated in the emulator). From 1.3.0 on the report
waits for the install.

### 2.2 BEGIN and BEGIN2: open an install

<!-- check:begin -->
| offset in args | size | field |
|---|---|---|
| 0 | 4 | slot (1..62) |
| 4 | 4 | length: v1 the container's bytes; v2 the whole payload's |
| 8 | 4 | CRC-32 of those bytes |
| 12 | 4 | base: the stock OS the firmware is built on, 0x0112 or (BEGIN2) 0x0111 |
| 16 | 32 | name: printable ASCII, at most 31 characters, NUL-padded |
| 48 | 4 | (BEGIN2) img_len |
| 52 | 4 | (BEGIN2) img_crc |
| 56 | 4 | (BEGIN2) nranges (1..4) |
| 60 | 12 | (BEGIN2) range 0: u32 off, u32 len, u32 crc |
| 72 | 12 | (BEGIN2) range 1 |
| 84 | 12 | (BEGIN2) range 2 |
| 96 | 12 | (BEGIN2) range 3 (the unused ranges: zeros) |

In order:

1. Any open install is closed (next offset 0).
2. Refused (1) when the body is shorter than 51 bytes (BEGIN2: 111), the slot is 0 or above 62, or the base is not
   0x0112 or 0x0111; BEGIN: when the length is below 0x20 or above ROOM (0x1EFE00, 2 MiB - 64 KiB - 512 since stage 1 1.3.0; 0x2EFE00 in 1.1..1.2.x; 0x2FFE00 before 1.1); BEGIN2: when the header's fields
   fail stage 1's bounds (section 5.2). The receiver stores the unused ranges as zeros whatever was sent.
   **Protocol 4: BEGIN (format v1) is always refused** (reason V1): the receiver never unpacks, so it cannot check a
   packed MAIN OS; a host sends BEGIN2 to every receiver of protocol 2 and later. Every refusal answers its reason
   (section 2.8: SLOT, BASE, ROOM; 0 when taken).
3. **The slot's header sector is zeroed first** (status 3 if that write fails): from here on stage 1 never boots what
   was in the slot before, even if the install breaks off.
4. The install is open: slot, length, CRC, base, name (and v2's fields) are kept for END.

### 2.3 WRITE: one sector

`args`: u32 offset, then the sector's bytes. Taken (status 0) only when all hold:

- an install is open;
- the offset is the next offset, **or the sector just written** (offset = (next - 1) rounded down to 512, next > 0):
  a repeat after a lost reply, full or the short last one; it is written again and next does not move;
- the offset is below the length and a multiple of 512;
- the bytes are exactly min(512, length - offset).

Else status 1, nothing written. The bytes go, zero-padded to 512, to sector `header + 1 + offset / 512`. A failed
write: status 3, and the install is closed. The reply's data is the next offset in every case.

The page treats a repeat's status 1 with next = offset + n as "already taken" (an older receiver refused a repeated
short last sector that way).

### 2.4 END: read back, then the header, last

Refused (1, data 0) unless an install is open and the next offset equals the length. Else every sector is read back
from the +Drive and its CRC-32 (over exactly the length's bytes) is compared with BEGIN's: a failed read (data 0) or
another CRC (data: the CRC read) is status 3, and no header is written. Only then is the slot's header written (v1 or
v2, section 5; status 3 if that write fails). **Protocol 4:** before the header, the install checks of section 2.8
ride in the read-back; a check that fails is status 1 with its reason (the CRC first: a CRC failure stays status 3),
and no header is written (BEGIN zeroed it: the slot stays empty, a PICK of it is refused). END always closes the install. The page waits up to 120 s for it (the
read-back of 7,718 sectors).

### 2.5 PICK, FORGET, SLOT

- **PICK** slot: refused (1) for a slot above 62, or a slot that is not 0 and has no valid header (v1: magic, version
  1, CRC, and since stage 1 1.3.0 a container of at most the booting stage 1's v1 room, which stage 1 stages whole: a
  larger v1 slot is refused here as stage 1 refuses it at power-on, where stock goes on and nothing is written; it is
  installed again, as v2; v2: magic, version 2, CRC and stage 1's bounds). Then the root is written: that pick, pending 0, tries 0,
  last_why 0, its flags kept as read (status 3 if the root cannot be read or written). PICK 0: nothing picked, stage 1
  goes on as 1.12 + Multitone.
- **FORGET** slot: refused (1) for 0 or above 62. The slot's header sector is zeroed (3 if that fails); when the root's
  pick was that slot, the root is written with pick 0, pending 0, tries 0, last_why 0, its flags kept.
- **SLOT** slot: refused (1) for 0, above 62, or a failed read. Else the first 128 bytes of the slot's header sector, as
  they are: a v1 header (64 bytes, then whatever follows), a v2 header, or zeros for an empty slot. Protocol 6: a
  second u32 `part`, 1: the sector's bytes 128..255 instead: the MTID identity record (128..191), then (protocol 7) the
  note record (192..255, section 2.9).

### 2.6 ROUTE: how stage 1 chains the pick (protocol 3)

**The route without the reset is back (2026-11-29), only with a stage 1 that decides early.** The old route (a late
jump, after stock had started its +Drive) made the guest's +Drive start-up fail, and stock then reformatted the +Drive
at the next boot: all projects, presets, kits and samples were lost (Wishes'
`docs/research/storage/drive-wipe-2026-11-27.md`); from 2026-11-27 to 2026-11-29 every receiver refused bit 0. Stage 1
since Wishes' main ba801720 (nobs2 stage B2, Wishes' `docs/design/multitone/nobs2.md` sections 2.7 and 9) decides
before stock starts and jumps from there, every driver put back and the card handed over IDLE; it honours the root's
bit 0 again. So a receiver takes ROUTE with bit 0 set **only when the stage 1 in the flash decides early**, and
answers **status 5 (NOT EARLY)** otherwise, nothing written:

- stage 1 itself: when it is built with the early decision (B2 and later);
- Wishes booted as a guest: when the kernel's head at 0x47F00000 (`mt_head`: magic 'MTKT', build id, state pointer,
  capabilities) has capability bit 0 (`MT_HEAD_EARLY`, stage 1 built since 2026-11-29), or its build id is one of the
  early stage 1 builds made before that bit (`0x09A66287`, `DN2multitone_s1_ba801720_TEST.syx`);
- Wishes flashed as the OS (no stage 1), or a guest of an older stage 1 (f2c324b1 and before): status 5.

ROUTE 0 (the reset route) is always taken. A receiver built between 2026-11-27 and 2026-11-29 answers status 1 to bit
0 (it refuses it outright). The rest of this section is the command as it was first written (2026-11-25); the jump it
describes is now the early one.

`args`: u32 flags. Refused (1) when the body is shorter than 7 bytes (no flags word). Else the root is read (one that
does not read valid is taken as a fresh one: nothing picked), bit 0 of its flags word is set to the argument's bit 0,
and it is written back with every other field as it was (status 3 if the write fails). The argument's other bits are
ignored. INFO's word 11 reads the flags back.

- **1, the route without the reset (the jump; under an early stage 1 only, status 5 otherwise):** at the next chained boot stage 1 jumps into the picked guest without resetting
  the DN2, when the guest's start-up allows it (Wishes' `docs/design/multitone-nobs.md`); else, or when a wait runs
  out, it takes the reset route.
- **0, the reset route** (the default; a fresh root has it): stage 1 resets the DN2 into the guest.

Stage 1 and Wishes both answer ROUTE (both own the root); PICK, FORGET and the healthy report keep the flags as they
read them (END does not write the root). A receiver below protocol 3 answers status 2; a host does not send it there (section 2).

### 2.7 RESTART: the DN2 restarts (2026-11-27)

No `args`. Allowed only while Wishes' REMOTE CONTROL (USB CONFIG) is ON: Wishes reads its own setting; stage 1 reads
it from Wishes' settings sector (`WSET`, +Drive sector 0x5FFD00: magic 'WSET', version 1, flags bit 1 = OFF, a check
word) and refuses when that sector is missing or invalid. Refused (1) also while an install is open. Status 4 as for
every command (no +Drive, an erase under way). On status 0 the receiver restarts the DN2 200 ms later from the UI loop
(the reply goes out first), with the soft reset stage 1 makes before every chain: the DN2 then boots as at power-on
(stage 1, the root's pick). An install opened in those 200 ms cancels it; a request at work, an erase or a FORGET puts it off until they are done.

**The working project is kept** (2026-12-29; its own checked store since 2026-12-30). Before the reset the receiver writes it to the +Drive as at
a power-off, about 13 MB, so the DN2 goes away a little later (not timed on a DN2; about a second at the +Drive's own pace) and starts with every
edit. While it writes, every request that would write answers 4. **If the +Drive refuses one of those writes the DN2 does not restart**: the
project of before is whole, the edits are still in the DN2 and are written at power-off, and requests are answered again. **Nor does it while the OS has jobs
waiting or running** (a kit from 1.3.0 on): the receiver looks for 5 s, then drops the request, which it answered with 0 long before. After every
start the OS has such jobs: it saves the working project, then reads the +Drive for its lists; on a DN2 that took about 30 s (2026-12-31). So a
host that got status 0 and still gets answers after some nine seconds sends RESTART again, for 75 s; then it asks for off and on. While a project this firmware cannot open is held, nothing is written. A receiver from before that
date restarts without it: edits since the last SAVE or power-off are lost. A write another task has under way (a sample being sent, a SAVE) is ended
first, but not the whole save: a host sends RESTART only while the DN2 is idle. A build without it
answers status 2.

### 2.8 The install checks (protocol 4, 2026-11-28)

Wishes' `docs/design/multitone/format-guard.md` section 9 (the User's decision of 2026-11-27): when a firmware is
received for install, a set of checks runs, here at END (the receiver: only bytes at fixed places of what it stores,
sector by sector as the read-back reads them, no unpacking), in the page before it sends a byte, and in the kit
(`conformance/mtkit/guest.py`, which also models the receiver's: `receiver_reason`). The page and the kit run the whole
list on the file; the receiver runs the ones marked R. The constants are `csrc/multitone/fgsites.h` (Wishes) and
`mtkit/bases.py` B112 / B111 (`mtkit/guest.py` SITES / ANCHORS are 1.12's).

**Two stock bases (stage 1 1.3.0, MT111, 2026-12-28).** A guest may be built on stock 1.12 or on stock 1.11 (dn2mk2
1.16, RIFT 0.61). The base is read from the code, never from the header's text (Digiwerk 0.6.0 says "DW07" there): the
page and the installer take the base whose every site and anchor the image holds (`mtkit/slot.py base_of`, the page's
`baseOf`), else the one whose MAIN OS sectors it keeps most of; BEGIN2 sends it, and the receiver and the kernel check
that base's sites and anchors (`fgsites.h`: 1.12's table, and 1.11's differences, `mt_fg_d111`; R1, U and anchors 2..4
lie 0x2E0 lower in 1.11, the FG site and anchors 1, 5, 6 at the same addresses). The kernel patches R1, U and FG in
both; the format guard's state call uses the base's own addresses (`fgstate.c fg_at`).

The reason word: `code << 8 | index`. 0: taken.

<!-- check:reasons -->
| code | name | what failed | R |
|---|---|---|---|
| 1 | V1 | BEGIN (format v1) sent | yes |
| 2 | HEADER | range 0 does not start with ELE3, or its section count is not 1..16 inside range 0 | yes |
| 3 | PRODUCT | the container header's product (u32 at 4) is not 52 (Digitone II) | yes |
| 4 | VERSION | (not checked since stage 1 1.3.0: the header's text is the firmware's own; the sites prove the base) | no |
| 5 | ENTRY | the image's first word (the entry) is odd or outside the image | yes |
| 6 | SITE | index 1 R1 0x401353AE (8 B; 1.11 0x401350CE), 2 U 0x4012681C (6 B; 1.11 0x4012653C), 3 FG 0x4002ED56 (40 B): not the base's stock bytes | yes |
| 7 | ANCHOR | index 1..6: the format guard's anchors (`mtkit/bases.py`): not the base's stock bytes | yes |
| 8 | RAM | index 1..16: that CODE chunk of the DNFW area (after stock's 3,196,288 B; 1.11's 3,192,192 B) loads inside Multitone's RAM 0x47800000..0x47F10000; 0x81..0x84: an area that cannot be read inside the image | yes |
| 9 | SLOT | BEGIN / BEGIN2: the slot is 0 or above 62 | yes |
| 10 | BASE | BEGIN / BEGIN2: the base is not 0x0112 or 0x0111 | yes |
| 11 | ROOM | BEGIN2: the request too short (1), the fields outside stage 1's bounds (2); BEGIN: the length (3) | yes |
| 12 | IDENT | protocol 6, END with BEGIN2's desc_off: the MTFW descriptor there, checked in this order, the first failure: 1 magic, 2 layout (1 or 2), 3 size outside 76..2140, 4 outside the image, 5 CRC, 6 number above 0x3FFF, 7 brand/name not the registry's (numbers 0..3), 8 number 0: registry line 0 is Multitone's stage 1 (stock 1.12 + the kernel, the OS of the flash), never a slot's firmware (2026-11-28; plain stock 1.12 has no descriptor and still installs; the page refuses it before sending, at any protocol) | yes |

The page and the kit also run, on the whole file: every packet's checksum, the container and section 3 as stage 1
reads them (they unpack within IMG_MAX, 1 to 5 MiB since stage 1 1.3.0; 4 MiB before), **base** and **stock-base** (at least 50 % of its base's MAIN OS
sectors unchanged: 1.12's 6,242, `mtkit/stock112_sectors.crc`, or 1.11's 6,234, `mtkit/stock111_sectors.crc`, their
CRC-32s, no byte of Elektron's), **store-writers** (absolute calls of FORMAT 0x4012F612 and the factory content 0x4012F8E8,
1.11's 0x4012F332 and 0x4012F608, no more than stock's 2 and 1), the slot round-trips, the
registry line. The kernel keeps its own boot check of SITE 1..3 and every ANCHOR (a slot written by an older receiver
or another tool): such a guest is not booted, stage 1 boots instead.

### 2.9 NOTE: the slot's note (protocol 7, 2026-11-29)

The User, 2026-11-29: "we should have comment/name for slots", "without it I don't know what is what" (three slots all
showing "w0ts Wishes 0.76.1 11-29"). Each slot may carry a NOTE beside its identity: up to 32 bytes of printable ASCII,
shown in stage 1's PLAY list (one line a slot: its number, its identity, its note; dn2-wishes `csrc/multitone/list.c`)
and by the hosts. **A slot without an identity record is named by its note** (the User, 2026-12-06: "if there is no
identity we display the note/comment"; a firmware without a descriptor, e.g. another maker's build), "SLOT n" only
when it has neither.

The note record, the slot's header sector bytes 192..255 (SLOT part 1's bytes 64..127):

| offset | size | field |
|---|---|---|
| 0 | 4 | magic 0x4D544E54 ('MTNT') |
| 4 | 2 | layout 1 |
| 6 | 2 | the text's length, 1..32 |
| 8 | 32 | the text (as sent: a reader shows a byte outside 0x20..0x7E as '?') |
| 40 | 20 | zeros |
| 60 | 4 | CRC-32 of the 60 bytes before it |

It lies outside both CRCs stage 1 checks (the header's bytes 0..127, the MTID record 128..191): a note never decides a
boot. A record whose magic, layout, length or CRC do not hold is no note. BEGIN and FORGET zero the whole sector (no
note); a slot written before protocol 7 has zeros there (no note).

- **At install:** BEGIN2 takes 32 more bytes after desc_off (args 112..143): the note, NUL-padded (empty: no note).
  A host sends desc_off 0xFFFFFFFF there when the image has no descriptor. END writes the record with the header.
- **Later, NOTE (14):** u32 slot, then 0..32 bytes of text (up to the first NUL). The record is rewritten in the slot's
  header sector and nothing else of the sector changes; no text zeroes it (no note). Refused (1) for a slot without a
  valid header (0, 63, an empty slot) and while an install is open; 3 when the sector's read or write fails.
- **INFO word 12** (capabilities) bit 3: this receiver takes NOTE and BEGIN2's note. A host sends neither unless the
  receiver speaks protocol 7 and has the bit.

Hosts fill the note from the file's name at install unless told otherwise: the version, the tag and the commit's first
6 hex digits, e.g. `DN2wishes_v0.76.1_11-29_usbfs2_5932e578_TEST.syx` -> `0.76.1 usbfs2 5932e5` (`autoNote`, dn2-wishes
`scripts/mt_cli.py auto_note`). The PLAY list leaves out a note's words that repeat a word of the identity, and the
identity's date when there is a note: `12*WISHES 0.76.1 USBFS2 5932E5`.

### 2.10 LOG: the slot-header recorder (2026-11-30, no protocol bump)

On 28 Nov 2026 three slot headers were found zeroed on a DN2 with nothing to say which command did it. Every receiver
built since 2026-11-30 (dn2-wishes `csrc/multitone/hlrec.h`, `docs/design/multitone/hdrlog.md`) appends an entry to a
ring in **sector 0x4D80E0** (part 0, format `MTHL`, owner the kernel) **before** it clears a slot's header (BEGIN,
BEGIN2, FORGET, Wishes' REMOVE FIRMWARE) or writes it (END that passed): the command, the slot, the request's seq, who
answered (stage 1, Wishes as a guest, Wishes as the OS), the registry number, the stage 1 build id, stock's frame
clock, a per-boot tag and count, and whether the slot held a valid header just before. A recorder that fails never
changes the command's outcome.

- **LOG (15):** u32 part (0..3) -> 128 B: the recorder's sector, bytes 128 x part .. + 127. Status 1: a part above 3 or
  the read failed. Not in the command table above yet: the manager does not send it.
- **INFO word 12** (capabilities) bit 4: this receiver records and answers LOG. An older receiver answers LOG with
  status 2 (unknown command); the protocol number stays 7.
- The sector's layout: dn2-wishes `docs/design/multitone/hdrlog.md` (`MTHL`, layout 1, next, lost, 16 entries of 24 B,
  CRC-32 at 508). Like `MTER`, it is a kernel record that is not a line of `registry/formats.txt` yet; ERASE
  EVERYTHING erases it, nothing else names it. `python scripts/mt_cli.py hdrlog` (dn2-wishes) reads and decodes it.

### 2.11 SIDECAR: a project's sample sidecar (2026-12-10, no protocol bump)

- **SIDECAR (16):** u8 place (0..128), u16 offset -> u8 state (0 current, 1 none, 2 stale, 3 the slot is empty, 4 does
  not read), u32 L (0 unless current or stale), then up to 128 bytes of place's sidecar from offset (current or stale).
  Status 1: a place above 128; 3: a +Drive read failed; 4: held, as every command. The format, the states and what each
  firmware writes: `spec/sample-sidecar.md` (4, 5, 6.1). `site/multitone-fw.js` `sidecar(place)` reads one whole.
- **INFO word 12** (capabilities) bit 5: Wishes answers SIDECAR. Stage 1 answers it too, from its debug chunk, without
  the bit (its kernel stays as it was: dn2-wishes `csrc/multitone/s1sp.c`); an older receiver answers status 2
  (unknown command). A host asks SIDECAR and takes status 2 as "none"; the protocol number stays 7.

## 3. Constants

<!-- check:constants -->
| JS (multitone-fw.js C.) | value | what |
|---|---|---|
| PROTO | 7 | the protocol this document describes |
| NOTE_MIN | 7 | the first protocol with NOTE (14) and BEGIN2's note (2.9) |
| CAP_NOTE | 8 | INFO word 12, bit 3: NOTE |
| MAGIC_NOTE | 0x4D544E54 | 'MTNT', a slot's note record (2.9) |
| NOTE_MAX | 32 | a note's text, at most |
| CHECKS_MIN | 4 | the first protocol with the install checks: BEGIN refused, the reason words (2.8) |
| PROTO_MIN | 1 | the oldest protocol a page speaks |
| ROUTE_MIN | 3 | the first protocol with ROUTE and INFO's word 11 |
| ROOT_NOBS | 1 | the root's flags, bit 0: the route without the reset (WITHDRAWN 2026-11-27: refused by ROUTE, ignored by stage 1) |
| SLOTS | 63 | parts of Multitone's +Drive range: 0 the root, 1..62 slots (part 63 is not used) |
| FIRST | 1 | the first slot |
| LAST | 62 | the last slot |
| SECTOR | 512 | a +Drive sector; one WRITE |
| BASE | 0x0112 | a v1 slot's stock version (a v2 slot's: 0x0112 or 0x0111, its image's) |
| NAME_BYTES | 32 | a slot's name field |
| MAGIC_SLOT | 0x4D54534C | 'MTSL', a slot header |
| VERSION | 1 | format v1 |
| VERSION2 | 2 | format v2 |
| ROOM | 0x1EFE00 | the largest v1 container (2 MiB - 64 KiB - 512 since stage 1 1.3.0; 0x2EFE00 in 1.1..1.2.x; 0x2FFE00 before) |
| IMAGE | 0x40000400 | where the MAIN OS image runs (every stock version) |
| IMG_MIN | 0x00100000 | the smallest MAIN OS image stage 1 takes |
| IMG_MAX | 0x00500000 | the largest MAIN OS image (5 MiB since stage 1 1.3.0; 4 MiB before) |
| V2_ROOM | 0x1EFE00 | the largest sum of a v2 slot's padded ranges (0x2EFE00 in 1.1..1.2.x) |
| NOR_SPAN | 0x00380000 | the container's span in the SPI NOR (0x80000..0x400000) |
| RANGES | 4 | ranges in a v2 header |
| TRIES_MAX | 2 | boots of a pick without a healthy report before stage 1 goes on as 1.12 + Multitone |

## 4. The +Drive: Multitone's range

Sectors 0x4D8000..0x5D7FFF (approved 2026-11-24), 64 parts of 0x4000 sectors (8 MiB). Part 0 is the root (sector
0x4D8000). Part n (1..62) is slot n: its header at sector 0x4D8000 + n × 0x4000, its payload from the next sector on.
Besides the root and the slots, the channel writes only part 0's kernel records: `MTER` 0x4D80F0 (ERASE, protocol 6)
and the slot-header recorder `MTHL` 0x4D80E0 (section 2.10).

The root, the first 32 bytes of its sector (`s1.h struct mt1_root`):

| offset | size | field |
|---|---|---|
| 0 | 4 | magic 0x4D54524F ('MTRO') |
| 4 | 4 | version 1 |
| 8 | 4 | pick: the slot booted when no key is held (0: none, 1.12 + Multitone) |
| 12 | 4 | pending: 1 while the pick was booted and has not reported healthy since |
| 16 | 4 | tries: boots of the pick without a healthy report |
| 20 | 4 | last_why: what stage 1 did at the last boot |
| 24 | 4 | flags: bit 0 MT1_ROOT_NOBS, the route without the reset (withdrawn 2026-11-27, ROUTE section 2.6: ignored by stage 1); the other bits 0 (the word was `spare` before protocol 3) |
| 28 | 4 | CRC-32 of the 28 bytes before it |

## 5. Slot formats

The receiver writes a slot's payload first and its header last (END), so a slot whose install broke off has no valid
header and is never booted. The flags word is written as 0 by the receiver.

### 5.1 Format v1 (every protocol): the container as it is

The payload is the firmware's OS container: the `.syx` decoded (Elektron's 126-byte data packets, 8-in-7), from its
`ELE3` magic to the end of the stream, exactly as it sits in the SPI NOR at 0x80000. Stage 1 unpacks its MAIN OS
(section 3) at every chained boot.

<!-- check:slot1 -->
| offset | size | field |
|---|---|---|
| 0 | 4 | magic 0x4D54534C ('MTSL') |
| 4 | 4 | version 1 |
| 8 | 4 | base 0x0112 |
| 12 | 4 | len: the container's bytes |
| 16 | 4 | crc: their CRC-32 |
| 20 | 4 | flags |
| 24 | 32 | name |
| 56 | 4 | spare |
| 60 | 4 | CRC-32 of the 60 bytes before it |

### 5.2 Format v2 (protocol 2 and later): the MAIN OS stored unpacked

The payload:

- at 0: the MAIN OS image, unpacked (img_len bytes), then zeros to the next multiple of 512;
- then the container's ranges that the guest reads, one after the other, each padded with zeros to a multiple of 4:
  every byte of the container except section 3's stored bytes (its ELE3 header and table, and sections 2, 4, 5, 7, 8
  as they sit). A range's off is its offset in the container (the SPI NOR keeps it at 0x80000 + off).

len and crc are the whole payload's (what WRITE sends and END reads back); img_crc and each range's crc are what
stage 1 checks at power-on. Stage 1 unpacks nothing.

<!-- check:slot2 -->
| offset | size | field |
|---|---|---|
| 0 | 4 | magic 0x4D54534C ('MTSL') |
| 4 | 4 | version 2 |
| 8 | 4 | base 0x0112 or 0x0111: the stock OS the image is built on |
| 12 | 4 | len: the payload's bytes |
| 16 | 4 | crc: its CRC-32 |
| 20 | 4 | flags |
| 24 | 32 | name |
| 56 | 4 | img_len |
| 60 | 4 | img_crc |
| 64 | 4 | nranges |
| 68 | 12 | range 0: off, len, crc |
| 80 | 12 | range 1 |
| 92 | 12 | range 2 |
| 104 | 12 | range 3 |
| 116 | 8 | spare |
| 124 | 4 | CRC-32 of the 124 bytes before it |

**Stage 1's bounds** (`s1.h mt1_slot2_room`; BEGIN2 is refused and a slot is not booted unless all hold): base 0x0112
or 0x0111;
IMG_MIN ≤ img_len ≤ IMG_MAX; 1 ≤ nranges ≤ 4; range 0 starts at off 0; each range is not empty, starts at or after the
previous one's end, and lies inside NOR_SPAN; the ranges' padded sizes add up to at most V2_ROOM; and len is exactly
img_len rounded up to 512 plus that sum.

**Making the image** (the page's `mainOs` and `depack`, Wishes' `mt_slot.py`, stage 1's `main_os` and `depack.S`):
the container's section table (at 0x1C a u32 count, 1..16; at 0x20 + 16 k: u32 id, offset, stored length, destination)
must hold section 3 with destination 0x40000400, a stored length of at least 8 inside the container; at its offset, a
u32 stream length (at most stored - 8) and a u32 byte sum of the stream (mod 2^32), then the stream. The stream is
unpacked with depack.S's bounds: it fails on a byte read past the stream, a literal or a copy past IMG_MAX, a gamma
over 0x02000000, an offset of 0 or before the output, or an end marker that is not the stream's last byte.

## 6. Worked examples

Frames, as the page sends them and as a receiver answers (hex). `scripts/web_mt_check.mjs doc` makes each with the
page's module and compares it byte for byte.

<!-- check:frames -->
```
INFO seq 0x0001: F0 00 20 3C 7D 03 00 00 01 01 F7
PICK 4 seq 0x1234: F0 00 20 3C 7D 03 00 12 34 05 00 00 00 04 F7
SLOT 62 seq 0x00FF: F0 00 20 3C 7D 03 20 00 7F 07 00 00 00 3E F7
WRITE 0x200 of 80 FF 01 seq 0x0102: F0 00 20 3C 7D 03 00 01 02 03 00 00 02 00 60 00 7F 01 F7
ROUTE 1 seq 0x0203: F0 00 20 3C 7D 03 00 02 03 09 00 00 00 01 F7
reply INFO seq 0x0001 status 0: proto 3, pick 4, slots 63, root flags 1, the rest 0 (12 words):
  F0 00 20 3C 7D 03 10 00 01 01 00 00 00 00 00 03 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 04 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 3F 00 00 00 00 00 00 00 00 00 00 00 00 00 01 F7
reply WRITE seq 0x0102 status 1, next 0x200: F0 00 20 3C 7D 03 10 01 02 03 01 00 00 02 00 00 F7
```

<!-- check:stock112 -->
Elektron's Digitone II OS 1.12 (`Digitone_II_OS1.12.syx`, sha256 `7e5b8a73...c02ceb35`) in each format (format v2:
measured with Wishes' `mt_slot.py`, 2026-11-25):

| what | value |
|---|---|
| v1 len | 1886066 |
| v1 crc | d6eedead |
| v1 sectors | 3684 |
| v2 len | 3951136 |
| v2 crc | 7e2369d7 |
| v2 img_len | 3196288 |
| v2 img_crc | 16e8f3f1 |
| v2 range 0 | 0 16336 78c1ffb7 |
| v2 range 1 | 1147684 738382 a3769d32 |
| v2 sectors | 7718 |
