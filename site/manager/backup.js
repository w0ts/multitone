// Backup tab. Full backup = DNX's .dnx (every project, soundbank and kit, with its manifest) plus a
// wishes/ folder that DNX lists as unlisted and leaves alone (samplesback.js: the library's samples,
// the pool image, the 128 pool lists). Restore = open a .dnx, tick what goes back, write it.
import { el, section, download, pickFile, bytesText, statusLine } from "./ui.js";
import { allSamples } from "./samplesback.js";

const LIB_KIND = { soundbanks: "preset", kits: "kit" };

/** "/soundbanks/A/12" -> {bank: "A", index: 12} */
function bankSlot(source) {
  const m = /^\/(?:soundbanks|kits)\/([A-Z])\/(\d+)$/.exec(source);
  if (!m) throw new Error(`not a preset or kit path: ${source}`);
  return { bank: m[1], index: Number(m[2]) };
}

export function mountBackup(panel, ctx) {
  const st = statusLine();
  const prog = el("progress", { value: 0, max: 1 });
  const kinds = { projects: true, soundbanks: true, kits: true, samples: true };
  const boxes = Object.keys(kinds).map((k) => {
    const box = el("input", { type: "checkbox", checked: true, onchange: (e) => { kinds[k] = e.target.checked; } });
    return el("label", {}, box, ` ${k === "soundbanks" ? "presets" : k}`);
  });
  let stop = false;

  const full = () => ctx.job("Backing up the +Drive", async () => {
    stop = false;
    const device = await ctx.getDevice();
    const stockKinds = ["projects", "soundbanks", "kits"].filter((k) => kinds[k]);
    const { backup, failed } = await ctx.dnx.backupDevice(device, {
      kinds: stockKinds,
      shouldStop: () => stop,
      onProgress: (p) => { prog.max = p.total || 1; prog.value = p.done; st.set(`${p.kind}: ${p.name} (${p.done}/${p.total}, ${bytesText(p.bytes)})`); },
    });
    let extras = { files: [], missing: "" };
    if (kinds.samples) extras = await allSamples(ctx.link(), (t) => st.set(t));
    const { name, bytes } = await ctx.dnx.packWithExtras(backup, extras.files);
    download(name, bytes, "application/zip");
    const notes = [
      `${backup.files.length} files, ${bytesText(bytes.length)}`,
      failed.length && `${failed.length} could not be read: ${failed.map((f) => `${f.name} (${f.why})`).join("; ")}`,
      extras.missing,
    ].filter(Boolean);
    st.set(`Saved ${name}: ${notes.join(". ")}.`, failed.length || extras.missing ? "warn" : "ok");
  });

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
  });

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
  });

  panel.append(
    section("Full backup",
      el("p", { class: "note", style: "margin-top:0" },
        "Everything on the +Drive into one .dnx file (DNX opens it too): projects, presets (soundbanks), kits, and our samples. " +
        "The instrument's global settings are not on the +Drive and no backup holds them. A project reads at about 350 KB/s; a full +Drive takes a while."),
      el("div", { class: "row" }, ...boxes),
      el("div", { class: "row" },
        el("button", { onclick: full }, "Back up now"),
        el("button", { class: "quiet", onclick: () => { stop = true; } }, "Stop")),
      prog, st.node),
    section("Restore",
      el("p", { class: "note", style: "margin-top:0" }, "Open a backup, tick what goes back, Restore. Needs the WRITE switch; every replaced item is downloaded first and read back after."),
      el("div", { class: "row" }, el("button", { class: "quiet", onclick: open }, "Open a backup…"), el("button", { onclick: restore }, "Restore ticked")),
      el("div", { class: "scrollbox", style: "max-height:420px" },
        el("table", {}, el("thead", {}, el("tr", {}, el("th", {}, ""), el("th", {}, "Kind"), el("th", {}, "Where"), el("th", {}, "Name"), el("th", { class: "num" }, "Size"))), rows))));
}
