// Presets and Kits tabs (one module, two kinds): a bank at a time, A..H. Download, upload, rename
// (presets), delete. Through DNX: listLibraryBank / readLibraryObject / safeWriteFile.
// DNX's own note: a preset or kit WRITE was proven on a Digitone 1, never on a Digitone II.
import { el, section, download, pickFile, askText, statusLine } from "./ui.js";

const LABEL = { preset: "Presets", kit: "Kits" };

// a preset's machine: the stored payload (magic AC11D303) holds an LZ4 block; its body is a 5-byte prefix then the
// 359-byte sound object, whose machine byte is at 244 (DNX project/machine.ts; dn2-wishes src/dnfw/wishes/pst.py)
const MACHINE_AT = 5 + 244;
function lz4Block(src, n) {
  const out = new Uint8Array(n);
  let i = 0, o = 0;
  while (i < src.length && o < n) {
    const tok = src[i++];
    let lit = tok >> 4;
    if (lit === 15) { let b; do { b = src[i++]; lit += b; } while (b === 255); }
    out.set(src.subarray(i, i + lit), o); i += lit; o += lit;
    if (i >= src.length || o >= n) break;
    const off = src[i] | (src[i + 1] << 8); i += 2;
    let len = (tok & 15) + 4;
    if ((tok & 15) === 15) { let b; do { b = src[i++]; len += b; } while (b === 255); }
    for (let k = 0; k < len && o < n; k++, o++) out[o] = out[o - off];
  }
  return out;
}
function machineOfPayload(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length < 40 || b[0] !== 0xac || b[1] !== 0x11 || b[2] !== 0xd3 || b[3] !== 0x03) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength), n = v.getUint32(25), L = v.getUint32(31);
  const body = lz4Block(b.subarray(35, 35 + L), n);
  return body.length > MACHINE_AT ? body[MACHINE_AT] : null;
}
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

export function mountLibrary(panel, ctx, kind) {
  const st = statusLine();
  const tbody = el("tbody");
  const filter = el("input", { type: "text", placeholder: "search names", style: "width:14em" });
  let bank = null;           // the listing shown: {bank, entries}
  let wanted = "A";          // the bank button last pressed
  const cache = new Map();   // bank letter -> listing, this visit; ↻ reads again

  // one button a bank, as on the instrument; pressing one shows it at once and reads it if not read yet
  const bankBtns = ctx.dnx.BANKS.map((b) => el("button", { class: "quiet bankbtn", "aria-pressed": "false", onclick: () => pick(b) }, b));
  const pressed = () => bankBtns.forEach((btn) => btn.setAttribute("aria-pressed", String(btn.textContent === wanted)));

  function pick(b) {
    wanted = b;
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
        try { e.machine = machineOfPayload(await ctx.dnx.downloadObject(await ctx.getDevice(), kind, b.bank, e.index)); }
        catch (_) { e.machine = null; }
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
      .map((e) => el("tr", {},
        el("td", { class: "slot" }, `${bank.bank}${String(e.index).padStart(3, "0")}`),
        el("td", {}, e.occupied ? e.name : el("span", { class: "note" }, "empty")),
        kind === "preset" && el("td", { class: "note" }, e.occupied && e.machine != null ? machineLabel(e.machine) : ""),
        el("td", {},
          e.occupied && el("button", { class: "quiet sm", onclick: () => down(e) }, "Download"), " ",
          el("button", { class: "quiet sm", onclick: () => up(e) }, e.occupied ? "Replace…" : "Upload…"), " ",
          e.occupied && kind === "preset" && el("button", { class: "quiet sm", onclick: () => rename(e) }, "Rename"), " ",
          e.occupied && el("button", { class: "quiet sm", onclick: () => del(e) }, "Delete")))));
  }
  filter.addEventListener("input", render);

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

  panel.append(section(null,
    el("div", { class: "row banks" }, ...bankBtns, el("button", { class: "quiet", title: "Read this bank again", onclick: reread }, "↻"), filter),
    st.node,
    el("div", { class: "scrollbox", style: "max-height:max(320px, calc(100vh - 240px))" },
      el("table", {}, el("thead", {}, el("tr", {}, el("th", {}, "Slot"), el("th", {}, "Name"), kind === "preset" && el("th", {}, "Machine"), el("th", {}, ""))), tbody)),
    el("p", { class: "note" }, `A ${kind} write has been proven with DNX on a Digitone 1, not yet on a Digitone II.`)));
  pressed();
  read();                    // the tab opens on bank A, read at once
}
