/**
 * The two shared components' mount APIs (docs/embedding.md), in a real headless Chrome (scripts/web_cdp.mjs) against
 * the laid-out site: the flasher (multitone-flash.js on flash.html) and the manager (multitone-manager.js). Every MIDI
 * access below is a FAKE MIDIAccess made in the page (no port, no device): nothing here opens a MIDI port, and the
 * browser is never granted MIDI.
 *
 *   node scripts/web_components_check.mjs SITE_URL
 *
 * The flasher: an OS file handed over with setImage() is checked (packets, receive buffer); target (a) Flash shows
 * the Multitone warning and keeps Flash off until a device answered and the risks are ticked; target (b) mounts
 * Multitone's slot panel and hands it the same file; flags.drive false hides (b); pick false hides the file picker.
 * The manager: flags.firmware false hides the Firmware tab; no samples element, no Samples tab; a base option.
 * Prints one JSON report and exits 1 if a check fails, 2 if there is no Chrome.
 */
import { findChrome, openChrome } from "./web_cdp.mjs";

const base = process.argv[2];
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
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
// a MIDIAccess with no ports at all
const FAKE_MIDI = `({ inputs: new Map(), outputs: new Map(), addEventListener() {}, removeEventListener() {} })`;

let b = null;
try {
  b = await openChrome(chrome);
  await b.navigate(base + "flash.html");
  const P = "window.multitoneFlasher";
  check("flash.html mounts the flasher", await b.waitFor(`!!${P} && !!document.querySelector('#flasher.mfl [data-r=go]')`, 3000));
  check("no global header inside the component", await b.evaluate("!document.querySelector('#flasher header, #flasher nav')"));
  const img = await b.evaluate(`(async () => { const r = await ${P}.setImage((${MAKE_IMAGE})(40), "test.syx"); return r.ok + " " + r.packets; })()`);
  check("setImage: an OS file of 40 packets, checked", img === "true 40", img);
  check("the check line: packets and the receive buffer", /40 packets in order/.test(await b.evaluate("document.querySelector('#flasher [data-r=check]').textContent")));
  check("an unknown file is marked unchecked", /Unchecked file/.test(await b.evaluate("document.querySelector('#flasher [data-r=check]').textContent")));
  const warn = await b.evaluate("(() => { const w = document.querySelector('#flasher [data-r=mtWarn]'); return w.offsetParent !== null ? w.textContent : ''; })()");
  check("target (a): the Multitone warning shows (stage 1 replaced, slots kept, STOP to flash)",
    /replaces Multitone's stage 1/.test(warn) && /slots stay on the \+Drive/.test(warn) && /STOP held/.test(warn), warn.slice(0, 160));
  await b.click("#flasher [data-r=risk]");
  check("target (a): Flash stays off without a device that answered", await b.evaluate("document.querySelector('#flasher [data-r=go]').disabled"));
  const bad = await b.evaluate(`(async () => { const r = await ${P}.setImage(new Uint8Array([1, 2, 3]), "bad.syx"); return r.ok; })()`);
  check("setImage: a broken file is refused", bad === false && /Not sendable/.test(await b.evaluate("document.querySelector('#flasher [data-r=check]').textContent")));

  // (b) through a fresh mount with a fake MIDIAccess
  await b.evaluate(`(() => { const d = document.createElement('div'); d.id = 'fl2'; document.querySelector('main').append(d);
    window.fl2 = MultitoneFlash.mount(d, { midi: ${FAKE_MIDI} }); })()`);
  await b.evaluate(`window.fl2.setImage((${MAKE_IMAGE})(12), "slot-test.syx")`);
  check("target (b) offered", await b.evaluate("!document.querySelector('#fl2 [data-r=tDriveBox]').hidden"));
  check("target (b) chosen", await b.evaluate("window.fl2.target('drive')"));
  const panel = await b.waitFor("!!document.querySelector('#fl2 [data-r=fwPanel].mtp [data-r=slots]')", 3000);
  check("target (b): Multitone's slot panel mounts", panel);
  const handed = await b.waitFor("/slot-test\\.syx/.test(document.querySelector('#fl2 .mtp [data-r=fname]').textContent)", 3000);
  check("target (b): the panel gets the same file", handed, await b.evaluate("document.querySelector('#fl2 .mtp [data-r=fname]')?.textContent"));
  check("target (b): the flash part is hidden", await b.evaluate("document.querySelector('#fl2 [data-r=flash]').hidden && !document.querySelector('#fl2 [data-r=drive]').hidden"));

  await b.evaluate(`(() => { const d = document.createElement('div'); d.id = 'fl3'; document.querySelector('main').append(d);
    window.fl3 = MultitoneFlash.mount(d, { midi: ${FAKE_MIDI}, flags: { drive: false }, pick: false }); })()`);
  check("flags.drive false: no target (b)", await b.evaluate("document.querySelector('#fl3 [data-r=tDriveBox]').hidden && window.fl3.target('drive') === false"));
  check("pick false: no file picker (the host hands the file)", await b.evaluate("document.querySelector('#fl3 [data-r=filebox]').hidden"));

  // the manager's mount API, on the same page (its modules from the site's root by base)
  await b.evaluate(`new Promise((res) => { const s = document.createElement('script'); s.src = 'multitone-manager.js'; s.onload = res; document.head.append(s); })`);
  await b.evaluate(`(() => { const d = document.createElement('div'); d.id = 'mg'; document.querySelector('main').append(d);
    window.mg = MultitoneManager.mount(d, { base: './', flags: { firmware: false }, midi: ${FAKE_MIDI}, storageKey: 'test.tab' }); })()`);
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
