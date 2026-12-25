// Small DOM helpers the manager's tabs share. No device access here.

/** el("button", {class: "x", onclick}, "text", child...) */
export function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (k === "class") n.className = v;
    else n.setAttribute(k, v === true ? "" : String(v));
  }
  // (a false child, from `cond && node`, adds nothing: it showed as the text "false" in the bank lists)
  for (const kid of kids.flat()) if (kid != null && kid !== false) n.append(kid instanceof Node ? kid : String(kid));
  return n;
}

/** a box; TITLE null: no heading (a panel's only part: the tab names it) */
export function section(title, ...kids) {
  return el("section", {}, title ? el("h2", {}, title) : null, ...kids);
}

/** Save bytes as a file in the browser's download folder. */
export function download(name, bytes, type = "application/octet-stream") {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = el("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Ask with the page's dialog; resolves true on Continue. */
export function ask(lines) {
  const dlg = document.getElementById("mgrDlg");
  const body = document.getElementById("mgrDlgBody");
  body.replaceChildren(...lines.map((l) => el("p", {}, l)));
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "yes"), { once: true });
    dlg.showModal();
  });
}

/** Ask for a line of text; resolves the text, or null on Cancel. */
export function askText(question, value = "", maxLength = 15) {
  const input = el("input", { type: "text", value, maxlength: maxLength, style: "width:100%;text-transform:uppercase" });
  const dlg = document.getElementById("mgrDlg");
  document.getElementById("mgrDlgBody").replaceChildren(el("p", {}, question), input);
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "yes" ? input.value : null), { once: true });
    dlg.showModal();
    input.focus();
  });
}

/** The tag dialog's groups (the User, 2026-11-29): drum sounds, synth type; every other tag lands in "Other". Each group sorted A-Z. */
const TAG_GROUPS = [
  ["Drum sounds", ["KICK", "SNARE", "HI-HAT", "CYMBAL", "PERCUSSION"]],
  ["Synth type", ["LEAD", "PAD", "BASS", "CHORD", "ARPEGGIO", "TEXTURE", "BRASS", "STRINGS"]],
];

/** ALL (every tag name) -> [[group label, names A-Z]]: Drum sounds, Synth type, then Other; empty groups left out */
export function tagGroups(all) {
  const placed = new Set(TAG_GROUPS.flatMap(([, names]) => names));
  const groups = TAG_GROUPS.map(([label, names]) => [label, all.filter((t) => names.includes(t.toUpperCase()))]);
  groups.push(["Other", all.filter((t) => !placed.has(t.toUpperCase()))]);
  return groups.map(([label, names]) => [label, [...names].sort((a, b) => a.localeCompare(b))]).filter(([, names]) => names.length);
}

/** Edit a preset's name and tags (the User, 2026-11-27): TITLE, NAME, TAGS (names ticked), ALL (every tag name) ->
 *  {name, tags} or null on Cancel. With ALL null: the name alone (a project, the User, 2026-12-05) -> {name} */
export function editDialog(title, name, tags, all) {
  const nameOnly = all == null;
  all = all ?? [];
  tags = tags ?? [];
  const input = el("input", { type: "text", value: name, maxlength: 15, style: "width:100%;text-transform:uppercase" });
  const boxes = all.map((t) => { const b = el("input", { type: "checkbox", value: t }); b.checked = tags.includes(t); return b; });
  const box = new Map(boxes.map((b) => [b.value, b]));
  const sections = tagGroups(all).flatMap(([label, names]) => [
    el("p", { class: "note" }, label),
    el("div", { class: "taggrid" }, ...names.map((n) => el("label", {}, box.get(n), " ", n.toLowerCase()))),
  ]);
  const dlg = document.getElementById("mgrDlg");
  document.getElementById("mgrDlgBody").replaceChildren(el("p", {}, el("b", {}, title)), el("p", { class: "note" }, "Name"), input, ...sections);
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue !== "yes" ? null : nameOnly ? { name: input.value } : { name: input.value, tags: boxes.filter((b) => b.checked).map((b) => b.value) }), { once: true });
    dlg.showModal();
    input.focus();
  });
}

/** Pick one local file; resolves {name, bytes} or null. */
export function pickFile(accept) {
  const input = el("input", { type: "file", accept, hidden: true });
  document.body.append(input);
  return new Promise((resolve) => {
    input.addEventListener("change", async () => {
      const f = input.files?.[0];
      input.remove();
      resolve(f ? { name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) } : null);
    }, { once: true });
    input.click();
  });
}

export function bytesText(n) {
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MB`;
  if (n >= 1 << 10) return `${(n / (1 << 10)).toFixed(1)} KB`;
  return `${n} B`;
}

/** A status line: state.set("text", "ok" | "bad" | "warn" | ""). */
/** FN as a transfer on Wishes' sample link (LINK.transfer: its messages carry PAUSE, the engine held; protocol-7d03.md
 *  section 1); a page without it (an older Wishes) runs FN as it is */
export const linkTransfer = (link, fn, opts) => (link && typeof link.transfer === "function" ? link.transfer(fn, opts) : fn());
/** a tab's status line (the progress bar is the manager's own: ctx.progress) */
export function statusLine() {
  const p = el("p", { class: "note" });
  return { node: p, set(text, kind = "") { p.textContent = text; p.className = `note ${kind}`; } };
}

export function errorText(e) {
  return e instanceof Error ? e.message : String(e);
}

const TRASH = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v5M9.2 6.5v5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
/** the delete icon (a trash can), as an element */
export function trashIcon() {
  const t = document.createElement("template");
  t.innerHTML = TRASH;
  return t.content.firstChild;
}
const FOLDER = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M1.5 4.5v8h13v-7H7.5L6 4H1.5z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';
/** the folder icon, as an element */
export function folderIcon() {
  const t = document.createElement("template");
  t.innerHTML = FOLDER;
  return t.content.firstChild;
}

const ICONS = {
  newfolder: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M1.5 4v8.5h13v-7H7.5L6 4H1.5zM8 7v4M6 9h4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"/></svg>',
  moveto: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M1.5 4v8.5h13v-7H7.5L6 4H1.5zM5 9h5.5M8.5 7l2 2-2 2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"/></svg>',
  download: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M2.5 13.5h11" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  rename: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3 13l.6-2.6L10.8 3.2a1.1 1.1 0 0 1 1.6 0l.4.4a1.1 1.1 0 0 1 0 1.6L5.6 12.4 3 13z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>',
  lock: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="3.5" y="7" width="9" height="7" rx="1.2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  totrack: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M1.5 3.5h13v4h-13zM8 8v4M5.5 9.8 8 12.3l2.5-2.5M3 14.5h10" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  yes: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 4.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  no: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3.8 3.8l8.4 8.4M12.2 3.8l-8.4 8.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  upload: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M8 11V3M4.5 6.5 8 3l3.5 3.5M2.5 13.5h11" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  withsamples: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M6 2v7M3 6l3 3 3-3M1.5 13.5h7" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 3v7.2" fill="none" stroke="currentColor" stroke-width="1.3"/><ellipse cx="11.6" cy="10.6" rx="1.6" ry="1.2" fill="currentColor"/><path d="M13 3l2 .8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
};
/** an icon by name (download, withsamples, upload, rename, lock), as an element */
export function icon(name) {
  const t = document.createElement("template");
  t.innerHTML = ICONS[name];
  return t.content.firstChild;
}
/** the lock shown on a write-protected item (the User, 2026-11-27: "an icon lock for the locked items") */
export function lockMark() {
  return el("span", { class: "lockmark", title: "Write-protected on the DN2: it cannot be deleted or replaced", "aria-label": "write-protected" }, icon("lock"));
}
/** the toolbar's lock button (the User, 2026-11-27: "unlock/lock using the lock icon next to the delete icon"):
 *  ONCLICK(); its count follows the ticked rows (set(n)) */
export function lockButton(onclick) {
  const count = el("span", {}, " 0");
  const b = el("button", { class: "quiet", disabled: true, "aria-label": "Lock or unlock the ticked ones", title: "Lock or unlock the ticked ones (locked: the DN2 refuses to delete or replace them)", onclick }, icon("lock"), count);
  b.set = (n) => { b.disabled = !n; count.textContent = ` ${n}`; };
  return b;
}
/** a button that is an icon (the User, 2026-11-27: "use icons for the buttons"): its label for screen readers and the tooltip */
export function iconButton(name, label, onclick) {
  return el("button", { class: "quiet sm", "aria-label": label, title: label, onclick }, icon(name));
}

/** a delete button: the icon alone, its label for screen readers and the tooltip (the User, 2026-11-26) */
export function deleteButton(onclick, label = "Delete") {
  return el("button", { class: "quiet sm", "aria-label": label, title: label, onclick }, trashIcon());
}

/**
 * Ticking several rows (the User, 2026-11-26): a checkbox a row, shift-click ticks or unticks the range from the last
 * click, "Select all" / "Select none", and the action button shows the count. bind(order, refresh):
 * order() -> the selectable ids in the shown order; refresh() redraws the rows (after a range or select-all).
 */
export function multiSelect(label, act, label2 = null, act2 = null) {
  const chosen = new Set();
  let last = null, order = () => [], refresh = () => {};
  const count = el("span", {}, " 0");
  const btn = el("button", { class: "quiet", disabled: true, "aria-label": label, title: label, onclick: () => act([...chosen]) }, trashIcon(), count);
  // the second action (a download) is an icon with the count too (the User, 2026-11-27: "use icons for the buttons")
  const count2 = el("span", {}, " 0");
  const btn2 = label2 ? el("button", { class: "quiet", disabled: true, "aria-label": label2, title: label2, onclick: () => act2([...chosen]) }, icon("download"), count2) : null;
  const all = el("button", { class: "quiet" }, "Select all"), none = el("button", { class: "quiet" }, "Select none");
  // one tick box for all of them (the User, 2026-11-27: "select one, none, some, all"): ticked = all, half = some;
  // a click ticks all, or none when all are
  const head = el("input", { type: "checkbox", "aria-label": "Select all or none", title: "All / none" });
  head.addEventListener("click", () => {
    const ids = order();
    if (ids.length && ids.every((i) => chosen.has(i))) chosen.clear(); else ids.forEach((i) => chosen.add(i));
    last = null; refresh(); sync();
  });
  const sync = () => {
    btn.disabled = !chosen.size;
    count.textContent = ` ${chosen.size}`;
    if (btn2) { btn2.disabled = !chosen.size; count2.textContent = ` ${chosen.size}`; }
    none.disabled = !chosen.size;
    const ids = order(), n = ids.filter((i) => chosen.has(i)).length;
    head.checked = n > 0 && n === ids.length; head.indeterminate = n > 0 && n < ids.length; head.disabled = !ids.length;
    api.onchange?.();
  };
  all.onclick = () => { order().forEach((i) => chosen.add(i)); last = null; refresh(); sync(); };
  none.onclick = () => { chosen.clear(); last = null; refresh(); sync(); };
  /** tick (ON) or untick ID; with SHIFT, the range from the last one clicked too */
  function set(id, on, shift) {
    const ids = order();
    if (shift && last !== null && ids.includes(last) && ids.includes(id)) {
      const a = ids.indexOf(last), b = ids.indexOf(id);
      for (const k of ids.slice(Math.min(a, b), Math.max(a, b) + 1)) { if (on) chosen.add(k); else chosen.delete(k); }
    } else if (on) chosen.add(id); else chosen.delete(id);
    last = id;
  }
  const box = (id) => el("input", {
    type: "checkbox", "aria-label": "select", checked: chosen.has(id) || undefined,
    onclick: (ev) => { set(id, ev.target.checked, ev.shiftKey); if (ev.shiftKey) refresh(); sync(); },
  });
  /** a click on ID's row (the User, 2026-11-27: "clicking a row should select it"): toggles it, shift: the range.
   *  Clicks on the row's own controls (tick box, buttons, links, fields) are theirs */
  const rowClick = (ev, id) => {
    if (ev.target.closest("input,button,a,select,textarea,.tw")) return;
    set(id, !chosen.has(id), ev.shiftKey); refresh(); sync();
  };
  const api = {
    chosen, btn, btn2, all, none, head, box, rowClick, sync,
    /** tick or untick IDS together (a folder's files) */
    setMany(ids, on) { for (const i of ids) { if (on) chosen.add(i); else chosen.delete(i); } last = null; refresh(); sync(); },
    onchange: null,          // () => void, called after every change of the ticks (a two-pane browser's arrows)
    clear() { chosen.clear(); last = null; sync(); },
    bind(o, r) { order = o; refresh = r; sync(); },
  };
  return api;
}
