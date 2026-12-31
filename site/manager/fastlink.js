// SPDX-License-Identifier: AGPL-3.0-or-later
// Fast transfer: a sample's frames to the +Drive library as raw USB blocks (Wishes' USB TRANSFER mode, its
// docs/design/system/usb-transfer-mode.md), about 40 times the speed of MIDI (6.5 against 0.16 MB/s, 2026-12-25).
// MIDI stays for the commands: 87 USB MODE switches the DN2 there and back, 101 starts and stops the blocks; BEGIN and
// END are the sample link's own. Any "no" (another firmware, no WebUSB, the DN2 busy) gives the reason, and the caller
// sends by MIDI as before.
//
//   const fast = await openFast(ctx)            {send, close} or {why, fix}; fix: the User can do
//                                               something about it; not inside a job that holds the engine (the DN2
//                                               refuses a switch while a transfer with the pause bit goes on)
//   await fast.send(bytes, {progress, stopped}) between BEGIN and END; an error with LOST true: the DN2 left the mode
//   await fast.read(sector, count, {progress})  2026-12-28: COUNT sectors back as USB blocks (READ 11's bounds), or null
//                                               from a firmware that only receives; an error with LOST true as send's
//   await fast.close()                          always: the DN2 back in the mode USB CONFIG holds
import { ask, errorText } from "./ui.js";

const HELLO = 1, USB_MODE = 87, XFER = 101, TRANSFER = 18;
// the mode's USB ID: the ONE place it is written on this side. A prototype's (0x1935 is Elektron's vendor ID); the released one
// is a pid.codes ID (the User, 2026-12-25), requested as 0x1209:0x5758: then only vendorId changes, with Wishes' usbxfer.c
// XF_VID and the app's fastusb.rs FAST_VID (dn2-wishes test/test_usb_id.py compares the three)
export const DEVICE = { vendorId: 0x1935, productId: 0x5758 };
const IFACE = 2, EP = 2, STATUS = 0x21, HDR = 32;
// the DN2 sends a block's data in packets of 64 bytes (usbxfer.c PIECE_IN): each is a short packet and ends a transfer, so one is asked per packet
export const PACKET = 64;
// transfers pending at once while reading: macOS refuses a whole block's 1,025 ("busy", measured on the DN2 with the app's reader, 2026-12-31)
const AHEAD = 32;
export const BLOCK = 65536;
// the DN2 leaves the mode by itself LEASE_S seconds after the last "still here" (a page that went away). Sent on a clock of
// its own from open to close: many short samples, a long decode and a hidden tab (its timers once a minute) keep it too
const DEPTH = 8, LEASE_S = 180, RENEW_MS = 15_000, STUCK_MS = 10_000;
/** less than this goes by MIDI: the two switches take a few seconds */
export const FAST_FROM = 2 << 20;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const le32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];

const ERRORS = ["", "a bad block header", "a block out of order", "a short block", "a block arrived damaged", "the +Drive refused the write", "no USB descriptor left", "the transfer was ended",
  "nothing arrived for 10 seconds", "the DN2 was connected again", "the +Drive refused a read"];
const BUSY = { 4: "the DN2 is on a slow USB port", 5: "another sample transfer is open", 6: "a firmware is being installed", 7: "an Elektron transfer is running",
  8: "a transfer is running", 9: "the DN2 is streaming audio over USB", 10: "a program is using the DN2's USB audio", 11: "the DN2's USB is busy", 17: "mod data is being erased" };
const AUDIO = new Set([9, 10]);                              // the computer streams the DN2's USB audio: a switch would cut it
/** what to do about it (the User, 2026-12-25: "a notice on the page that says we need to stop overbridge and usb audio") */
export const FREE_AUDIO = "choose another sound output on the computer, and close Overbridge and any program that uses the DN2's audio";
/** the DN2 offers fast transfer, but its USB audio is in use now: true; null: not known this
 *  moment (a transfer just ended, the DN2 says that first). Only asks: nothing is switched */
export async function audioInUse(link) {
  try {
    const now = modeState((await link.call(USB_MODE, [0], 1500, 1)).payload);
    if (!((now.offered >>> TRANSFER) & 1)) return false;
    return PASSING.has(now.busy) ? null : AUDIO.has(now.busy);
  } catch (_) { return false; }                              // (no such command: no fast transfer to speak of)
}
const PASSING = new Set([7, 8, 11, 12]);                     // over by themselves within seconds

/** a block's 32-byte header: 'WX01', its number, place, length and two sums over its big-endian words */
export function header(d, n, at) {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  let a = 0, b = 0, i = 0;
  for (; i + 4 <= d.length; i += 4) { a = (a + v.getUint32(i)) | 0; b = (b + a) | 0; }
  if (i < d.length) {
    let w = 0;
    for (let k = 0; k < 4; k++) w = (w << 8) | (d[i + k] || 0);
    a = (a + w) | 0; b = (b + a) | 0;
  }
  return Uint8Array.from([0x57, 0x58, 0x30, 0x31, ...[1, n, at, d.length, a, b, 0].flatMap((x) => le32(x >>> 0))]);
}

/** 87's 18 bytes */
export function modeState(p) {
  const dv = new DataView(p.buffer, p.byteOffset, p.length);
  return { reason: p[2], mode: p[6], saved: p[8], busy: p[10], offered: dv.getUint32(14) };
}

async function openDevice() {
  const mine = async () => (await navigator.usb.getDevices()).find((d) => d.vendorId === DEVICE.vendorId && d.productId === DEVICE.productId);
  let usb = null;
  for (const end = performance.now() + 1500; !(usb = await mine()) && performance.now() < end;) await sleep(100);
  if (!usb) {                                                // the first time in this browser: it wants a click and a choice
    if (!(await ask(["Fast transfer: the browser now asks for the Digitone II.", "Choose it in the list. This is asked once; Cancel sends by MIDI, which is much slower."]))) throw Object.assign(new Error("not allowed in the browser"), { declined: true });
    usb = await navigator.usb.requestDevice({ filters: [DEVICE] }).catch((e) => { throw new Error(e.name === "NotFoundError" ? "the DN2 was not chosen" : errorText(e)); });
  }
  await usb.open();
  if (!usb.configuration) await usb.selectConfiguration(1);
  await usb.claimInterface(IFACE);
  // a fresh pipe: an earlier page's error may have left the DN2's endpoint stalled (a reload, a crash); both ends start over
  await usb.clearHalt("out", EP).catch(() => {});
  await usb.clearHalt("in", EP).catch(() => {});
  return usb;
}

export async function openFast(ctx) {
  const link = ctx.link(), con = ctx.connection;
  if (!navigator.usb) return { why: "this browser has no WebUSB (Chrome and Edge have it)" };
  if (!con || typeof link?.moving !== "function") return { why: "this page cannot follow the DN2's USB switch" };
  const command = async (args) => modeState((await link.call(USB_MODE, args, 3000, 2)).payload);
  let now;
  try { now = await command([0]); } catch (e) {
    return e?.status ? { why: "this firmware has no fast transfer" } : { why: "the DN2 does not answer", fix: true };
  }
  if (!((now.offered >>> TRANSFER) & 1)) return { why: "this firmware has no fast transfer" };

  /** ARGS taken: the DN2 leaves the USB and comes back. Nothing is sent in between: a message cut by it is lost memory there */
  async function move(args, patience) {
    let gone = false, back = false;
    const off = watch(con, (up) => { if (!up) gone = true; else if (gone) back = true; });
    link.moving(true);
    try {
      for (const end = performance.now() + patience; ;) {
        try { await command(args); break; } catch (e) {
          const why = e.payload?.length >= 18 ? modeState(e.payload).reason : 0;
          if (!PASSING.has(why) || performance.now() > end) throw Object.assign(new Error(BUSY[why] || errorText(e)), { audio: AUDIO.has(why) });
          await sleep(500);
        }
      }
      for (const end = performance.now() + 15_000; !back; await sleep(50)) if (performance.now() > end) throw new Error("the DN2 did not come back on USB");
      for (let k = 0; ; k++) {
        try { await link.call(HELLO, [], 700, 1); return; } catch (e) { if (k >= 10) throw e; await sleep(200); }
      }
    } finally { off(); link.moving(false); }
  }

  let usb = null, renewed = performance.now(), clock = 0;
  const renew = async () => { if (performance.now() - renewed >= RENEW_MS) { renewed = performance.now(); await command([0]); } };
  const close = async () => {
    clearInterval(clock);
    try { await usb?.close(); } catch (_) { /* gone already */ }
    usb = null;
    if ((await command([0])).mode === TRANSFER) await move([2], 12_000);
  };
  try {
    if (now.mode !== TRANSFER) await move([1, TRANSFER, 0, LEASE_S >> 8, LEASE_S & 255], 8000);
    usb = await openDevice();
    clock = setInterval(() => renew().catch(() => {}), 5000);   // (no answer: the next send says so)
  } catch (e) {
    await close().catch(() => {});                           // (its lease ends the mode if this fails too)
    return { why: errorText(e), fix: !e?.declined, audio: !!e?.audio };
  }

  const status = async () => {
    const r = await usb.controlTransferIn({ requestType: "vendor", recipient: "interface", request: STATUS, value: 0, index: IFACE }, 32);
    if (r.status !== "ok") throw new Error(`USB: ${r.status}`);
    const b = new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength);
    return { state: b[1], err: b[2], done: r.data.getUint32(12, true) };
  };

  // WebUSB has no timeout: a transfer the DN2 never takes (or never sends) would hold the page for good. Asked on the control
  // pipe every STUCK_MS: still moving (its count moves): wait on; else this connection is given up (closed, which cancels
  // what is pending) and the caller opens it again (2026-12-28, "better to try to reconnect cleanly")
  const settle = async (pending) => {
    const p = pending.then((rs) => ({ rs }), (e) => ({ e }));
    for (let seen = -1; ;) {
      const got = await Promise.race([p, sleep(STUCK_MS).then(() => null)]);
      if (got?.e) throw got.e;
      if (got) { for (const r of got.rs) if (r.status !== "ok") throw new Error(`USB: ${r.status}`); return got.rs; }
      const s = await status();
      if (s.state !== 1 || s.done === seen) throw Object.assign(new Error(s.state === 3 && ERRORS[s.err] || "the DN2 stopped moving the data"), { stuck: true });
      seen = s.done;
    }
  };
  /** after an error inside SEND or READ: the DN2's own reason (before STOP clears it), STOP, a fresh pipe -> the error to throw */
  const ended = async (e, dir) => {
    if (!con.connected) return Object.assign(e, { lost: true });   // the cable, or the computer's sleep: nobody to ask
    const s = await status().catch(() => null);
    await link.call(XFER, [2], 3000, 1).catch(() => {});
    await usb.clearHalt(dir, EP).catch(() => {});
    const mode = await command([0]).then((m) => m.mode, () => 0);   // (no answer: gone too, a cable or the computer's sleep)
    // stuck: what is still pending on this connection is cancelled only by closing it, so it is opened again (lost)
    return Object.assign(s?.state === 3 && ERRORS[s.err] ? new Error(ERRORS[s.err]) : e, { lost: mode !== TRANSFER || !!e?.stuck });
  };

  /** DATA (Uint8Array): every block checked and written when it resolves; PROGRESS(bytes); STOPPED() true: ended, an error */
  async function send(data, { progress = () => {}, stopped = () => false } = {}) {
    const flying = [];
    const land = () => settle(flying.shift());
    try {
      await link.call(XFER, [1, 0], 5000, 1);
      for (let k = 0, at = 0; at < data.length; k++, at += BLOCK) {
        if (stopped()) throw new Error("stopped");
        const d = data.subarray(at, at + BLOCK);
        const p = Promise.all([usb.transferOut(EP, header(d, k, at)), usb.transferOut(EP, d)]);
        p.catch(() => {});                                   // (looked at in its turn)
        flying.push(p);
        if (flying.length >= DEPTH) await land();
        if (!(k & 15)) { progress(at); await renew(); }
      }
      while (flying.length) await land();
      let seen = -1, since = performance.now();
      for (;;) {
        const s = await status();
        if (s.state === 2) return;
        if (s.state !== 1) throw new Error(ERRORS[s.err] || `error ${s.err}`);
        if (s.done !== seen) { seen = s.done; since = performance.now(); }
        if (performance.now() - since > STUCK_MS) throw new Error("the DN2 stopped taking the sample");
        await sleep(5);
      }
    } catch (e) {
      throw await ended(e, "out");
    }
  }

  /** one transfer for each of SIZES, asked in order, AHEAD at most pending -> their results; the first error ends it, nothing more asked */
  async function packets(sizes) {
    const out = Array(sizes.length);
    let next = 0, over = false;
    const lane = async () => {
      while (!over && next < sizes.length) {
        const i = next++;
        try {
          out[i] = await usb.transferIn(EP, sizes[i]);
          if (out[i].status !== "ok") throw new Error(`USB: ${out[i].status}`);
        } catch (e) { over = true; throw e; }
      }
    };
    await Promise.all(Array.from({ length: Math.min(AHEAD, sizes.length) }, lane));
    return out;
  }

  /** COUNT sectors from SECTOR as one Uint8Array, each block's header and sums checked; null: this firmware has no READ
   *  (op 3: an older one answers "bad request"); PROGRESS(bytes) */
  async function read(sector, count, { progress = () => {}, stopped = () => false } = {}) {
    const total = 512 * count, out = new Uint8Array(total);
    try {
      await link.call(XFER, [3, ...le32(sector), ...le32(count)], 5000, 1);
    } catch (e) {
      if (e?.status === 2) return null;                       // (no READ: the caller reads by MIDI)
      throw e;
    }
    try {
      for (let k = 0, at = 0; at < total; k++, at += BLOCK) {
        if (stopped()) throw new Error("stopped");
        const n = Math.min(BLOCK, total - at);
        const [h, ...parts] = await settle(packets([HDR, ...Array(Math.ceil(n / PACKET)).fill(PACKET)]));
        const body = new Uint8Array(n);
        let got = 0;
        for (const { data: d } of parts) {
          if (d.byteLength !== Math.min(PACKET, n - got)) throw new Error(`a block read back damaged (block ${k})`);
          body.set(new Uint8Array(d.buffer, d.byteOffset, d.byteLength), got);
          got += d.byteLength;
        }
        const head = new Uint8Array(h.data.buffer, h.data.byteOffset, h.data.byteLength), want = header(body, k, at);
        if (head.length !== HDR || want.some((x, i) => x !== head[i])) throw new Error(`a block read back damaged (block ${k})`);
        out.set(body, at);
        if (!(k & 15)) { progress(at); await renew(); }
      }
      return out;
    } catch (e) {
      throw await ended(e, "in");
    }
  }
  return { send, read, close };
}

/** after a drop (lost: the cable, the computer's sleep, the DN2 left the mode, a stuck connection): wait up to WAIT ms for the
 *  DN2's MIDI link, then turn fast transfer on again -> openFast's {send, close} or {why}. STOPPED() true: given up. The caller
 *  closes the old one first, outside any job that holds the engine (the DN2 refuses a switch while it is held) */
export async function reopenFast(ctx, { stopped = () => false, wait = 15_000, job = (f) => f() } = {}) {
  if (!(await waitLinked(ctx, { stopped, wait }))) return { why: "the DN2 is not connected" };
  return (await job(() => openFast(ctx)).catch((e) => ({ why: errorText(e) }))) || { why: "it did not start" };
}

/** the DN2's MIDI link up again (a computer waking takes a while to see it): true, or false after WAIT ms or STOPPED() */
export async function waitLinked(ctx, { stopped = () => false, wait = 15_000 } = {}) {
  const linked = () => !!ctx.link()?.dev && (!ctx.connection || ctx.connection.connected);
  for (const end = performance.now() + wait; !linked() && !stopped() && performance.now() < end;) await sleep(200);
  return linked();
}

const watched = new WeakMap();
/** FN(connected) at each change of CON from now on -> a function that ends it (a connection keeps its listeners for good) */
function watch(con, fn) {
  let set = watched.get(con);
  if (!set) { set = new Set(); watched.set(con, set); con.on((s) => set.forEach((f) => f(s.connected))); }
  set.add(fn);
  return () => set.delete(fn);
}
