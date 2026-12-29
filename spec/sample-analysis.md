# The stored sample analysis (`DN2Y`)

Each sample's waveform and transients, worked out once and kept on the +Drive for every firmware. Built in Wishes 2.1.0;
its code is the kit's since 2026-12-29 (`kit/csrc/mtdata/peaks.c`, `peaks.h`). A record names its sample by content
(`spec/sample-identity.md`), not by library number, name or slot, so it fits whoever loads the sample.

Owner: Wishes (3). A firmware that joins lists `DN2Y` among the formats its registry line implements.

## 1. Where

Sectors of 512 bytes. All words **little-endian**.

| sectors | what |
|---|---|
| 0x5F0000 | the header: `DN2Y`, u16 1 (version), u16 3 (sectors a record), u32 16,384 (buckets), u32 CRC-32 of the sector with this field 0; the rest 0 |
| 0x5F0001 + 3 b | bucket b, 0..16,383: one record |

A header all 0x00 or all 0xFF: never written, the first record writes it first. Any other header: another's or a later version;
leave the range alone.

**The range had other data before Wishes 0.69.2** (project bank lists). A firmware that never wrote those answers
`free_range` with: the header is `DN2Y`'s, or bit 0x20 of Wishes' move record (`DN2V`, sector 0x5FFC00) is set, or that
sector and the header are both empty.

**Which bucket:** identity H goes in (H >> 1) mod 16,384, else the first empty of the next 7, else back in the first.

## 2. A record (1,536 bytes)

| at | bytes | what |
|---|---|---|
| 0 | 4 | `DN2Y` |
| 4 | 2, 2 | 1 (version), 3 (sectors) |
| 8 | 4 | the sample's identity, bit 0 set |
| 12 | 4 | its frames' bytes |
| 16 | 4 | 1 mono, 2 stereo (int16) |
| 20 | 2 | transients, 1..128 |
| 22 | 2 | 1: the overview is whole, 0: none |
| 24 | 4 | CRC-32 of the 1,536 bytes with this field 0 |
| 28 | 4 | 0 |
| 32 | 100 | the overview: 100 columns, the peak of each, 0..255 |
| 132 | 256 | the transients, u16 each, rising, the first 0. Frame = value x (frames / 16,384 + 1, 64 at least) |
| 388 | 124 | 0 |
| 512 | 1,024 | the waveform: 1,024 columns, the peak of each, 0..255 |

Used only when every field checks and identity, bytes and format are the sample's own. Anything else is no record: analyse the
sample and write it again.

## 3. Rules

- Made on the unit from the frames it holds. A host does not write records.
- Never change what a column or a transient means without a new version: the records are shared.
- Erasing records of samples that are gone (the kit's sweep) is only for a firmware that can name **every** sample on the unit:
  the whole library and its own pool. One that keeps samples of its own elsewhere leaves `live` 0.
