// Projects tab: the 128 project slots on the +Drive. Download a project alone, or with its samples (a .wishesprj.zip:
// the .dn2prj and wishes/: its list and its samples, read back over Wishes' sample link 8, samplesback.js); upload
// one into a slot (its samples' list put back when the file carries it); delete one.
import { el, section, download, pickFile, ask, askText, bytesText, statusLine, errorText, multiSelect, deleteButton } from "./ui.js";
import { projectSamples, readbackMissing } from "./samplesback.js";

const SLOTS = 128;

export function mountProjects(panel, ctx) {
  const st = statusLine();
  const tbody = el("tbody");
  let projects = [];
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
      return el("tr", {},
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

  async function reloadQuiet() {
    try {
      projects = (await ctx.dnx.listProjects(await ctx.getDevice())).filter((p) => p.name.trim() !== "");
      render();
    } catch (e) { st.set(errorText(e), "bad"); }
  }

  panel.append(section(null,
    el("div", { class: "row" },
      el("button", { onclick: reload }, "Read the slots"), sel.all, sel.none, sel.btn2, sel.btn),
    st.node,
    el("div", { class: "scrollbox", style: "max-height:max(320px, calc(100vh - 240px))" },
      el("table", {}, el("thead", {}, el("tr", {}, el("th", {}, ""), el("th", {}, "Slot"), el("th", {}, "Name"), el("th", {}, ""))), tbody))));
  sel.bind(() => projects.map((p) => p.index), render);
  render();
}
