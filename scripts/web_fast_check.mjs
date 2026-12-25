/**
 * Fast transfer (site/manager/fastlink.js) in the Samples tab, in a real headless Chrome against a FAKE DN2: its Web MIDI and
 * WebUSB injected before the page's scripts. The fake keeps the firmware's rules (csrc/usbfs/usbtmp.c, usbxfer.c): a switch
 * refused for 2 s after a message with the pause bit, the ports gone and back at a switch, blocks checked and in order.
 * Nothing here opens a MIDI port or a USB device.   node scripts/web_fast_check.mjs SITE_URL
 *
 * Prints one JSON report; exits 1 if a check fails, 2 without Chrome.
 */
import { findChrome, openChrome } from "./web_cdp.mjs";
import { LINK } from "./web_fake_link.mjs";

const base = process.argv[2], checks = [], chrome = findChrome();
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
if (!base || !chrome) { console.log(JSON.stringify({ skip: base ? "no Chrome" : "usage: SITE_URL", checks })); process.exit(2); }

// localStorage "fake.fast": {old: no USB TRANSFER, granted: the device chosen before, bad: blocks damaged on the way, busy: a reason}
const FAKE = `(() => {
  const cfg = JSON.parse(localStorage.getItem("fake.fast") || "{}");
  const d = window.__dn2 = (${LINK})(1), x = window.__x = { mode: 5, cut: 0, switches: [], refused: [], blocks: 0, asked: 0, held: false, bad: cfg.bad || 0, stops: 0, busy: cfg.busy || 0 };
  let flagged = -1e9, moving = false, run = null, halted = false;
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
  const own = d.answer;
  d.answer = (cmd, p, flag) => {
    if (cmd === 87 && cfg.old === 2) return [2, []];
    if (cmd === 87) {
      d.asked.push(87);
      if (p[0] === 0) return [0, state(0)];
      const why = x.busy || (performance.now() - flagged < 2000 ? 8 : 0);
      if (why) { x.refused.push(why); return [4, state(why)]; }
      if (d.w) { x.refused.push(5); return [4, state(5)]; }
      if (p[0] === 1) x.lease = p[3] << 8 | p[4];
      move(p[0] === 1 ? p[1] : 5);
      return [0, state(0)];
    }
    if (cmd === 101) {
      if (p[0] === 1) { if (x.mode !== 18 || !d.w || d.w.data.length) return [4, []]; run = { state: 1, err: 0, seq: 0, head: null }; d.w.raw = []; return [0, []]; }
      if (p[0] === 2) { x.stops++; run = null; d.w = null; return [0, []]; }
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
  const dev = { vendorId: 0x1935, productId: 0x5758, configuration: {}, async open() { if (x.mode !== 18) throw new Error("no device"); x.open = true; }, async close() { x.open = false; },
    async claimInterface(n) { if (n !== 2) throw new Error("no interface"); }, async clearHalt() { halted = false; },
    async controlTransferIn(s) { const b = new Uint8Array(32); b[1] = run ? run.state : 0; b[2] = run ? run.err : 0; return { status: "ok", data: new DataView(b.buffer) }; },
    async transferOut(ep, bytes) {
      if (halted || !run) return { status: "stall" };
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
      if (at + bytes.length === total) run.state = 2;
      if (cfg.slow) await new Promise((r) => setTimeout(r, 60));
      return { status: "ok" };
    } };
  let granted = !!cfg.granted;
  Object.defineProperty(navigator, "usb", { value: { getDevices: async () => (granted && x.mode === 18 ? [dev] : []),
    requestDevice: async (o) => { x.asked++; x.active = navigator.userActivation.isActive; granted = true; return dev; } }, configurable: true });
})();`;

// a stereo file: FRAMES frames, both sides different
const DROP = (frames) => `(async () => {
  const { wavBytes } = await import("/manager/samplesback.js");
  const pcm = new Int16Array(2 * ${frames}); for (let i = 0; i < pcm.length; i++) pcm[i] = (i * (i & 1 ? 331 : 977)) % 20000 - 10000;
  window.__pcm = new Uint8Array(pcm.buffer);
  const dt = new DataTransfer();
  DataTransferItem.prototype.webkitGetAsEntry = function () { const f = this.getAsFile(); return { isFile: true, name: f.name, file: (ok) => ok(f) }; };
  dt.items.add(new File([wavBytes(window.__pcm, 2, 1)], "Long Pad.wav"));
  document.querySelector("#p-samples .pane.device").dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })); })()`;
const SAME = "(() => { const e = window.__dn2.entries[0], w = window.__pcm; return !!e && e.fmt === 2 && e.data.length === w.length && w.every((v, i) => v === e.data[i]); })()";
const LINE = "[...document.querySelectorAll('#p-samples .note')].map((n) => n.textContent).find((t) => /sent|stopped/.test(t)) || ''";
let b = null;
try {
  b = await openChrome(chrome);
  await b.inject(FAKE);
  const start = async (cfg, frames) => {
    await b.navigate(base + "manager.html");
    await b.evaluate(`localStorage.setItem("fake.fast", ${JSON.stringify(JSON.stringify(cfg))}); localStorage.removeItem("multitone.midi.auto"); localStorage.setItem("multitone.samples.sub", "lib")`);
    await b.reload();
    await b.click(".mtab[data-panel=samples]");
    await b.waitFor("window.WishesLink?.dev?.lib && window.MultitoneFw && document.querySelector('#p-samples .pane.device') && /samples? in/.test(document.querySelector('#p-samples').innerText.replace('of 2,048 ', ''))", 15000);
    await b.evaluate("window.__x.held = false; window.__dn2.asked.length = 0");
    await b.evaluate(DROP(frames));
  };
  const answer = async (yes) => { const up = await b.waitFor("document.getElementById('mgrDlg').open", 8000); await b.click(`#mgrDlg button[value=${yes ? "yes" : "no"}]`); return up; };
  const end = (ms = 30000) => b.waitFor(`/\\d of \\d sent/.test(${LINE}) && ${LINE}`, ms);
  const x = () => b.evaluate("({ ...window.__x, writes: window.__dn2.asked.filter((c) => c === 19).length, entries: window.__dn2.entries.length })");
  const BIG = 800001;

  await start({}, BIG);
  check("the first time: the page asks before the browser's own list", await answer(true));
  let line = await end(), s = await x();
  check("sent as blocks: both sides byte for byte, no sample message by MIDI", (await b.evaluate(SAME)) && s.writes === 0 && s.blocks === 49, JSON.stringify(s));
  check("the browser's list opened by the click", s.asked === 1 && s.active);
  check("there and back: USB TRANSFER, then the mode before", String(s.switches) === "18,5" && s.mode === 5 && s.open === false, String(s.switches));
  check("a lease, so the DN2 comes back by itself if the page goes", s.lease === 60);
  check("no message while the DN2 was off the USB", s.cut === 0, s.cut);
  check("the engine held while it sent; the way back waited for it", s.held && s.refused.every((r) => r === 8) && s.refused.length > 0, String(s.refused));
  check("the last line says it, with its speed", /^1 of 1 sent by fast transfer, [\d.]+ MB\/s\.$/.test(line), line);

  await start({ granted: true, bad: 1 }, BIG);
  line = await end(); s = await x();
  check("chosen before: nothing asked", s.asked === 0 && !(await b.evaluate("document.getElementById('mgrDlg').open")));
  check("a damaged block: the sample sent again, whole", (await b.evaluate(SAME)) && s.stops === 1 && s.entries === 1, `${line} ${JSON.stringify(s)}`);

  await start({ granted: true, bad: 2 }, BIG);
  line = await end(); s = await x();
  check("damaged twice: failed, nothing kept, back in its mode", /^0 of 1 sent, 1 failed/.test(line) && s.entries === 0 && s.mode === 5, line);

  await start({ granted: true, slow: 1 }, BIG);
  await b.waitFor("window.__x.blocks > 4", 10000);
  await b.evaluate("[...document.querySelectorAll('#p-samples button')].find((e) => e.textContent === 'Stop').click()");
  line = await end(); s = await x();
  check("Stop inside a sample: ended there, nothing kept, back in its mode", /^0 of 1 sent, stopped\.$/.test(line) && s.entries === 0 && s.blocks < 49 && s.mode === 5, `${line} ${s.blocks}`);

  await start({ granted: true }, 5000);
  line = await end(); s = await x();
  check("a small send: by MIDI, no switch", (await b.evaluate(SAME)) && s.switches.length === 0 && s.writes > 0 && line === "1 of 1 sent.", line);

  for (const [cfg, want, name] of [[{ old: 1 }, /By MIDI: this firmware has no fast transfer\./, "a firmware that does not offer it"], [{ old: 2 }, /By MIDI: this firmware has no fast transfer\./, "a firmware without the command"],
    [{ busy: 10 }, /By MIDI: a program is using the DN2's USB audio\./, "USB audio in use"]]) {
    await start(cfg, 600000);
    line = await end(60000); s = await x();
    check(`${name}: sent by MIDI, the reason said`, (await b.evaluate(SAME)) && want.test(line) && s.switches.length === 0, line);
  }
  // USB audio in use: said before anything is sent, asked before a long send by MIDI, gone once the audio stops
  const NOTE = "(() => { const n = document.querySelector('#p-samples [data-notice=usb-audio]'); return !!n && n.offsetHeight > 0 && n.textContent; })()";
  const STATUS = "[...document.querySelectorAll('#p-samples .note')].map((n) => n.textContent).find((t) => /Nothing sent/.test(t)) || ''";
  await start({ busy: 9, granted: true }, 2200000);
  const asked = await b.waitFor("document.getElementById('mgrDlg').open && document.getElementById('mgrDlgBody').innerText", 8000);
  check("a long send with USB audio in use: asked first, with the reason and the time", /streaming audio over USB/.test(asked) && /Overbridge/.test(asked) && /about 1 minutes?\b/.test(asked), asked);
  await b.click("#mgrDlg button[value=no]");
  line = await b.waitFor(`${STATUS}`, 5000); s = await x();
  check("Cancel there: nothing sent, no switch", /^Nothing sent: /.test(line) && s.writes === 0 && s.entries === 0 && s.switches.length === 0, line);
  const note = await b.waitFor(NOTE, 5000);
  check("the notice says what to stop", /USB audio is in use/.test(note) && /Overbridge/.test(note) && /sound output/.test(note), note);
  await b.evaluate("window.__x.busy = 0");
  check("the audio stopped: the notice goes by itself", await b.waitFor(`!${NOTE}`, 8000));
  await b.evaluate(DROP(BIG));
  line = await end(); s = await x();
  check("... and the next send is fast", /by fast transfer/.test(line) && String(s.switches) === "18,5", line);

  await start({}, 600000);
  await answer(false);
  line = await end(60000); s = await x();
  check("Cancel: the DN2 back in its mode, sent by MIDI", (await b.evaluate(SAME)) && String(s.switches) === "18,5" && s.writes > 0 && /By MIDI: not allowed in the browser\./.test(line), line);
  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
} catch (e) {
  check("the run", false, e instanceof Error ? e.stack : String(e));
} finally {
  if (b) await b.close();
}
console.log(JSON.stringify({ base, checks }, null, 1));
process.exit(checks.some((c) => !c.ok) ? 1 : 0);
