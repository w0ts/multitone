# The Multitone registry

Four files, read by every Multitone firmware's build and by the conformance kit:

- `firmwares.txt`: one line per firmware: its number, a 4-letter id, its brand and name (its identity,
  `spec/identity.md`), the machine-type block it gives its own engines, its +Drive ranges, its RAM ranges, and the
  formats of others it implements;
- `formats.txt`: one line per +Drive format: its magic, its owner (a number), its ranges.
- `lamps.txt`: one line per published lamp: its number (0x2000..0x3F7F), its lamp id as in its header, its
  publisher. A lamp's machines are stored as wide types under that number (`spec/envelope.md` 3.1), in every
  firmware that loads it.
- `foreign.txt`: +Drive ranges of firmwares that have not joined, read from their public source, so that members find
  their data and leave it alone (`spec/sample-library.md` 9). Not a registration: it reserves nothing.

The rules (in the files' headers, and in `spec/data-rule.md`): no number, id or machine type twice; no two lines'
+Drive ranges overlap, on every device size; no firmware's RAM overlaps the kernel's or stock's; a format lies inside
its owner's ranges. A firmware writes only stock's store (through stock's code), its own ranges and the formats it
implements.

## Submit your lamp, by pull request

Add one line to `lamps.txt`: the next free number of 0x2000..0x3F7F, the lamp id exactly as in your lamp file's header
(a free one), your name as publisher, a few words. Run `python3 registry/check.py`. Your lamp's machines are then
(that number : the genie's own machine id) in every firmware.

## Submit your firmware, by pull request

1. **Check your build** with the kit (`../conformance/check.py`, Python 3.9+, nothing to install):

       python3 conformance/check.py BUILD.syx

   It must pass.
2. **Fork** this repository and add **one line** to `firmwares.txt`:
   - the next free number (never reused) and a free 4-letter id (upper-case letters or digits);
   - your brand and name, as your firmware's identity says them;
   - a machine-type block that overlaps no other line (types go up to 62), or `-`: a firmware's wide types
     (`spec/envelope.md` 3.1) need no block, its number is their block;
   - +Drive ranges that overlap no other line. Room: above the library ceiling, from the device's end down
     (`END-0x3FFFF..END` is the top 128 MiB); the ceiling is the device's size less 1 GiB, rounded down to 1 MiB, so
     the top 1 GiB is for registered ranges, assigned from the top down;
   - your RAM ranges (they may overlap other firmwares': one runs at a time; never the kernel's `0x47800000..0x47F10000`);
   - the formats of others you implement (`-` for none), and your own formats in `formats.txt`.
3. **Run the check** yourself: `python3 registry/check.py` must say "the registry is consistent".
4. **Open the pull request** with your firmware's public repository and the kit's output. The same check runs on the
   pull request (`.github/workflows/registry.yml`).
5. A maintainer merges it. Your number is yours.
6. **Build with your line:** your build carries an `MTFW` descriptor (`spec/identity.md`) with your number, identity,
   open list, machine types and declared ranges; then

       python3 conformance/check.py BUILD.syx --registry registry/firmwares.txt

   checks the build against your line (the descriptor, the types and the types it runs, every declared range, the
   RAM its code loads into, the open list: its own identity in it, every entry a registry line).
