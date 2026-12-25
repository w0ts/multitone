// Presets and Kits tabs (one module, two kinds): a bank at a time, A..H. Download, upload, rename
// (presets), delete. Through DNX: listLibraryBank / readLibraryObject / safeWriteFile.
// DNX's own note: a preset or kit WRITE was proven on a Digitone 1, never on a Digitone II.
import { el, section, download, ask, statusLine, multiSelect, iconButton, icon, lockMark, lockButton, errorText, editDialog, tagGroups } from "./ui.js";
import { localPane, safeFileName } from "./localdir.js";
import { readSoundFile, presetZip } from "./soundfile.js";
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
  const filter = el("input", { type: "text", placeholder: "search", "aria-label": "Search names" });
  let bank = null;           // the listing shown: {bank, entries}
  const sel = multiSelect("Delete selected", () => delMany());   // several at once (the User, 2026-11-26); ← saves them
  let panes = PANES.has(kind) || null;   // the two-pane browser, once built (true until then)
  // the computer's side as a folder tree (the User, 2026-11-27: "preset should also be shown on the left with folders")
  const local = panes && localPane({ key: `${kind}s`, ext: EXT[kind], dragType: DRAG.local, tree: true, onChange: () => panes?.sync?.(), say: (t, k) => st.set(t, k),
    edit: kind === "preset" ? (n) => editLocal(n) : null });
  // lock / unlock the ticked ones (LOCK, 7D 03 command 11; Multitone protocol 5): a SET, never a toggle: all ticked locked ->
  // unlocked, else locked; the bank is read again after it, so the locks shown are the DN2's
  const lockBtn = lockButton(() => lockTicked());
  // "Load in current track" (the User, 2026-11-30; manager/preview.js, Wishes' command 72): the one ticked preset goes into the DN2's
  // active track as a preview, the banner above asks Keep or Discard. Beside the trash; not a row icon.
  const trackBtn = kind === "preset" ? el("button", { class: "quiet", "data-act": "to-track", disabled: true, "aria-label": "Load in current track", title: "Load in current track", onclick: () => loadInTrack() }, icon("totrack")) : null;
  const oneOccupied = () => (flat() || !bank || sel.chosen.size !== 1 ? null : bank.entries.find((e) => e.occupied && sel.chosen.has(e.index)) || null);
  function syncTrackBtn() {
    if (!trackBtn) return;
    const why = !oneOccupied() ? "tick one preset" : ctx.preview?.why() || (ctx.preview ? "" : "not ready");
    trackBtn.disabled = !!why;
    trackBtn.title = why ? `Load in current track: ${why}` : "Load in current track";
  }
  const loadInTrack = () => {
    const e = oneOccupied();
    if (!e) return undefined;
    return ctx.job(`Loading ${slotName(e)} in the current track`, () => ctx.preview.load({ bank: bank.bank, index: e.index, name: e.name }), { pause: false });
  };
  ctx.preview?.watch(syncTrackBtn);
  sel.onchange = () => { lockBtn.set(sel.chosen.size); syncTrackBtn(); panes?.sync?.(); };
  const lockTicked = () => ctx.job(`Locking ${kind}s`, async () => {
    const ticked = bank.entries.filter((e) => e.occupied && sel.chosen.has(e.index));
    if (!ticked.length) return;
    const m = ctx.mt();
    if (!m) throw new Error("connect the DN2 (⏏ above)");
    const locked = !ticked.every((e) => e.writable === false);
    const r = await m.lock(kind === "preset" ? "sound" : "kit", "ABCDEFGH".indexOf(bank.bank), ticked.map((e) => e.index - 1), locked);
    const device = await ctx.getDevice(), old = bank, fresh = await ctx.dnx.listBank(device, kind, bank.bank);
    for (const e of fresh.entries) { const o = old.entries.find((x) => x.index === e.index && x.occupied && x.name === e.name); if (o && e.occupied) { e.machine = o.machine; e.tags = o.tags; } }
    bank = fresh; cache.set(bank.bank, bank); render();
    const bad = r.items.filter((x) => !x.ok);
    st.set(`${r.items.length - bad.length} of ${r.items.length} ${locked ? "locked" : "unlocked"}${bad.length ? `; not: ${bad.slice(0, 4).map((x) => `${slotName({ index: x.n + 1 })} (${x.text})`).join(", ")}${bad.length > 4 ? "…" : ""}` : ""}.`, bad.length ? "warn" : "ok");
  }, { changes: true });
  let wanted = "A";          // the bank button last pressed
  const cache = new Map();   // bank letter -> listing, this visit; ↻ reads again

  // one button a bank, as on the instrument; pressing one shows it at once and reads it if not read yet
  const bankBtns = ctx.dnx.BANKS.map((b) => el("button", { class: "quiet bankbtn", "aria-pressed": "false", onclick: () => pick(b) }, b));
  const pressed = () => bankBtns.forEach((btn) => btn.setAttribute("aria-pressed", String(btn.textContent === wanted)));

  function pick(b) {
    if (searchOpen) { searchOpen = false; searchBtn.setAttribute("aria-pressed", "false"); searchRow.hidden = true; }   // a bank pressed: back to the banks
    wanted = b; sel.clear();
    pressed();
    if (cache.has(b)) { bank = cache.get(b); render(); st.set(`Bank ${b}: ${bank.used} of ${ctx.dnx.BANK_SIZE[kind]} used.`); if (kind === "preset") machines(bank); return; }
    read();
  }

  let reading = false;       // this tab's read in flight: a bank pressed meanwhile is read right after it
  async function read(info = true) {      // INFO false: the machines and tags are left to the caller (the open-time read of everything)
    if (reading) return;
    reading = true;
    try {
      while (!cache.has(wanted)) {
        const letter = wanted;
        ctx.progress(0, 0);
        const ok = await ctx.job(`Reading ${LABEL[kind].toLowerCase()} bank ${letter}`, async () => {
          cache.set(letter, await ctx.dnx.listBank(await ctx.getDevice(), kind, letter));
          return true;
        }, { pause: false }).finally(() => ctx.progress(null));
        if (!ok) return;                 // refused (another job) or failed: the status line says why
      }
      bank = cache.get(wanted);
      render();
      st.set(`Bank ${wanted}: ${bank.used} of ${ctx.dnx.BANK_SIZE[kind]} used.`);
    } finally {
      reading = false;
    }
    if (kind === "preset" && info) await machines(bank);
  }
  // each occupied preset's machine, read after the list (the list itself carries names only)
  let nameMap = new Map();
  // a wide type (spec/envelope.md 3.1): top bit set, 255 excepted (stock's own). The byte holds only the owner's top 7
  // bits (bit 6 = a lamp's owner); the machine itself is in the sound's envelope (WTYPE), which a preset read does not carry
  const wideLabel = (id) => (id >= 0x80 && id < 0xFF ? (id & 0x40 ? "a lamp's wide machine" : "a firmware's wide machine") : "");
  const machineLabel = (id) => nameMap.get(id) || wideLabel(id) || `machine ${id}`;
  /** the machines and tags of BANKS' presets from the DN2's own directory (Wishes' 93 LIST with tags, 2026-12-25): four questions
   *  a bank instead of a file read each; what it does not give is left to the file reads (another firmware: all of it) */
  async function fromDirectory(banks) {
    const link = ctx.link();
    for (let k = 0; k < 20 && ctx.connection?.connected && link && !link.dev; k++) await new Promise((r) => setTimeout(r, 100));   // (its HELLO on the way)
    if (!link?.dev) return;
    for (const b of banks) {
      const by = new Map(b.entries.filter((e) => e.occupied && e.machine === undefined).map((e) => [e.index, e]));
      if (!by.size) continue;
      for (let at = 1; at <= 256;) {
        let p;
        try { p = (await link.call(93, [1, ctx.dnx.BANKS.indexOf(b.bank), at >> 8, at & 255, 99, 2], 1500, 4)).payload; } catch (_) { return; }
        if (p[0] !== 2 || !p[5]) return;                       // (an older Wishes: no tags in it)
        for (let o = 6; o + 24 <= p.length; o += 24) {
          const slot = p[o] << 8 | p[o + 1], e = by.get(slot);
          if (e && p[o + 2] & 1) { e.machine = p[o + 3]; e.tags = (p[o + 20] << 24 | p[o + 21] << 16 | p[o + 22] << 8 | p[o + 23]) >>> 0; }
          at = slot + 1;
        }
      }
      if (!flat() && bank === b) b.entries.forEach(fillInfo);
    }
    if (flat()) render();
  }
  async function machines(b) {
    nameMap = await names();
    if (b.entries.some((e) => e.occupied && e.machine === undefined)) await ctx.job(`Reading the machines of bank ${b.bank}`, () => fromDirectory([b]), { pause: false });
    const todo = b.entries.filter((e) => e.occupied && e.machine === undefined);
    if (!todo.length) return;
    let done = 0;
    ctx.progress(0, todo.length);
    await ctx.job(`Reading the machines of bank ${b.bank}`, async () => {
      for (const e of todo) {
        ctx.progress(done++, todo.length);
        try { const info = await ctx.dnx.presetInfo(await ctx.getDevice(), b.bank, e.index); e.machine = info.machine; e.tags = info.tags; }
        catch (_) { e.machine = null; e.tags = null; }
        if (bank === b && !flat()) fillInfo(e);                 // its two cells only: no redraw of the list (the User: "the view flashes")
      }
      return true;
    }).finally(() => ctx.progress(null));
  }
  const reread = () => { cache.delete(wanted); read(); };

  const machineText = (e) => (e.occupied && e.machine != null ? machineLabel(e.machine) : "");
  const tagText = (e) => (e.occupied && e.tags ? ctx.dnx.tagNames(e.tags).join(", ") : "");
  function fillInfo(e) {
    const tr = tbody.querySelector(`tr[data-slot="${e.index}"]`);
    if (!tr) return;
    const m = tr.querySelector("td.mach"), g = tr.querySelector("td.tags");
    if (m) { m.textContent = machineText(e); m.title = m.textContent; }
    if (g) { g.textContent = tagText(e); g.title = g.textContent; }
  }
  // search (the User, 2026-11-29): a name typed or a tag ticked searches ALL banks (read when the tab opens); the
  // result is one list with each row's bank in its slot; no ticks or drags there (those act on the bank shown)
  const tagSel = new Set();      // tag names ticked in the filter
  let anyTag = false;            // false: a preset must carry ALL ticked tags; true: ANY of them
  const tagAny = el("button", { class: "quiet mini", type: "button", title: "Match every ticked tag (All) or at least one (Any): click to switch", "aria-label": "Match all or any ticked tag", onclick: (ev) => {
    ev.preventDefault();                                   // inside the summary: do not fold the tag list
    anyTag = !anyTag; tagAny.textContent = anyTag ? "Any" : "All"; render();
  } }, "All");
  // the "search" button opens the search row (name + tags); while it is open and has something typed or ticked, ALL banks are searched
  let searchOpen = false;
  const flat = () => searchOpen && !!(filter.value.trim() || tagSel.size);
  const searchBtn = el("button", { class: "quiet", "aria-pressed": "false", title: "Search all banks by name and tags", onclick: () => setSearch(!searchOpen) }, "search");
  function setSearch(open) {
    searchOpen = open;
    searchBtn.setAttribute("aria-pressed", String(open));
    searchRow.hidden = !open;
    if (open) filter.focus();
    render();
    if (!open && bank) st.set(`Bank ${bank.bank}: ${bank.used} of ${ctx.dnx.BANK_SIZE[kind]} used.`);
  }
  function matches(e) {
    if (!e.occupied) return false;
    const q = filter.value.trim().toUpperCase();
    if (q && !e.name.toUpperCase().includes(q)) return false;
    if (!tagSel.size) return true;
    const have = e.tags != null ? ctx.dnx.tagNames(e.tags).map((t) => t.toUpperCase()) : [];
    const want = [...tagSel];
    return anyTag ? want.some((t) => have.includes(t)) : want.every((t) => have.includes(t));
  }
  const found = () => ctx.dnx.BANKS.flatMap((b) => (cache.get(b)?.entries || []).filter(matches).map((e) => ({ e, b })));
  function render() {
    syncTrackBtn();
    if (flat()) { renderFound(); return; }
    if (!bank) { tbody.replaceChildren(); return; }
    tbody.replaceChildren(...bank.entries
      .map((e) => el("tr", { "data-slot": e.index, class: e.occupied && sel.chosen.has(e.index) ? "sel" : null, draggable: panes && e.occupied ? "true" : null, ondragstart: panes && e.occupied ? (ev) => dragRow(ev, e) : null,
        onclick: e.occupied ? (ev) => sel.rowClick(ev, e.index) : null },
        el("td", {}, e.occupied && sel.box(e.index)),
        el("td", { class: "slot" }, `${bank.bank}${String(e.index).padStart(3, "0")}`),
        el("td", { title: e.writable === false ? "Write-protected on the DN2 (factory content): it cannot be deleted or replaced" : null },
          e.occupied && e.writable === false && lockMark(), e.occupied ? e.name : el("span", { class: "note" }, "empty")),
        kind === "preset" && el("td", { class: "note mach", title: machineText(e) }, machineText(e)),
        kind === "preset" && el("td", { class: "note tags", title: tagText(e) }, tagText(e)),
        // a row's own button: rename alone (the User, 2026-11-27: "delete button [in the tool bar]. only edit");
        // ← saves, → and drops send, the toolbar's trash deletes the ticked ones
        el("td", { class: "acts" }, e.occupied && kind === "preset" && e.writable !== false && iconButton("rename", "Edit name and tags", () => editOnDrive(e))))));
    sel.sync();                                       // the head's all / some / none follows the rows shown
    panes?.sync?.();
    tagSummary();
  }
  // the search result: every bank's matches in one list; the slot (with its bank) opens that bank
  function renderFound() {
    const rows = found();
    tbody.replaceChildren(...rows.map(({ e, b }) => el("tr", {},
      el("td", {}),
      el("td", { class: "slot", title: `Show bank ${b}`, style: "cursor:pointer", onclick: () => pick(b) }, `${b}${String(e.index).padStart(3, "0")}`),
      el("td", { title: e.writable === false ? "Write-protected on the DN2 (factory content)" : null }, e.writable === false && lockMark(), e.name),
      kind === "preset" && el("td", { class: "note mach", title: machineText(e) }, machineText(e)),
      kind === "preset" && el("td", { class: "note tags", title: tagText(e) }, tagText(e)),
      el("td", { class: "acts" }, kind === "preset" && e.writable !== false && iconButton("rename", "Edit name and tags", () => editOnDrive(e, b))))));
    sel.sync();
    panes?.sync?.();
    tagSummary();
    const unread = ctx.dnx.BANKS.filter((b) => !cache.has(b)).length;
    st.set(`${rows.length} found in all banks${unread ? ` (${unread} banks not read yet)` : ""}.`);
  }
  // the tag filter: one chip per tag, grouped as in the edit popup; the summary says how many are ticked
  const clearTags = () => { tagSel.clear(); for (const c of tagChips) c.setAttribute("aria-pressed", "false"); };
  const tagChips = [];
  // one compact line: [▸ Tags (n)] [All] [search box]; the tag buttons open below it, each group on its own line
  let tagsOpen = false;
  const tagToggle = el("button", { class: "quiet mini", type: "button", "aria-expanded": "false", onclick: () => { tagsOpen = !tagsOpen; tagPanel.hidden = !tagsOpen; tagSummary(); } }, "▸ Tags");
  const tagSummary = () => { tagToggle.textContent = `${tagsOpen ? "▾" : "▸"} Tags${tagSel.size ? ` (${tagSel.size})` : ""}`; tagToggle.setAttribute("aria-expanded", String(tagsOpen)); };
  const tagPanel = kind === "preset" ? el("div", { class: "tagpanel", hidden: true }, ...tagGroups(ctx.dnx.presetTagNames()).map(([label, names]) =>
    el("div", { class: "tagchips" }, el("span", { class: "note glabel" }, label), ...names.map((n) => {
      const chip = el("button", { class: "quiet", "aria-pressed": "false", onclick: () => {
        if (tagSel.delete(n.toUpperCase())) chip.setAttribute("aria-pressed", "false"); else { tagSel.add(n.toUpperCase()); chip.setAttribute("aria-pressed", "true"); }
        render();
      } }, n.toLowerCase());
      tagChips.push(chip);
      return chip;
    })))) : null;
  const tagBar = el("div", { class: "tagbar" }, kind === "preset" && tagToggle, kind === "preset" && tagAny, filter);
  filter.addEventListener("input", render);
  sel.bind(() => (flat() || !bank) ? [] : bank.entries.filter((e) => e.occupied).map((e) => e.index), render);

  const slotName = (e, letter = bank.bank) => `${letter}${String(e.index).padStart(3, "0")}`;


  // ---- editing a preset's name and tags (the User, 2026-11-27), on the DN2 and in the folder ----
  const tagChoices = () => ctx.dnx.presetTagNames();
  const editOnDrive = async (e, letter = bank.bank) => {      // LETTER: the entry's bank (a search result may be from any)
    const now = { name: e.name, tags: e.tags != null ? ctx.dnx.tagNames(e.tags) : null };
    if (now.tags == null) {                          // its tags not read yet: read them first
      const info = await ctx.job(`Reading ${slotName(e, letter)}`, async () => ctx.dnx.presetInfo(await ctx.getDevice(), letter, e.index), { pause: false });
      if (!info) return;
      e.machine = info.machine; e.tags = info.tags; now.tags = ctx.dnx.tagNames(info.tags);
    }
    const want = await editDialog(`${slotName(e, letter)} ${e.name}`, now.name, now.tags, tagChoices());
    if (!want) return;
    await ctx.job(`Editing ${e.name}`, async () => {
      const r = await ctx.dnx.editPreset(await ctx.getDevice(), letter, e.index, want, (t) => st.set(t));
      const fresh = await ctx.dnx.listBank(await ctx.getDevice(), kind, letter);
      const was = cache.get(letter);
      for (const x of fresh.entries) { const old = was?.entries.find((y) => y.index === x.index && y.occupied); if (old && x.occupied) { x.machine = old.machine; x.tags = old.tags; } }
      const mine = fresh.entries.find((x) => x.index === e.index);
      if (mine && r.outcome === "written") mine.tags = ctx.dnx.encodeTagNames(r.to.tags);
      cache.set(letter, fresh); if (bank?.bank === letter) bank = fresh; render();
      st.set(r.outcome === "written" ? `${r.from.name} → ${r.to.name}: ${r.verified ? "written and read back" : "written, NOT verified"}${r.notes.length ? ` (${r.notes.join("; ")})` : ""}.`
        : r.outcome === "unchanged" ? "Nothing changed." : "Cancelled.", r.outcome === "written" && !r.verified ? "warn" : "ok");
    }, { pause: false, changes: true });   // one preset: no pause (the User, 2026-11-28)
  };
  // a preset file in the folder: its name and tags edited inside it (the preset and the manifest's tags), and the file
  // renamed to match ("B001 OLD.dn2pst" -> "B001 NEW.dn2pst": the part before the old name kept)
  const editLocal = async (n) => {
    let f;
    try { f = await readSoundFile(n, await local.read(n)); } catch (x) { st.set(errorText(x), "bad"); return; }
    let now;
    try { now = ctx.dnx.presetFields(f.stored); } catch (x) { st.set(`${n}: ${errorText(x)}`, "bad"); return; }
    const want = await editDialog(n.split("/").pop(), now.name, now.tags, tagChoices());
    if (!want) return;
    try {
      const plan = ctx.dnx.editPresetBytes(f.stored, want);
      if (!plan.changed) { st.set("Nothing changed."); return; }
      const base = n.split("/").pop(), dirOf = n.slice(0, n.length - base.length);
      const stem = base.slice(0, -EXT[kind].length);
      const newBase = stem.endsWith(now.name) ? safeFileName(stem.slice(0, stem.length - now.name.length) + plan.to.name) + EXT[kind] : base;
      const to = dirOf + newBase;
      if (to !== n && (await local.exists(to)) && !(await ask([`Replace ${newBase} in the folder?`]))) return;
      await local.write(to, await presetZip(plan.to.name, plan.bytes, plan.to.tags, f.manifest?.FirmwareVersion || ""));
      if (to !== n) await local.remove(n);
      await local.refresh();
      st.set(`${now.name} → ${plan.to.name}${to !== n ? ` (${newBase})` : ""}: saved.`, "ok");
    } catch (x) { st.set(`${n}: ${errorText(x)}`, "bad"); }
  };

  /** a stored preset or kit as its file: presets as Transfer writes them (a zip with the manifest and its tags), kits
   *  in the stored form (soundfile.js) */
  const fileBytes = async (e, stored) => {
    if (kind !== "preset") return stored;
    const tags = e.tags != null ? ctx.dnx.tagNames(e.tags) : ctx.dnx.presetFields(stored).tags;
    return await presetZip(e.name, stored, tags, (await ctx.getDevice()).firmwareVersion || "");
  };
  // several at once (the User, 2026-11-26): one confirmation, one zip of copies first. Factory content is
  // write-protected on the DN2 (the listing's permission mask 0x12, DNX storage.ts): the device refuses to delete it
  // and no known command lifts that, so the protected ones are named and left; the rest go (the User, 2026-11-27:
  // "deleting kits does not work ... ask the user ... and go")
  const delMany = () => ctx.job(`Deleting ${sel.chosen.size} ${kind}s`, async () => {
    const device = await ctx.getDevice();
    const ticked = bank.entries.filter((e) => e.occupied && sel.chosen.has(e.index));
    const locked = ticked.filter((e) => e.writable === false), entries = ticked.filter((e) => e.writable !== false);
    if (locked.length) {
      const names = locked.map((e) => `${slotName(e)} ${e.name}`);
      if (!entries.length) { st.set(`${names.length === 1 ? "This one is" : `These ${names.length} are`} write-protected on the DN2 (factory content): it refuses to delete them. ${names.join(", ")}.`, "warn"); return; }
      if (!(await ask([`${locked.length} of the ${ticked.length} ticked ${kind}s are write-protected on the DN2 (factory content): it refuses to delete them, and they stay:`, ...names, `Delete the other ${entries.length}?`]))) return;
    }
    const copies = [];
    ctx.progress(0, entries.length);
    for (const [i, e] of entries.entries()) {
      ctx.progress(i, entries.length);
      copies.push({ path: `${slotName(e)} ${e.name}${EXT[kind]}`, bytes: await fileBytes(e, await ctx.dnx.downloadObject(device, kind, bank.bank, e.index)) });
    }
    ctx.progress(null);
    const { zip } = await import("./zipout.js");      // (it needs DNX; loaded only when used)
    download(`before-delete ${kind}s bank ${bank.bank}.zip`, await zip(copies), "application/zip");   // (buildZip is async: the copy was a broken file before 2026-11-27)
    let n = 0;
    try { n = await ctx.dnx.deleteObjects(device, kind, bank.bank, entries); }
    finally {
      sel.clear();
      bank = await ctx.dnx.listBank(device, kind, bank.bank);
      cache.set(bank.bank, bank);
      render();
    }
    if (n) st.set(`${n} ${kind}${n === 1 ? "" : "s"} deleted${locked.length ? `; ${locked.length} write-protected left` : ""}.`, "ok");
  }, { pause: sel.chosen.size > 1, changes: true });   // the copies first: several = a transfer

  // ---- the two panes: the computer's folder and the shown bank (PANES) ------------------------------
  const empties = (from = 0) => (bank ? bank.entries.filter((e) => !e.occupied && e.index >= from) : []);
  const baseName = (n) => n.split("/").pop().replace(/\.[^.]+$/, "").replace(/^[A-H]\d{3} /, "");
  const rightReady = () => {
    const chosen = local.chosenFiles(), n = chosen.length;
    if (!local.folder()) return "Open a folder first";
    if (!n) return "Tick files in the folder";
    if (!bank) return "No bank read";
    if (chosen.some((f) => bankOf(f.name))) return "";          // bank folders: each goes to its own bank (counted when sent)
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
  /** PLAN [{bank, files: [{name, bytes, slot?}]}] -> each file into its bank's empty slot (its own slot when its name
   *  says one, "B004 NAME", and that slot is empty; else the next empty one), after ONE confirmation for all (empty
   *  slots only: nothing is replaced). Files that do not fit are named and left out */
  // after a send, the machines and tags of the presets just written are read (the bank shown now; the others when picked)
  const sendPlan = (plan) => sendOnly(plan).then((r) => { if (kind === "preset" && bank) machines(bank); return r; });
  const sendOnly = (plan) => ctx.job(`Sending ${plan.reduce((a, p) => a + p.files.length, 0)} ${kind}s`, async () => {
    const device = await ctx.getDevice();
    const jobs = [], left = [], lines = [];
    for (const p of plan) {
      const listing = cache.get(p.bank) || await ctx.dnx.listBank(device, kind, p.bank);
      cache.set(p.bank, listing);
      const free = listing.entries.filter((e) => !e.occupied && (p.from == null || e.index >= p.from)), taken = new Set();
      const own = (f) => { const m = /^([A-H])(\d{3}) /i.exec(f.name.split("/").pop()); return m && m[1].toUpperCase() === p.bank ? +m[2] : null; };
      for (const f of p.files) {         // the slots their names give first
        const k = p.from == null ? own(f) : null, e = k != null && free.find((x) => x.index === k && !taken.has(x.index));
        if (e) { taken.add(e.index); jobs.push({ bank: p.bank, f, e }); }
      }
      for (const f of p.files) {
        if (jobs.some((j) => j.f === f)) continue;
        const e = free.find((x) => !taken.has(x.index));
        if (e) { taken.add(e.index); jobs.push({ bank: p.bank, f, e }); } else left.push(`${p.bank}: ${f.name.split("/").pop()}`);
      }
      const n = jobs.filter((j) => j.bank === p.bank).length;
      lines.push(`Bank ${p.bank}: ${n} of ${p.files.length} into its empty slots${n < p.files.length ? ` (${p.files.length - n} do not fit)` : ""}`);
    }
    if (!jobs.length) throw new Error(`no empty slot for them: ${lines.join("; ")}`);
    if (!(await ask([`Send ${jobs.length} ${kind}${jobs.length === 1 ? "" : "s"} to the DN2? Empty slots only: nothing is replaced.`, ...lines]))) return;
    let sent = 0, unverified = 0;
    const yes = async () => true;            // asked once above
    try {
      for (const [i, j] of jobs.entries()) {
        ctx.progress(i, jobs.length);
        st.set(`${j.bank}${String(j.e.index).padStart(3, "0")} ← ${j.f.name.split("/").pop()} (${i + 1} of ${jobs.length})`);
        const r = await ctx.dnx.uploadObject(device, kind, j.bank, j.e.index, j.f.bytes, baseName(j.f.name), j.e, (t) => st.set(t), yes);
        if (r?.cancelled) break;
        sent++;
        if (r?.verified === false) unverified++;
      }
    } finally {
      for (const p of plan) {                // the banks written, listed again (machines and tags already read kept)
        const old = cache.get(p.bank), fresh = await ctx.dnx.listBank(device, kind, p.bank);
        for (const e of fresh.entries) { const o = old?.entries.find((x) => x.index === e.index && x.occupied && x.name === e.name); if (o && e.occupied) { e.machine = o.machine; e.tags = o.tags; } }
        cache.set(p.bank, fresh);
        if (bank && bank.bank === p.bank) { bank = fresh; render(); }
      }
    }
    st.set(`${sent} of ${jobs.length} written${unverified ? `, ${unverified} NOT verified` : ", read back"}${left.length ? `; ${left.length} did not fit: ${left.slice(0, 5).join(", ")}${left.length > 5 ? "…" : ""}` : ""}.`, unverified || left.length || sent < jobs.length ? "warn" : "ok");
  }, { pause: plan.reduce((a, p) => a + p.files.length, 0) > 1, changes: true });   // one preset or kit: no pause (the User, 2026-11-28)
  // files [{name, bytes}] into the shown bank's empty slots from slot FROM on (a drop on a row, the desktop's files)
  const sendJob = (files, from) => sendPlan([{ bank: bank.bank, from, files }]);
  // a file from the folder or the desktop -> {name, bytes: the stored form} (a Transfer zip unwrapped; soundfile.js)
  const unwrap = async (name, raw) => { const f = await readSoundFile(name, raw); return { name: f.manifest?.Payload ? `${f.manifest.Payload}${EXT[kind]}` : name, bytes: f.stored }; };
  const readLocal = async (names) => {
    const out = [];
    for (const n of names) out.push(await unwrap(n, await local.read(n)));
    return out;
  };
  // a folder named for a bank ("Bank A", "A", "Bank D - Cosma") sends its files to that bank (the User, 2026-11-27:
  // "if a folder is named bank a or just A ... send to the respective banks"); the others go to the bank shown
  const bankOf = (name) => {
    for (const part of name.split("/").slice(0, -1)) { const m = /^(?:bank\s*)?([a-h])(?:$|[\s\-–_:.,)])/i.exec(part.trim()); if (m) return m[1].toUpperCase(); }
    return null;
  };
  async function sendLocal(names, from = 0) {
    if (!names.length || !local.folder()) return;
    let files;
    try { files = await readLocal(names); } catch (e) { st.set(`${local.folder().name}: ${errorText(e)}`, "bad"); return; }
    // (readLocal renames a Transfer zip after its payload: the bank comes from the path picked)
    files.forEach((f, i) => { f.path = names[i]; });
    const routed = files.some((f) => bankOf(f.path));
    if (!routed) { await sendFiles(files, from); return; }
    const byBank = new Map();
    for (const f of files) { const b = bankOf(f.path) || bank?.bank; if (!b) continue; if (!byBank.has(b)) byBank.set(b, []); byBank.get(b).push(f); }
    await sendPlan([...byBank].sort(([a], [b]) => a.localeCompare(b)).map(([b, fs]) => ({ bank: b, files: fs })));
    if (kind === "preset" && bank) machines(bank);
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
    try { read = await Promise.all(wanted.map(async (f) => unwrap(f.name, new Uint8Array(await f.arrayBuffer())))); }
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
        await local.write(file, await fileBytes(e, await ctx.dnx.downloadObject(device, kind, b.bank, e.index)));
      }
    } finally {
      await local.refresh();
    }
    st.set(`${named.length} saved to ${local.folder().name}.`, "ok");
  }, { pause: ids.length > 1 });

  // one line (the User, 2026-11-27): the banks, ↻, the search, then the ticked ones' download and delete as icons;
  // all / some / none is the tick box at the head of the list
  const tools = el("div", { class: panes ? "pane-head banks oneline" : "row banks" }, sel.head, ...bankBtns, el("button", { class: "quiet", title: "Read this bank again", "aria-label": "Read this bank again", onclick: reread }, "↻"), searchBtn, lockBtn, ...(trackBtn ? [trackBtn] : []), sel.btn);
  for (const b of [lockBtn, sel.btn]) b.dataset.changes = "";
  // the search row, shown by the search button: the name, match All / Any, then the tag buttons
  const searchRow = el("div", { class: "pane-head tagrow", hidden: true }, tagBar, tagPanel);
  const tagRow = searchRow;
  const list = el("div", panes ? { class: "pane-body" } : { class: "scrollbox", style: "max-height:max(320px, calc(100vh - 240px))" },
    el("table", { class: "oneline" }, el("thead", {}, el("tr", {}, el("th", {}, ""), el("th", {}, "Slot"), el("th", {}, "Name"), kind === "preset" && el("th", {}, "Machine"), kind === "preset" && el("th", {}, "Tags"), el("th", {}, ""))), tbody));
  if (panes) {
    panes = twoPanes({
      left: { node: local.node, dragType: DRAG.local },
      right: { node: el("div", { class: "pane device" }, tools, tagRow, list), dragType: DRAG.device },
      toRight: { run: () => sendLocal(local.chosenFiles().map((f) => f.name)), ready: rightReady, drop: dropRight },
      toLeft: { run: () => saveLocal([...sel.chosen]), ready: leftReady, drop: ({ items }) => Array.isArray(items) && saveLocal(items) },
    });
    panel.append(section(null, st.node, panes.node));
  } else {
    panel.append(section(null, tools, tagRow, st.node, list));
  }
  // the tab opens on bank A, read at once; then every other bank and, for presets, every preset's machine and tags, so a
  // search covers all banks (the User, 2026-11-29: "read everything on open")
  // ONE job, ONE progress bar from 0 to 100 % (the User, 2026-11-29): the banks first (the bar waits), then every preset's info
  async function loadAll() {
    if (!cache.size) return;                       // bank A failed (no DN2): nothing to go on with
    nameMap = await names();
    await ctx.job(`Reading every ${kind} bank`, async () => {
      for (const b of ctx.dnx.BANKS) if (!cache.has(b)) cache.set(b, await ctx.dnx.listBank(await ctx.getDevice(), kind, b));
      if (kind !== "preset") return true;
      await fromDirectory(ctx.dnx.BANKS.map((b) => cache.get(b)));
      const todo = ctx.dnx.BANKS.flatMap((b) => cache.get(b).entries.filter((e) => e.occupied && e.machine === undefined).map((e) => ({ e, b })));
      let done = 0;
      for (const { e, b } of todo) {
        ctx.progress(done++, todo.length);
        try { const info = await ctx.dnx.presetInfo(await ctx.getDevice(), b, e.index); e.machine = info.machine; e.tags = info.tags; }
        catch (_) { e.machine = null; e.tags = null; }
        if (!flat() && bank?.bank === b) fillInfo(e);
        else if (flat() && done % 25 === 0) render();        // the results grow as the tags come in
      }
      return true;
    });
    if (flat()) render();
  }
  pressed();
  read(false).then(loadAll);
}
