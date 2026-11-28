/**
 * The Presets tab's two-pane browser (site/manager/twopanes.js, localdir.js, library.js), in a real headless Chrome
 * (scripts/web_cdp.mjs) against a laid-out site, with the instrument faked: manager/dnx.js is answered with
 * scripts/fake_dnx.js (an instrument in memory; no MIDI, no DNX), and the folder picker opens a folder of the
 * browser's own private file system (OPFS: real File System Access handles, so the folder is remembered in IndexedDB
 * as a picked one is). Nothing here opens a MIDI port.
 *
 *   node scripts/web_manager_panes_check.mjs URL
 *     URL  the served manager.html
 *
 * Checks: both panes and the arrows render; the arrows' disabled states (no folder, nothing ticked); → sends the ticked
 * files into the bank's empty slots in order, one confirmation each; ← saves the ticked presets as "A001 NAME.dn2pst";
 * the folder comes back after a reload; drops (a local row onto an empty slot and onto a full one, a desktop file, a
 * DN2 row onto the folder); without the API, one line and the DN2 pane still there.
 * Prints one JSON report and exits 1 if a check fails, 2 if there is no Chrome.
 */
import { readFileSync } from "node:fs";
import { findChrome, openChrome, sleep } from "./web_cdp.mjs";

const url = process.argv[2];
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
const chrome = findChrome();
if (!url || !chrome) {
  console.log(JSON.stringify({ skip: !url ? "usage: URL" : "no Chrome", checks }));
  process.exit(2);
}

// the picker opens OPFS's "dn2-test" folder; sessionStorage "noFsa" takes the API away (a browser without it)
const PICKER = `
if (sessionStorage.getItem("noFsa")) { delete window.showDirectoryPicker; try { delete Window.prototype.showDirectoryPicker; } catch (_) {} window.showDirectoryPicker = undefined; }
else window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle("dn2-test", { create: true });`;
const P = "#p-presets";
const LOCAL = `${P} .pane.local`, DEVICE = `${P} .pane.device`;
const arrows = `[...document.querySelectorAll('${P} .arrows .arrow')].map((b) => b.dataset.dir + ':' + (b.disabled ? 'off' : 'on')).join(' ')`;
const opfs = (body) => `(async () => { const d = await (await navigator.storage.getDirectory()).getDirectoryHandle("dn2-test", { create: true }); ${body} })()`;
const fileText = (name) => opfs(`try { return await (await (await d.getFileHandle(${JSON.stringify(name)})).getFile()).text(); } catch (_) { return null; }`);
// (the fake's presets are stored-form: 31 header bytes, then the text)
const written = (slot) => `(() => { const o = window.fakeDnx.store.get('preset/A/${slot}'); return o ? o.name + '|' + new TextDecoder().decode(o.bytes.subarray(31)) : null; })()`;
// a preset saved by ← is Transfer's zip: read back with the page's own soundfile.js -> the stored preset's text
const savedText = (name) => opfs(`try {
  const raw = new Uint8Array(await (await (await d.getFileHandle(${JSON.stringify(name)})).getFile()).arrayBuffer());
  const { readSoundFile } = await import(new URL("manager/soundfile.js", location.href).href);
  const f = await readSoundFile(${JSON.stringify(name)}, raw);
  return new TextDecoder().decode(f.stored.subarray(31));
} catch (_) { return null; }`);
// answer every confirmation of the page's dialog with Continue, while COND is false
async function confirmUntil(b, cond, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await b.evaluate(cond)) return true;
    await b.evaluate("(() => { const d = document.getElementById('mgrDlg'); if (d.open) d.close('yes'); })()");
    await sleep(50);
  }
  return b.evaluate(cond);
}
// a drop of DataTransfer DATA ({type: json} and files [{name, text}]) on the element SEL
const drop = (sel, data, files = []) => `(() => {
  const dt = new DataTransfer();
  for (const [t, v] of Object.entries(${JSON.stringify(data)})) dt.setData(t, v);
  for (const f of ${JSON.stringify(files)}) { const h = new Uint8Array(31); h[29] = 1; dt.items.add(new File([h, f.text], f.name)); }
  document.querySelector(${JSON.stringify(sel)}).dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
})()`;
// the page's one job at a time: wait until no job is running (the machines are read after each listing)
const idle = (b) => b.waitFor("!document.getElementById('mgrState').textContent.endsWith('…')", 6000);
const LT = "application/x-multitone-local", DT = "application/x-multitone-device";

let b = null;
try {
  b = await openChrome(chrome);
  await b.serve("manager/dnx.js", readFileSync(new URL("./fake_dnx.js", import.meta.url)));
  await b.inject(PICKER);
  await b.navigate(url);
  await b.evaluate(opfs(`for (const [n, t] of [["LEAD 1.dn2pst", "local LEAD 1"], ["PAD.dn2pst", "local PAD"], ["notes.txt", "x"]]) {
    const h = new Uint8Array(31); h[29] = 1;
    const w = await (await d.getFileHandle(n, { create: true })).createWritable(); await w.write(n.endsWith(".dn2pst") ? new Blob([h, t]) : t); await w.close(); } return true;`));
  await b.click(".mtab[data-panel=presets]");

  const panes = await b.waitFor(`!!document.querySelector('${LOCAL}') && !!document.querySelector('${DEVICE}') && document.querySelectorAll('${P} .arrows .arrow').length === 2`, 8000);
  check("presets: the folder pane, the arrows and the DN2 pane render", panes, await b.evaluate(`document.querySelector('${P}').innerText.slice(0, 160)`));
  const bankA = await b.waitFor(`document.querySelectorAll('${DEVICE} tbody tr').length === 256`, 8000);
  check("the DN2 pane lists bank A (bank buttons A..H inside it)", bankA && await b.evaluate(`document.querySelectorAll('${DEVICE} .banks .bankbtn').length === 8`),
    await b.evaluate(`document.querySelectorAll('${DEVICE} tbody tr').length`));
  check("no row shows the text 'false' (a `cond && node` child)", !(await b.evaluate(`/\\bfalse\\b/.test(document.querySelector('${DEVICE}').innerText)`)));
  check("no folder: → and ← are off", (await b.evaluate(arrows)) === "right:off left:off", await b.evaluate(arrows));

  await b.click(`${LOCAL} button[aria-label="Open a folder"]`);
  const listed = await b.waitFor(`document.querySelectorAll('${LOCAL} tbody tr').length === 2`, 4000);
  check("the folder lists its .dn2pst files only, with sizes", listed && await b.evaluate(`[...document.querySelectorAll('${LOCAL} tbody tr')].map((r) => r.innerText.replace(/\\s+/g, ' ').trim()).join(';') === 'LEAD 1 43 B;PAD 40 B'`),
    await b.evaluate(`[...document.querySelectorAll('${LOCAL} tbody tr')].map((r) => r.innerText.replace(/\\s+/g, ' ').trim()).join(';')`));
  check("a folder, nothing ticked: → and ← are off", (await b.evaluate(arrows)) === "right:off left:off", await b.evaluate(arrows));

  await b.click(`${LOCAL} tbody tr:nth-child(1) input[type=checkbox]`);
  await b.click(`${LOCAL} tbody tr:nth-child(2) input[type=checkbox]`);
  check("two local files ticked: → on, ← off", (await b.evaluate(arrows)) === "right:on left:off", await b.evaluate(arrows));

  await idle(b);
  await b.click(`${P} .arrows .arrow[data-dir=right]`);
  const sent = await confirmUntil(b, `window.fakeDnx.writes.length === 2 && !document.getElementById('mgrDlg').open`);
  const into = [await b.evaluate(written(3)), await b.evaluate(written(5))];
  check("→ writes the ticked files into the empty slots A003 and A005, in order", sent && into[0] === "LEAD 1|local LEAD 1" && into[1] === "PAD|local PAD", JSON.stringify(into));
  check("→ asks once for the batch, no question a file (empty slots only)", (await b.evaluate("window.fakeDnx.confirms.length")) === 0, await b.evaluate("window.fakeDnx.confirms.length"));
  check("the DN2 pane shows them after →", await b.waitFor(`document.querySelector('${DEVICE} tr[data-slot="3"]').innerText.includes('LEAD 1')`, 4000));

  await b.click(`${DEVICE} tr[data-slot="1"] input[type=checkbox]`);
  check("a DN2 preset ticked: ← on", (await b.evaluate(arrows)).endsWith("left:on"), await b.evaluate(arrows));
  await idle(b);
  await b.click(`${P} .arrows .arrow[data-dir=left]`);
  const saved = await b.waitFor(savedText("A001 KICK.dn2pst"), 4000);
  check("← saves A001 as 'A001 KICK.dn2pst' in the folder", saved === "fake preset KICK", saved);   // (Transfer's zip, read back)
  check("the folder pane lists it", await b.waitFor(`document.querySelectorAll('${LOCAL} tbody tr').length === 3`, 4000));

  // drops
  await idle(b);
  await b.evaluate(drop(`${DEVICE} tr[data-slot="10"] td`, { [LT]: JSON.stringify(["PAD.dn2pst"]) }));
  const onRow = await confirmUntil(b, `!!window.fakeDnx.store.get('preset/A/10') && !document.getElementById('mgrDlg').open`);
  check("a local row dropped on the empty A010 goes into A010", onRow && (await b.evaluate(written(10))) === "PAD|local PAD", await b.evaluate(written(10)));
  await sleep(300);
  const before = await b.evaluate("window.fakeDnx.writes.length");
  await idle(b);
  await b.evaluate(drop(`${DEVICE} tr[data-slot="2"] td`, { [LT]: JSON.stringify(["PAD.dn2pst"]) }));
  await sleep(500);
  check("a local row dropped on the full A002 writes nothing", (await b.evaluate("window.fakeDnx.writes.length")) === before && (await b.evaluate(written(2))) === "BASS|fake preset BASS",
    await b.evaluate(`document.querySelector('${P} .note').textContent`));
  await idle(b);
  await b.evaluate(drop(DEVICE, {}, [{ name: "DESK.dn2pst", text: "desktop DESK" }]));
  const desk = await confirmUntil(b, `!!window.fakeDnx.store.get('preset/A/6') && !document.getElementById('mgrDlg').open`);
  check("a desktop file dropped on the DN2 pane goes into the first empty slot (A006)", desk && (await b.evaluate(written(6))) === "DESK|desktop DESK", await b.evaluate(written(6)));
  await sleep(300);
  await idle(b);
  await b.evaluate(drop(LOCAL, { [DT]: JSON.stringify([2]) }));
  const dragged = await b.waitFor(savedText("A002 BASS.dn2pst"), 4000);
  check("a DN2 row dropped on the folder pane saves 'A002 BASS.dn2pst'", dragged === "fake preset BASS", dragged);

  // the folder comes back after a reload
  await b.reload();
  await b.click(".mtab[data-panel=presets]");
  const back = await b.waitFor(`document.querySelectorAll('${LOCAL} tbody tr').length === 4`, 6000);
  check("after a reload the remembered folder is listed again", back, await b.evaluate(`document.querySelector('${LOCAL}').innerText.slice(0, 160)`));

  // a browser without the API: one line, the DN2 pane still there
  await b.evaluate("sessionStorage.setItem('noFsa', '1')");
  await b.reload();
  await b.click(".mtab[data-panel=presets]");
  const line = await b.waitFor(`document.querySelector('${LOCAL}')?.innerText.trim() === 'Local folders need Chrome.'`, 6000);
  check("without the File System Access API: one line, the DN2 pane lists bank A",
    line && await b.waitFor(`document.querySelectorAll('${DEVICE} tbody tr').length === 256`, 6000), await b.evaluate(`document.querySelector('${P}').innerText.slice(0, 160)`));
  check("without the API: → and ← are off", (await b.evaluate(arrows)) === "right:off left:off", await b.evaluate(arrows));
  await b.evaluate("sessionStorage.removeItem('noFsa')");

  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
  check("no failed request", b.failed.length === 0, b.failed.join(" | "));
  if (process.env.PANES_SHOT) {
    await b.evaluate("sessionStorage.removeItem('noFsa')");
    await b.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await b.reload();
    await b.click(".mtab[data-panel=presets]");
    await b.waitFor(`document.querySelectorAll('${LOCAL} tbody tr').length === 4`, 6000);
    (await import("node:fs")).writeFileSync(process.env.PANES_SHOT, await b.shot(false));
  }
} catch (e) {
  check("the run", false, e instanceof Error ? e.stack : String(e));
} finally {
  if (b) await b.close();
}
console.log(JSON.stringify({ url, checks }, null, 1));
process.exit(checks.some((c) => !c.ok) ? 1 : 0);
