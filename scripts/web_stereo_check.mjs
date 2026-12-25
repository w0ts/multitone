/**
 * Stereo samples in the manager: the page's sample code in node, then its Samples tab in a real headless Chrome against a
 * FAKE DN2 (its Web MIDI injected before the page's scripts) that answers Wishes' sample link as csrc/sampler/link.c and
 * lib.c do, once as a firmware that takes stereo and once as one that does not. Nothing here opens a MIDI port.
 *
 *   node scripts/web_stereo_check.mjs            the code alone
 *   node scripts/web_stereo_check.mjs SITE_URL   the page (SHOT=file.png: a picture of the tab too)
 *
 * Prints one JSON report; exits 1 if a check fails, 2 without Chrome.
 */
import { readFileSync, writeFileSync } from "node:fs";
import vm from "node:vm";
import { findChrome, openChrome } from "./web_cdp.mjs";
import { wavBytes } from "../site/manager/samplesback.js";
import { readLibrary } from "../site/manager/samples.js";
import { LINK } from "./web_fake_link.mjs";

const base = process.argv[2];
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
const done = (code) => { console.log(JSON.stringify({ base, checks }, null, 1)); process.exit(code ?? (checks.some((c) => !c.ok) ? 1 : 0)); };

// ---- the sample code, in node ----
const html = readFileSync(new URL("../site/parts/samples.html", import.meta.url), "utf8");
const DN2 = vm.runInThisContext(`(() => { ${html.match(/<script id="core">([\s\S]*?)<\/script>/)[1]}; return DN2; })()`);
const C = DN2.C;
const u8 = (a) => [...new Uint8Array(a.buffer, a.byteOffset, a.byteLength)];
const wav = (lr, bits = 16) => { const a = Uint8Array.from(wavBytes(Uint8Array.from(u8(Int16Array.from(lr.flat()))), lr[0].length === 2 ? 2 : 1, 44100 / 48000)); return bits === 16 ? a.buffer : null; };
const LR = Array.from({ length: 333 }, (_, i) => [((i * 977) % 60000) - 30000, ((i * 331) % 20000) - 10000]);
const st = DN2.readWav(wav(LR)), mono = DN2.readWav(wav(LR.map(([a]) => [a]))), twin = DN2.readWav(wav(LR.map(([a]) => [a, a])));
check("a stereo WAV: its two sides and its mono mix", st.L[5] === LR[5][0] / 32768 && st.R[5] === LR[5][1] / 32768 && Math.abs(st.frames[5] - (st.L[5] + st.R[5]) / 2) < 1e-7 && st.rate === 44100);
check("a mono WAV, and a stereo one with the same sides, have one side", !mono.L && !twin.L && twin.frames[7] === mono.frames[7]);
const bytes = DN2.libSample(st);
check("packed left then right, 4 bytes a frame", bytes.length === 4 * 333 && String([...bytes]) === String(u8(Int16Array.from(LR.flat()))));
check("the mix alone: 2 bytes a frame, as before", DN2.libSample({ frames: st.frames }).length === 666);
const hot = { frames: new Float32Array(2), L: Float32Array.from([2, 0.5]), R: Float32Array.from([-0.5, 1]) };
check("one gain for both sides", String([...new Int16Array(DN2.libSample(hot).buffer)]) === "32767,-8192,8192,16384");
check("a decoded file: both sides, its mix", (() => { const m = DN2.mixed([Float32Array.from([1, 0]), Float32Array.from([0, 1])]); return m.L[0] === 1 && m.R[1] === 1 && m.frames[0] === 0.5; })());
const pool = DN2.poolBytes([{ ...st, name: "ST", slices: [[0, 100, 0], [100, 333, 100]] }, { frames: mono.frames, rate: 48000, name: "MO", slices: [] }]);
const dv = new DataView(pool.buffer), at0 = dv.getUint32(8, true) - C.POOL_DDR, at1 = dv.getUint32(24, true) - C.POOL_DDR;
check("a project image: format 2 with its slices after 4 bytes a frame, the next sample after them",
  dv.getUint32(12, true) === 333 && dv.getUint32(20, true) === (2 | 2 << 8) && dv.getUint32(at0 + 1332 + 12, true) === 100 && at1 === at0 + DN2.itemBytes(333, 2, 2) && dv.getUint32(36, true) === 1);
check("BEGIN's format byte", DN2.libBegin(5, 1, 48000, "X", 2)[4] === 2 && DN2.libBegin(5, 1, 48000, "X")[4] === 1);
const w = new DataView(wavBytes(bytes, 2, 1).buffer);
check("read back: a two-channel WAV", w.getUint16(20, true) === 1 && w.getUint16(22, true) === 2 && w.getUint32(28, true) === 192000 && w.getUint16(32, true) === 4 && w.getUint16(34, true) === 16);
for (const stereo of [1, 0]) {
  const d = vm.runInThisContext(LINK)(stereo); d.full = true;
  const says = await DN2.takesStereo(async (cmd, p) => { const [s, r] = d.answer(cmd, [...p]); if (s) throw new Error(`command ${cmd}: refused`); return Uint8Array.from(r); });
  check(`the question to a ${stereo ? "stereo" : "mono"} firmware whose library is full: ${stereo ? "yes" : "no"}`, says === !!stereo, says);
}
for (const stereo of [1, 0]) for (const state of [2, 1]) {
  const d = vm.runInThisContext(LINK)(stereo); d.state = state;
  const call = async (cmd, p) => { const [s, r] = d.answer(cmd, [...p]); if (s) throw new Error(`command ${cmd}: ${["ok", "refused", "unknown command"][s]}`); return Uint8Array.from(r); };
  const says = await DN2.takesStereo(call);
  check(`the question to a ${stereo ? "stereo" : "mono"} firmware${state === 1 ? " with no library yet" : ""}: ${stereo ? "yes" : "no"}, nothing kept`,
    says === !!stereo && d.entries.length === 0 && d.w === null && String(d.begins) === (state === 2 ? "STEREO?/2" : ""), JSON.stringify([says, d.begins]));
  if (state === 2) {
    d.entries.push({ frames: 1000, fmt: 1, folder: 0, name: "MO" }, { frames: 1000, fmt: stereo ? 2 : 1, folder: 0, name: "ST" });
    const lib = await readLibrary({ dev: { proto: 10 }, call: async (c, p) => ({ payload: await call(c, p) }) });
    check(`the library's room, ${stereo ? "stereo" : "mono"} firmware`, lib.used === 2048 + (stereo ? 4096 : 2048) && lib.rows.length === 2, lib.used);
  }
}
if (!base) done();

// ---- the page ----
const chrome = findChrome();
if (!chrome) { console.log(JSON.stringify({ skip: "no Chrome", checks })); process.exit(2); }
const FAKE = `(() => {
  const d = window.__dn2 = (${LINK})(+(localStorage.getItem("fake.stereo") || 0));
  const hearers = new Set(); let handler = null;
  const port = (id, type) => ({ id, name: "Digitone II", type, state: "connected", connection: "open", open: async () => {}, close: async () => {},
    addEventListener(t, f) { if (t === "midimessage") hearers.add(f); }, removeEventListener(t, f) { hearers.delete(f); },
    set onmidimessage(f) { handler = f; }, get onmidimessage() { return handler; },
    send(b) {
      b = Uint8Array.from(b);
      if (b[4] !== 0x7D || b[5] !== 1) return;
      const m = DN2.unpack7(b.subarray(6, b.length - 1)), [s, r] = d.answer(m[2], [...m.slice(3)]);
      const data = Uint8Array.from([0xF0, 0, 0x20, 0x3C, 0x7D, 1, ...DN2.pack7(Uint8Array.from([m[0], m[1], m[2] | 0x80, s, ...r])), 0xF7]);
      setTimeout(() => { hearers.forEach((f) => f({ data })); if (handler) handler({ data }); }, 0);
    } });
  const i = port("in-dn2", "input"), o = port("out-dn2", "output");
  const access = { inputs: new Map([[i.id, i]]), outputs: new Map([[o.id, o]]), sysexEnabled: true, onstatechange: null, addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(navigator, "requestMIDIAccess", { value: async () => access, configurable: true });
  Object.defineProperty(navigator, "permissions", { value: { query: async () => ({ state: "granted" }) }, configurable: true });
})();`;
let b = null;
try {
  b = await openChrome(chrome);
  await b.inject(FAKE);
  const tick = "document.querySelector('#p-samples .keep-stereo')";
  for (const stereo of [1, 0]) {
    await b.navigate(base + "manager.html");
    await b.evaluate(`localStorage.setItem("fake.stereo", "${stereo}"); localStorage.removeItem("multitone.midi.auto"); localStorage.setItem("multitone.samples.sub", "lib")`);
    await b.reload();
    await b.click(".mtab[data-panel=samples]");
    const up = await b.waitFor("!!(window.WishesLink && window.WishesLink.dev && window.WishesLink.dev.lib)", 15000);
    const fw = stereo ? "stereo firmware" : "mono firmware";
    check(`${fw}: the sample link connects`, up, await b.evaluate("document.getElementById('devInfo')?.textContent"));
    const set = await b.waitFor(`${tick} && ${tick}.querySelector('input').checked === ${!!stereo} && ${tick}.querySelector('input').disabled === ${!stereo}
      && ${tick}.innerText.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(stereo ? "Keep stereo" : "Keep stereo (this firmware takes mono only)")}`, 4000);
    check(`${fw}: Keep stereo ${stereo ? "on" : "off, disabled, one reason"}`, set, await b.evaluate(`${tick}?.outerHTML`));
    check(`${fw}: nothing kept of the question`, await b.evaluate("window.__dn2.entries.length === 0"));
    // the project pool's own send: a stereo file, kept or mixed
    const load = `(async () => { const f = new File([Uint8Array.from(${JSON.stringify([...new Uint8Array(wav(LR))])})], "Wide Pad.wav"); return (await window.WishesPool.load([f])).length; })()`;
    const image = "[...window.__dn2.image.subarray(12, 24)].join()";
    check(`${fw}: a stereo file read`, (await b.evaluate(load)) === 1);
    const st0 = () => b.evaluate("(() => { const r = document.querySelector('#list tbody tr'); return [r.querySelectorAll('.tag[title=stereo]').length, r.querySelector('td.num:nth-last-child(2)').textContent].join() })()");
    const seen = await st0();
    check(`${fw}: ST beside its name ${stereo ? "shown" : "not shown"}`, seen.startsWith(stereo ? "1," : "0,"), seen);
    await b.evaluate("window.WishesPool.send()");
    check(`${fw}: sent as format ${stereo ? 2 : 1}`, (await b.evaluate("window.__dn2.image[20]")) === (stereo ? 2 : 1), await b.evaluate(image));
    if (stereo) {
      await b.evaluate("window.WishesLink.keepStereo(false)");
      check("the tick off: the list shows the mono mix", (await st0()).startsWith("0,"));
      await b.evaluate("window.WishesPool.send()");
      check("the tick off: sent as format 1", (await b.evaluate("window.__dn2.image[20]")) === 1);
      await b.evaluate("window.WishesLink.keepStereo(true)");
    }
    // the +Drive library: a file dropped on it
    await b.evaluate(`(() => { const dt = new DataTransfer();
      DataTransferItem.prototype.webkitGetAsEntry = function () { const f = this.getAsFile(); return { isFile: true, name: f.name, file: (ok) => ok(f) }; };   /* (a script's own files have none) */
      dt.items.add(new File([Uint8Array.from(${JSON.stringify([...new Uint8Array(wav(LR))])})], "Wide Pad.wav"));
      document.querySelector("#p-samples .pane.device").dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })); })()`);
    const kept = await b.waitFor("window.__dn2.entries.length === 1", 8000);
    const got = await b.evaluate("(() => { const e = window.__dn2.entries[0]; return e ? [e.fmt, e.frames, e.data.length].join() : '' })()");
    check(`${fw}: a file dropped on the library goes as format ${stereo ? 2 : 1}`, kept && got === (stereo ? "2,333,1332" : "1,333,666"), got);
    await b.waitFor("/1 of 1 sent/.test(document.querySelector('#p-samples').innerText)", 8000);     // (read again after the send)
    await b.evaluate("document.querySelector('#p-samples .pane.device tr.folder .tw').click()");
    const line = await b.evaluate("[...document.querySelectorAll('#p-samples .pane.device tr:not(.folder)')].map((r) => r.innerText.replace(/\\s+/g, ' ').trim()).filter((t) => /WIDE/.test(t)).join('|')");
    check(`${fw}: its row${stereo ? " says ST, its size doubled" : ""}`, stereo ? /^WIDE PAD ?ST 1\.3/.test(line) : /^WIDE PAD 666 B/.test(line), line);
    if (stereo && process.env.SHOT) writeFileSync(process.env.SHOT, await b.shot(false));
    if (!stereo && process.env.SHOT) writeFileSync(process.env.SHOT.replace(".png", "-mono.png"), await b.shot(false));
  }
  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
} catch (e) {
  check("the run", false, e instanceof Error ? e.stack : String(e));
} finally {
  if (b) await b.close();
}
done();
