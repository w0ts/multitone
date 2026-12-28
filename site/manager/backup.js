// Backup tab. Full backup = DNX's .dnx (every project, soundbank and kit, with its manifest) plus a
// wishes/ folder that DNX lists as unlisted and leaves alone (samplesback.js: the library's samples,
// the pool image, the 128 pool lists). Restore = open a .dnx, tick what goes back, write it.
import { el, section, download, pickFile, bytesText, statusLine } from "./ui.js";
import { allSamples } from "./samplesback.js";
import { readbackJob } from "./readfast.js";

const LIB_KIND = { soundbanks: "preset", kits: "kit" };
const KIND_LABEL = { projects: "Projects", soundbanks: "Presets", kits: "Kits" };

/** "/soundbanks/A/12" -> {bank: "A", index: 12} */
function bankSlot(source) {
  const m = /^\/(?:soundbanks|kits)\/([A-Z])\/(\d+)$/.exec(source);
  if (!m) throw new Error(`not a preset or kit path: ${source}`);
  return { bank: m[1], index: Number(m[2]) };
}

export function mountBackup(panel, ctx) {
  const st = statusLine();
  const kinds = { projects: true, soundbanks: true, kits: true, samples: true };
  const boxes = Object.keys(kinds).map((k) => {
    const box = el("input", { type: "checkbox", checked: true, onchange: (e) => { kinds[k] = e.target.checked; } });
    return el("label", {}, box, ` ${k === "soundbanks" ? "presets" : k}`);
  });
  let stop = false;

  // the DN2's files (DNX, the engine held), then the samples (readfast.js: by fast transfer when the DN2 offers it, which
  // needs the engine free for its switch; 2026-12-28), then the one file
  const full = async () => {
    stop = false;
    const got = await ctx.job("Backing up the +Drive", async () => {
      const device = await ctx.getDevice();
      const stockKinds = ["projects", "soundbanks", "kits"].filter((k) => kinds[k]);
      return ctx.dnx.backupDevice(device, {
        kinds: stockKinds,
        shouldStop: () => stop,
        // the manager's one bar (the top), counted per phase: first the DN2's files, then the Wishes samples
        onProgress: (p) => { ctx.progress(p.done, p.total || 1); st.set(`${KIND_LABEL[p.kind] || p.kind}: ${p.name} (${p.done} of ${p.total}, ${bytesText(p.bytes)})`); },
      });
    }, { pause: true });
    if (!got) return;
    const { backup, failed } = got;
    let extras = { files: [], missing: "" }, how = "";
    if (kinds.samples && stop) extras.missing = "stopped: the samples left out";
    else if (kinds.samples) {
      const r = await readbackJob(ctx, "Backing up the samples", () => allSamples(ctx.link(), (t) => st.set(t), (d, t) => ctx.progress(d, t), () => stop), (t) => st.set(t));
      if (!r) { st.set("The samples could not be read back: nothing saved. Try the backup again.", "bad"); return; }
      extras = r.result;
      how = r.note;
    }
    await ctx.job("Saving the backup", async () => {
      const { name, bytes } = await ctx.dnx.packWithExtras(backup, extras.files);
      download(name, bytes, "application/zip");
      const notes = [
        `${backup.files.length} files, ${bytesText(bytes.length)}`,
        failed.length && `${failed.length} could not be read: ${failed.map((f) => `${f.name} (${f.why})`).join("; ")}`,
        extras.missing, how,
      ].filter(Boolean);
      st.set(`Saved ${name}: ${notes.join(". ")}.`, failed.length || extras.missing ? "warn" : "ok");
    }, { pause: false });
  };

  // ---- restore ----------------------------------------------------------------------------------
  const rows = el("tbody");
  let opened = null;

  const open = () => ctx.job("Opening a backup", async () => {
    const f = await pickFile(".dnx,.zip");
    if (!f) return;
    opened = await ctx.dnx.openBackup(f.bytes);
    rows.replaceChildren(...opened.entries.map((o, i) => el("tr", {},
      el("td", { class: "ck" }, el("input", { type: "checkbox", "data-i": i })),
      el("td", {}, o.kind), el("td", {}, o.entry.source), el("td", {}, o.entry.name),
      el("td", { class: "num" }, bytesText(o.bytes.length)))));
    const m = opened.manifest;
    st.set(`${f.name}: ${m.device.name}${m.device.firmwareVersion ? ` OS ${m.device.firmwareVersion}` : ""}, taken ${m.taken}; ` +
      `${opened.entries.length} items${opened.damaged.length ? `, ${opened.damaged.length} DAMAGED (not offered)` : ""}` +
      `${opened.unlisted.some((u) => u.startsWith("wishes/")) ? ", with samples" : ""}.`, opened.damaged.length ? "warn" : "");
  }, { pause: false });

  const restore = () => ctx.job("Restoring", async () => {
    if (!opened) throw new Error("open a backup first");
    const picked = [...rows.querySelectorAll("input:checked")].map((b) => opened.entries[Number(b.dataset.i)]);
    if (!picked.length) throw new Error("tick what goes back");
    const device = await ctx.getDevice();
    let n = 0;
    for (const o of picked) {
      st.set(`Restoring ${o.entry.name} to ${o.entry.source} (${++n}/${picked.length})…`);
      if (o.kind === "projects") {
        const existing = (await ctx.dnx.listProjects(device)).some((p) => p.index === o.entry.slot && p.name.trim() !== "");
        await ctx.dnx.uploadProject(device, o.entry.file, o.bytes, o.entry.slot, o.entry.name, { overwrite: existing, onStatus: (t) => st.set(t) });
      } else {
        const kind = LIB_KIND[o.kind];
        if (!kind) throw new Error(`${o.entry.source}: ${o.kind} cannot be restored here`);
        const { bank, index } = bankSlot(o.entry.source);
        const listing = await ctx.dnx.listBank(device, kind, bank);
        const target = listing.entries.find((e) => e.index === index);
        if (!target) throw new Error(`${o.entry.source}: no such slot on this instrument`);
        await ctx.dnx.uploadObject(device, kind, bank, index, o.bytes, o.entry.name, target, (t) => st.set(t));
      }
    }
    st.set(`Restored ${picked.length} item(s), each read back after writing.`, "ok");
  }, { pause: true, changes: true });

  panel.append(
    section("Full backup",
      el("div", { class: "row" }, ...boxes),
      el("div", { class: "row" },
        el("button", { onclick: full }, "Back up now"),
        el("button", { class: "quiet", onclick: () => { stop = true; } }, "Stop")),
      st.node),
    section("Restore",
      el("div", { class: "row" }, el("button", { class: "quiet", onclick: open }, "Open a backup…"), el("button", { onclick: restore }, "Restore ticked")),
      el("div", { class: "scrollbox", style: "max-height:max(320px, calc(100vh - 240px))" },
        el("table", {}, el("thead", {}, el("tr", {}, el("th", {}, ""), el("th", {}, "Kind"), el("th", {}, "Where"), el("th", {}, "Name"), el("th", { class: "num" }, "Size"))), rows))));
}
