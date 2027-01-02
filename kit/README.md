# The firmware kit: Multitone's shared C

The ColdFire C and assembly every Multitone firmware builds from: stage 1 (the kernel in the flash), Wishes, and the
member ports (RIFT, DigiRust, Overtone). This is the one copy. A firmware references it through a git submodule of this
repository, pinned to a commit, and compiles the files it needs from it; it never keeps a copy of its own.

(Not to be confused with the conformance kit in `conformance/`, the Python checks for a firmware file or a +Drive.)

## What is in it

`kit/csrc/` keeps the folder layout the files were written in (dn2-wishes' `csrc/`), so every relative `#include`
works unchanged:

| path | what |
|---|---|
| `csrc/multitone/` | stage 1 (`stage1.c`, `kernel.c`, `s1*.c`, `s1*.S`, `nobs.c`, `depack.S`, ...), the early decision (`early/`), the shared headers (`s1.h`, `mt.h`, `guest.h`, `fgsites.h`, `hlrec.h`, `progress.h`, `ipbox.h`), the notice box and the boot frame (`msg.c`), the boot frame's bar and wave (`wave.c`, `wave.h`: link it wherever `msg.c` is linked; spec/boot-screen.md 5), the wave at 30 frames a second while Wishes starts (`guestwave.c`, with `guestbar.S`), the data question (`s1quest.c`), the guest receiver (`guestrx.c`: 7D 03 and the healthy report), and REMOTE CONTROL as one setting for every firmware in the slots (`remote.c`, `remote.h`: link it wherever `../devtest/usbcfg.c` is linked; spec/remote-control.md) |
| `csrc/mtdata/` | the shared data rule: boot records (`boot.c`, `boot112.*`), records and stamps (`record.c`, `stamp.c`), the slot check (`slotchk*.c`, `slotchk112.S`; `roboot.c`: a slot opened read-only stays so over a power-off, for every firmware that links the slot check), the services (`services.c`, `services.h`, `svstub.c`, `svstub.S`), the sample sidecar (`sidecar.c`, `sidecar.h`), identities (`ids.c`), the per-item records' cells (`cell.c`, `cell.h`: read by a link, filed once), which projects use each library sample (`usedin.c`, `usedin.h`: what a firmware calls), a sample's identity (`lookup3_dt2.*`, Bob Jenkins' lookup3); the stored waveforms and transients (`peaks.c`, `peaks.h`; spec/sample-analysis.md) |
| `csrc/mtlib/` | the shared sample library on the +Drive (`library.c`, `library.h`: read, filled, tidied, never into another firmware's data), what it looks for itself (`foreign.c`, `foreign.h`: the sample library of a firmware that has not joined, spec/sample-library.md 9) and the commands a host manages it with (`librx.c`). A reader of Digiwerk's multi-samples (`multi.c`, `multi.h`; spec/multi-samples.md, a proposal): code of our own, no player. The library is new code from `spec/sample-library.md`; tested on a computer, not in a firmware yet. Wishes has its own (`csrc/sampler/lib.c`) |
| `csrc/mtusb/` | the fast USB transfer (`usbxfer.c`, `usbxfer.h`: a USB mode of our own, samples as raw blocks at 5 to 7 MB/s, both ways), the switch a host asks it with (`usbtmp.c`, command 87), and the USB hooks for a firmware without USB modes of its own (`usbhook.c`, `usbhook.S`) |
| `csrc/devtest/` | Wishes' test channel (`devtest.c`, `whitelist.c`), the debug monitor (`monitor.c`), dumps, fault and profile records, USB configuration |
| `csrc/sampler/mtguest.c` | a member's own healthy report (RIFT, Overtone), for a firmware without Wishes' `mt_healthy` |
| `csrc/safemode/stock7.h`, `csrc/livectl/glyphw.h`, `csrc/waverider/cvfill.h`, `csrc/include/reply.h` | the four headers the files above include from outside their folders (stock 1.12 addresses, stock's grid font widths, `cv_fill`, the DSP's SPI reply) |

## Build switches

None of them is set for Wishes or for stage 1: their builds are byte for byte what they were before the kit. A member
sets the ones it needs on its compiler line (`-DNAME` or `-DNAME=VALUE`).

| define | file | what it does |
|---|---|---|
| `MT_RX_STAGE1` | `guestrx.c` | the receiver as stage 1 builds it (set by stage 1's build only) |
| `MT_RO_KERNEL`, `MT_RO_ME`, `MT_RO_BITS`, `MT_RO_HELD` | `roboot.c` | the slot check's names at the kernel's addresses (set by stage 1's build only: there the file is in the debug chunk) |
| `MT_SV_OWN` | `guestrx.c`, `svstub.S` | the firmware links its own copy of the services' code (`mtdata/sidecar.c`, `ids.c`, `lookup3_dt2.c`) instead of `svstub.S`'s forwarders, so it works without stage 1 and SIDECAR (16) is always offered |
| `MT_RX_NUMBER=n` | `guestrx.c` | INFO's word 13, the registry number answering (default 3, Wishes; RIFT 4) |
| `MT_RX_NO_PAUSE` | `guestrx.c` | no install pause box: the `ip_*` calls are empty (Wishes' box is its `pause.c`) |
| `MT_RX_NO_HEALTHY` | `guestrx.c` | the firmware's own healthy report (`sampler/mtguest.c`: `mtg_state`, `mtg_calls`, the same codes) answers INFO's healthy words; the receiver's `mt_healthy` is left out |
| `MT_RX_REMOTE=expr` | `guestrx.c` | RESTART's permission as a fixed expression, instead of `set_remote` (REMOTE CONTROL in USB CONFIG) |
| `MT_SEC_BSS` | `guestrx.c`, `slotchk112.c`, `roboot.c`, `boot112.c` | the +Drive sectors stock's driver fills by DMA (`sec`, `head`, `stamp`, `slot_dma`) in BSS, which the chunk's loader zeroes, never in the chunk's image |
| `WR_SEC_GUESTRX`, `WR_SEC_SLOTCHK_HEAD`, `WR_SEC_SLOTCHK_STAMP`, `WR_SEC_BOOT112_SLOT` | `guestrx.c`, `slotchk112.c`, `roboot.c`, `boot112.c` | the same sectors at fixed addresses outside the chunk (Wishes, stage 1); they win over `MT_SEC_BSS` |
| `DT_LABEL_RUNTIME` | `devtest/devtest.c` | BUILDINFO's label is `dt_build_label[16]`, set by the firmware at run time (DigiRust) |
| `DT_STAGE1` | `devtest/devtest.c` | the label "mt-stage1" (stage 1's debug chunk) |
| `MTG_SEC` | `sampler/mtguest.c` | the healthy report's sector at a fixed address instead of BSS (RIFT) |
| `MTG_RX_HOLD` | `sampler/mtguest.c` | the firmware has the receiver too (`guestrx.c`): held while the healthy report reads and writes the root, so a PICK in between is not lost. Set it wherever both files are linked |

## Notes for other compilers

Found while building the kit into a firmware with `m68k-elf-gcc` 16 (2026-12-29):

- Its `uint32_t` is `unsigned long`; the kit's `u32` is `unsigned int`. Add `-D__UINT32_TYPE__="unsigned int"`.
- `svstub.S` and the other `.S` files need the C preprocessor: compile them with `gcc -c`, not plain `as`.
- gcc may turn a cleared struct into a call of `memset`, which stock does not offer: check the link for undefined names.

Projects need no kit code: `spec/projects.md`.

## How a firmware references it

1. Add this repository as a submodule and pin it to a commit:
   `git submodule add https://github.com/w0ts/multitone third_party/multitone`, then
   `git -C third_party/multitone checkout <commit>` and commit the pin. A kit change reaches a firmware only when it
   moves its pin.
2. Compile the files it needs from `third_party/multitone/kit/csrc/...`, with the switches above. Either name them
   there, or keep the old paths as relative symlinks into the kit (what dn2-wishes does:
   `csrc/multitone -> ../third_party/multitone/kit/csrc/multitone`, and so on, and the four outside headers as file
   symlinks), so its scripts and includes stay as they were.
3. A fresh checkout needs `git submodule update --init third_party/multitone` before any build.

A change to the kit that changes a default build (no switch set) changes stage 1 and Wishes: it goes through their
gates like any other change to their code.

## Licence

The kit is offered under AGPL-3.0-or-later OR MIT, at your choice (`kit/LICENSE`; the User, 2026-12-13), so a firmware under either licence (RIFT and Overtone AGPL, DigiRust MIT) can reference it. The rest of this repository stays AGPL-3.0-or-later.
`mtdata/lookup3_dt2.*` implement Bob Jenkins' lookup3 hash (`hashbig`), which its author placed in the public domain.
