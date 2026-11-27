// Presets and Kits tabs (one module, two kinds): a bank at a time, A..H. Download, upload, rename
// (presets), delete. Through DNX: listLibraryBank / readLibraryObject / safeWriteFile.
// DNX's own note: a preset or kit WRITE was proven on a Digitone 1, never on a Digitone II.
import { el, section, download, pickFile, ask, askText, statusLine, multiSelect, deleteButton, errorText } from "./ui.js";
import { localPane, safeFileName } from "./localdir.js";
import { twoPanes } from "./twopanes.js";


const LABEL = { preset: "Presets", kit: "Kits" };

// registry/machines.txt (Multitone's registry, copied beside this module): id -> name, every firmware's
let machineNames = null;
async function names() {
  if (machineNames) return machineNames;
  const m = new Map();
  try {
    const text = await (await fetch(new URL("machines.txt", import.meta.url))).text();
    for (const line of text.split("\n")) {
      const f = line.split("|").map((x) => x.trim());
      if (f.length !== 4 || f[1] !== "machine" || line.trim().startsWith("#")) continue;
      const id = +f[2], prev = m.get(id);
      if (!prev) m.set(id, f[3]); else if (!prev.split(" / ").includes(f[3])) m.set(id, prev + " / " + f[3]);
    }
  } catch (_) { /* no list: numbers only */ }
  return (machineNames = m);
}
const EXT = { preset: ".dn2pst", kit: ".dn2kit" };
// the two-pane browser (the computer | the DN2): Presets first (the User, 2026-11-26); Kits next
const PANES = new Set(["preset", "kit"]);
const DRAG = { local: "application/x-multitone-local", device: "application/x-multitone-device" };

export function mountLibrary(panel, ctx, kind) {
  const st = statusLine();
  const tbody = el("tbody");
  const filter = el("input", { type: "text", placeholder: "search names", style: "width:14em" });
  let bank = null;           // the listing shown: {bank, entries}
  const sel = multiSelect("Delete selected", () => delMany(), "Download selected", () => downMany());   // several at once (the User, 2026-11-26)
  let panes = PANES.has(kind) || null;   // the two-pane browser, once built (true until then)
  const local = panes && localPane({ key: `${kind}s`, ext: EXT[kind], dragType: DRAG.local, onChange: () => panes?.sync?.(), say: (t, k) => st.set(t, k) });
  if (panes) sel.onchange = () => panes?.sync?.();
  let wanted = "A";          // the bank button last pressed
  const cache = new Map();   // bank letter -> listing, this visit; ↻ reads again

  // one button a bank, as on the instrument; pressing one shows it at once and reads it if not read yet
  const bankBtns = ctx.dnx.BANKS.map((b) => el("button", { class: "quiet bankbtn", "aria-pressed": "false", onclick: () => pick(b) }, b));
  const pressed = () => bankBtns.forEach((btn) => btn.setAttribute("aria-pressed", String(btn.textContent === wanted)));

  function pick(b) {
    wanted = b; sel.clear();
    pressed();
    if (cache.has(b)) { bank = cache.get(b); render(); st.set(`Bank ${b}: ${bank.used} of ${ctx.dnx.BANK_SIZE[kind]} used.`); return; }
    read();
  }

  let reading = false;       // this tab's read in flight: a bank pressed meanwhile is read right after it
  async function read() {
    if (reading) return;
    reading = true;
    try {
      while (!cache.has(wanted)) {
        const letter = wanted;
        const ok = await ctx.job(`Reading ${LABEL[kind].toLowerCase()} bank ${letter}`, async () => {
          cache.set(letter, await ctx.dnx.listBank(await ctx.getDevice(), kind, letter));
          return true;
        });
        if (!ok) return;                 // refused (another job) or failed: the status line says why
      }
      bank = cache.get(wanted);
      render();
      st.set(`Bank ${wanted}: ${bank.used} of ${ctx.dnx.BANK_SIZE[kind]} used.`);
    } finally {
      reading = false;
    }
    if (kind === "preset") machines(bank);
  }
  // each occupied preset's machine, read after the list (the list itself carries names only)
  let nameMap = new Map();
  const machineLabel = (id) => nameMap.get(id) || `machine ${id}`;
  async function machines(b) {
    nameMap = await names();
    const todo = b.entries.filter((e) => e.occupied && e.machine === undefined);
    if (!todo.length) return;
    await ctx.job(`Reading the machines of bank ${b.bank}`, async () => {
      for (const e of todo) {
        try { const info = await ctx.dnx.presetInfo(await ctx.getDevice(), b.bank, e.index); e.machine = info.machine; e.tags = info.tags; }
        catch (_) { e.machine = null; e.tags = null; }
        if (bank === b) render();
      }
      return true;
    });
  }
  const reread = () => { cache.delete(wanted); read(); };

  function render() {
    if (!bank) { tbody.replaceChildren(); return; }
    const q = filter.value.trim().toUpperCase();
    tbody.replaceChildren(...bank.entries
      .filter((e) => !q || (e.occupied && e.name.toUpperCase().includes(q)))
      .map((e) => el("tr", { "data-slot": e.index, draggable: panes && e.occupied ? "true" : null, ondragstart: panes && e.occupied ? (ev) => dragRow(ev, e) : null },
        el("td", {}, e.occupied && sel.box(e.index)),
        el("td", { class: "slot" }, `${bank.bank}${String(e.index).padStart(3, "0")}`),
        el("td", {}, e.occupied ? e.name : el("span", { class: "note" }, "empty")),
        kind === "preset" && el("td", { class: "note" }, e.occupied && e.machine != null ? machineLabel(e.machine) : ""),
        kind === "preset" && el("td", { class: "note" }, e.occupied && e.tags ? ctx.dnx.tagNames(e.tags).join(", ") : ""),
        el("td", {},
          e.occupied && el("button", { class: "quiet sm", onclick: () => down(e) }, "Download"), " ",
          !e.occupied && el("button", { class: "quiet sm", onclick: () => up(e) }, "Upload…"), " ",
          e.occupied && kind === "preset" && el("button", { class: "quiet sm", onclick: () => rename(e) }, "Rename"), " ",
          e.occupied && deleteButton(() => del(e))))));
    panes?.sync?.();
  }
  filter.addEventListener("input", render);
  sel.bind(() => !bank ? [] : bank.entries.filter((e) => e.occupied && (!filter.value.trim() || e.name.toUpperCase().includes(filter.value.trim().toUpperCase()))).map((e) => e.index), render);

  const slotName = (e) => `${bank.bank}${String(e.index).padStart(3, "0")}`;

  const down = (e) => ctx.job(`Downloading ${e.name}`, async () => {
    const bytes = await ctx.dnx.downloadObject(await ctx.getDevice(), kind, bank.bank, e.index);
    download(`${slotName(e)} ${e.name}${EXT[kind]}`, bytes);
  });

  const up = (e) => ctx.job(`Uploading into ${slotName(e)}`, async () => {
    const f = await pickFile(`${EXT[kind]},.bin`);
    if (!f) return;
    const name = f.name.replace(/\.[^.]+$/, "").replace(/^[A-H]\d{3} /, "");
    const r = await ctx.dnx.uploadObject(await ctx.getDevice(), kind, bank.bank, e.index, f.bytes, name, e, (t) => st.set(t));
    st.set(`${slotName(e)}: ${r?.verified === false ? "written, NOT verified" : "written and read back"}.`, r?.verified === false ? "warn" : "ok");
    bank = await ctx.dnx.listBank(await ctx.getDevice(), kind, bank.bank);
    cache.set(bank.bank, bank);
    render();
  });

  const rename = (e) => ctx.job(`Renaming ${e.name}`, async () => {
    const typed = await askText(`New name for ${slotName(e)} ${e.name}`, e.name, 15);
    if (typed === null) return;
    const r = await ctx.dnx.renamePreset(await ctx.getDevice(), bank.bank, e.index, typed, (t) => st.set(t));
    st.set(`${r.from} → ${r.to}: ${r.outcome}${r.notes?.length ? ` (${r.notes.join("; ")})` : ""}.`, r.outcome === "written" ? "ok" : "");
    bank = await ctx.dnx.listBank(await ctx.getDevice(), kind, bank.bank);
    cache.set(bank.bank, bank);
    render();
  });

  // several at once (the User, 2026-11-26): one confirmation, one zip of copies first
  // a zip of the ticked ones, named after the bank and the slots (the User, 2026-11-26)
  const downMany = () => ctx.job(`Downloading ${sel.chosen.size} ${kind}s`, async () => {
    const device = await ctx.getDevice();
    const entries = bank.entries.filter((e) => e.occupied && sel.chosen.has(e.index));
    const files = [];
    for (const e of entries) {
      st.set(`${slotName(e)} ${e.name}…`);
      files.push({ path: `${slotName(e)} ${e.name}${EXT[kind]}`, bytes: await ctx.dnx.downloadObject(device, kind, bank.bank, e.index) });
    }
    const first = slotName(entries[0]), lastOne = slotName(entries[entries.length - 1]);
    const { zip } = await import("./zipout.js");
    download(`${LABEL[kind]} ${first === lastOne ? first : `${first}-${lastOne}`}.zip`, zip(files), "application/zip");
  });
  const delMany = () => ctx.job(`Deleting ${sel.chosen.size} ${kind}s`, async () => {
    const device = await ctx.getDevice();
    const entries = bank.entries.filter((e) => e.occupied && sel.chosen.has(e.index));
    const copies = [];
    for (const e of entries) copies.push({ path: `${slotName(e)} ${e.name}${EXT[kind]}`, bytes: await ctx.dnx.downloadObject(device, kind, bank.bank, e.index) });
    const { zip } = await import("./zipout.js");      // (it needs DNX; loaded only when used)
    download(`before-delete ${kind}s bank ${bank.bank}.zip`, zip(copies), "application/zip");
    if (await ctx.dnx.deleteObjects(device, kind, bank.bank, entries)) {
      sel.clear();
      bank = await ctx.dnx.listBank(device, kind, bank.bank);
      cache.set(bank.bank, bank);
      render();
    }
  });
  const del = (e) => ctx.job(`Deleting ${e.name}`, async () => {
    const device = await ctx.getDevice();
    // the copy first, as for every replace: the delete cannot be undone on the instrument
    const bytes = await ctx.dnx.downloadObject(device, kind, bank.bank, e.index);
    download(`before-delete ${slotName(e)} ${e.name}${EXT[kind]}`, bytes);
    if (await ctx.dnx.deleteObject(device, kind, bank.bank, e.index, e.name)) {
      bank = await ctx.dnx.listBank(device, kind, bank.bank);
      cache.set(bank.bank, bank);
      render();
    }
  });

  // ---- the two panes: the computer's folder and the shown bank (PANES) ------------------------------
  const empties = (from = 0) => (bank ? bank.entries.filter((e) => !e.occupied && e.index >= from) : []);
  const baseName = (n) => n.split("/").pop().replace(/\.[^.]+$/, "").replace(/^[A-H]\d{3} /, "");
  const rightReady = () => {
    const n = local.chosenFiles().length;
    if (!local.folder()) return "Open a folder first";
    if (!n) return "Tick files in the folder";
    if (!bank) return "No bank read";
    if (empties().length < n) return `Bank ${bank.bank}: ${empties().length} empty slots for ${n}`;
    return "";
  };
  const leftReady = () => (!local.folder() ? "Open a folder first" : !sel.chosen.size ? `Tick ${kind}s on the DN2` : "");
  function dragRow(ev, e) {
    const ids = sel.chosen.has(e.index) ? bank.entries.filter((x) => x.occupied && sel.chosen.has(x.index)).map((x) => x.index) : [e.index];
    ev.dataTransfer.setData(DRAG.device, JSON.stringify(ids));
    ev.dataTransfer.effectAllowed = "copy";
  }
  // files [{name, bytes}] into the shown bank's empty slots, in order, from slot FROM on; one upload (and its
  // confirmation) each; a cancelled confirmation stops the rest
  const sendFiles = async (files, from = 0) => {
    await sendJob(files, from);
    if (kind === "preset" && bank) machines(bank);       // the new ones' machines (after the job: one job at a time)
  };
  const sendJob = (files, from) => ctx.job(`Sending ${files.length} ${kind}${files.length === 1 ? "" : "s"} to bank ${bank.bank}`, async () => {
    const b = bank, slots = empties(from);
    if (slots.length < files.length) throw new Error(`bank ${b.bank}: ${slots.length} empty slots for ${files.length}`);
    const device = await ctx.getDevice();
    let sent = 0, unverified = 0;
    try {
      for (const [i, f] of files.entries()) {
        const e = slots[i];
        const r = await ctx.dnx.uploadObject(device, kind, b.bank, e.index, f.bytes, baseName(f.name), e, (t) => st.set(t));
        if (r?.cancelled) break;
        sent++;
        if (r?.verified === false) unverified++;
      }
    } finally {
      const fresh = await ctx.dnx.listBank(device, kind, b.bank);
      for (const e of fresh.entries) {              // machines and tags already read stay (same slot, same name)
        const old = b.entries.find((x) => x.index === e.index && x.occupied && x.name === e.name);
        if (old && e.occupied) { e.machine = old.machine; e.tags = old.tags; }
      }
      cache.set(b.bank, fresh);
      if (bank === b) { bank = fresh; render(); }
    }
    st.set(`Bank ${b.bank}: ${sent} of ${files.length} written${unverified ? `, ${unverified} NOT verified` : ", read back"}.`, unverified || sent < files.length ? "warn" : "ok");
  });
  const readLocal = async (names) => {
    const out = [];
    for (const n of names) out.push({ name: n, bytes: await local.read(n) });
    return out;
  };
  async function sendLocal(names, from = 0) {
    if (!names.length || !local.folder()) return;
    let files;
    try { files = await readLocal(names); } catch (e) { st.set(`${local.folder().name}: ${errorText(e)}`, "bad"); return; }
    await sendFiles(files, from);
  }
  async function dropRight({ items, files, row }) {
    if (!bank) return;
    const from = row ? +row.dataset.slot : 0;
    const count = Array.isArray(items) ? items.length : files.length;
    if (row && count === 1 && bank.entries.find((e) => e.index === from)?.occupied) {
      st.set(`${bank.bank}${String(from).padStart(3, "0")} is not empty.`, "warn");
      return;
    }
    if (Array.isArray(items)) return sendLocal(items, from);
    const wanted = files.filter((f) => f.name.toLowerCase().endsWith(EXT[kind]) || /\.bin$/i.test(f.name));
    if (!wanted.length) { st.set(`No ${EXT[kind]} file in the drop.`, "warn"); return; }
    let read;
    try { read = await Promise.all(wanted.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }))); }
    catch (e) { st.set(errorText(e), "bad"); return; }
    await sendFiles(read, from);
  }
  // the DN2's ticked ones into the open folder as "B001 NAME.dn2pst" (as the zip names them); files already there
  // are replaced only after one confirmation
  const saveLocal = (ids) => local.folder() && ids.length && ctx.job(`Saving ${ids.length} ${kind}${ids.length === 1 ? "" : "s"} to ${local.folder().name}`, async () => {
    const b = bank, want = new Set(ids);
    const entries = b.entries.filter((e) => e.occupied && want.has(e.index));
    const named = entries.map((e) => ({ e, file: safeFileName(`${slotName(e)} ${e.name}${EXT[kind]}`) }));
    const there = [];
    for (const x of named) if (await local.exists(x.file)) there.push(x.file);
    if (there.length && !(await ask([`Replace ${there.length} file${there.length === 1 ? "" : "s"} in ${local.folder().name}:`, ...there]))) return;
    const device = await ctx.getDevice();
    try {
      for (const { e, file } of named) {
        st.set(`${slotName(e)} ${e.name}…`);
        await local.write(file, await ctx.dnx.downloadObject(device, kind, b.bank, e.index));
      }
    } finally {
      await local.refresh();
    }
    st.set(`${named.length} saved to ${local.folder().name}.`, "ok");
  });

  const tools = el("div", { class: panes ? "pane-head banks" : "row banks" }, ...bankBtns, el("button", { class: "quiet", title: "Read this bank again", onclick: reread }, "↻"), filter, sel.all, sel.none, sel.btn2, sel.btn);
  const list = el("div", panes ? { class: "pane-body" } : { class: "scrollbox", style: "max-height:max(320px, calc(100vh - 240px))" },
    el("table", {}, el("thead", {}, el("tr", {}, el("th", {}, ""), el("th", {}, "Slot"), el("th", {}, "Name"), kind === "preset" && el("th", {}, "Machine"), kind === "preset" && el("th", {}, "Tags"), el("th", {}, ""))), tbody));
  const note = el("p", { class: "note" }, `A ${kind} write has been proven with DNX on a Digitone 1, not yet on a Digitone II.`);
  if (panes) {
    panes = twoPanes({
      left: { node: local.node, dragType: DRAG.local },
      right: { node: el("div", { class: "pane device" }, tools, list), dragType: DRAG.device },
      toRight: { run: () => sendLocal(local.chosenFiles().map((f) => f.name)), ready: rightReady, drop: dropRight },
      toLeft: { run: () => saveLocal([...sel.chosen]), ready: leftReady, drop: ({ items }) => Array.isArray(items) && saveLocal(items) },
    });
    panel.append(section(null, st.node, panes.node, note));
  } else {
    panel.append(section(null, tools, st.node, list, note));
  }
  pressed();
  read();                    // the tab opens on bank A, read at once
}
