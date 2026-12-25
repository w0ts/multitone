/**
 * "Used in" as the DN2 keeps it (site/manager/samples.js readUses; Wishes' USED IN command): on the rows, under the button and in
 * the delete question, what is not known said as not known; the identity the page works out for a sample sent by fast transfer;
 * an older firmware without the command; 224 folders. A real headless Chrome against the fake DN2 of web_fake_fast.mjs. Nothing opens
 * a MIDI port or a USB device.   node scripts/web_uses_check.mjs SITE_URL
 */
import { findChrome, openChrome } from "./web_cdp.mjs";
import { FAKE } from "./web_fake_fast.mjs";
import { identity, pcmBeFromLe } from "../site/manager/sampleid.js";

const base = process.argv[2], checks = [], chrome = findChrome();
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: typeof detail === "string" ? detail : JSON.stringify(detail) });
if (!base || !chrome) { console.log(JSON.stringify({ skip: base ? "no Chrome" : "usage: SITE_URL", checks })); process.exit(2); }
const all = Array.from({ length: 128 }, (_, s) => s);
const LIB = { nf: 224, renames: true, folders: [["INCOMING", 255], ["RECORDED", 255], ...Array.from({ length: 219 }, (_, i) => [`F${i + 2}`, 255]), ["LAST", 220]],
  entries: [["ONE", 0], ["TWO", 0], ["THREE", 0], ["FOUR", 0]], uses: { known: all.filter((s) => s !== 9), used: { 0: [2, 6], 3: [0, 1, 2, 3, 4] }, unknown: [2] } };
let b = null;
try {
  b = await openChrome(chrome);
  await b.inject(FAKE);
  const start = async (lib) => {
    await b.navigate(base + "manager.html");
    await b.evaluate(`localStorage.setItem("fake.fast", ${JSON.stringify(JSON.stringify({ granted: true, lib }))}); localStorage.removeItem("multitone.midi.auto"); localStorage.setItem("multitone.samples.sub", "lib")`);
    await b.reload();
    await b.click(".mtab[data-panel=samples]");
    await b.waitFor("window.WishesLink?.dev?.lib && document.querySelector('#p-samples .pane.device tr.folder')", 15000);
  };
  const press = (expr) => b.evaluate(`(() => { const e = ${expr}; if (!e) return false; e.click(); return true; })()`);
  const said = (re, ms = 6000) => b.waitFor(`[...document.querySelectorAll('#p-samples .note')].map((n) => n.textContent).find((t) => ${re}.test(t)) || ''`, ms);
  const dialog = async (value, yes = true) => {
    await b.waitFor("document.getElementById('mgrDlg').open", 5000);
    if (value != null) await b.evaluate(`document.querySelector('#mgrDlgBody input, #mgrDlgBody select').value = ${JSON.stringify(value)}`);
    const text = await b.evaluate("document.getElementById('mgrDlgBody').innerText");
    await b.click(`#mgrDlg button[value=${yes ? "yes" : "no"}]`);
    return text;
  };
  const uses = (k) => b.evaluate(`document.querySelector('#p-samples [data-uses="${k}"]')?.textContent.trim() || ''`);
  const tick = (name) => press(`[...document.querySelectorAll('#p-samples .pane.device tr')].find((r) => !r.classList.contains('folder') && r.children[1]?.textContent.split(' ')[0] === '${name}').querySelector('input')`);
  const open = () => b.evaluate("[...document.querySelectorAll('#p-samples .pane.device tr.folder')].find((r) => r.querySelector('.lname').textContent === 'INCOMING').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))");
  const button = "document.querySelector('#p-samples [aria-label=\"Used in\"]')";

  await start(LIB);
  check("224 folders: the last one there, inside its parent", await b.evaluate("window.__dn2.folders.length") === 222 && await b.evaluate("[...document.querySelectorAll('#p-samples tr.folder')].some((r) => /^F220/.test(r.querySelector('.lname').textContent) && /1 folder/.test(r.textContent))"));
  await open();
  check("the rows say it, slots counted from 1", await uses(0) === "in projects 3, 7" && await uses(3) === "in projects 1, 2, 3 +2" && await uses(1) === "" && await uses(2) === "", [await uses(0), await uses(3)]);
  await tick("ONE"); await press(button);
  check("the button: the projects, and the one not known", await said("/ONE: used in projects 3, 7. Not known for 1 project \\(10\\)/"));
  await tick("ONE"); await tick("TWO"); await press(button);
  check("a sample of no project", await said("/TWO: in no project the DN2 knows/"));
  await tick("TWO"); await tick("THREE"); await press(button);
  check("a sample the DN2 has not looked for yet", await said("/THREE: the DN2 is still looking/"));
  await tick("THREE"); await tick("ONE");
  await press("document.querySelector('#p-samples .pane.device button[title^=\"Delete the ticked\"]')");
  const asked = await dialog(null, false);
  check("the delete question names the projects", /1 of the samples is used in projects 3, 7/.test(asked), asked);

  // sent: one new mono, one stereo, one there already whose uses are not known: the identity told for each, right
  const SEND = `(async () => {
    const { wavBytes } = await import("/manager/samplesback.js"), dt = new DataTransfer(), pcm = (n) => Uint8Array.from({ length: n }, (_, i) => (i * 37) % 251);
    const all = [["mono.wav", wavBytes(pcm(900000), 1, 1)], ["wide.wav", wavBytes(pcm(1400000), 2, 1)]].map(([name, w]) => ({ isFile: true, isDirectory: false, name, file: (ok) => ok(new File([w], name)) }));
    let i = 0; DataTransferItem.prototype.webkitGetAsEntry = function () { return all[i++]; };
    all.forEach((e) => dt.items.add(new File(["x"], e.name)));
    document.querySelector("#p-samples .pane.device").dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })); })()`;
  const told = async () => { const t = await b.evaluate("({ told: window.__dn2.told, e: window.__dn2.entries.map((e) => { let s = ''; for (let i = 0; i < e.data.length; i += 4096) s += String.fromCharCode(...Array.from(e.data.slice(i, i + 4096))); return [e.name, e.fmt, btoa(s)]; }) })");
    return { told: t.told, e: t.e.map(([n, f, x]) => [n, f, Buffer.from(x, "base64")]) }; };
  const right = (t) => t.told.length > 0 && t.told.every(([k, h]) => h === identity(pcmBeFromLe(Uint8Array.from(t.e[k][2])), t.e[k][1] === 2 ? 2 : 1).hash);
  await b.evaluate(SEND);
  const line = await said("/\\d of 2 sent/", 20000).catch(() => "") || await b.evaluate("[...document.querySelectorAll('#p-samples .note')].map((n) => n.textContent).join(' | ').slice(0, 300)");
  let t = await told();
  check("fast transfer: each sample's identity told to the DN2, a stereo one's of both sides", t.told.length === 2 && right(t) && t.e.some((e) => e[1] === 2), [line, t.told, t.e.map((e) => [e[0], e[1], e[2].length])]);
  await b.evaluate("(() => { window.__dn2.told.length = 0; window.__dn2.uses.unknown.push(4); })()");
  await press("document.querySelector('#p-samples [aria-label=\"Read the +Drive library again\"]')"); await new Promise((r) => setTimeout(r, 1500));
  await b.evaluate(SEND); await said("/2 there already/", 20000);
  t = await told();
  check("one there already: told only when the DN2 does not know it", t.told.length === 1 && t.told[0][0] === 4 && right(t), t.told);

  await start({ ...LIB, uses: undefined });
  await open(); await b.evaluate(SEND); await said("/2 of 2 sent/", 20000);
  check("an older firmware: nothing on the rows, the send as ever", (await told()).told.length === 0 && (await told()).e.length === 6 && !(await b.evaluate("!!document.querySelector('#p-samples [data-uses]')")));
  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
} catch (e) {
  check("the run", false, e instanceof Error ? e.stack : String(e));
} finally {
  if (b) await b.close();
}
console.log(JSON.stringify({ base, checks }, null, 1));
process.exit(checks.some((c) => !c.ok) ? 1 : 0);
