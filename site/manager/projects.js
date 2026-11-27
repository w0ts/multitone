// Projects tab: the 128 project slots on the +Drive. Download a project alone, or with its samples (a .wishesprj.zip:
// the .dn2prj and wishes/: its list and its samples, read back over Wishes' sample link 8, samplesback.js); upload
// one into a slot (its samples' list put back when the file carries it); delete one.
import { el, section, download, pickFile, ask, askText, bytesText, statusLine, errorText, multiSelect, deleteButton } from "./ui.js";
import { projectSamples, readbackMissing } from "./samplesback.js";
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
  const local = localPane({ key: "projects", ext: ".dn2prj", dragType: DRAG.local, onChange: () => panes?.sync?.(), say: (t, k) => st.set(t, k) });
  const sel = multiSelect("Delete selected", () => deleteMany(), "Download selected", () => downloadMany());   // several at once (the User, 2026-11-26)

  const reload = () => ctx.job("Reading the project slots", async () => {
    const device = await ctx.getDevice();
    projects = (await ctx.dnx.listProjects(device)).filter((p) => p.name.trim() !== "");
    render();
    st.set(`${projects.length} of ${SLOTS} slots hold a project.`);
  });

  function render() {
    const bySlot = new Map(projects.map((p) => [p.index, p]));
    tbody.replaceChildren(...Array.from({ length: SLOTS }, (_, i) => {
      const slot = i + 1;
      const p = bySlot.get(slot);
      return el("tr", { "data-slot": slot, draggable: p ? "true" : null, ondragstart: p ? (ev) => dragRow(ev, p) : null },
        el("td", {}, p && sel.box(slot)),
        el("td", { class: "slot" }, String(slot).padStart(3, "0")),
        el("td", {}, p ? p.name : el("span", { class: "note" }, "empty")),
        el("td", {},
          p && el("button", { class: "quiet sm", onclick: () => downloadOne(p, false) }, "Download"), " ",
          p && el("button", { class: "quiet sm", disabled: !!readbackMissing(ctx.link()), title: readbackMissing(ctx.link()) || null,
            onclick: () => downloadOne(p, true) }, "Download with samples"), " ",
          !p && el("button", { class: "quiet sm", onclick: () => uploadInto(slot, p) }, "Upload…"), " ",
          p && deleteButton(() => deleteOne(p))));
    }));
    panes?.sync?.();
  }

  const downloadOne = (p, samples) => ctx.job(`Downloading ${p.name}`, async () => {
    const device = await ctx.getDevice();
    const file = await ctx.dnx.downloadProject(device, p, (b, t) => st.set(`${p.name}: ${bytesText(b)}${t ? ` of ${bytesText(t)}` : ""}`));
    if (!samples) { download(file.name, file.bytes); return; }
    const extras = await projectSamples(ctx.link(), p.index, (t) => st.set(t));
    if (extras.missing) throw new Error(extras.missing);
    const { zip } = await import("./zipout.js");
    download(file.name.replace(/\.dn2prj$/, ".wishesprj.zip"), await zip([{ path: file.name, bytes: file.bytes }, ...extras.files]));
  });

  const uploadInto = (slot, current) => ctx.job(`Uploading into slot ${slot}`, async () => {
    const f = await pickFile(".dn2prj,.wishesprj.zip");
    if (!f) return;
    const { unpackProject } = await import("./zipout.js");
    const { project, samples } = await unpackProject(f);
    const name = await askText(`Name of the project in slot ${slot} (up to 15 characters, upper case).`, project.name.replace(/\.[^.]+$/, "").replace(/^\d+ /, "").slice(0, 15));
    if (name === null) return;
    const device = await ctx.getDevice();
    const r = await ctx.dnx.uploadProject(device, project.name, project.bytes, slot, name, {
      overwrite: !!current, onStatus: (t) => st.set(t),
    });
    if (samples.some((s) => s.path === "wishes/list.bin")) {
      // the samples' list back (POOL PUT): its own yes, as every write
      if (!ctx.dnx.isWriteEnabled()) throw new Error("writing is off: the samples' list was not put back");
      if (await ask([`Put the samples' list back into project ${slot}?`])) {
        const { restoreProjectSamples } = await import("./samplesback.js");
        await restoreProjectSamples(ctx.link(), slot, samples, (t) => st.set(t));
      }
    }
    st.set(`Slot ${slot}: ${r?.verified === false ? "written, NOT verified" : "written and read back"}.`, r?.verified === false ? "warn" : "ok");
    await reloadQuiet();
  });

  // a zip of the ticked projects (.dn2prj each), named after their slots (the User, 2026-11-26)
  const downloadMany = () => ctx.job(`Downloading ${sel.chosen.size} projects`, async () => {
    const device = await ctx.getDevice();
    const list = projects.filter((p) => sel.chosen.has(p.index));
    const files = [];
    for (const p of list) {
      const file = await ctx.dnx.downloadProject(device, p, (b, t) => st.set(`${p.name}: ${bytesText(b)}${t ? ` of ${bytesText(t)}` : ""}`));
      files.push({ path: file.name, bytes: file.bytes });
    }
    const slot = (p) => String(p.index).padStart(3, "0"), a = slot(list[0]), b = slot(list[list.length - 1]);
    const { zip } = await import("./zipout.js");
    download(`Projects ${a === b ? a : `${a}-${b}`}.zip`, await zip(files), "application/zip");
  });
  const deleteMany = () => ctx.job(`Deleting ${sel.chosen.size} projects`, async () => {
    const device = await ctx.getDevice();
    const list = projects.filter((p) => sel.chosen.has(p.index));
    if (await ctx.dnx.deleteProjects(device, list)) { sel.clear(); await reloadQuiet(); }
  });
  const deleteOne = (p) => ctx.job(`Deleting ${p.name}`, async () => {
    const device = await ctx.getDevice();
    if (await ctx.dnx.deleteProject(device, p)) await reloadQuiet();
  });

  // ---- the two panes --------------------------------------------------------------------------
  const pad = (n) => String(n).padStart(3, "0");
  const empties = (from = 1) => Array.from({ length: SLOTS }, (_, i) => i + 1).filter((s) => s >= from && !projects.some((p) => p.index === s));
  const nameOf = (file) => file.split("/").pop().replace(/\.[^.]+$/, "").replace(/^\d{1,3} /, "").toUpperCase().slice(0, 15);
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
        const r = await ctx.dnx.uploadProject(device, f.name, f.bytes, slots[i], nameOf(f.name), { overwrite: false, onStatus: (t) => st.set(t) });
        if (r?.cancelled) break;
        sent++;
      }
    } finally { await reloadQuiet(); }
    st.set(`${sent} of ${files.length} written.`, sent < files.length ? "warn" : "ok");
  });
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
    const wanted = files.filter((f) => /\.dn2prj$/i.test(f.name));
    if (!wanted.length) { st.set("No .dn2prj file in the drop.", "warn"); return; }
    let read;
    try { read = await Promise.all(wanted.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }))); }
    catch (e) { st.set(errorText(e), "bad"); return; }
    await sendFiles(read, from);
  }
  // the ticked projects into the folder as "003 NAME.dn2prj"; files already there replaced after one confirmation
  const saveLocal = (ids) => local.folder() && ids.length && ctx.job(`Saving ${ids.length} project${ids.length === 1 ? "" : "s"} to ${local.folder().name}`, async () => {
    const list = projects.filter((p) => ids.includes(p.index));
    const named = list.map((p) => ({ p, file: safeFileName(`${pad(p.index)} ${p.name}.dn2prj`) }));
    const there = [];
    for (const x of named) if (await local.exists(x.file)) there.push(x.file);
    if (there.length && !(await ask([`Replace ${there.length} file${there.length === 1 ? "" : "s"} in ${local.folder().name}:`, ...there]))) return;
    const device = await ctx.getDevice();
    try {
      for (const { p, file } of named) {
        const f = await ctx.dnx.downloadProject(device, p, (b, t) => st.set(`${p.name}: ${bytesText(b)}${t ? ` of ${bytesText(t)}` : ""}`));
        await local.write(file, f.bytes);
      }
    } finally { await local.refresh(); }
    st.set(`${named.length} saved to ${local.folder().name}.`, "ok");
  });

  async function reloadQuiet() {
    try {
      projects = (await ctx.dnx.listProjects(await ctx.getDevice())).filter((p) => p.name.trim() !== "");
      render();
    } catch (e) { st.set(errorText(e), "bad"); }
  }

  const tools = el("div", { class: "pane-head" }, el("button", { onclick: reload }, "Read the slots"), sel.all, sel.none, sel.btn2, sel.btn);
  const list = el("div", { class: "pane-body" },
    el("table", {}, el("thead", {}, el("tr", {}, el("th", {}, ""), el("th", {}, "Slot"), el("th", {}, "Name"), el("th", {}, ""))), tbody));
  panes = twoPanes({
    left: { node: local.node, dragType: DRAG.local },
    right: { node: el("div", { class: "pane device" }, tools, list), dragType: DRAG.device },
    toRight: { run: () => sendLocal(local.chosenFiles().map((f) => f.name)), ready: rightReady, drop: dropRight },
    toLeft: { run: () => saveLocal([...sel.chosen]), ready: leftReady, drop: ({ items }) => Array.isArray(items) && saveLocal(items) },
  });
  panel.append(section(null, st.node, panes.node));
  sel.bind(() => projects.map((p) => p.index), render);
  sel.onchange = () => panes?.sync?.();
  render();
}
