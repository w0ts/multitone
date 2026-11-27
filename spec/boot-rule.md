# The boot rule: a firmware boots through the reset and leaves stock's +Drive alone

Status: the User's decision of 2026-11-27, after the route without the reset wiped the User's +Drive (projects,
presets, kits, samples). The study, with the measurements, is in the Wishes repo:
`docs/research/storage/drive-wipe-2026-11-27.md`. The wire side is `docs/protocol-7d03.md` 2.6 (ROUTE) and 2.7
(RESTART). The checks are `conformance/mtkit/bootcheck.py` and `conformance/check.py --boot-drive`.

## 1. The rule

1. **A firmware always boots through the reset.** Stage 1 hands over with the kernel's soft reset, so the bootstrap
   runs again and the guest starts from a machine in the state stock's own start-up expects. There is no other route.
2. **A firmware never leaves stock a sector 0 without `0xBEEFBACE`.** Stock 1.12 formats the whole +Drive at boot
   when sector 0's first word is not `0xBEEFBACE`, or on the bootstrap's factory reset. Nothing a firmware does may
   make that true: not a write, not a start-up that fails before stock's own code has set the +Drive up.
3. **A firmware never writes stock's store except through stock's own saves.** Stock's store is sectors
   `0 .. 0x457FFF` (below `0x458000`). Multitone's range starts at `0x4D8000` (`docs/protocol-7d03.md` 4); the cells of
   the shared data rule are at `0x5D8000 .. 0x5EE7FF` (`spec/envelope.md` 4). A firmware's other ranges are its own
   and are declared (`spec/data-rule.md`).
4. **A failed guest boot falls back without a format.** A pick whose tries are used up (`TRIES_MAX`, 2) gives stock
   1.12 + Multitone, and the fall-back writes nothing to stock's store (it may update the root, which is in
   Multitone's range).

## 2. WITHDRAWN: the route without the reset (2026-11-27)

The route without the reset (ROUTE command 9 with flags bit 0 = 1, the root's flags bit 0 `MT1_ROOT_NOBS`: stage 1
jumped into the guest without the soft reset) is **withdrawn**.

Why: on that route the guest's +Drive start-up failed. At the next stock boot, stock 1.12 read sector 0 without its
`0xBEEFBACE` header and reformatted the whole +Drive. The study (Wishes repo, `docs/research/storage/
drive-wipe-2026-11-27.md`) has the measurements.

What changed (Wishes `main` e11c7ccc): stage 1 ignores the bit and always resets; a receiver refuses ROUTE with bit 0
set (status 1, nothing written); ROUTE 0 still clears the bit on a root an older build wrote. The old text of the
route stays in `docs/protocol-7d03.md` 2.6 and `docs/design.md` 1.7 only as labelled history.

## 3. How it is checked

| what | where |
|---|---|
| ROUTE with bit 0 is refused (1) and writes nothing; ROUTE 0 is OK and clears the bit; RESTART (10) is refused unless a remote-control flag is on | `conformance/mtkit/fake_dn2.py`, `conformance/tests/test_protocol.py` |
| a host that sends ROUTE with bit 0 fails the replay | `conformance/mtkit/hostcheck.py` |
| sector 0 keeps `0xBEEFBACE`, stock's store is unchanged, nothing outside Multitone's ranges and the declared ones changed, over the +Drive from before and after a guest boot | `python3 conformance/check.py --boot-drive BEFORE AFTER [--declare FIRST[-LAST],...]`; `conformance/tests/test_bootcheck.py` |
| a pick with its tries at the maximum gives stock and changes nothing | `bootcheck.decide`, `FakeDN2.boot`, `test_bootcheck.py` |

A firmware that wants to be listed boots on a DN2 with a copy of the +Drive taken before and after (the DN2 is the
User's: the User takes the images), and passes `--boot-drive`. Stock's own saves during the boot are declared with
`--declare`, never left to fail the check.
