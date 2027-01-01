# Fast transfer: samples as raw USB blocks

Status: **in use** by Wishes since 2.1.0; the code is in the kit since 2026-12-29 (`kit/csrc/mtusb/`: usbxfer, usbtmp, usbhook).
The host's side: `site/manager/fastlink.js`. Measured on a Digitone II (2026-12-25, Chrome on a Mac): whole samples at 5 to
7 MB/s, against 0.16 MB/s as MIDI SysEx. Not yet measured: Windows; reading back.

MIDI keeps the commands. Only a sample's frames go another way: raw blocks on a USB interface of our own. So a firmware
without this still works with every host, by MIDI.

## 1. The USB device

While the mode is on, the DN2 is stock's USB MIDI device plus one interface:

| | |
|---|---|
| USB ID | 0x1935:0x5758, **a prototype's**: 0x1935 is Elektron's. 0x1209:0x5758 is to be requested from pid.codes. One ID for every member |
| interfaces 0, 1 | stock's USB MIDI, unchanged |
| interface 2 | class FF, bulk OUT 0x02, bulk IN 0x82, 512 bytes |
| BOS | Microsoft OS 2.0 descriptors: Windows binds WinUSB to interface 2 (not yet tried) |

High speed only.

## 2. The commands

They go in the body `u16 seq, u8 cmd, args` of a member's own sample link (Wishes: `F0 00 20 3C 7D 01`, `docs/protocol-7d03.md` 1);
answers add 0x80 to the command and a status byte. Status 0 done, 1 outside the bounds, 2 not known or bad arguments, 4 busy.

### 2.1 87, USB MODE (big-endian)

| op | args | |
|---|---|---|
| 0 READ | | the state; renews the lease |
| 1 SWITCH | u8 mode, u8 flags, u16 lease in seconds (0 none, 3,600 at most) | flags bit 0: even while USB audio streams |
| 2 SWITCH BACK | | to the mode USB CONFIG holds |

Modes: 2 USB MIDI, 5 USB AUDIO/MIDI, 6 OVERBRIDGE, 16 USB CUE (Wishes; reported, never asked for), **18 fast transfer**.
Every answer has the same 18 bytes:

| at | size | |
|---|---|---|
| 0 | 1 | version, 1 |
| 1 | 1 | the op |
| 2 | 1 | reason it was refused (0: taken) |
| 3 | 1 | 1: the DN2 now leaves the USB and comes back |
| 4 | 2 | after how many ms |
| 6 | 1 | the mode now |
| 7 | 1 | bit 0 temporary, 1 held by the firmware, 2 a switch pending, 3 a full-speed host, 4 remote control on |
| 8 | 1 | the mode USB CONFIG holds |
| 9 | 1 | stock's mode word |
| 10 | 1 | what would refuse a switch now (a reason) |
| 11 | 1 | the last switch's result (a reason) |
| 12 | 2 | seconds left of the lease |
| 14 | 4 | the modes offered, one bit each: **bit 18 says that this firmware has fast transfer** |

Reasons: 1 no such mode, 2 bad arguments, 4 a full-speed host, 5 another transfer is open, 6 a firmware is being installed,
7 an Elektron transfer, 8 a transfer with the pause box, 9 Overbridge streams, 10 USB audio streams, 11 the USB is busy, 12 the
answer never went out, 13 chosen by hand, 14 unplugged, 15 the lease ran out, 17 mod data is being erased.

The mode is temporary: the saved setting is never written. It ends on SWITCH BACK, on unplug or suspend, when a USB CONFIG
row is chosen by hand, when the lease runs out, and at power-off. A host sends nothing between the accepted SWITCH and the DN2's
return: a SysEx cut by the switch leaks stock's memory.

### 2.2 101, the blocks (little-endian)

| op | args | |
|---|---|---|
| 0 STATUS | | |
| 1 START | u8 flags | the frames of the sample just begun come as blocks. Bit 0: received and thrown away (a speed test) |
| 2 STOP | | the transfer dropped, nothing stays open |
| 3 READ | u32 sector, u32 count | those sectors come on bulk IN; the firmware says which it allows |

START is taken only in the mode, after the sample link's BEGIN and before its first byte. Every answer has 32 bytes, also read with
a vendor control request (interface IN, `0xC1`, request 0x21), which answers when the bulk pipes are stuck:

| at | size | |
|---|---|---|
| 0 | 1 | version, 1 |
| 1 | 1 | 0 idle, 1 running, 2 done, 3 error |
| 2 | 1 | the error |
| 3 | 1 | bit 0 the mode is on, 1 thrown away, 2 reading |
| 4 | 4 | bytes in all |
| 8 | 4 | bytes the headers named so far |
| 12 | 4 | bytes done (written to the +Drive, or taken by the host) |
| 16 | 4 | ticks spent writing |
| 20 | 4 | ticks of the slowest write |
| 24 | 4 | the block size, 65,536 |
| 28 | 4 | the tick counter now |

Errors: 1 a bad header, 2 a block out of order or of a wrong length, 3 a short block, 4 a wrong sum, 5 the +Drive refused the
write, 6 no USB descriptor left, 7 ended, 8 given up (below), 9 the host enumerated the DN2 again, 10 the +Drive refused a read.

Error 8: the host neither sent nor took anything for 10 s while it was its turn, or the DN2's own task did not get to its next step
for 60 s (its screen may keep that task waiting for seconds). A block already received may therefore wait far longer than a
write takes: a host waits as long as the state is 1, and asks the state instead of counting seconds.

## 3. A block

First its header, **a USB transfer of its own**, then its data: 65,536 bytes, only the last block shorter. The same both ways.

**To the host the data comes in packets of 64 bytes**, each a short packet that ends the host's transfer: the host asks one transfer per
packet. The Digitone II's USB controller holds 64 bytes per endpoint of what it sends; packets of 256 and 512 bytes stopped the whole
controller, MIDI with it (measured 2026-12-30). To the DN2 the host sends the data in one transfer.

So a host keeps a bounded number of transfers pending, 32 say, and asks the next as one ends. macOS refuses a whole block's 1,025
at once (`0xe00002d5`, 2026-12-31).

The header, little-endian:

| at | size | |
|---|---|---|
| 0 | 4 | `WX01` |
| 4 | 4 | kind: 1 data (2 and 3 are kept for later) |
| 8 | 4 | the block's number, from 0 |
| 12 | 4 | its first byte's place in the whole |
| 16 | 4 | its length |
| 20 | 4 | a |
| 24 | 4 | b |
| 28 | 4 | 0 |

The sums, mod 2^32, over the data's **big-endian** words (a short last word filled with zeros): `a += word; b += a`, both from 0.

Two blocks may be under way; then the DN2 takes no more and the host waits. After an error the endpoint stalls and everything
is refused until the next START or READ; the host clears the halt first.

## 4. A sample, from the host

1. 87 READ: bit 18 of the modes offered? If not, send by MIDI.
2. 87 SWITCH 18 with a lease; wait for the DN2 to leave and come back; open interface 2; clear both halts.
3. For each sample: BEGIN by MIDI, 101 START, the blocks, STATUS until done, END by MIDI. END writes the index entry
   (`spec/sample-library.md` 6), so a cut transfer leaves no sample.
4. 87 READ now and then, to renew the lease.
5. 87 SWITCH BACK, always.

END carries the Adler-32 of all the data and the DN2 takes it as it is: each block had its sums.

## 5. In a firmware

`kit/csrc/mtusb/usbxfer.h` says what the kit needs: two 64 KB buffers, 0x2080 bytes, and four functions (may a send start, write
these bytes, drop the send, may these sectors be read). The kit checks blocks, never sectors: **the firmware's write function must
keep to the sample's own**. While `xf_busy()` it writes nothing else to its library.

`usbleave.S` has the hooks **every** firmware with this code needs: stock's endpoint teardowns wait for the USB controller without
a bound, inside the USB interrupt, on a suspend, a cable pull, a bus reset and every SET_CONFIGURATION. The hooks flush first, for 1 ms at most.

`usbhook.S` has the four hooks in stock 1.12 for a firmware with no USB modes of its own. They compile, and have **not been run
yet**: Wishes has hooks of its own, and it is Wishes' that ran on the DN2.
