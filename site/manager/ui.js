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
  const btn2 = label2 ? el("button", { class: "quiet", disabled: true, onclick: () => act2([...chosen]) }, `${label2} (0)`) : null;
  const all = el("button", { class: "quiet" }, "Select all"), none = el("button", { class: "quiet" }, "Select none");
  const sync = () => {
    btn.disabled = !chosen.size;
    count.textContent = ` ${chosen.size}`;
    if (btn2) { btn2.disabled = !chosen.size; btn2.textContent = `${label2} (${chosen.size})`; }
    none.disabled = !chosen.size;
    api.onchange?.();
  };
  all.onclick = () => { order().forEach((i) => chosen.add(i)); last = null; refresh(); sync(); };
  none.onclick = () => { chosen.clear(); last = null; refresh(); sync(); };
  const box = (id) => el("input", {
    type: "checkbox", "aria-label": "select", checked: chosen.has(id) || undefined,
    onclick: (ev) => {
      const on = ev.target.checked, ids = order();
      if (ev.shiftKey && last !== null && ids.includes(last) && ids.includes(id)) {
        const a = ids.indexOf(last), b = ids.indexOf(id);
        for (const k of ids.slice(Math.min(a, b), Math.max(a, b) + 1)) { if (on) chosen.add(k); else chosen.delete(k); }
        refresh();
      } else if (on) chosen.add(id); else chosen.delete(id);
      last = id; sync();
    },
  });
  const api = {
    chosen, btn, btn2, all, none, box, sync,
    onchange: null,          // () => void, called after every change of the ticks (a two-pane browser's arrows)
    clear() { chosen.clear(); last = null; sync(); },
    bind(o, r) { order = o; refresh = r; sync(); },
  };
  return api;
}
