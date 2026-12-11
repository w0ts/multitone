/**
 * The shared components' mount APIs (docs/embedding.md), in a real headless Chrome (scripts/web_cdp.mjs) against the
 * laid-out site: the flasher (multitone-flash.js; the Manager's Firmwares tab), the installer (installer.html) and the manager
 * (multitone-manager.js). Every MIDI access below is a FAKE MIDIAccess made in the page: a pretend Digitone II that
 * answers Ping/SoftwareVersion and, as asked, Multitone's 7D 03 INFO. Nothing here opens a MIDI port, and the browser
 * is never granted MIDI.
 *
 *   node scripts/web_components_check.mjs SITE_URL
 *
 * The flasher: what may be flashed (a Multitone stage 1 only; a Wishes build and anything else to the +Drive only) and
 * the defaults (Multitone answers: the +Drive; a guest runs: Flash refused; no Multitone: no +Drive), setImage,
 * flags.drive, flags.flash (the Firmwares tab: none), pick. The installer: an empty multitone.json says there is no cleared build and keeps
 * Build off; a file that is not stock 1.12 is refused. The manager: flags.firmware, no Samples without samples, base,
 * show(). Prints one JSON report and exits 1 if a check fails, 2 if there is no Chrome.
 */
import { findChrome, openChrome } from "./web_cdp.mjs";

const base = process.argv[2];
const checks = [];
const check = (name, ok, detail = "") => { checks.push({ name, ok: !!ok, detail: String(detail) }); if (process.env.CHECK_TRACE) console.error((ok ? "ok   " : "FAIL ") + name); };
const chrome = findChrome();
if (!base || !chrome) {
  console.log(JSON.stringify({ skip: !base ? "usage: SITE_URL" : "no Chrome", checks }));
  process.exit(2);
}

// a Digitone II OS file of N data packets, as scripts/web_flash_check.mjs makes it (page-side source)
const MAKE_IMAGE = `(n) => {
  const seq0 = 242, base = 0x10, transport = 0x15;
  const three = (v) => [(v >> 14) & 0x7f, (v >> 7) & 0x7f, v & 0x7f];
  const ctl = (kind) => [0xf0, 0x00, 0x20, 0x3c, transport, 0x00, 0x7f, kind, base, ...three(seq0), ...three(n), 0xf7];
  const out = [...ctl(1)];
  let x = 1;
  for (let k = 0; k < n; k++) {
    const p = [0xf0, 0x00, 0x20, 0x3c, transport, 0x00, 0x7e, ...three(seq0 + k)];
    for (let i = 0; i < 116; i++) { x = (x * 1103515245 + 12345) >>> 0; p.push((x >>> 16) & 0x7f); }
    let acc = 0;
    for (let i = 0; i < 119; i++) acc += p[7 + i] ^ ((base + i) & 0xff);
    p.push((base + acc) & 0x7f, 0xf7);
    out.push(...p);
  }
  out.push(...ctl(2));
  return Uint8Array.from(out);
}`;
// a pretend Digitone II on OS 1.12: MODE "none" (no Multitone receiver), "mt" (it answers, not a guest), "guest"
const FAKE_DN2 = `(mode) => {
  const F = MultitoneFlash, W = MultitoneFw, ascii = (s) => Array.from(s, (c) => c.charCodeAt(0));
  const be = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
  const ls = new Set();
  const port = (extra) => Object.assign({ name: "Digitone II", state: "connected" }, extra);
  const input = port({ addEventListener(t, f) { if (t === "midimessage") ls.add(f); }, removeEventListener(t, f) { ls.delete(f); } });
  const reply = (b) => setTimeout(() => ls.forEach((f) => f({ data: Uint8Array.from(b) })), 2);
  const output = port({ send(raw) {
    const b = Uint8Array.from(raw);
    if (b[4] === 0x10) {
      const q = F.parse(b);
      let p = null;
      if (q.op === 0x01) p = [0x2B, 3, 0x50, 0x51, 0x52, ...ascii("Digitone II"), 0];
      if (q.op === 0x02) p = [...ascii("0062"), 0, ...ascii("1.12"), 0];
      if (p) reply([0xF0, 0, 0x20, 0x3C, 0x10, 0, ...F.encode87([0, 1, q.seq >> 8, q.seq & 255, q.op | 0x80, ...p]), 0xF7]);
    } else if (b[4] === 0x7D && b[5] === 0x03 && mode !== "none") {
      const q = W.unpack7(b.subarray(6, b.length - 1));
      const data = q[2] === 1 ? [2, 0, 0, 0, 0, 0, 0, mode === "guest" ? 1 : 0, 63, 0, 0].flatMap(be) : q[2] === 7 ? new Array(128).fill(0) : [];
      reply([...W.HEADER, ...W.pack7([q[0], q[1], q[2] | 0x80, q[2] === 1 || q[2] === 7 ? 0 : 2, ...data]), 0xF7]);
    }
  } });
  return { inputs: new Map([["in", input]]), outputs: new Map([["out", output]]), addEventListener() {}, removeEventListener() {} };
}`;

let b = null;
try {
  b = await openChrome(chrome);
  // the Manager's Firmwares tab: the shared flasher showing only the slot panel (its own Install box), no file box, no targets
  await b.navigate(base + "manager.html");
  await b.click(".mtab[data-panel=firmware]");
  check("manager.html: the Firmwares tab is the slot panel alone (no file box, no target choice, no Flash)", await b.waitFor(
    "!!document.querySelector('#mtPanel.mfl') && document.querySelector('#mtPanel [data-r=filebox]').hidden && document.querySelector('#mtPanel [data-r=targets]').hidden && document.querySelector('#mtPanel [data-r=tFlashBox]').hidden", 4000));
  check("no global header inside the component", await b.evaluate("!document.querySelector('#mtPanel header, #mtPanel nav')"));

  // setImage on a mount of its own (no MIDI asked: nothing connects)
  await b.evaluate(`(() => { const d = document.createElement('div'); d.id = 'fSet'; document.querySelector('main').append(d);
    window.fSet = MultitoneFlash.mount(d, { midi: () => Promise.reject(new Error("no MIDI in this check")) }); })()`);
  const P = "window.fSet";
  const img = await b.evaluate(`(async () => { const r = await ${P}.setImage((${MAKE_IMAGE})(40), "test.syx"); return r.ok + " " + r.packets + " " + r.kind; })()`);
  check("setImage: an OS file of 40 packets, checked; not one the site lists", img === "true 40 other", img);
  check("another file: Flash off, it goes to the +Drive", await b.evaluate(`(() => { const s = ${P}.state(); return !s.rules.flash && s.target === "drive"; })()`));
  const bad = await b.evaluate(`(async () => (await ${P}.setImage(new Uint8Array([1, 2, 3]), "bad.syx")).ok)()`);
  check("setImage: a broken file is refused", bad === false);

  // the defaults, with a pretend DN2: mount(id, mode, wishes) -> a flasher that takes the synthetic file as a Wishes build or not
  const mountFake = (id, mode, wishes, extra = "{}") => b.evaluate(`(async () => {
    const d = document.createElement('div'); d.id = '${id}'; document.querySelector('main').append(d);
    const f = MultitoneFlash.mount(d, Object.assign({ midi: (${FAKE_DN2})('${mode}'), verify: async () => ${wishes ? "'a test Wishes build'" : "false"}, confirm: () => false }, ${extra}));
    window['${id}'] = f;
    await f.setImage((${MAKE_IMAGE})(12), 'x.syx');
    await f.connect();
    return JSON.stringify(f.state());
  })()`);
  const st = (id) => `window['${id}'].state()`;
  const q = (id, sel) => `document.querySelector('#${id} ${sel}')`;

  // (the User, 2026-11-25: "we dont offer to flash wishes, only to drive+") a Wishes build is never flashed
  let s = JSON.parse(await mountFake("fNone", "none", true));
  check("no Multitone, a Wishes build: not flashed, no +Drive (install Multitone first)",
    s.mt && !s.mt.present && !s.rules.flash && !s.rules.drive && await b.evaluate(`${q("fNone", "[data-r=tDrive]")}.disabled
    && /Only Multitone \\(stage 1\\) is flashed/.test(${q("fNone", "[data-r=why]")}.textContent)`), JSON.stringify(s));
  await b.click("#fNone [data-r=risk]");
  check("... and Flash stays off with the risks ticked", await b.evaluate(`${q("fNone", "[data-r=go]")}.disabled`));

  s = JSON.parse(await mountFake("fMt", "mt", true));
  check("Multitone answers, a Wishes build: Send to the +Drive", s.mt && s.mt.present && !s.mt.guest && s.target === "drive" && !s.rules.flash, JSON.stringify(s));
  check("Multitone answers: the slot panel mounts", await b.waitFor(`!!${q("fMt", "[data-r=fwPanel].mtp [data-r=slots]")}`, 3000));
  await b.evaluate(`window.fMt.target('flash')`);
  check("... Flash cannot be chosen for it", await b.evaluate(`window.fMt.state().target === 'drive' && ${q("fMt", "[data-r=tFlashBox]")}.classList.contains('off')`));

  s = JSON.parse(await mountFake("fGuest", "guest", true));
  await b.evaluate(`window.fGuest.target('flash')`);
  await b.click("#fGuest [data-r=risk]");
  check("a guest runs: Flash off, the +Drive", s.mt.guest && !s.rules.flash && s.target === "drive" && await b.evaluate(`${q("fGuest", "[data-r=go]")}.disabled`), JSON.stringify(s));

  s = JSON.parse(await mountFake("fOther", "mt", false));
  check("Multitone answers, another firmware: the +Drive only", s.kind === "other" && !s.rules.flash && s.target === "drive", JSON.stringify(s));

  s = JSON.parse(await mountFake("fNoDrive", "mt", true, "{ flags: { drive: false }, pick: false }"));
  check("flags.drive false: no target (b), nothing flashable but a stage 1; pick false: no file picker", s.target === "flash" && await b.evaluate(`${q("fNoDrive", "[data-r=tDriveBox]")}.hidden
    && ${q("fNoDrive", "[data-r=filebox]")}.hidden && window.fNoDrive.target('drive') === false && ${q("fNoDrive", "[data-r=go]")}.disabled`), JSON.stringify(s));

  s = JSON.parse(await mountFake("fNoFlash", "mt", true, "{ flags: { flash: false } }"));
  check("flags.flash false (the Firmwares tab): no Flash target, the +Drive", s.target === "drive" && await b.evaluate(`${q("fNoFlash", "[data-r=tFlashBox]")}.hidden && ${q("fNoFlash", "[data-r=flash]")}.hidden`), JSON.stringify(s));

  // no flasher still busy (a busy one asks before the page unloads, which would hold the navigation)
  check("every flasher idle", await b.waitFor("!['fMt', 'fGuest', 'fOther', 'fNone', 'fNoDrive', 'fNoFlash'].some((k) => window[k] && window[k].busy)", 8000));
  // the installer: installing Multitone only, its own flasher (no picker, no +Drive)
  await b.navigate(base + "installer.html");
  // the newest cleared build (multitone.json's first) is named with its sha256; Build stays off until stock 1.12 is given
  const newest = await b.evaluate(`(async () => (await (await fetch('multitone.json', { cache: 'no-cache' })).json())[0] || null)()`);
  const relText = newest ? `Multitone ${newest.version}: the build must come out as ${newest.sha256.slice(0, 16)}…, the cleared file.` : "No cleared Multitone build yet.";
  check("installer: the newest cleared build named, Build off without stock 1.12", await b.waitFor(`!!window.multitoneInstaller
    && document.querySelector('#installer [data-r=release]').textContent === ${JSON.stringify(relText)}
    && document.querySelector('#installer [data-r=build]').disabled`, 3000), relText);
  const sc = await b.evaluate(`(async () => (await window.multitoneInstaller.setStock(new Uint8Array([1, 2, 3]), "x.syx")).join("; "))()`);
  check("installer: a file that is not stock 1.12 is refused", /not Elektron's Digitone II OS 1\.12/.test(sc), sc);
  check("installer: its flasher takes no picked file and has no +Drive target", await b.evaluate("document.querySelector('#flasher [data-r=filebox]').hidden && document.querySelector('#flasher [data-r=tDriveBox]').hidden"));
  // the host API (the Wishes builder): a stock file handed over at mount, the state reported
  const api = await b.evaluate(`(async () => {
    const d = document.createElement('div'); document.querySelector('main').append(d);
    const fd = document.createElement('div'); document.querySelector('main').append(fd);
    const seen = [];
    const ins = MultitoneInstall.mount(d, { flasherEl: fd, cleared: [], stock: { bytes: new Uint8Array([1, 2, 3]), name: 'not-stock.syx' },
      onState: (s) => seen.push(s.step + ':' + s.ok) });
    for (let i = 0; i < 40 && !seen.some((x) => x.startsWith('stock:')); i++) await new Promise((r) => setTimeout(r, 50));
    return { seen, build: ins.build(), state: ins.state(), api: typeof ins.build === 'function' && typeof ins.state === 'function' };
  })()`);
  check("installer API: the host's stock file is checked at mount, the state reported; no cleared build: blocked, build() refuses",
    api.api && api.seen.includes('blocked:false') && api.seen.includes('stock:false') && api.build === false, JSON.stringify(api));
  check("installer: the recovery route is linked", await b.evaluate("!!document.querySelector('a[href=\"https://github.com/w0ts/dn2-wishes/blob/main/docs/guides/process/flashing.md\"]')"));
  // a picked file is remembered only when it is the right one; Forget drops what is shown (the User, 2026-11-27)
  const kept = await b.evaluate(`(async () => {
    const pick = async (el, bytes, name) => { const dt = new DataTransfer(); dt.items.add(new File([bytes], name));
      const f = el.querySelector('[data-r=file]'); f.files = dt.files; f.dispatchEvent(new Event('change')); await new Promise((r) => setTimeout(r, 300)); };
    const d = document.createElement('div'); document.querySelector('main').append(d);
    MultitoneInstall.mount(d, { flasherEl: document.createElement('div'), cleared: [] });
    await pick(d, new Uint8Array([1, 2, 3]), 'wrong.syx');
    const shown = d.querySelector('[data-r=sname]').textContent, forget = !d.querySelector('[data-r=forget]').hidden;
    d.querySelector('[data-r=forget]').click();
    const after = d.querySelector('[data-r=sname]').textContent;
    const d2 = document.createElement('div'); document.querySelector('main').append(d2);
    MultitoneInstall.mount(d2, { flasherEl: document.createElement('div'), cleared: [] });
    await new Promise((r) => setTimeout(r, 300));
    return { shown, forget, after, again: d2.querySelector('[data-r=sname]').textContent };
  })()`);
  check("installer: a wrong file is not remembered; Forget clears the pick",
    kept.shown === "wrong.syx" && kept.forget && kept.after === "not chosen" && kept.again === "not chosen", JSON.stringify(kept));
  // the transfer timers run in a worker (a hidden tab keeps pace): they fire, in order, and a cleared one never fires
  const tm = await b.evaluate(`(async () => {
    const T = MultitoneFw.timers(), got = [];
    T.setTimeout(() => got.push('b'), 30); T.setTimeout(() => got.push('a'), 5);
    const c = T.setTimeout(() => got.push('cleared'), 10); T.clearTimeout(c);
    await new Promise((r) => setTimeout(r, 120));
    return { got: got.join(','), worker: T.setTimeout.toString().indexOf('postMessage') >= 0 };
  })()`);
  check("worker timers: fire in order, a cleared one never fires", tm.got === "a,b" && tm.worker, JSON.stringify(tm));

  // the manager's mount API, on the same page (its modules from the site's root by base)
  await b.evaluate(`new Promise((res) => { const s = document.createElement('script'); s.src = 'multitone-fw.js'; s.onload = res; document.head.append(s); })`);
  await b.evaluate(`new Promise((res) => { const s = document.createElement('script'); s.src = 'multitone-manager.js'; s.onload = res; document.head.append(s); })`);
  await b.evaluate(`(() => { const d = document.createElement('div'); d.id = 'mg'; document.querySelector('main').append(d);
    window.mg = MultitoneManager.mount(d, { base: './', flags: { firmware: false }, midi: (${FAKE_DN2})('none'), storageKey: 'test.tab' }); })()`);
  const tabs = await b.evaluate("[...document.querySelectorAll('#mg .mtab')].map((t) => t.dataset.panel).join(',')");
  check("manager: flags.firmware false and no samples: Projects, Presets, Kits, Backup only", tabs === "projects,presets,kits,backup", tabs);
  check("manager: opens on its first tab", await b.evaluate("!document.querySelector('#p-projects').hidden"));
  check("manager: show(name) switches", await b.evaluate("window.mg.show('kits') && !document.querySelector('#p-kits').hidden && document.querySelector('#p-projects').hidden"));
  check("manager: show() of a hidden tab refuses", await b.evaluate("window.mg.show('firmware') === false"));
  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
} catch (e) {
  check("the run", false, e instanceof Error ? e.message : String(e));
} finally {
  if (b) await b.close();
}
console.log(JSON.stringify({ base, checks }, null, 1));
process.exit(checks.some((c) => !c.ok) ? 1 : 0);
