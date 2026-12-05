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
 * DN2 row onto the folder); the Projects tab's rename on the DN2 (the pencil, the name dialog, the status line) and in
 * the folder (a .dn2prj and a .wishesprj.zip, renamed inside and as files); without the API, one line and the DN2 pane still there.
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

  // the Projects tab's rename (the User, 2026-12-05: the same pencil as presets): on the DN2 (the fake's renameProject; the
  // real one is DNX's overwrite of the slot) and in the folder (manager/projname.js, the page's real code, on project
  // files built here with DNX's own writers: a .dn2prj and a .wishesprj.zip)
  const PP = "#p-projects", PL = `${PP} .pane.local`, PD = `${PP} .pane.device`;
  const pageJs = (body) => `(async () => { const u = (p) => new URL(p, location.href).href; ${body} })()`;
  await b.evaluate(opfs(`
    const { buildPayload } = await import(new URL("manager/dnx/packages/core/src/project/write.js", location.href).href);
    const { projectFile } = await import(new URL("manager/dnx/web/src/dnxfile.js", location.href).href);
    const { writeProjectName } = await import(new URL("manager/dnx/packages/core/src/project/dn2image.js", location.href).href);
    const { zip } = await import(new URL("manager/zipout.js", location.href).href);
    const header = new Uint8Array(64); header.set([0xac, 0x11, 0xd3, 0x03]); header[8] = 15; header.set(new TextEncoder().encode("0059"), 9);
    const make = async (name) => { const image = new Uint8Array(3000); for (let i = 0; i < image.length; i++) image[i] = (i * 7 + (i >> 3)) & 255; writeProjectName(image, name); return await projectFile(name, "1.12", buildPayload(header, image)); };
    const put = async (n, bytes) => { const w = await (await d.getFileHandle(n, { create: true })).createWritable(); await w.write(bytes); await w.close(); };
    await put("003 OLD NAME.dn2prj", await make("OLD NAME"));
    await put("004 SONG.wishesprj.zip", await zip([{ path: "004 SONG.dn2prj", bytes: await make("SONG") }, { path: "wishes/list.bin", bytes: Uint8Array.of(1, 2, 3) }]));
    return true;`));
  await b.click(".mtab[data-panel=projects]");
  await b.click(`${PD} button[aria-label="Read the slots again"]`);   // (the slots are read on ↻)
  check("projects: the DN2 pane lists the fake's three projects (128 slots)", await b.waitFor(`document.querySelectorAll('${PD} tbody tr').length === 128 && document.querySelector('${PD} tr[data-slot="5"]').innerText.includes('DEMO')`, 8000),
    await b.evaluate(`document.querySelector('${PP}').innerText.slice(0, 160)`));
  const pencil = (slot) => `!!document.querySelector('${PD} tr[data-slot="${slot}"] button[aria-label="Edit name"]')`;
  check("a project row has its pencil; a write-protected row and an empty row have none",
    (await b.evaluate(pencil(1))) && (await b.evaluate(pencil(5))) && !(await b.evaluate(pencil(2))) && !(await b.evaluate(pencil(3))),
    await b.evaluate(`[1, 2, 3, 5].map((n) => n + ':' + !!document.querySelector('${PD} tr[data-slot="' + n + '"] button')).join(' ')`));
  check("the pencil's label is 'Edit name' and the rows' last cell holds nothing else", await b.evaluate(`document.querySelector('${PD} tr[data-slot="1"] td.acts').children.length === 1`));
  const statusOf = (sel) => b.evaluate(`document.querySelector('${sel} .note').textContent`);
  const dlgOpen = "document.getElementById('mgrDlg').open";
  const nameBox = "document.querySelector('#mgrDlgBody input[type=text]')";
  const setName = (v) => b.evaluate(`(() => { ${nameBox}.value = ${JSON.stringify(v)}; })()`);
  const closeDlg = (v) => b.evaluate(`document.getElementById('mgrDlg').close(${JSON.stringify(v)})`);
  await b.click(`${PD} tr[data-slot="1"] button[aria-label="Edit name"]`);
  check("the pencil opens the name dialog: the title, the name filled in, no tags", await b.waitFor(dlgOpen, 3000)
    && (await b.evaluate(`document.getElementById('mgrDlgBody').innerText.includes('001 SONG ONE') && ${nameBox}.value === 'SONG ONE' && ${nameBox}.maxLength === 15 && document.querySelectorAll('#mgrDlgBody input[type=checkbox]').length === 0 && !document.getElementById('mgrDlgBody').innerText.includes('Drum sounds')`)),
    await b.evaluate("document.getElementById('mgrDlgBody').innerText.slice(0, 120)"));
  await closeDlg("no");
  await sleep(300);
  check("Cancel changes nothing", (await b.evaluate("window.fakeDnx.renames.length")) === 0 && (await b.evaluate("window.fakeDnx.projects.get(1).name")) === "SONG ONE");
  await b.click(`${PD} tr[data-slot="1"] button[aria-label="Edit name"]`);
  await b.waitFor(dlgOpen, 3000);
  await setName("song one");
  await closeDlg("yes");
  check("the same name typed in lower case (it is upper-cased): 'Nothing changed.', no write", await b.waitFor(`document.querySelector('${PP} .note').textContent === 'Nothing changed.'`, 4000) && (await b.evaluate("window.fakeDnx.renames.length")) === 0, await statusOf(PP));
  await idle(b);
  await b.click(`${PD} tr[data-slot="1"] button[aria-label="Edit name"]`);
  await b.waitFor(dlgOpen, 3000);
  await setName("new song");
  await closeDlg("yes");
  const done = await confirmUntil(b, `window.fakeDnx.renames.length === 1 && !${dlgOpen}`);
  check("a new name is written: the row shows it, the status line says written and read back",
    done && (await b.waitFor(`document.querySelector('${PD} tr[data-slot="1"]').innerText.includes('NEW SONG')`, 4000))
      && (await b.waitFor(`document.querySelector('${PP} .note').textContent.includes('SONG ONE → NEW SONG: written and read back')`, 4000)),
    await statusOf(PP));
  check("the fake saw one rename, slot 1, SONG ONE -> NEW SONG", (await b.evaluate("JSON.stringify(window.fakeDnx.renames)")) === '[{"slot":1,"from":"SONG ONE","to":"NEW SONG"}]', await b.evaluate("JSON.stringify(window.fakeDnx.renames)"));
  await idle(b);
  await b.click(`${PD} tr[data-slot="5"] button[aria-label="Edit name"]`);
  await b.waitFor(dlgOpen, 3000);
  await closeDlg("yes");
  check("the same name: 'Nothing changed.'", await b.waitFor(`document.querySelector('${PP} .note').textContent === 'Nothing changed.'`, 4000) && (await b.evaluate("window.fakeDnx.renames.length")) === 1, await statusOf(PP));

  // the folder's side: the pencil on a project file renames it inside and the file to match
  await b.click(`${PL} button[aria-label="Open a folder"]`);
  check("projects: the folder lists the .dn2prj and the .wishesprj.zip, each with a pencil",
    await b.waitFor(`document.querySelectorAll('${PL} tbody tr').length === 2 && document.querySelectorAll('${PL} tbody button[aria-label="Edit name"]').length === 2`, 4000),
    await b.evaluate(`[...document.querySelectorAll('${PL} tbody tr')].map((r) => r.innerText.replace(/\\s+/g, ' ').trim()).join(';')`));
  const peek = (name) => b.evaluate(pageJs(`
    const { unpackProject } = await import(u("manager/zipout.js"));
    const { projectFields } = await import(u("manager/projname.js"));
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("dn2-test");
    let raw; try { raw = new Uint8Array(await (await (await root.getFileHandle(${JSON.stringify(name)})).getFile()).arrayBuffer()); } catch (_) { return null; }
    const p = await unpackProject({ name: ${JSON.stringify(name)}, bytes: raw });
    return (await projectFields(p.project.name, p.project.bytes)).name + "|" + p.project.name + "|" + p.samples.map((x) => x.path).join(",");`));
  await b.click(`${PL} tbody tr:nth-child(1) button[aria-label="Edit name"]`);
  check("the folder pencil opens the same dialog, filled with the name inside the file", await b.waitFor(dlgOpen, 3000) && (await b.evaluate(`${nameBox}.value`)) === "OLD NAME" && (await b.evaluate(`document.getElementById('mgrDlgBody').innerText.includes('003 OLD NAME.dn2prj')`)));
  await setName("fresh name");
  await closeDlg("yes");
  const got = await b.waitFor(`document.querySelector('${PP} .note').textContent.includes('OLD NAME → FRESH NAME')`, 6000);
  check("the .dn2prj is renamed inside and the file to match: '003 FRESH NAME.dn2prj', the old file gone", got && (await peek("003 FRESH NAME.dn2prj")) === "FRESH NAME|003 FRESH NAME.dn2prj|" && (await peek("003 OLD NAME.dn2prj")) === null, await statusOf(PP));
  check("the folder pane shows the new file name", await b.waitFor(`[...document.querySelectorAll('${PL} tbody tr')].some((r) => r.innerText.includes('003 FRESH NAME'))`, 4000));
  await b.click(`${PL} tbody tr:nth-child(2) button[aria-label="Edit name"]`);
  await b.waitFor(dlgOpen, 3000);
  await setName("tune");
  await closeDlg("yes");
  await b.waitFor(`document.querySelector('${PP} .note').textContent.includes('SONG → TUNE')`, 6000);
  check("the .wishesprj.zip is renamed inside (its .dn2prj, the samples kept) and as a file: '004 TUNE.wishesprj.zip'",
    (await peek("004 TUNE.wishesprj.zip")) === "TUNE|004 TUNE.dn2prj|wishes/list.bin" && (await peek("004 SONG.wishesprj.zip")) === null, await statusOf(PP));
  await b.evaluate(opfs(`for (const n of ["003 FRESH NAME.dn2prj", "004 TUNE.wishesprj.zip"]) { try { await d.removeEntry(n); } catch (_) {} } return true;`));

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
