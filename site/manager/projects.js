// Projects tab: the 128 project slots on the +Drive. Download a project alone, or with its samples (a .wishesprj.zip:
// the .dn2prj and wishes/: its list and its samples, read back over Wishes' sample link 8, samplesback.js); upload
// one into a slot (its samples' list put back when the file carries it); rename one (its pencil, as presets' ); delete one.
import { el, section, ask, bytesText, statusLine, errorText, multiSelect, lockMark, lockButton, linkTransfer, iconButton, editDialog } from "./ui.js";
import { projectSamples, readbackMissing } from "./samplesback.js";
import { readbackJob } from "./readfast.js";
import { localPane, safeFileName } from "./localdir.js";
import { twoPanes } from "./twopanes.js";

const DRAG = { local: "application/x-multitone-local", device: "application/x-multitone-device" };

const SLOTS = 128;

export function mountProjects(panel, ctx) {
  const st = statusLine();
  const tbody = el("tbody");
  let projects = [];
  // the computer's folder on the left (the two-pane browser, as Presets and Kits; the User, 2026-11-26)
  let panes = null;
  const local = localPane({ key: "projects", ext: [".dn2prj", ".wishesprj.zip"], dragType: DRAG.local, tree: true, onChange: () => panes?.sync?.(), say: (t, k) => st.set(t, k),
    edit: (n) => editLocal(n), editTitle: "Edit name" });
  const sel = multiSelect("Delete selected", () => deleteMany());   // several at once (the User, 2026-11-26); ← saves them

  const reload = () => { ctx.progress(0, 0); return reloadJob().finally(() => ctx.progress(null)); };
  const reloadJob = () => ctx.job("Reading the project slots", async () => {
    const device = await ctx.getDevice();
    projects = (await ctx.dnx.listProjects(device)).filter((p) => p.name.trim() !== "");
    render();
    st.set(`${projects.length} of ${SLOTS} slots hold a project.`);
  }, { pause: false });

  function render() {
    const bySlot = new Map(projects.map((p) => [p.index, p]));
    tbody.replaceChildren(...Array.from({ length: SLOTS }, (_, i) => {
      const slot = i + 1;
      const p = bySlot.get(slot);
      return el("tr", { "data-slot": slot, class: p && sel.chosen.has(slot) ? "sel" : null, draggable: p ? "true" : null, ondragstart: p ? (ev) => dragRow(ev, p) : null,
        onclick: p ? (ev) => sel.rowClick(ev, slot) : null },
        el("td", {}, p && sel.box(slot)),
        el("td", { class: "slot" }, String(slot).padStart(3, "0")),
        el("td", {}, p && p.writable === false && lockMark(), p ? p.name : el("span", { class: "note" }, "empty")),
        // a row's own button: rename alone, as presets (the User, 2026-12-05); a write-protected project has none.
        // ←, → and the toolbar's trash do the rest
        el("td", { class: "acts" }, p && p.writable !== false && iconButton("rename", "Edit name", () => editOnDrive(p))));
    }));
    sel.sync();
    panes?.sync?.();
  }



  // write-protected projects (the lock) are named and left, the rest go (as presets and kits)
  const deleteMany = () => ctx.job(`Deleting ${sel.chosen.size} projects`, async () => {
    const device = await ctx.getDevice();
    const ticked = projects.filter((p) => sel.chosen.has(p.index));
    const locked = ticked.filter((p) => p.writable === false), list = ticked.filter((p) => p.writable !== false);
    if (locked.length) {
      const names = locked.map((p) => `${pad(p.index)} ${p.name}`);
      if (!list.length) { st.set(`Write-protected on the DN2: it refuses to delete ${names.length === 1 ? "it" : "them"}. ${names.join(", ")}.`, "warn"); return; }
      if (!(await ask([`${locked.length} of the ${ticked.length} ticked projects are write-protected on the DN2 and stay:`, ...names, `Delete the other ${list.length}?`]))) return;
    }
    if (await ctx.dnx.deleteProjects(device, list)) { sel.clear(); await reloadQuiet(); }
  }, { changes: true });

  // ---- renaming a project (the User, 2026-12-05: "use the same edit paradigm as we use for presets") ----
  // the name is inside the project, so the DN2's side is an overwrite of the slot (a copy of it first, the write read
  // back); the folder's side edits the .dn2prj (and a .wishesprj.zip's) and renames the file to match
  const STAGE = { read: [0, 0.25], backup: [0.25, 0.5], write: [0.5, 0.8], verify: [0.8, 1] };
  const editOnDrive = async (p) => {
    const want = await editDialog(`${pad(p.index)} ${p.name}`, p.name, null, null);
    if (!want) return;
    await ctx.job(`Renaming ${p.name}`, async () => {
      try {
        const r = await ctx.dnx.renameProject(await ctx.getDevice(), p, want.name, {
          onStatus: (t) => st.set(t),
          onProgress: (done, total, stage) => { const [a, b] = STAGE[stage] || STAGE.write; ctx.progress(a + (total ? Math.min(1, done / total) : 0) * (b - a), 1); },
        });
        st.set(r.outcome === "written" ? `${r.from} → ${r.to}: ${r.verified ? "written and read back" : `written, NOT verified${r.problem ? ` (${r.problem})` : ""}`}${r.notes.length ? ` (${r.notes.join("; ")})` : ""}.`
          : r.outcome === "unchanged" ? "Nothing changed." : "Cancelled.", r.outcome === "written" && !r.verified ? "warn" : "ok");
        if (r.outcome === "written") await reloadUntilNamed(p.index, r.to);
      } finally { ctx.progress(null); await reloadQuiet(); }
    }, { pause: true, changes: true });   // a project is a transfer: the engine held
  };
  // a project file in the folder: its name edited inside it, and the file renamed to match ("003 OLD.dn2prj" ->
  // "003 NEW.dn2prj": the part before the old name kept)
  async function editLocal(n) {
    const { projectFields, renameProjectFileBytes } = await import("./projname.js");
    const { unpackProject, replaceProjectInZip } = await import("./zipout.js");
    let raw, pack, now;
    try {
      raw = await local.read(n);
      pack = await unpackProject({ name: n, bytes: raw });
      now = await projectFields(pack.project.name, pack.project.bytes);
    } catch (x) { st.set(`${n}: ${errorText(x)}`, "bad"); return; }
    const want = await editDialog(n.split("/").pop(), now.name, null, null);
    if (!want) return;
    try {
      const plan = await renameProjectFileBytes(pack.project.name, pack.project.bytes, want.name);
      if (!plan.changed) { st.set("Nothing changed."); return; }
      const asNew = (base, ext) => {      // BASE with the old name at its end swapped for the new one
        const stem = base.slice(0, base.length - ext.length);
        return (stem.endsWith(now.name) ? safeFileName(stem.slice(0, stem.length - now.name.length) + plan.to) : stem) + ext;
      };
      const base = n.split("/").pop(), dirOf = n.slice(0, n.length - base.length);
      const isZip = /\.wishesprj\.zip$/i.test(base);
      const newBase = asNew(base, base.match(isZip ? /\.wishesprj\.zip$/i : /\.dn2prj$/i)[0]);
      const to = dirOf + newBase;
      if (to !== n && (await local.exists(to)) && !(await ask([`Replace ${newBase} in the folder?`]))) return;
      const out = isZip
        ? await replaceProjectInZip(raw, ({ name }) => ({ name: asNew(name, ".dn2prj"), bytes: plan.bytes }))
        : plan.bytes;
      await local.write(to, out);
      if (to !== n) await local.remove(n);
      await local.refresh();
      st.set(`${now.name} → ${plan.to}${to !== n ? ` (${newBase})` : ""}: saved.${plan.notes.length ? ` (${plan.notes.join("; ")})` : ""}`, "ok");
    } catch (x) { st.set(`${n}: ${errorText(x)}`, "bad"); }
  }

  // ---- the two panes --------------------------------------------------------------------------
  const pad = (n) => String(n).padStart(3, "0");
  const empties = (from = 1) => Array.from({ length: SLOTS }, (_, i) => i + 1).filter((s) => s >= from && !projects.some((p) => p.index === s));
  const nameOf = (file) => file.split("/").pop().replace(/\.wishesprj\.zip$|\.[^.]+$/i, "").replace(/^\d{1,3} /, "").toUpperCase().slice(0, 15);
  function dragRow(ev, p) {
    const ids = sel.chosen.has(p.index) ? [...sel.chosen] : [p.index];
    ev.dataTransfer.setData(DRAG.device, JSON.stringify(ids));
    ev.dataTransfer.effectAllowed = "copy";
  }
  const rightReady = () => {
    const n = local.chosenFiles().length;
    if (!local.folder()) return "Open a folder first";
    if (!n) return "Tick files in the folder";
    if (empties().length < n) return `${empties().length} empty slots for ${n}`;
    return "";
  };
  const leftReady = () => (!local.folder() ? "Open a folder first" : !sel.chosen.size ? "Tick projects on the DN2" : "");
  // files [{name, bytes}] into the empty slots from FROM on, in order; one upload each, with its confirmation
  const sendFiles = (files, from = 1) => ctx.job(`Sending ${files.length} project${files.length === 1 ? "" : "s"}`, async () => {
    const slots = empties(from);
    if (slots.length < files.length) throw new Error(`${slots.length} empty slots for ${files.length}`);
    const device = await ctx.getDevice();
    let sent = 0;
    try {
      for (const [i, f] of files.entries()) {
        ctx.progress(i, files.length);
        // a .wishesprj.zip (← with samples): the project, then its samples' list put back (its own yes)
        const { unpackProject } = await import("./zipout.js");
        const { project, samples } = await unpackProject(f);
        const r = await ctx.dnx.uploadProject(device, project.name, project.bytes, slots[i], nameOf(f.name), { overwrite: false, onStatus: (t) => st.set(t) });
        if (r?.cancelled) break;
        sent++;
        if (samples.some((x) => x.path === "wishes/list.bin") && (await ask([`Put the samples' list back into project ${slots[i]}?`]))) {
          const { restoreProjectSamples } = await import("./samplesback.js");
          await linkTransfer(ctx.link(), () => restoreProjectSamples(ctx.link(), slots[i], samples, (t) => st.set(t)));
        }
      }
    } finally { ctx.progress(null); await reloadQuiet(); }
    st.set(`${sent} of ${files.length} written.`, sent < files.length ? "warn" : "ok");
  }, { pause: true, changes: true });   // a project is a transfer: the engine held
  async function sendLocal(names, from = 1) {
    if (!names.length || !local.folder()) return;
    const files = [];
    try { for (const n of names) files.push({ name: n, bytes: await local.read(n) }); }
    catch (e) { st.set(errorText(e), "bad"); return; }
    await sendFiles(files, from);
  }
  async function dropRight({ items, files, row }) {
    const from = row ? +row.dataset.slot : 1;
    const count = Array.isArray(items) ? items.length : files.length;
    if (row && count === 1 && projects.some((p) => p.index === from)) { st.set(`Slot ${pad(from)} is not empty.`, "warn"); return; }
    if (Array.isArray(items)) return sendLocal(items, from);
    const wanted = files.filter((f) => /\.dn2prj$|\.wishesprj\.zip$/i.test(f.name));
    if (!wanted.length) { st.set("No .dn2prj or .wishesprj.zip file in the drop.", "warn"); return; }
    let read;
    try { read = await Promise.all(wanted.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }))); }
    catch (e) { st.set(errorText(e), "bad"); return; }
    await sendFiles(read, from);
  }
  // the ticked projects into the folder as "003 NAME.dn2prj"; files already there replaced after one confirmation
  // the ticked projects into the folder as "003 NAME.dn2prj"; files already there replaced after one confirmation. With
  // samples: the projects first (DNX, the engine held), then their samples (readfast.js: by fast transfer when the DN2 offers
  // it, which needs the engine free for its switch; 2026-12-28), each written as "003 NAME.wishesprj.zip"
  const saveLocal = async (ids) => {
    if (!local.folder() || !ids.length) return;
    const samples = withSamples.checked, where = local.folder().name;
    const label = `Saving ${ids.length} project${ids.length === 1 ? "" : "s"} to ${where}`;
    const got = await ctx.job(label, async () => {
      const list = projects.filter((p) => ids.includes(p.index));
      const named = list.map((p) => ({ p, file: safeFileName(`${pad(p.index)} ${p.name}.dn2prj`) }));
      const there = [];
      for (const x of named) if (await local.exists(x.file)) there.push(x.file);
      if (there.length && !(await ask([`Replace ${there.length} file${there.length === 1 ? "" : "s"} in ${where}:`, ...there]))) return null;
      const device = await ctx.getDevice();
      if (samples && readbackMissing(ctx.link())) throw new Error(`with samples: ${readbackMissing(ctx.link())}`);
      const read = [];
      try {
        for (const [i, { p, file }] of named.entries()) {
          const f = await ctx.dnx.downloadProject(device, p, (b, t) => {
            st.set(`${p.name}: ${bytesText(b)}${t ? ` of ${bytesText(t)}` : ""}`);
            ctx.progress(i + (t ? b / t : 0), named.length);
          });
          if (samples) read.push({ p, file, f }); else await local.write(file, f.bytes);
        }
      } finally { ctx.progress(null); await local.refresh(); }
      return read;
    }, { pause: true });   // a project is a transfer: the engine held
    if (!got) return;
    if (!samples) { st.set(`${ids.length} saved to ${where}.`, "ok"); return; }
    const { zip } = await import("./zipout.js");
    const r = await readbackJob(ctx, `${label}: their samples`, async () => {
      try {
        for (const [i, { p, file, f }] of got.entries()) {
          ctx.progress(i, got.length);
          const extras = await projectSamples(ctx.link(), p.index, (t) => st.set(t));
          if (extras.missing) throw new Error(extras.missing);
          await local.write(file.replace(/\.dn2prj$/, ".wishesprj.zip"), await zip([{ path: f.name, bytes: f.bytes }, ...extras.files]));
        }
      } finally { ctx.progress(null); await local.refresh(); }
    }, (t) => st.set(t));
    if (r) st.set(`${got.length} saved to ${where}${r.note ? ` (${r.note})` : ""}.`, r.note ? "warn" : "ok");
  };

  // after a rename the DN2's listing can still hold the old name for a moment: read the slots again (up to 6 times, 1 s
  // apart) until the slot shows the new name, so the list updates by itself (the User, 2026-12-06: no ↻ needed)
  async function reloadUntilNamed(slot, name) {
    for (let i = 0; i < 6; i++) {
      await reloadQuiet();
      if (projects.find((x) => x.index === slot)?.name === name) return;
      await new Promise((r) => setTimeout(r, 1000));
    }
    st.set(`${pad(slot)}: written, but the DN2's list still shows the old name. Press ↻ to read it again.`, "warn");
  }

  async function reloadQuiet() {
    try {
      projects = (await ctx.dnx.listProjects(await ctx.getDevice())).filter((p) => p.name.trim() !== "");
      render();
    } catch (e) { st.set(errorText(e), "bad"); }
  }

  // the same toolbar as every pane: all / some / none, ↻, then the trash; "with samples" makes ← save each project with
  // lock / unlock the ticked projects (LOCK, protocol 5; a SET: all ticked locked -> unlocked, else locked)
  const lockBtn = lockButton(() => ctx.job("Locking projects", async () => {
    const ticked = projects.filter((p) => sel.chosen.has(p.index));
    if (!ticked.length) return;
    const m = ctx.mt();
    if (!m) throw new Error("connect the DN2 (⏏ above)");
    const locked = !ticked.every((p) => p.writable === false);
    const r = await m.lock("project", 0, ticked.map((p) => p.index - 1), locked);
    await reloadQuiet();
    const bad = r.items.filter((y) => !y.ok);
    st.set(`${r.items.length - bad.length} of ${r.items.length} ${locked ? "locked" : "unlocked"}${bad.length ? `; not: ${bad.slice(0, 4).map((y) => `${pad(y.n + 1)} (${y.text})`).join(", ")}` : ""}.`, bad.length ? "warn" : "ok");
  }, { changes: true }));
  sel.onchange = () => { lockBtn.set(sel.chosen.size); panes?.sync?.(); };
  // its Wishes samples (a .wishesprj.zip; it needs Wishes' sample link 8)
  const withSamples = el("input", { type: "checkbox" });
  const withBox = el("label", { class: "note", title: "← saves each project with its Wishes samples, as a .wishesprj.zip" }, withSamples, " with samples");
  const tools = el("div", { class: "pane-head oneline" }, sel.head, el("button", { class: "quiet", title: "Read the slots again", "aria-label": "Read the slots again", onclick: reload }, "↻"), withBox, el("span", { class: "spacer" }), lockBtn, sel.btn);
  for (const b of [lockBtn, sel.btn]) b.dataset.changes = "";
  const list = el("div", { class: "pane-body" },
    el("table", { class: "oneline" }, el("thead", {}, el("tr", {}, el("th", {}, ""), el("th", {}, "Slot"), el("th", {}, "Name"), el("th", {}, ""))), tbody));
  panes = twoPanes({
    left: { node: local.node, dragType: DRAG.local },
    right: { node: el("div", { class: "pane device" }, tools, list), dragType: DRAG.device },
    toRight: { run: () => sendLocal(local.chosenFiles().map((f) => f.name)), ready: rightReady, drop: dropRight },
    toLeft: { run: () => saveLocal([...sel.chosen]), ready: leftReady, drop: ({ items }) => Array.isArray(items) && saveLocal(items) },
  });
  panel.append(section(null, st.node, panes.node));
  sel.bind(() => projects.map((p) => p.index), render);
  render();
}
