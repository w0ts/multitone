# The Multitone registry

Two files, read by every Multitone firmware's build and by the conformance kit:

- `firmwares.txt`: one line per firmware: its number, a 4-letter id, its brand and name (its identity,
  `spec/identity.md`), the machine-type block it gives its own engines, its +Drive ranges, its RAM ranges, and the
  formats of others it implements;
- `formats.txt`: one line per +Drive format: its magic, its owner (a number), its ranges.

The rules (in the files' headers, and in `spec/data-rule.md`): no number, id or machine type twice; no two lines'
+Drive ranges overlap, on every device size; no firmware's RAM overlaps the kernel's or stock's; a format lies inside
its owner's ranges. A firmware writes only stock's store (through stock's code), its own ranges and the formats it
implements.

## Submit your firmware, by pull request

1. **Check your build** with the kit (`../conformance/check.py`, Python 3.9+, nothing to install):

       python3 conformance/check.py BUILD.syx

   It must pass.
2. **Fork** this repository and add **one line** to `firmwares.txt`:
   - the next free number (never reused) and a free 4-letter id (upper-case letters or digits);
   - your brand and name, as your firmware's identity says them;
   - a machine-type block that overlaps no other line (types go up to 62);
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
