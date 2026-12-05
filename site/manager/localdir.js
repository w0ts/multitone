// The computer's side of a two-pane browser (twopanes.js): one local folder, opened with Chrome's File System Access
// API (showDirectoryPicker), listing its files of one type. The folder is remembered across reloads (IndexedDB, one
// per KEY); when the browser wants its access asked again, the pane shows the folder's name as a button that asks.
// Without the API (not Chrome) the pane says so in one line; the DN2 side keeps working.
import { el, multiSelect, bytesText, errorText, folderIcon, ask, iconButton } from "./ui.js";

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
 * localPane({key, ext, dragType, onChange, say, tree, depth}) -> {node, sel, folder(), files(), chosenFiles(), units(names), read(name), write(name, bytes), exists(name), refresh()}
 *   key       the IndexedDB key of the remembered folder (one a tab: "presets", ...)
 *   ext       the listed files' extension (".dn2pst"), or a list of them ([".wav", ".aif", ...])
 *   tree      true: the sub-folders show as folders, ▸ to open (▾ open), their files indented under them; a folder's
 *             tick ticks all it holds, and dragging it drags all it holds (the User, 2026-11-27: Samples). false
 *             (default): one flat list, a file named by its path
 *   depth     how many sub-folder levels are read (default 4)
 *   edit      (name) => void: a file row gets the edit icon (presets: their name and tags), its only row button
 *   editTitle the edit button's label (default "Edit name and tags"; projects: "Edit name")
 *   dragType  the drag data type of its rows: the ticked rows' file names (or the dragged row's alone), as JSON
 *   onChange  () => void after the folder, its listing or the ticks change (the arrows' states)
 *   say       (text, kind) => void, the tab's status line
 */
export function localPane({ key, ext, dragType, onChange = () => {}, say = () => {}, tree = false, depth: levels = 4, edit = null, editTitle = "Edit name and tags" }) {
  const exts = (Array.isArray(ext) ? ext : [ext]).map((x) => x.toLowerCase());
  const takes = (n) => exts.some((x) => n.toLowerCase().endsWith(x));
  const shown = (n) => { const b = n.split("/").pop(); return exts.length === 1 ? b.slice(0, -exts[0].length) : b.replace(/\.[^.]*$/, ""); };
  const opened = new Set();  // (tree) the folders open, by path
  let here = "";             // (tree) the folder the list shows (double-click goes in, ↑ goes up): "" its top
  let dir = null;            // the open folder, access granted
  let remembered = null;     // a remembered folder whose access must be asked again
  let files = [];            // [{name, size}] in name order
  let dirs = new Set();      // every sub-folder read, empty ones too (the User, 2026-11-27: "show empty folders")
  const tbody = el("tbody");
  // the ticks (row click, shift-range, the head's all / some / none); its trash deletes the ticked files from the
  // folder (the User, 2026-11-27: "add the delete icon on the left")
  const sel = multiSelect("Delete the ticked files from the folder", (names) => removeLocal(names));
  sel.onchange = onChange;
  const name = el("span", { class: "fname", title: "The folder's top", onclick: () => { if (tree) go(""); } });
  const pickBtn = el("button", { class: "quiet", title: "Open a folder", "aria-label": "Open a folder", onclick: () => pick() }, folderIcon());
  const allowBtn = el("button", { class: "quiet", hidden: true, onclick: () => allow() });
  const again = el("button", { class: "quiet", title: "Read the folder again", "aria-label": "Read the folder again", disabled: true, onclick: () => refresh() }, "↻");
  const upBtn = el("button", { class: "quiet", title: "One level up", "aria-label": "One level up", disabled: true, hidden: !tree, onclick: () => go(parentOf(here)) }, "↑");
  const path = el("span", { class: "crumb" });
  /** (tree) show folder D ("" the top), its path in the head, each level a link up to it */
  function go(d) {
    here = d; render();
  }
  function drawPath() {
    upBtn.disabled = !here;
    const parts = here ? here.split("/") : [];
    path.replaceChildren(...parts.flatMap((p, i) => {
      const to = parts.slice(0, i + 1).join("/");
      return [" / ", i === parts.length - 1 ? el("b", {}, p) : el("a", { href: "#", onclick: (ev) => { ev.preventDefault(); go(to); } }, p)];
    }));
  }

  async function open(h) {
    dir = h; remembered = null; here = "";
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
  /** delete NAMES from the folder after one confirmation; then the folders that held only them, deepest first (a
   *  folder that still holds something else, a file this list does not show, stays) */
  async function removeLocal(names) {
    if (!dir || !names.length) return;
    if (!(await ask([`Delete ${names.length} file${names.length === 1 ? "" : "s"} from ${dir.name} on this computer?`, "They go for good (not to the Trash)."]))) return;
    const dirAt = async (p) => { let d = dir; for (const part of p ? p.split("/") : []) d = await d.getDirectoryHandle(part); return d; };
    const parentPath = (n) => n.slice(0, Math.max(0, n.lastIndexOf("/")));
    let gone = 0;
    for (const n of names) {
      try { await (await dirAt(parentPath(n))).removeEntry(n.split("/").pop()); gone++; }
      catch (e) { say(`${n}: ${errorText(e)}`, "bad"); }
    }
    const emptied = [...new Set(names.flatMap((n) => { const ps = n.split("/").slice(0, -1); return ps.map((_, i) => ps.slice(0, i + 1).join("/")); }))]
      .filter((d) => files.filter((f) => f.name.startsWith(d + "/")).every((f) => names.includes(f.name)))
      .sort((a, b) => b.split("/").length - a.split("/").length);
    for (const d of emptied) { try { await (await dirAt(parentPath(d))).removeEntry(d.split("/").pop()); } catch (_) { /* not empty: stays */ } }
    for (const n of names) sel.chosen.delete(n);
    await refresh();
    say(`${gone} of ${names.length} deleted from ${dir.name}.`, gone === names.length ? "ok" : "warn");
  }
  async function refresh() {
    if (!dir) return;
    const list = [], found = new Set();
    // the folder and its sub-folders, four levels down (the User's "Presets" folder holds one folder a set):
    // a file inside one is named by its path, "MD/MD 00 INIT.dn2pst"
    async function walk(d, prefix, depth) {
      for await (const [n, h] of d.entries()) {
        if (n.startsWith(".")) continue;
        if (h.kind === "file" && takes(n)) list.push({ name: prefix + n, size: (await h.getFile()).size });
        else if (h.kind === "directory" && depth < levels) { found.add(prefix + n); await walk(h, `${prefix}${n}/`, depth + 1); }
      }
    }
    try { await walk(dir, "", 0); } catch (e) { say(`${dir.name}: ${errorText(e)}`, "bad"); }
    files = list.sort((a, b) => a.name.localeCompare(b.name));
    dirs = found;
    const still = new Set(files.map((f) => f.name));
    for (const n of [...sel.chosen]) if (!still.has(n)) sel.chosen.delete(n);
    render();
    sel.sync();
  }
  const dragNames = (ev, names) => {
    ev.dataTransfer.setData(dragType, JSON.stringify(names));
    ev.dataTransfer.effectAllowed = "copy";
  };
  const dragStart = (ev, f) => dragNames(ev, sel.chosen.has(f.name) ? files.filter((x) => sel.chosen.has(x.name)).map((x) => x.name) : [f.name]);
  const fileRow = (f, d = 0) => el("tr", { draggable: "true", "data-file": f.name, class: sel.chosen.has(f.name) ? "sel" : null,
    ondragstart: (ev) => dragStart(ev, f), onclick: (ev) => sel.rowClick(ev, f.name) },
    el("td", {}, sel.box(f.name)),
    el("td", { title: f.name, style: d ? `padding-left:${pad(d)}` : null }, shown(f.name)),
    el("td", { class: "num note" }, bytesText(f.size)),
    edit && el("td", { class: "acts" }, iconButton("rename", editTitle, () => edit(f.name))));
  function render() {
    if (tree) renderTree();
    else tbody.replaceChildren(...files.map((f) => fileRow(f)));
  }

  // ---- the tree (tree: true) ----
  const pad = (d) => `calc(${d} * 1.3em + var(--sp-2))`;
  const parentOf = (p) => p.slice(0, Math.max(0, p.lastIndexOf("/")));
  const folders = () => {
    const out = new Set(dirs);
    for (const f of files) { const ps = f.name.split("/").slice(0, -1); ps.forEach((_, i) => out.add(ps.slice(0, i + 1).join("/"))); }
    return out;
  };
  const inside = (d) => files.filter((f) => f.name.startsWith(d + "/"));
  function renderTree() {
    const all = folders(), rows = [];
    if (here && !all.has(here)) here = "";            // (gone after ↻: back to the top)
    drawPath();
    const cmp = (a, b) => a.localeCompare(b, undefined, { numeric: true });
    const walk = (d, depth) => {
      const pre = d ? d + "/" : "";
      for (const sub of [...all].filter((x) => parentOf(x) === d).sort(cmp)) {
        const held = inside(sub), n = held.filter((f) => sel.chosen.has(f.name)).length, open = opened.has(sub);
        const box = el("input", { type: "checkbox", "aria-label": `select the folder ${sub}`, onclick: (ev) => sel.setMany(held.map((f) => f.name), ev.target.checked) });
        box.checked = n > 0 && n === held.length; box.indeterminate = n > 0 && n < held.length; box.disabled = !held.length;
        // ▸ opens it, a click on the row selects all it holds, a double-click goes in (the User, 2026-11-27)
        rows.push(el("tr", { class: "folder" + (n && n === held.length ? " sel" : ""), draggable: "true", "data-dir": sub, title: "Double-click to go in",
          ondragstart: (ev) => dragNames(ev, held.map((f) => f.name)),
          onclick: (ev) => {
            if (ev.target.closest("input,button") || ev.detail > 1) return;
            if (ev.target.closest(".tw")) { if (open) opened.delete(sub); else opened.add(sub); render(); return; }
            sel.setMany(held.map((f) => f.name), !(n && n === held.length));
          },
          ondblclick: (ev) => { if (ev.target.closest("input,button")) return; go(sub); } },
          el("td", {}, box),
          el("td", { style: `padding-left:${pad(depth)}`, title: sub }, el("span", { class: "tw" }, open ? "▾" : "▸"), el("b", {}, sub.slice(pre.length)), el("span", { class: "note" }, ` ${held.length}`)),
          el("td", { class: "num note" }, held.length ? bytesText(held.reduce((a, f) => a + f.size, 0)) : "empty"),
          edit && el("td", {})));
        if (open) walk(sub, depth + 1);
      }
      for (const f of files) if (parentOf(f.name) === d) rows.push(fileRow(f, depth));
    };
    walk(here, 0);
    tbody.replaceChildren(...rows);
  }
  /** NAMES (files of this folder) -> [{name, base}]: BASE is the folder path the name is kept below. A folder all of
   *  whose files are in NAMES is kept whole with its own name (the highest such folder; the User: "keeping at least
   *  the top level directory"); a file on its own keeps no folder (base: its own folder) */
  function units(names) {
    const set = new Set(names);
    const whole = (d) => { const h = inside(d); return h.length > 0 && h.every((f) => set.has(f.name)); };
    // only the folders inside the one shown count (the User, 2026-11-28: "i am IN _sample on the left": its name, and
    // the names above it, are never sent); a file right in the shown folder keeps no folder
    const below = (d) => !here || d.startsWith(here + "/");
    return names.map((name) => {
      const ps = name.split("/").slice(0, -1);
      for (let i = 1; i <= ps.length; i++) {
        const d = ps.slice(0, i).join("/");
        if (below(d) && whole(d)) return { name, base: parentOf(d) };
      }
      return { name, base: parentOf(name) };
    });
  }
  // (tree) all / none ticks what the shown folder holds, not the whole tree
  sel.bind(() => files.filter((f) => !tree || !here || f.name.startsWith(here + "/")).map((f) => f.name), render);

  const node = el("div", { class: "pane local" });
  if (!hasFolderApi()) {
    node.append(el("div", { class: "pane-head" }, el("span", { class: "note" }, "Local folders need Chrome.")));
  } else {
    node.append(
      el("div", { class: "pane-head oneline" }, sel.head, pickBtn, allowBtn, upBtn, el("span", { class: "where" }, name, path), again, sel.btn),
      el("div", { class: "pane-body" }, el("table", { class: "fit" }, el("colgroup", {}, el("col", { style: "width:28px" }), el("col"), el("col", { style: "width:6.2em" }), edit && el("col", { style: "width:40px" })), tbody)));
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
      // the folder IS remembered, but Chrome asks again for its access after a reload (until the User answers its
      // prompt with "Allow on every visit"): say so where the list goes, one click opens it (the User, 2026-11-27:
      // "it should remember the last sample folder")
      tbody.replaceChildren(el("tr", {}, el("td", { colspan: "4", class: "note" }, "Last folder: ", el("b", {}, h.name), ". ",
        el("button", { class: "quiet", onclick: () => allow() }, folderIcon(), " Open it again"),
        el("div", {}, "Chrome asks once for access; answer “Allow on every visit” and it opens by itself next time."))));
    })();
  }

  return {
    node, sel, refresh, units,
    folder: () => dir,
    files: () => files,
    /** the ticked files, in the listing's order */
    chosenFiles: () => files.filter((f) => sel.chosen.has(f.name)),
    async read(n) { return new Uint8Array(await (await (await fileAt(n)).getFile()).arrayBuffer()); },
    async exists(n) { try { await fileAt(n); return true; } catch (_) { return false; } },
    /** write N (a path: "Bank B/X.dn2pst" goes into its folder) */
    async write(n, bytes) {
      const parts = n.split("/");
      let d = dir;
      for (const part of parts.slice(0, -1)) d = await d.getDirectoryHandle(part);
      const w = await (await d.getFileHandle(parts[parts.length - 1], { create: true })).createWritable();
      try { await w.write(bytes); await w.close(); } catch (e) { await w.abort?.(); throw e; }
    },
    /** remove N (a path) without asking: the caller has asked */
    async remove(n) {
      const parts = n.split("/");
      let d = dir;
      for (const part of parts.slice(0, -1)) d = await d.getDirectoryHandle(part);
      await d.removeEntry(parts[parts.length - 1]);
    },
  };
}
