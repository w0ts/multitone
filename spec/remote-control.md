# REMOTE CONTROL: one setting for every firmware in the slots

Status: the User's decision of 2027-01-02, since stage 1 1.3.1. Reference code: `kit/csrc/multitone/remote.c`, `remote.h`.
In Python: `conformance/mtkit/remote.py`.

## 1. What the user sees

One row, **REMOTE CONTROL** in SETTINGS > SYSTEM > USB CONFIG, as before. Switched in one firmware, it is switched in
every firmware in Multitone's slots that follows this page. No question, no other row, no other text.

A member from before this page keeps its own setting: Wishes 2.1.0 and earlier, for example.

## 2. The sector

Sector `0x4D80D0`, in Multitone's own range (part 0, between the stamps and the kernel's records; no published version
of Multitone used it). Big-endian words.

| offset | size | field |
|---|---|---|
| 0 | 4 | magic 0x4D545243 ('MTRC') |
| 4 | 4 | version 1 |
| 8 | 4 | REMOTE CONTROL: 0 never set, 1 ON, 2 OFF |
| 12 | 496 | zeros, for later settings; who writes version 1 keeps what it finds here |
| 508 | 4 | CRC-32 of the 508 bytes before it, at this place in every version |

- A sector that cannot be read (three tries), has another magic or does not check, and any other value at 8, mean **never set**.
- A sector that checks and has another version means never set too, and **is never written over**.
- It is a record of the kernel, as `MTER` and `MTHL`: no line in `registry/formats.txt`. Only ERASE EVERYTHING erases it
  (then: never set). This page is what allows a member to write it.

## 3. Who reads it

- **A firmware the kernel booted from a slot** (the kernel's head and its state "booted", `mt_guest_booted` in
  `kit/csrc/multitone/guest.h`): ON or OFF in the sector is its REMOTE CONTROL. Never set: its own setting, with its own
  first value.
- **A firmware flashed as the OS** has replaced stage 1, so Multitone is not installed: its own setting, whatever the
  sector says.
- **Stage 1** itself (1.12 + Multitone), for RESTART: ON or OFF in the sector. Never set: Wishes' own setting (`WSET`), as
  before.

It is read where the firmware reads its own settings; a turn of the row before that wins. Reading and starting write nothing.

## 4. Who writes it

- **The row, when the user switches it**, in a firmware booted from a slot: the sector, not the firmware's own setting.
- While it is never set, a turn on the row (right = ON, left = OFF) stores the choice **also when the row shows that
  value already**, so that it counts in every firmware. YES toggles.
- **FACTORY RESET** in a firmware booted from a slot: back to never set; the firmware's own setting to its first value,
  as before.
- When the sector refuses the value (a later version, a failed read or write), the firmware saves its own setting.
- Nothing else writes it: no start, no install, no PICK.

## 5. The kit

    on = mt_remote_load(buf, own);               /* where the firmware reads its own settings */
    what = mt_remote_turn(new, shown);           /* the row: MT_RC_NOTHING, MT_RC_SHARED (show it), MT_RC_OWN (show and save it) */
    if (mt_remote_poll(buf)) save_own();         /* each pass of the UI loop: writes what the row asked for */

and `mt_remote_reset()` after a FACTORY RESET. `buf`: 512 bytes of the firmware's own, word-aligned, that stock's driver may
fill by DMA. Tests: `conformance/tests/test_remote_c.py` (the C and the Python give the same sector and the same answers).
