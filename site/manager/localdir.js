// The computer's side of a two-pane browser (twopanes.js): one local folder, opened with Chrome's File System Access
// API (showDirectoryPicker), listing its files of one type. The folder is remembered across reloads (IndexedDB, one
// per KEY); when the browser wants its access asked again, the pane shows the folder's name as a button that asks.
// Without the API (not Chrome) the pane says so in one line; the DN2 side keeps working.
import { el, multiSelect, bytesText, errorText, folderIcon } from "./ui.js";

const DB = "multitone-manager", STORE = "folders";

/** one request on the folders store -> its result; rejects on any IndexedDB error */
function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction(STORE, mode), req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => { db.close(); resolve(req.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

export const hasFolderApi = () => typeof window.showDirectoryPicker === "function";

/** a file name the folder accepts: the instrument's names may hold characters a file system refuses */
export const safeFileName = (name) => name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");

const MODE = { mode: "readwrite" };
const granted = async (h, ask) => {
  if (typeof h.queryPermission !== "function") return true;
  if ((await h.queryPermission(MODE)) === "granted") return true;
  return ask && (await h.requestPermission(MODE)) === "granted";
};

/**
 * localPane({key, ext, dragType, onChange, say}) -> {node, sel, folder(), files(), chosenFiles(), read(name), write(name, bytes), exists(name), refresh()}
 *   key       the IndexedDB key of the remembered folder (one a tab: "presets", ...)
 *   ext       the listed files' extension (".dn2pst")
 *   dragType  the drag data type of its rows: the ticked rows' file names (or the dragged row's alone), as JSON
 *   onChange  () => void after the folder, its listing or the ticks change (the arrows' states)
 *   say       (text, kind) => void, the tab's status line
 */
export function localPane({ key, ext, dragType, onChange = () => {}, say = () => {} }) {
  let dir = null;            // the open folder, access granted
  let remembered = null;     // a remembered folder whose access must be asked again
  let files = [];            // [{name, size}] in name order
  const tbody = el("tbody");
  const sel = multiSelect("", () => {});        // the ticks, shift-range, Select all / none (its delete button unused)
  sel.onchange = onChange;
  const name = el("span", { class: "fname" });
  const pickBtn = el("button", { class: "quiet", title: "Open a folder", "aria-label": "Open a folder", onclick: () => pick() }, folderIcon());
  const allowBtn = el("button", { class: "quiet", hidden: true, onclick: () => allow() });
  const again = el("button", { class: "quiet", title: "Read the folder again", "aria-label": "Read the folder again", disabled: true, onclick: () => refresh() }, "↻");

  async function open(h) {
    dir = h; remembered = null;
    allowBtn.hidden = true;
    name.textContent = h.name;
    again.disabled = false;
    await refresh();
  }
  async function pick() {
    let h;
    // the picker opens where this type's folder last was (the User, 2026-11-26: "remember the folder i last picked,
    // per type"): the remembered folder itself when there is one, else Chrome's memory for this id
    let start = dir || remembered;
    if (!start) { try { start = await idb("readonly", (s) => s.get(key)); } catch (_) { start = null; } }
    try { h = await window.showDirectoryPicker({ id: `multitone-${key}`, ...MODE, ...(start ? { startIn: start } : {}) }); }
    catch (e) { if (e?.name !== "AbortError") say(`Folder: ${errorText(e)}`, "bad"); return; }
    try { await idb("readwrite", (s) => s.put(h, key)); } catch (_) { /* not remembered: works for this visit */ }
    await open(h);
  }
  async function allow() {
    try { if (remembered && (await granted(remembered, true))) await open(remembered); }
    catch (e) { say(`Folder: ${errorText(e)}`, "bad"); }
  }
  /** a listed name ("MD/MD 00 INIT.dn2pst") -> its file handle, through its folders */
  async function fileAt(n) {
    const parts = n.split("/");
    let d = dir;
    for (const part of parts.slice(0, -1)) d = await d.getDirectoryHandle(part);
    return d.getFileHandle(parts[parts.length - 1]);
  }
  async function refresh() {
    if (!dir) return;
    const list = [];
    // the folder and its sub-folders, four levels down (the User's "Presets" folder holds one folder a set):
    // a file inside one is named by its path, "MD/MD 00 INIT.dn2pst"
    async function walk(d, prefix, depth) {
      for await (const [n, h] of d.entries()) {
        if (n.startsWith(".")) continue;
        if (h.kind === "file" && n.toLowerCase().endsWith(ext)) list.push({ name: prefix + n, size: (await h.getFile()).size });
        else if (h.kind === "directory" && depth < 4) await walk(h, `${prefix}${n}/`, depth + 1);
      }
    }
    try { await walk(dir, "", 0); } catch (e) { say(`${dir.name}: ${errorText(e)}`, "bad"); }
    files = list.sort((a, b) => a.name.localeCompare(b.name));
    const still = new Set(files.map((f) => f.name));
    for (const n of [...sel.chosen]) if (!still.has(n)) sel.chosen.delete(n);
    render();
    sel.sync();
  }
  const dragStart = (ev, f) => {
    const names = sel.chosen.has(f.name) ? files.filter((x) => sel.chosen.has(x.name)).map((x) => x.name) : [f.name];
    ev.dataTransfer.setData(dragType, JSON.stringify(names));
    ev.dataTransfer.effectAllowed = "copy";
  };
  function render() {
    tbody.replaceChildren(...files.map((f) => el("tr", { draggable: "true", "data-file": f.name, ondragstart: (ev) => dragStart(ev, f) },
      el("td", {}, sel.box(f.name)),
      el("td", { title: f.name }, f.name.slice(0, -ext.length)),
      el("td", { class: "num note" }, bytesText(f.size)))));
  }
  sel.bind(() => files.map((f) => f.name), render);

  const node = el("div", { class: "pane local" });
  if (!hasFolderApi()) {
    node.append(el("div", { class: "pane-head" }, el("span", { class: "note" }, "Local folders need Chrome.")));
  } else {
    node.append(
      el("div", { class: "pane-head" }, pickBtn, allowBtn, name, again, sel.all, sel.none),
      el("div", { class: "pane-body" }, el("table", {}, tbody)));
    (async () => {                // the remembered folder, if any
      let h = null;
      try { h = await idb("readonly", (s) => s.get(key)); } catch (_) { return; }
      if (!h || dir) return;
      try {
        if (await granted(h, false)) { await open(h); return; }
      } catch (_) { /* asked below */ }
      remembered = h;
      allowBtn.replaceChildren(folderIcon(), ` ${h.name}`);
      allowBtn.title = `Allow access to ${h.name}`;
      allowBtn.hidden = false;
    })();
  }

  return {
    node, sel, refresh,
    folder: () => dir,
    files: () => files,
    /** the ticked files, in the listing's order */
    chosenFiles: () => files.filter((f) => sel.chosen.has(f.name)),
    async read(n) { return new Uint8Array(await (await (await fileAt(n)).getFile()).arrayBuffer()); },
    async exists(n) { try { await fileAt(n); return true; } catch (_) { return false; } },
    async write(n, bytes) {
      const w = await (await dir.getFileHandle(n, { create: true })).createWritable();
      try { await w.write(bytes); await w.close(); } catch (e) { await w.abort?.(); throw e; }
    },
  };
}
