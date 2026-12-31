/**
 * A fake DN2 with Wishes' USB TRANSFER mode, its Web MIDI and WebUSB, as source injected before the page's scripts:
 * web_fast_check.mjs and web_fast_many_check.mjs.
 */
import { LINK } from "./web_fake_link.mjs";

// localStorage "fake.fast": {old: no USB TRANSFER, granted: the device chosen before, bad: blocks damaged on the way, busy: a reason, slow,
// leave: it leaves the mode by itself after that many blocks, pull: ... and stays off the USB until __x.put(), fastclock: the
// page's clocks ten times faster, halted: EP2 left stalled by an earlier page, hang: after that many blocks it stops taking them
// (the transfer pending until the device is closed), fastwait: the page's 10 s waits take 1 s, dropread: it leaves the
// mode after that many blocks read back (2026-12-28: 101 READ; the +Drive's byte at sector S, place I is (31 S + 7 I) & 255)}
export const FAKE = `(() => {
  const cfg = JSON.parse(localStorage.getItem("fake.fast") || "{}");
  const d = window.__dn2 = (${LINK})(1), x = window.__x = { mode: 5, cut: 0, switches: [], refused: [], blocks: 0, asked: 0, held: false, bad: cfg.bad || 0, stops: 0, busy: cfg.busy || 0, reads: 0, left: 0, leave: cfg.leave || 0 };
  if (cfg.fastclock) { const now = performance.now.bind(performance), every = window.setInterval.bind(window); performance.now = () => now() * 10; window.setInterval = (f, ms, ...a) => every(f, ms === 5000 ? 500 : ms, ...a); }
  // LIB: {folders: [[name, parent | 255]], entries: [[name, folder]], nf, renames, uses: {known: [slot], used: {k: [slot]}, unknown: [k]}}: what is there already
  if (cfg.lib) Object.assign(d, { long: 1900, nf: cfg.lib.nf, uses: cfg.lib.uses, renames: cfg.lib.renames, folders: cfg.lib.folders.map((f) => f[0]), parents: cfg.lib.folders.map((f) => f[1]),
    entries: cfg.lib.entries.map(([name, folder]) => ({ name, folder, frames: 4, fmt: 1, data: [1, 2, 3, 4, 5, 6, 7, 8] })) });
  let flagged = -1e9, moving = false, run = null, halted = !!cfg.halted;
  const pending = new Set();
  x.clears = 0; x.inNow = 0; x.cancelled = 0; x.rblocks = 0; x.readsAsked = [];
  const disk = (sector, at, n) => { const o = new Uint8Array(n); for (let i = 0; i < n; i++) o[i] = (31 * (sector + ((at + i) >> 9)) + 7 * ((at + i) & 511)) & 255; return o; };
  if (cfg.fastwait) { const later = window.setTimeout.bind(window); window.setTimeout = (f, ms, ...a) => later(f, ms === 10000 ? 1000 : ms, ...a); }
  const be32 = (v) => [v >>> 24 & 255, v >>> 16 & 255, v >>> 8 & 255, v & 255];
  const state = (reason) => [1, 0, reason, 0, 0, 200, x.mode, 0, 5, 2, x.busy, 0, 0, 0, ...be32(cfg.old ? 100 : 262244)];
  const ports = {}, ls = new Set();
  const access = { inputs: new Map(), outputs: new Map(), sysexEnabled: true, onstatechange: null,
    addEventListener(t, f) { if (t === "statechange") ls.add(f); }, removeEventListener(t, f) { ls.delete(f); } };
  const fire = () => { ls.forEach((f) => f({})); if (access.onstatechange) access.onstatechange({}); };
  function plug(on) {
    for (const p of Object.values(ports)) p.state = on ? "connected" : "disconnected";
    if (on) { access.inputs.set("i", ports.i); access.outputs.set("o", ports.o); } else { access.inputs.clear(); access.outputs.clear(); }
    fire();
  }
  function move(to) { setTimeout(() => { moving = true; plug(false); x.mode = to; x.switches.push(to); setTimeout(() => { moving = false; plug(true); }, 300); }, 200); }
  const drop = () => { moving = true; run = null; d.w = null; plug(false); x.mode = 5; x.left++; };
  x.put = () => { moving = false; plug(true); };
  const own = d.answer;
  d.answer = (cmd, p, flag) => {
    if (cmd === 87 && cfg.old === 2) return [2, []];
    if (cmd === 87) {
      d.asked.push(87);
      if (p[0] === 0 && x.mode === 18 && x.blocks) x.reads++;
      if (p[0] === 0) return [0, state(0)];
      const why = x.busy || (performance.now() - flagged < 2000 ? 8 : 0);
      if (why) { x.refused.push(why); return [4, state(why)]; }
      if (d.w) { x.refused.push(5); return [4, state(5)]; }
      if (p[0] === 1) x.lease = p[3] << 8 | p[4];
      move(p[0] === 1 ? p[1] : 5);
      return [0, state(0)];
    }
    if (cmd === 15) { const e = d.entries[p[0] | p[1] << 8]; if (!e) return [1, []]; x.entry = (x.entry || 0) + 1;
      let a = 1, h = 0; for (const v of e.data) { a = (a + v) % 65521; h = (h + a) % 65521; } const o = [p[0], p[1], ...Array(64).fill(0)]; [a & 255, a >> 8, h & 255, h >> 8].forEach((v, i) => { o[18 + i] = v; }); return [0, o]; }
    if (cmd === 101) {
      if (p[0] === 1) { if (x.mode !== 18 || !d.w || d.w.data.length) return [4, []]; run = { state: 1, err: 0, seq: 0, head: null }; d.w.raw = []; return [0, []]; }
      if (p[0] === 2) { x.stops++; run = null; d.w = null; return [0, []]; }
      if (p[0] === 3) {
        if (x.mode !== 18 || d.w) return [4, []];
        const sector = (p[1] | p[2] << 8 | p[3] << 16 | p[4] << 24) >>> 0, count = (p[5] | p[6] << 8 | p[7] << 16 | p[8] << 24) >>> 0;
        x.readsAsked.push([sector, count]); halted = false;
        run = { rd: 1, state: 1, err: 0, seq: 0, at: 0, head: true, sector, total: 512 * count };
        return [0, []];
      }
      return [0, []];
    }
    if (cmd === 20 && d.w && d.w.raw) { const n = d.w.raw.reduce((a, b) => a + b.length, 0), all = new Uint8Array(n); let at = 0; for (const b of d.w.raw) { all.set(b, at); at += b.length; } d.w.data = all; }
    return own(cmd, p);
  };
  const hearers = new Set(); let handler = null;
  const port = (id, type) => ({ id, name: "Digitone II", type, state: "connected", connection: "open", open: async () => {}, close: async () => {},
    addEventListener(t, f) { if (t === "midimessage") hearers.add(f); }, removeEventListener(t, f) { hearers.delete(f); },
    set onmidimessage(f) { handler = f; }, get onmidimessage() { return handler; },
    send(b) {
      b = Uint8Array.from(b);
      if (moving) { x.cut++; return; }
      if (b[4] !== 0x7D || b[5] !== 1) return;
      const m = DN2.unpack7(b.subarray(6, b.length - 1));
      if (m[0] & 0x80) { flagged = performance.now(); x.held = true; }
      const [s, r] = d.answer(m[2], [...m.slice(3)]);
      const data = Uint8Array.from([0xF0, 0, 0x20, 0x3C, 0x7D, 1, ...DN2.pack7(Uint8Array.from([m[0], m[1], m[2] | 0x80, s, ...r])), 0xF7]);
      const c = new MessageChannel(); c.port1.onmessage = () => { hearers.forEach((f) => f({ data })); if (handler) handler({ data }); }; c.port2.postMessage(0);
    } });
  ports.i = port("i", "input"); ports.o = port("o", "output"); access.inputs.set("i", ports.i); access.outputs.set("o", ports.o);
  Object.defineProperty(navigator, "requestMIDIAccess", { value: async () => access, configurable: true });
  Object.defineProperty(navigator, "permissions", { value: { query: async () => ({ state: "granted" }) }, configurable: true });
  const stall = (err) => { run.state = 3; run.err = err; halted = true; return { status: "stall" }; };
  const dev = { vendorId: 0x1935, productId: 0x5758, configuration: {}, async open() { if (x.mode !== 18) throw new Error("no device"); x.open = true; },
    async close() { x.open = false; pending.forEach((no) => { x.cancelled++; no(new DOMException("The transfer was cancelled.", "AbortError")); }); pending.clear(); },
    async claimInterface(n) { if (n !== 2) throw new Error("no interface"); }, async clearHalt() { halted = false; x.clears++; },
    async controlTransferIn(s) { if (x.mode !== 18) throw new Error("The device was disconnected."); const b = new Uint8Array(32); b[1] = run ? run.state : 0; b[2] = run ? run.err : 0; return { status: "ok", data: new DataView(b.buffer) }; },
    async transferIn(ep, n) {
      if (x.inNow >= 32) throw new Error("busy: too many transfers pending");   // as macOS does (its own limit is higher, not measured)
      x.inNow++;
      try { await 0; return this.packet(n); } finally { x.inNow--; }
    },
    packet(n) {
      if (x.mode !== 18) throw new Error("The device was disconnected.");
      if (halted || !run || !run.rd) return { status: "stall" };
      const len = Math.min(65536, run.total - run.at);
      if (run.head) {
        run.cur = disk(run.sector, run.at, len); run.head = false; run.sent = 0;
        let a = 0, b = 0; const v = new DataView(run.cur.buffer);
        for (let i = 0; i < len; i += 4) { a = a + v.getUint32(i) >>> 0; b = b + a >>> 0; }
        const h = new DataView(new ArrayBuffer(32)); h.setUint32(0, 0x57583031);
        [1, run.seq, run.at, len, a, b, 0].forEach((w, i) => h.setUint32(4 + 4 * i, w, true));
        return { status: "ok", data: h };
      }
      const data = run.cur.slice(run.sent, run.sent + 64);      // the DN2's packets: each ends a transfer, whatever was asked
      if (data.length > n) return { status: "babble" };
      run.sent += data.length;
      if (run.sent < len) return { status: "ok", data: new DataView(data.buffer) };
      run.head = true; run.at += len; run.seq++; x.rblocks++;
      if (cfg.dropread && x.rblocks === cfg.dropread) { cfg.dropread = 0; drop(); setTimeout(x.put, 300); throw new Error("The device was disconnected."); }
      if (run.at >= run.total) run.state = 2;
      return { status: "ok", data: new DataView(data.buffer) };
    },
    async transferOut(ep, bytes) {
      if (x.mode !== 18) throw new Error("The device was disconnected.");
      if (halted || !run) return { status: "stall" };
      if (cfg.hang && x.blocks === cfg.hang && !x.hung) { x.hung = 1; return new Promise((_, no) => pending.add(no)); }
      const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (!run.head) { run.head = Uint8Array.from(bytes); return { status: "ok" }; }
      const h = new DataView(run.head.buffer), w = d.w; run.head = null;
      const at = w.raw.reduce((a, b) => a + b.length, 0), total = w.frames * (w.fmt === 1 ? 2 : 4);
      if (h.getUint32(0) !== 0x57583031 || h.getUint32(4, true) !== 1) return stall(1);
      if (h.getUint32(8, true) !== run.seq || h.getUint32(12, true) !== at || h.getUint32(16, true) !== bytes.length || at + bytes.length > total) return stall(2);
      let a = 0, b = 0; const pad = new Uint8Array(Math.ceil(bytes.length / 4) * 4); pad.set(bytes); const pv = new DataView(pad.buffer);
      if (x.bad && run.seq === 3) { x.bad--; pad[9] ^= 4; }
      for (let i = 0; i < pad.length; i += 4) { a = a + pv.getUint32(i) >>> 0; b = b + a >>> 0; }
      if (h.getUint32(20, true) !== a || h.getUint32(24, true) !== b) return stall(4);
      w.raw.push(Uint8Array.from(bytes)); run.seq++; x.blocks++;
      if (x.leave && x.blocks === x.leave) { x.leave = 0; drop(); if (!cfg.pull) setTimeout(x.put, 300); throw new Error("The device was disconnected."); }
      if (at + bytes.length === total) run.state = 2;
      if (cfg.slow) await new Promise((r) => setTimeout(r, cfg.slow > 1 ? cfg.slow : 60));
      return { status: "ok" };
    } };
  let granted = !!cfg.granted;
  Object.defineProperty(navigator, "usb", { value: { getDevices: async () => (granted && x.mode === 18 ? [dev] : []),
    requestDevice: async (o) => { x.asked++; x.active = navigator.userActivation.isActive; granted = true; return dev; } }, configurable: true });
})();`;

