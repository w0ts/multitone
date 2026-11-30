// A two-pane browser (the User, 2026-11-26): the computer on the left, the DN2 on the right, → and ← between them,
// and drag and drop both ways (rows from one pane to the other, files from the desktop onto the right pane).
// The shared style's two panes (common.css: .panes > .pane, .pane-head, .pane-body; .mid; .pane.over on a drop).
// Generic: the tab gives both panes and what the arrows and drops do (Presets first; Kits and Projects next).

import { el } from "./ui.js";

/**
 * twoPanes({left, right, toRight, toLeft}) -> {node, sync()}
 *   left, right  {node, dragType}: the pane's element and the drag data type its rows carry
 *   toRight      {run(), ready() -> "" | why not, drop({items, files, entries, row})}: → and drops on the right pane
 *                (items: the left rows' drag data; files: the desktop's files; row: the right row dropped on, or null)
 *   toLeft       {run(), ready() -> "" | why not, drop({items})}: ← and drops on the left pane
 * sync() sets the arrows' states again (call it after anything ready() reads changes).
 */
export function twoPanes({ left, right, toRight, toLeft }) {
  const rightBtn = el("button", { class: "quiet arrow", "data-dir": "right", "data-changes": "", "aria-label": "Send to the DN2", onclick: () => toRight.run() }, "→");
  const leftBtn = el("button", { class: "quiet arrow", "data-dir": "left", "aria-label": "Save to the folder", onclick: () => toLeft.run() }, "←");
  const sync = () => {
    for (const [btn, side, label] of [[rightBtn, toRight, "Send to the DN2"], [leftBtn, toLeft, "Save to the folder"]]) {
      const why = side.ready();
      btn.disabled = !!why;
      btn.title = why || label;
    }
  };

  // drops: a pane takes the other pane's rows; the right pane also takes files from the desktop
  const takes = (dt, types) => types.some((t) => dt.types.includes(t));
  function dropZone(pane, types, onDrop) {
    let over = null;
    const mark = (row) => { over?.classList.remove("droprow"); over = row; over?.classList.add("droprow"); };
    pane.node.addEventListener("dragover", (ev) => {
      if (!takes(ev.dataTransfer, types)) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "copy";
      pane.node.classList.add("over");
      mark(ev.target.closest?.("tr[data-slot]") || null);
    });
    pane.node.addEventListener("dragleave", (ev) => {
      if (pane.node.contains(ev.relatedTarget)) return;
      pane.node.classList.remove("over"); mark(null);
    });
    pane.node.addEventListener("drop", (ev) => {
      if (!takes(ev.dataTransfer, types)) return;
      ev.preventDefault();
      pane.node.classList.remove("over"); mark(null);
      const raw = ev.dataTransfer.getData(types[0]);
      let items = null;
      try { items = raw ? JSON.parse(raw) : null; } catch (_) { items = null; }
      // the dropped files' entries too (a folder from the desktop keeps its tree): read now, the list ends with the event
      const entries = [...(ev.dataTransfer.items || [])].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
      onDrop({ items, files: [...(ev.dataTransfer.files || [])], entries, row: ev.target.closest?.("tr[data-slot]") || null });
    });
  }
  dropZone(right, [left.dragType, "Files"], (d) => toRight.drop(d));
  dropZone(left, [right.dragType], (d) => toLeft.drop(d));

  const node = el("div", { class: "panes" }, left.node, el("div", { class: "mid arrows" }, rightBtn, leftBtn), right.node);
  sync();
  return { node, sync };
}
