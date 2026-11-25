// Projects tab: the 128 project slots on the +Drive. Download a project (with its samples, when the
// instrument's sample link can read them back: samplesback.js), upload one into a slot, delete one.
import { el, section, download, pickFile, askText, bytesText, statusLine, errorText } from "./ui.js";
import { projectSamples } from "./samplesback.js";

const SLOTS = 128;

export function mountProjects(panel, ctx) {
  const st = statusLine();
  const tbody = el("tbody");
  const withSamples = el("input", { type: "checkbox", checked: true });
  let projects = [];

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
        el("td", { class: "slot" }, String(slot).padStart(3, "0")),
        el("td", {}, p ? p.name : el("span", { class: "note" }, "empty")),
        el("td", {},
          p && el("button", { class: "quiet sm", onclick: () => downloadOne(p) }, "Download"), " ",
          el("button", { class: "quiet sm", onclick: () => uploadInto(slot, p) }, p ? "Replace…" : "Upload…"), " ",
          p && el("button", { class: "quiet sm", onclick: () => deleteOne(p) }, "Delete")));
    }));
  }

  const downloadOne = (p) => ctx.job(`Downloading ${p.name}`, async () => {
    const device = await ctx.getDevice();
    const file = await ctx.dnx.downloadProject(device, p, (b, t) => st.set(`${p.name}: ${bytesText(b)}${t ? ` of ${bytesText(t)}` : ""}`));
    if (!withSamples.checked) { download(file.name, file.bytes); return; }
    const extras = await projectSamples(ctx.link(), p.index, (t) => st.set(t));
    if (extras.missing) st.set(`${p.name}: ${extras.missing}`, "warn");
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
    if (samples.length) {
      const { restoreProjectSamples } = await import("./samplesback.js");
      await restoreProjectSamples(ctx.link(), slot, samples, (t) => st.set(t));
    }
    st.set(`Slot ${slot}: ${r?.verified === false ? "written, NOT verified" : "written and read back"}.`, r?.verified === false ? "warn" : "ok");
    await reloadQuiet();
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

  panel.append(section("Projects",
    el("div", { class: "row" },
      el("button", { onclick: reload }, "Read the slots"),
      el("label", {}, withSamples, " downloads carry the project's samples (needs the sample link's read-back)")),
    st.node,
    el("div", { class: "scrollbox", style: "max-height:520px" },
      el("table", {}, el("thead", {}, el("tr", {}, el("th", {}, "Slot"), el("th", {}, "Name"), el("th", {}, ""))), tbody)),
    el("p", { class: "note" }, "Writing needs the WRITE switch. Replacing a project downloads the slot's old project first, then reads the new one back.")));
  render();
}
