/**
 * The Samples tab's folders and names (site/manager/samples.js): New folder, Rename, Move by the button and by dragging, an older
 * firmware without RENAME, and the folders a send needs counted before it; in a real headless Chrome against the fake DN2
 * of web_fake_fast.mjs. Nothing opens a MIDI port or a USB device.   node scripts/web_folders_check.mjs SITE_URL
 */
import { findChrome, openChrome } from "./web_cdp.mjs";
import { FAKE } from "./web_fake_fast.mjs";

const base = process.argv[2], checks = [], chrome = findChrome();
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: typeof detail === "string" ? detail : JSON.stringify(detail) });
if (!base || !chrome) { console.log(JSON.stringify({ skip: base ? "no Chrome" : "usage: SITE_URL", checks })); process.exit(2); }
const LIB = { nf: 128, renames: true, folders: [["INCOMING", 255], ["RECORDED", 255], ["DRUMS", 255], ["BASS", 255], ["KICKS", 2]], entries: [["ONE", 2], ["TWO", 3], ["THREE", 4]] };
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
  const row = (name) => `[...document.querySelectorAll('#p-samples .pane.device tr')].find((r) => r.querySelector('.lname')?.textContent === ${JSON.stringify(name)} || (!r.classList.contains('folder') && r.children[1]?.textContent === ${JSON.stringify(name)}))`;
  const press = (expr) => b.evaluate(`(() => { const e = ${expr}; if (!e) return false; e.click(); return true; })()`);
  const said = (re, ms = 6000) => b.waitFor(`[...document.querySelectorAll('#p-samples .note')].map((n) => n.textContent).find((t) => ${re}.test(t)) || ''`, ms);
  const dialog = async (value, yes = true) => {
    await b.waitFor("document.getElementById('mgrDlg').open", 5000);
    if (value != null) await b.evaluate(`document.querySelector('#mgrDlgBody input, #mgrDlgBody select').value = ${JSON.stringify(value)}`);
    const text = await b.evaluate("document.getElementById('mgrDlgBody').innerText");
    await b.click(`#mgrDlg button[value=${yes ? "yes" : "no"}]`);
    return text;
  };
  const d = () => b.evaluate("({ folders: window.__dn2.folders.map((n, f) => n + '<' + window.__dn2.parents[f]), entries: window.__dn2.entries.map((e) => e.name + '@' + e.folder), asked: window.__dn2.asked.length })");
  const act = (name) => `document.querySelector('#p-samples [data-act=${name}]')`;
  const drop = (id, on) => b.evaluate(`(() => { const dt = new DataTransfer(); ${row(id)}.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    ${row(on)}.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); })()`);

  await start(LIB);
  await press(act("newfolder")); await dialog("snares é");
  await said("/Folder SNARES \\? made/");
  let s = await d();
  check("New folder: made at the top, its name as the DN2 keeps it", s.folders[5] === "SNARES ?<255", s.folders);
  await press(act("newfolder")); await dialog("Drums");
  check("a name there already: said, nothing sent", await said("/DRUMS is there already/") && (await d()).folders.length === 6);
  await b.evaluate(`${row("DRUMS")}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
  await press(act("newfolder")); await dialog("Hats"); await said("/Folder HATS made/");
  check("New folder inside the folder shown", (await d()).folders[6] === "HATS<2");

  check("a pencil on what can be renamed", await b.evaluate(`!!${row("KICKS")}.querySelector('.acts button') && !!${row("ONE")}.querySelector('.acts button')`));
  await press(`${row("ONE")}.querySelector('.acts button')`); await dialog("First One"); await said("/ONE is now FIRST ONE/");
  await press(`${row("KICKS")}.querySelector('.acts button')`); await dialog("Hats"); await said("/HATS is there already/");
  await press(`${row("KICKS")}.querySelector('.acts button')`); await dialog("Bass Drums"); await said("/KICKS is now BASS DRUMS/");
  s = await d();
  check("Rename: a sample, a folder; a name taken there refused", s.entries[0] === "FIRST ONE@2" && s.folders[4] === "BASS DRUMS<2" && s.folders[6] === "HATS<2", s);

  await press(`${row("FIRST ONE")}.querySelector('input')`); await press(act("move"));
  const list = await b.evaluate("[...document.querySelectorAll('#mgrDlgBody option')].map((o) => o.textContent)");
  await dialog("3"); await said("/1 moved to BASS/");
  check("Move: the folders by their paths, a sample never to the top", list.includes("DRUMS/BASS DRUMS") && !list.some((t) => /the top/.test(t)) && (await d()).entries[0] === "FIRST ONE@3", list);
  await press("[...document.querySelectorAll('#p-samples .crumb a')].find((a) => a.textContent === '+DRIVE')");
  await drop("BASS", "DRUMS"); await said("/1 moved to DRUMS/");
  check("a folder dragged onto another: it goes in, its samples with it", (await d()).folders[3] === "BASS<2");
  await b.evaluate(`document.querySelector('#p-samples .pane.device tr.folder .tw') && [...document.querySelectorAll('#p-samples .pane.device tr.folder')].find((r) => r.querySelector('.lname').textContent === 'DRUMS').querySelector('.tw').click()`);
  const n = (await d()).asked;
  await drop("DRUMS", "BASS");
  check("a folder into itself: said, nothing sent", await said("/cannot go into itself/") && (await d()).asked === n);

  await start({ ...LIB, renames: false });
  check("a firmware without RENAME: no pencils, New folder is there", await b.evaluate(`!document.querySelector('#p-samples .pane.device .acts button') && !${act("newfolder")}.disabled`));

  // a send that needs three folders with room for one: DRUMS/KICKS is there, NEW A fits, NEW B and NEW C do not
  await start({ ...LIB, nf: 70, folders: [...LIB.folders, ...Array.from({ length: 64 }, (_, i) => [`F${i}`, 255])] });
  const SEND = `(async () => {
    const { wavBytes } = await import("/manager/samplesback.js"), w = wavBytes(new Uint8Array(400), 1, 1), dt = new DataTransfer();
    const file = (name) => ({ isFile: true, isDirectory: false, name, file: (ok) => ok(new File([w], name)) });
    const dir = (name, kids) => ({ isDirectory: true, name, createReader() { let once = kids; return { readEntries: (ok) => { ok(once); once = []; } }; } });
    const all = [dir("Drums", [dir("Kicks", [file("k.wav")])]), dir("New A", [file("a.wav"), file("a2.wav")]), dir("New B", [file("b.wav")]), dir("New C", [file("c.wav")])];
    let i = 0; DataTransferItem.prototype.webkitGetAsEntry = function () { return all[i++]; };
    all.forEach((_, n) => dt.items.add(new File([w], n + ".wav")));
    document.querySelector("#p-samples .pane.device").dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })); })()`;
  await b.evaluate(SEND);
  let text = await dialog(null, false);
  check("too many folders: said before anything is sent, with the numbers", /need 3 more/.test(text) && /room for 1\b/.test(text) && /2 of 5 would be left out/.test(text) && /64 of them are empty/.test(text), text);
  check("Cancel: nothing sent", await said("/Nothing sent/") && (await d()).entries.length === 3);
  await b.evaluate(SEND); await dialog(null, true);
  const line = await said("/\\d of 5 sent/", 20000);
  s = await d();
  check("OK: what fits is sent, the rest listed", /^3 of 5 sent, 2 failed/.test(line) && s.entries.includes("K@4") && s.entries.includes("A2@69") && s.folders.length === 70, `${line} ${s.entries}`);
  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
} catch (e) {
  check("the run", false, e instanceof Error ? e.stack : String(e));
} finally {
  if (b) await b.close();
}
console.log(JSON.stringify({ base, checks }, null, 1));
process.exit(checks.some((c) => !c.ok) ? 1 : 0);
