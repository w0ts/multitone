/**
 * Fast transfer over many samples, against the fake DN2 of web_fake_fast.mjs, in a real headless Chrome: the "still here" sent
 * whatever the samples' size, the mode or the connection lost on the way, the failures listed, nothing sent twice.
 * (The User's send, 2026-12-25: 420 files, the mode left after 170, the other 186 failed without a reason on the page.)
 * Nothing opens a MIDI port or a USB device.   node scripts/web_fast_many_check.mjs SITE_URL
 */
import { findChrome, openChrome } from "./web_cdp.mjs";
import { FAKE } from "./web_fake_fast.mjs";

const base = process.argv[2], checks = [], chrome = findChrome();
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
if (!base || !chrome) { console.log(JSON.stringify({ skip: base ? "no Chrome" : "usage: SITE_URL", checks })); process.exit(2); }

const N = 8, FRAMES = 250000;
const DROP = (bad) => `(async () => {
  const { wavBytes } = await import("/manager/samplesback.js");
  const dt = new DataTransfer(); window.__pcm = [];
  DataTransferItem.prototype.webkitGetAsEntry = function () { const f = this.getAsFile(); return { isFile: true, name: f.name, file: (ok) => ok(f) }; };
  for (let n = 0; n < ${N}; n++) {
    const pcm = new Int16Array(2 * ${FRAMES}); for (let i = 0; i < pcm.length; i++) pcm[i] = (i * (977 + n)) % 20000 - 10000;
    const b = new Uint8Array(pcm.buffer); window.__pcm.push(b);
    dt.items.add(new File([${bad} === n ? new Uint8Array(5000) : wavBytes(b, 2, 1)], "S" + n + ".wav"));
  }
  document.querySelector("#p-samples .pane.device").dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })); })()`;
// every entry once, in order, byte for byte
const SAME = `(() => { const es = window.__dn2.entries; return es.length === ${N} && es.every((e, n) => e.name === "S" + n && e.data.length === window.__pcm[n].length && window.__pcm[n].every((v, i) => v === e.data[i])); })()`;
const LINE = "([...document.querySelectorAll('#p-samples .note')].map((n) => n.textContent).find((t) => /\\d of \\d sent/.test(t)) || '')";
const DLG = "document.getElementById('mgrDlg').open && document.getElementById('mgrDlgBody').innerText";
let b = null;
try {
  b = await openChrome(chrome);
  await b.inject(FAKE);
  const start = async (cfg, bad = -1) => {
    await b.navigate(base + "manager.html");
    await b.evaluate(`localStorage.setItem("fake.fast", ${JSON.stringify(JSON.stringify({ granted: true, ...cfg }))}); localStorage.removeItem("multitone.midi.auto"); localStorage.setItem("multitone.samples.sub", "lib")`);
    await b.reload();
    await b.click(".mtab[data-panel=samples]");
    await b.waitFor("window.WishesLink?.dev?.lib && window.MultitoneFw && document.querySelector('#p-samples .pane.device') && /samples? in/.test(document.querySelector('#p-samples').innerText.replace('of 2,048 ', ''))", 15000);
    await b.evaluate(DROP(bad));
  };
  // (writes: the page's stereo question at each connection is one; a sample by MIDI would be 2,000)
  const x = () => b.evaluate("({ ...window.__x, put: 0, writes: window.__dn2.asked.filter((c) => c === 19).length, entries: window.__dn2.entries.length })");
  const end = (ms = 25000) => b.waitFor(LINE, ms);

  const part = process.argv[3];
  if (part === "keep") {
    await start({ fastclock: 1, slow: 300 });
    const line = await end(), s = await x();
    check("many short samples: the page keeps saying it is still here", s.reads >= 3 && s.switches.length === 2, `${s.reads} ${line}`);
    check("all there, byte for byte", await b.evaluate(SAME), line);
    await start({}, 2);
    const l2 = await end(), list = await b.evaluate("(() => { const d = document.querySelector('#p-samples [data-failed]'); return d && d.offsetHeight > 0 && d.textContent; })()");
    check("a file that cannot be read: the rest sent, it is listed with its reason", /^7 of 8 sent, 1 failed \(listed below\)/.test(l2) && /S2\.wav: \S/.test(list), `${l2} | ${list}`);
    await b.evaluate(DROP(-1));
    const l3 = await b.waitFor(`/there already/.test(${LINE}) && ${LINE}`, 20000), s3 = await x();
    check("sent again: only the missing one goes", /^1 of 8 sent, 7 there already/.test(l3) && s3.entries === 8, l3);
  } else if (part === "stalled") {
    // 2026-12-28: an earlier page's error left the DN2's endpoint stalled (a reload): the page starts on a fresh pipe
    await start({ halted: 1 });
    const line = await end(), s = await x();
    check("an endpoint left stalled: a fresh pipe at open, nothing tried twice", (await b.evaluate(SAME)) && s.clears >= 1 && s.stops === 0
      && /^8 of 8 sent by fast transfer/.test(line), `${line} clears ${s.clears} stops ${s.stops}`);
  } else if (part === "read") {
    // 2026-12-28, the User: fast mode for the big things, samples read back. readfast.js's job as the Backup and Projects
    // tabs run it: fast transfer on, 300 sectors as USB blocks, off; then a drop inside a read: connected again, read whole
    const READ = (n) => `(async () => {
      const S = await import("/manager/samplesback.js"), R = await import("/manager/readfast.js"), ctx = window.MultitoneManagerCtx;
      const r = await R.readbackJob(ctx, "Reading back", () => S.readSectors(ctx.link(), 0x700000, ${n}));
      const want = (i) => (31 * (0x700000 + (i >> 9)) + 7 * (i & 511)) & 255;
      return { ok: !!r && r.result.length === 512 * ${n} && r.result.every((v, i) => v === want(i)), note: r?.note, n: r?.result?.length };
    })()`;
    const settled = async () => { await end(); await b.waitFor("window.__x.mode === 5 && window.__x.switches.length >= 2", 15000); await new Promise((ok) => setTimeout(ok, 2000)); };
    await start({});
    await settled();
    let r = await b.evaluate(READ(300)), s = await x();
    check("read back: 300 sectors by fast transfer, byte for byte, the mode on and off again", r.ok && !r.note && String(s.readsAsked) === `${0x700000},300`
      && s.switches.slice(-2).join() === "18,5", `${JSON.stringify(r)} ${JSON.stringify(s.readsAsked)} ${s.switches}`);
    await start({ dropread: 3 });
    await settled();
    const before = (await x()).readsAsked.length;
    r = await b.evaluate(READ(600)); s = await x();
    check("read back: the DN2 leaves the mode inside a read: connected again, the same read whole, nothing by MIDI", r.ok && !r.note && s.left === 1
      && s.readsAsked.length === before + 2, `${JSON.stringify(r)} ${JSON.stringify(s.readsAsked)} left ${s.left}`);
  } else if (part === "hang") {
    // 2026-12-28: the DN2 stops taking blocks (WebUSB has no timeout): the page asks the DN2, gives the connection up, opens it
    // again and goes on with the same sample
    await start({ hang: 30, fastwait: 1 });
    const line = await end(40000), s = await x();
    check("the DN2 stops taking blocks: the page does not hang, it reconnects and goes on", (await b.evaluate(SAME)) && s.hung === 1 && s.cancelled >= 1
      && s.writes < 5 && /^8 of 8 sent by fast transfer/.test(line), `${line} cancelled ${s.cancelled} stops ${s.stops}`);
  } else {
    await start({ leave: 60 });
    let line = await end(), s = await x();
    check("the DN2 leaves the mode by itself: turned on again, everything there once", (await b.evaluate(SAME)) && s.left === 1 && String(s.switches) === "18,18,5" && s.writes < 5 && /^8 of 8 sent by fast transfer/.test(line), `${line} ${s.switches} ${await b.evaluate("JSON.stringify(window.__dn2.entries.map((e, n) => [e.name, e.fmt, e.data.length, window.__pcm[n]?.length, window.__pcm[n]?.findIndex((v, i) => v !== e.data[i])]))")}`);

    await start({ leave: 60, pull: 1 });
    const said = await b.waitFor(DLG, 25000);
    check("the connection gone: the page asks to turn fast transfer on again", /not connected/.test(said) && /send the other \d/.test(said), said);
    await b.evaluate("window.__x.put()");
    await b.waitFor("window.WishesLink?.dev", 10000);
    await b.click("#mgrDlg button[value=yes]");
    line = await end(); s = await x();
    check("back and OK: it goes on, everything there once, nothing by MIDI", (await b.evaluate(SAME)) && s.writes < 5 && /^8 of 8 sent by fast transfer/.test(line), line);
  }
  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
} catch (e) {
  check("the run", false, e instanceof Error ? e.stack : String(e));
} finally {
  if (b) await b.close();
}
console.log(JSON.stringify({ base, checks }, null, 1));
process.exit(checks.some((c) => !c.ok) ? 1 : 0);
