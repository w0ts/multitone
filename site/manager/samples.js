// The Samples tab as a two-pane browser (the User, 2026-11-27: "the manager for samples to show directories, and be
// able to drag a directory or multiple directories and copy their content"): a sample folder of this computer on the
// left, the DN2's +Drive library on the right, each a tree (▸ opens a folder, ▾ open). Folders keep their name: a
// whole folder dragged or sent goes in with its own name and its folders inside it (six levels at most on the
// instrument), into the +Drive folder it is dropped on.
//
// The +Drive library is Wishes' (its sample link, the host's WishesLink: call(cmd, payload, timeout, tries), dev);
// its commands and replies: Wishes' site/index.html (C.LIB, libList, libTree, readLib), csrc/sampler/lib.c.
// STAGE 1 (shown to the User first): both trees and the drag; sending lands in stage 2.
import { el, statusLine, bytesText, errorText, multiSelect, ask, askText, icon, iconButton, linkTransfer } from "./ui.js";
import { localPane } from "./localdir.js";
import { twoPanes } from "./twopanes.js";
import { readAll as readSidecars, usedInByName } from "./sidecar.js";
import { Lookup3, header, pcmBeFromLe, TRAILER } from "./sampleid.js";
import { openFast, reopenFast, audioInUse, FAST_FROM, FREE_AUDIO } from "./fastlink.js";

const AUDIO = [".wav", ".wave", ".aif", ".aiff", ".aifc", ".flac", ".mp3", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".caf"];
const DRAG = { local: "application/x-multitone-sample", device: "application/x-multitone-libentry", move: "application/x-multitone-libmove" };
// Wishes' sample link 5+ (v0.31): the +Drive library, little-endian; 7 (v0.40): folders inside folders
const LIB = { ENTRY: 15, INFO: 16, FOLDER: 17, BEGIN: 18, WRITE: 19, END: 20, LIST: 21, DELETE: 22, FOLDERS: 23, DROP: 26, FOLDER_IN: 30, TREE: 31, MOVE: 77, MOVE_FOLDER: 78, RENAME: 103, USED: 104 };
const DSP_RATE = 48000, LONG_MAX = 35, FOLDER_MAX = 31;
// Wishes' sample code (the host's page: its classic script's global DN2, site/index.html): WAV/AIFF reading, the
// library's sample bytes and BEGIN payload, folder levels, adler-32. Used as it is, never copied (one proven path)
const dn2 = () => (typeof DN2 !== "undefined" ? DN2 : null);   // eslint: DN2 is the host page's global
const LIB_DEPTH = 6;
const pad = (d) => `calc(${d} * 1.3em + var(--sp-2))`;

/** bytes a frame of a library entry's format (lib.c: 1 int16 mono, 2 int16 stereo, 0 float) */
const frameBytes = (fmt) => (fmt === 0 || fmt === 2 ? 4 : fmt === 0x4D || fmt === 0x50 ? 1 : 2);   // (0x4D a multi-sample, 0x50 a firmware's own tables: bytes)
const sizeOf = (e) => e.bytes ?? frameBytes(e.fmt) * e.frames;
const cstr = (p, at, max) => { let s = ""; for (let c = 0; c < max; c++) { const b = p[at + c]; if (!b) break; s += String.fromCharCode(b); } return s; };

/** which projects use each library sample, as the DN2 keeps it (USED: Wishes' usedin.c) -> {used: Map(k -> [slots from 0]),
 *  unknown: Set(k) (not looked for yet), projects: [slots with no record of their samples]}, or null: an older firmware, or not ready */
export async function readUses(link) {
  const bits = (p, o) => Array.from({ length: 128 }, (_, s) => s).filter((s) => p[o + (s >> 3)] >> (s & 7) & 1);
  const used = new Map(), unknown = new Set();
  let known = [];
  for (let at = 0; at !== 0xFFFF;) {
    const r = await link.call(LIB.USED, [0, at & 255, at >> 8], 5000, 1).catch((e) => { if (e.status) return null; throw e; });
    if (!r || r.payload.length < 19) return null;
    const p = r.payload;
    at = p[1] | p[2] << 8; known = bits(p, 3);
    for (let o = 19; o + 2 <= p.length;) {
      const k = p[o] | p[o + 1] << 8;
      if (k & 0x8000) { unknown.add(k & 0x7FFF); o += 2; } else { used.set(k, bits(p, o + 2)); o += 18; }
    }
  }
  return { used, unknown, projects: Array.from({ length: 128 }, (_, s) => s).filter((s) => !known.includes(s)) };
}

/** the identity of a sample's little-endian int16 DATA (spec/sample-identity.md), a megabyte at a time */
export function identityOf(data, channels) {
  const s = new Lookup3().update(header(channels, data.length));
  for (let o = 0; o < data.length; o += 1 << 20) s.update(pcmBeFromLe(data.subarray(o, o + (1 << 20))));
  return (s.update(new Uint8Array(TRAILER)).value() | 1) >>> 0;
}

/** the +Drive library through LINK -> {rows: [{k, frames, folder, name}], folders: [name], parents: [parent | -1], cap, nf, room, used};
 *  PROGRESS(done, total) after each request (the total is known once the first LIST answers) */
export async function readLibrary(link, progress = () => {}) {
  const call = async (...a) => (await link.call(...a)).payload;
  const ip = await call(LIB.INFO, []);
  const iw = (o) => (ip[o] | ip[o + 1] << 8 | ip[o + 2] << 16 | ip[o + 3] << 24) >>> 0;
  const nf = ip.length >= 24 && iw(20) > 64 && iw(20) <= 255 ? iw(20) : 64;          // v0.43: 128 folders
  const cap = ip.length >= 8 && iw(4) >= 2048 && iw(4) <= 65536 ? iw(4) : 2048;       // v0.45: 16,384 samples
  const sectors = iw(12), first = iw(16);
  // the samples without another firmware's own tables; what is free as the DN2's own search says it (FREE), else what the entries take
  const whole = async (all, folders, parents) => {
    const room = sectors > first ? (sectors - first) * 512 : null, free = await dn2()?.libFree?.(call) ?? null;
    const { rows } = await dn2()?.libTheirs?.(call, all, folders) ?? { rows: all };
    return { rows, folders, parents, cap, nf, room,
      used: room != null && free != null ? Math.max(0, room - free) : all.reduce((a, e) => a + Math.ceil(sizeOf(e) / 512) * 512, 0) };
  };
  const long = await dn2()?.libPages?.(call, 0, progress);                              // 2026-12-25: long pages, a tenth of the questions
  if (long) {
    const folders = Array(nf).fill(""), parents = Array(nf).fill(-1);
    for (const e of await dn2().libPages(call, 1) || []) { folders[e.f] = e.name; parents[e.f] = e.parent; }
    return whole(long.filter((e) => e.frames), folders, parents);
  }
  const folders = [];
  let asked = 0, count = Infinity;
  const steps = () => nf / 4 + Math.ceil(Math.min(cap, Number.isFinite(count) ? count : cap) / 4);
  for (let f0 = 0; f0 < nf; f0 += 4) {
    progress(asked++, steps());
    const p = await call(LIB.FOLDERS, [f0]);
    for (let j = 0; j < 4; j++) folders.push(cstr(p, 24 * j, 24));
  }
  const rows = [];
  for (let k0 = 0; k0 < cap && rows.length < count; k0 += 4) {
    progress(asked++, steps());
    const p = await call(LIB.LIST, [k0 & 255, k0 >> 8]), dv = new DataView(p.buffer, p.byteOffset, p.length);
    count = dv.getUint32(0, true);
    for (let j = 0; j < 4; j++) {
      const o = 4 + 31 * j, frames = dv.getUint32(o + 2, true);
      if (frames) rows.push({ k: dv.getUint16(o, true), frames, folder: p[o + 6], name: cstr(p, o + 7, 24), fmt: p.length >= 132 ? p[128 + j] : 1 });
    }
  }
  let parents = folders.map(() => -1);                                                // before v0.40: all at the top
  if ((link.dev?.proto ?? 0) >= 7) {
    const all = [];
    for (let f0 = 0; f0 < nf; f0 += 64) all.push(...[...(await call(LIB.TREE, f0 ? [f0] : [])).subarray(1, 65)].map((b) => (b === 0xFF ? -1 : b)));
    parents = all.slice(0, nf);
  }
  return whole(rows, folders, parents);
}

/** a send this big asks before it goes by MIDI (about a minute there), and MIDI's measured speed */
const ASK_FROM = 8 << 20, MIDI_RATE = 134_000;
const timeText = (s) => { const m = Math.max(1, Math.round(s / 60)); return m >= 90 ? `${(s / 3600).toFixed(1)} hours` : `${m} minute${m > 1 ? "s" : ""}`; };

export function mountSamples(panel, ctx) {
  const st = statusLine();
  let lib = null;                      // the library as last read
  const opened = new Set();            // the +Drive folders open (their indexes)
  let target = null;                   // the +Drive folder picked (Send goes there), null: the top
  let here = -1;                       // the +Drive folder the list shows (double-click goes in, ↑ up): -1 the top
  let panes = null;                    // the two panes, once built (the local pane calls back while it is made)
  const local = localPane({ key: "samples", ext: AUDIO, dragType: DRAG.local, tree: true, depth: 8,
    onChange: () => panes?.sync(), say: (t, k) => st.set(t, k) });

  // ---- the +Drive side: a tree ----
  const tbody = el("tbody");
  const crumb = el("span", { class: "crumb" });
  // the +Drive side's ticks: sample entries (their numbers) and whole folders ("f<N>"); the trash deletes them
  let shownIds = [];
  const dsel = multiSelect("Delete the ticked ones from the +Drive", (ids) => delLib(ids));
  dsel.bind(() => shownIds, () => render());
  dsel.onchange = () => { usedBtn.disabled = !oneSample(); moveBtn.disabled = !dsel.chosen.size || !canMove(); panes?.sync(); };
  const again = el("button", { class: "quiet", title: "Read the +Drive library again", "aria-label": "Read the +Drive library again", onclick: () => read() }, "↻");
  const upBtn = el("button", { class: "quiet", title: "One level up", "aria-label": "One level up", disabled: true, onclick: () => go(parentOf(here)) }, "↑");
  // USED IN (2026-12-10, spec/sample-sidecar.md 6.1): the projects whose sidecar lists the one ticked sample, read
  // with 7D 03 SIDECAR (the manager's Multitone session). A +Drive library entry's identity stays on the DN2, so it is
  // matched by its name and size (the sidecar's LIBRARY entries); "unknown": a project with no current sidecar
  // 2026-12-25 (the User: "computed and kept on the dn2", sent with the list): USES, read with the library; the sidecars
  // are read one by one here only for a firmware without it
  let uses = null, usesTimer = 0;
  const inProjects = (list, max = 128) => `project${list.length > 1 ? "s" : ""} ${list.slice(0, max).map((s) => s + 1).join(", ")}${list.length > max ? ` +${list.length - max}` : ""}`;
  /** the uses read again while the DN2 still looks for new samples: every 15 s, at most TRIES times */
  function usesLater(link, tries) {
    clearTimeout(usesTimer);
    if (!uses?.unknown.size || !tries) return;
    usesTimer = setTimeout(async () => {
      if (sending || ctx.link() !== link || !link.dev || !lib) return;
      const u = await readUses(link).catch(() => null);
      if (u && lib && !sending) { uses = u; render(); }
      usesLater(link, tries - 1);
    }, 15_000);
  }
  let sidecars = null;                 // readSidecars' last answer (read again with ↻)
  const usedBtn = el("button", { class: "quiet", disabled: true, title: "Used in: the projects that use the ticked sample",
    "aria-label": "Used in", onclick: () => usedIn() }, "Used in");
  const oneSample = () => (dsel.chosen.size === 1 && lib ? lib.rows.find((e) => dsel.chosen.has(e.k)) || null : null);
  async function usedIn() {
    const e = oneSample(), m = ctx.mt?.();
    if (!e) return;
    if (uses) {
      const list = uses.used.get(e.k) || [], n = uses.projects.length;
      st.set(`${e.name}: ${list.length ? `used in ${inProjects(list)}` : uses.unknown.has(e.k) ? "the DN2 is still looking, try ↻ in a minute" : "in no project the DN2 knows"}`
        + (n ? `. Not known for ${n} project${n > 1 ? "s" : ""} (${inProjects(uses.projects, 8).replace(/^projects? /, "")}): load and save ${n > 1 ? "each" : "it"} once.` : "."), "ok");
      return;
    }
    if (!m) { st.set("Used in: no Multitone session (connect the DN2)", "err"); return; }
    try {
      if (!sidecars) sidecars = await readSidecars(m, (d, n) => ctx.progress(d, n));
      if (!sidecars) { st.set("Used in: this firmware has no SIDECAR (Wishes or stage 1 from 2026-12-10)", "err"); return; }
      const r = usedInByName(sidecars, e.name, 64 + (e.fmt === 2 ? 4 : 2) * e.frames);   // (the sidecar's size: ids.c sp_write)
      const list = r.used.map((p) => `${p + 1}`).join(", ");
      st.set(`${e.name}: ${r.used.length ? `used in project${r.used.length > 1 ? "s" : ""} ${list}` : "in no saved project"}`
        + (r.unknown.length ? `; ${r.unknown.length} unknown (no current sidecar)` : ""), "ok");
    } catch (x) { st.set(`Used in: ${errorText(x)}`, "err"); }
  }
  // ---- folders and names (the User, 2026-12-25: "a button to create folder, rename etc.") ----
  // New folder: sample link 7 (FOLDER_IN); Move: link 9; Rename: RENAME, asked for once a connection (an older firmware has
  // no such command: no pencils)
  const newBtn = el("button", { class: "quiet", disabled: true, title: "New folder", "aria-label": "New folder", "data-act": "newfolder", onclick: () => newFolder() }, icon("newfolder"));
  const moveBtn = el("button", { class: "quiet", disabled: true, title: "Move the ticked ones to a folder (or drag them onto it)", "aria-label": "Move to a folder", "data-act": "move", onclick: () => moveTo() }, icon("moveto"));
  const proto = () => ctx.link()?.dev?.proto ?? 0;
  const canMove = () => !!lib && proto() >= 9;
  let renames = false, renamesOf = null;                   // RENAME is there: known for this connection (link.dev)
  async function askRename(link) {
    if (renamesOf === link.dev) return;
    const dev = link.dev;
    renames = await link.call(LIB.RENAME, [0, 0xFF, 0xFF], 1500, 2).then(() => true, (e) => e.status === 1);   // (no name: refused)
    renamesOf = dev;
  }
  const FULL = () => `The DN2 holds ${lib.nf || 64} folders at most, every folder inside a folder counts`;
  /** what the DN2 keeps of a name: capitals, plain letters, MAX of them */
  const nameBytes = (s, max) => [...String(s).trim().toUpperCase()].map((ch) => ch.charCodeAt(0)).map((c) => (c >= 32 && c < 127 ? c : 63)).slice(0, max);
  const kept = (s, max) => String.fromCharCode(...nameBytes(s, max));
  const folderIn = (p, name) => lib.folders.findIndex((n, f) => n && parentOf(f) === p && n === name);
  /** a change on the DN2's library, then the library read again */
  async function change(label, fn, done) {
    if (sending) return;
    let bad = "";
    await linkTransfer(ctx.link(), () => ctx.job(label, fn)).catch((e) => { bad = errorText(e); });
    await read();
    st.set(bad ? `${label}: ${bad}` : done, bad ? "bad" : "ok");
  }
  async function newFolder() {
    if (!lib || linkWhy()) return;
    if (lib.folders.filter(Boolean).length >= (lib.nf || 64)) { st.set(`${FULL()}: delete or merge some first.`, "warn"); return; }
    const inside = here >= 0, max = inside ? FOLDER_MAX - 1 : FOLDER_MAX;
    const name = kept((await askText(inside ? `New folder in ${pathOf(here)}` : "New folder", "", max)) ?? "", max);
    if (!name) return;
    if (folderIn(here, name) >= 0) { st.set(`${name} is there already.`, "warn"); return; }
    if (chain(here).length >= 6) { st.set("The DN2 keeps folders 6 levels deep at most.", "warn"); return; }
    await change(`New folder ${name}`, () => ctx.link().call(LIB.FOLDER_IN, [inside ? here : 0xFF, ...nameBytes(name, max)], 10000), `Folder ${name} made.`);
  }
  /** a sample's or a folder's new name (its pencil) */
  async function rename(kind, k, was, max) {
    const name = kept((await askText(`Rename ${was}`, was, max)) ?? "", max);
    if (!name || name === was || !lib) return;
    if (kind && folderIn(parentOf(k), name) >= 0) { st.set(`${name} is there already.`, "warn"); return; }
    await change(`Rename ${was}`, () => ctx.link().call(LIB.RENAME, [kind, k & 255, k >> 8, ...nameBytes(name, max)], 10000), `${was} is now ${name}.`);
  }
  const pencil = (kind, k, was, max) => el("td", { class: "acts" }, renames && (!kind || k >= 2) && iconButton("rename", "Rename", () => rename(kind, k, was, max)));
  /** move IDS (entry numbers, "f<N>" folders with all they hold) into folder TO (-1: the top, folders only) */
  async function moveInto(ids, to) {
    if (!canMove() || linkWhy() || sending) return;
    const picked = ids.filter((x) => typeof x === "string").map((x) => +x.slice(1)).filter((f) => f >= 2);
    // what is inside a picked folder goes with it
    const folders = picked.filter((f) => !picked.some((g) => g !== f && under(f, g)) && parentOf(f) !== to);
    const all = lib.rows.filter((e) => ids.includes(e.k) && e.folder !== to && !picked.some((f) => under(e.folder, f))), rows = all.filter((e) => !e.other);
    const why = to < 0 && rows.length ? "A sample is always in a folder: pick one." : folders.some((f) => under(to, f)) ? "A folder cannot go into itself."
      : folders.map((f) => folderIn(to, libName(f)) >= 0 && `${libName(f)} is there already.`).find(Boolean) || "";
    if (why) { st.set(why, "warn"); return; }
    if (!rows.length && !folders.length) { if (all.length) st.set("Only single samples can be moved.", "warn"); return; }
    const n = rows.length + folders.length, where = to < 0 ? "the top" : pathOf(to), failed = [];
    await change(`Moving ${n} to ${where}`, async () => {
      for (const f of folders) await ctx.link().call(LIB.MOVE_FOLDER, [f, to < 0 ? 0xFF : to], 10000).catch((e) => { failed.push(libName(f)); if (!e.status) throw e; });
      for (const [i, e] of rows.entries()) { ctx.progress(i, rows.length); await ctx.link().call(LIB.MOVE, [e.k & 255, e.k >> 8, to], 10000).catch((x) => { failed.push(e.name); if (!x.status) throw x; }); }
    }, `${n} moved to ${where}.`);
    ctx.progress(null); dsel.clear();
    if (failed.length) st.set(`Not moved: ${failed.join(", ")} (too deep, or a name too long there).`, "warn");
  }
  async function moveTo() {
    const ids = [...dsel.chosen];
    if (!ids.length || !canMove()) return;
    const list = lib.folders.map((n, f) => (n ? f : -1)).filter((f) => f >= 0).sort((a, b) => pathOf(a).localeCompare(pathOf(b), undefined, { numeric: true }));
    const pick = el("select", { "aria-label": "Folder" }, ...(ids.every((x) => typeof x === "string") ? [el("option", { value: "-1" }, "+DRIVE (the top)")] : []), ...list.map((f) => el("option", { value: String(f) }, pathOf(f))));
    if (await ask([`Move ${ids.length} to`, pick])) await moveInto(ids, +pick.value);
  }
  /** a row that can be dragged onto a folder of the same side: its ID, or all the ticked ones when it is one of them */
  const dragging = (id) => ({ draggable: canMove() ? "true" : null, ondragstart: (ev) => {
    ev.dataTransfer.setData(DRAG.move, JSON.stringify(dsel.chosen.has(id) ? [...dsel.chosen] : [id])); ev.dataTransfer.effectAllowed = "copyMove"; } });
  /** show folder F (-1 the top); the folder shown is where Send goes */
  function go(f) { here = f; target = f < 0 ? null : f; render(); panes?.sync(); }
  const libName = (f) => (lib && lib.folders[f]) || `FOLDER ${f + 1}`;
  const parentOf = (f) => (lib && lib.parents[f] != null ? lib.parents[f] : -1);
  const chain = (f) => { const out = []; for (let g = f, n = 0; g >= 0 && n < 16; g = parentOf(g), n++) out.unshift(g); return out; };
  const under = (g, f) => chain(g).includes(f);
  const pathOf = (f) => chain(f).map(libName).join("/");

  function pickTarget(f) {
    target = f;
    if (f != null) chain(f).forEach((g) => opened.add(g));
    render(); panes?.sync();
  }
  /** why the +Drive library cannot be read now, or "" (the ⏏ connection, then Wishes' sample link over it) */
  function linkWhy() {
    const link = ctx.link();
    if (link?.dev) return (link.dev.proto ?? 0) < 5 ? "The +Drive library needs Wishes v0.31 or later on the DN2." : "";
    // the page's one connection (⏏) decides "connected"; the sample link's own state (Wishes' hidden row) says why
    // it does not answer over it
    if (ctx.connection ? !ctx.connection.connected : !link?.midi) return "Not connected: connect the DN2 (⏏ above).";
    const info = document.getElementById("devInfo")?.textContent || "";
    return `The DN2 is connected, but Wishes' sample link does not answer${info ? `: ${info}` : ""}. The +Drive library needs Wishes running on the DN2 (as its OS or as a Multitone guest).`;
  }
  function drawCrumb() {
    upBtn.disabled = here < 0;
    const top = el("a", { href: "#", onclick: (ev) => { ev.preventDefault(); go(-1); } }, "+DRIVE");
    crumb.replaceChildren(here < 0 ? el("b", {}, "+DRIVE") : top,
      ...(here < 0 ? [] : chain(here).flatMap((g) => [" / ", g === here ? el("b", {}, libName(g)) : el("a", { href: "#", onclick: (ev) => { ev.preventDefault(); go(g); } }, libName(g))])),
      target !== (here < 0 ? null : here) ? ` · Send → ${target == null ? "+DRIVE" : libName(target)}` : "");
  }
  function render() {
    newBtn.disabled = !lib || proto() < 7;
    if (lib && here >= 0 && !lib.folders[here] && !lib.rows.some((e) => under(e.folder, here))) here = -1;   // gone: the top
    drawCrumb();
    if (!lib) { shownIds = []; tbody.replaceChildren(el("tr", {}, el("td", {}), el("td", { class: "note", colspan: "2" }, linkWhy() || "Reading the +Drive library…"))); return; }
    const count = new Map(); lib.rows.forEach((e) => count.set(e.folder, (count.get(e.folder) || 0) + 1));
    const known = [...new Set([...lib.folders.map((n, f) => (n ? f : -1)).filter((f) => f >= 0), ...count.keys()])];
    const kids = (p) => known.filter((f) => parentOf(f) === p)
      .sort((a, b) => (a < 2 || b < 2 ? a - b : libName(a).localeCompare(libName(b), undefined, { numeric: true })));
    const rows = [], ids = [];
    // a sample's row: its tick, a click selects it (the same selection as everywhere: the User, 2026-11-27)
    const sampleRow = (e, f, depth) => {
      ids.push(e.k);
      return el("tr", { ...(e.other ? {} : dragging(e.k)), "data-slot": `f${f}`, class: dsel.chosen.has(e.k) ? "sel" : null, onclick: (ev) => dsel.rowClick(ev, e.k) },
        el("td", {}, dsel.box(e.k)),
        el("td", { style: `padding-left:${pad(depth)}`, title: `entry ${e.k}` }, e.name, e.fmt === 2 && el("span", { class: "tag", title: "stereo", style: "margin-left:6px" }, "ST"),
          e.other && el("span", { class: "tag", "data-other": e.k, title: "Not a single sample: listed and deleted, not played, moved or renamed", style: "margin-left:6px" }, e.other),
          uses?.used.has(e.k) && el("span", { class: "note", "data-uses": e.k, title: `Used in ${inProjects(uses.used.get(e.k))}` }, ` in ${inProjects(uses.used.get(e.k), 3)}`)),
        el("td", { class: "num note" }, bytesText(sizeOf(e))), e.other ? el("td", { class: "acts" }) : pencil(0, e.k, e.name, LONG_MAX));
    };
    const samplesIn = (f) => lib.rows.filter((e) => e.folder === f).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const walk = (p, depth) => {
      for (const f of kids(p)) {
        const held = lib.rows.filter((e) => under(e.folder, f)), open = opened.has(f);
        const subs = known.filter((g) => g !== f && under(g, f)).length;
        const what = [held.length ? `${held.length}` : "", subs ? `${subs} folder${subs > 1 ? "s" : ""}` : ""].filter(Boolean).join(", ") || "empty";
        const key = `f${f}`, can = held.length || (f >= 2 && (ctx.link()?.dev?.proto ?? 0) >= 6);   // (folders 0-1: the instrument's own)
        if (can) ids.push(key);
        // ▸ opens it, its name picks where Send goes, a click elsewhere selects it (all it holds), a double-click goes in
        rows.push(el("tr", { ...(f >= 2 ? dragging(key) : {}), class: "folder" + (f === target ? " here" : "") + (dsel.chosen.has(key) ? " sel" : ""), "data-slot": key, title: "Double-click to go in",
          onclick: (ev) => {
            if (ev.detail > 1) return;
            if (ev.target.closest(".lname")) { pickTarget(f); return; }
            if (ev.target.closest(".tw")) { if (open) opened.delete(f); else opened.add(f); render(); return; }
            if (can) dsel.rowClick(ev, key);
          },
          ondblclick: (ev) => { if (!ev.target.closest("input")) go(f); } },
          el("td", {}, can && dsel.box(key)),
          el("td", { style: `padding-left:${pad(depth)}`, title: pathOf(f) }, el("span", { class: "tw" }, open ? "▾" : "▸"),
            el("b", { class: "lname", title: "Send goes here" }, libName(f)), el("span", { class: "note" }, ` ${what}`)),
          el("td", { class: "num note" }, held.length ? bytesText(held.reduce((a, e) => a + sizeOf(e), 0)) : ""), pencil(1, f, libName(f), parentOf(f) < 0 ? FOLDER_MAX : FOLDER_MAX - 1)));
        if (open) {
          walk(f, depth + 1);
          samplesIn(f).forEach((e) => rows.push(sampleRow(e, f, depth + 1)));
        }
      }
    };
    walk(here, 0);
    if (here >= 0) samplesIn(here).forEach((e) => rows.push(sampleRow(e, here, 0)));
    if (!known.length) rows.push(el("tr", {}, el("td", {}), el("td", { class: "note", colspan: "2" }, "The +Drive library is empty.")));
    shownIds = ids;
    dsel.sync();                                       // the head's all / some / none follows the rows shown
    tbody.replaceChildren(...rows);
  }
  /** delete the ticked IDS (entry numbers, "f<N>" folders with all they hold), after one confirmation; folders go
   *  once empty, the deepest first (the instrument refuses a folder that still holds one: lib.c smp_lib_folder_drop;
   *  v0.35+ for folders). As Wishes' sample page did */
  async function delLib(ids) {
    const link = ctx.link();
    if (!lib || linkWhy()) return;
    const want = new Set(ids), picked = ids.filter((x) => typeof x === "string").map((x) => +x.slice(1));
    const rows = lib.rows.filter((e) => want.has(e.k) || picked.some((f) => under(e.folder, f)));
    const proto = link.dev.proto ?? 0;
    const folders = proto >= 6 ? [...new Set(picked.flatMap((f) => lib.folders.map((_, g) => g).filter((g) => g >= 2 && under(g, f))))]
      .sort((a, b) => chain(b).length - chain(a).length) : [];
    if (!rows.length && !folders.length) return;
    const what = [rows.length ? `${rows.length} sample${rows.length > 1 ? "s" : ""}` : "", folders.length ? `${folders.length} folder${folders.length > 1 ? "s" : ""}` : ""].filter(Boolean).join(" and ");
    const busy = uses ? rows.filter((e) => uses.used.has(e.k)) : [], where = [...new Set(busy.flatMap((e) => uses.used.get(e.k)))].sort((a, b) => a - b);
    const odd = rows.filter((e) => e.unknown).length;
    if (!(await ask([`Delete ${what} from the +Drive library?`, busy.length && `${busy.length} of the samples ${busy.length > 1 ? "are" : "is"} used in ${inProjects(where, 12)}.`, odd && `${odd} of them ${odd > 1 ? "are" : "is"} of a kind not known here, another firmware's: only that firmware can say what is lost.`, "This cannot be undone. Project slots already loaded from them keep their copies."].filter(Boolean)))) return;
    let gone = 0;
    await linkTransfer(link, () => ctx.job(`Deleting ${what} from the +Drive`, async () => {
      for (const e of rows) { st.set(`Deleting ${gone + 1} of ${rows.length}: ${e.name}`); await link.call(LIB.DELETE, [e.k & 255, e.k >> 8], 10000); gone++; }
      for (const f of folders) await link.call(LIB.DROP, [f], 10000, 1).catch(() => null);
    }));   // a delete writes the +Drive: the engine held (the User, 2026-11-28: !CPU while deleting)
    dsel.clear();
    await read();
    st.set(`${gone} of ${rows.length} sample${rows.length === 1 ? "" : "s"} deleted${folders.length ? ", their folders removed" : ""}.`, gone === rows.length ? "ok" : "warn");
  }
  async function read() {
    sidecars = null;                   // (the projects' sidecars read again at the next Used in)
    const link = ctx.link(), why = linkWhy();
    if (why) { st.set(why, "warn"); lib = null; render(); return; }
    await ctx.job("Reading the +Drive library", async () => {
      ctx.progress(0, 0);
      lib = await readLibrary(link, (d, n) => ctx.progress(d, n));
      await askRename(link);
      uses = await readUses(link).catch(() => null);
      const free = lib.room != null ? ` · ${bytesText(Math.max(0, lib.room - lib.used))} free` : "";
      st.set(`${lib.rows.length} of ${lib.cap.toLocaleString()} samples in ${lib.folders.filter(Boolean).length} folders${free}.`, "ok");
    }, { pause: false }).catch((e) => st.set(errorText(e), "bad")).finally(() => ctx.progress(null));
    render(); panes?.sync();
    usesLater(link, 8);
    checkAudio();
  }

  const right = el("div", { class: "pane device" },
    el("div", { class: "pane-head oneline" }, dsel.head, upBtn, el("span", { class: "where" }, crumb), again, newBtn, moveBtn, usedBtn, dsel.btn),
    el("div", { class: "pane-body" }, el("table", {}, tbody)));
  // the +Drive's own rows dropped on one of its folders (or on the path above: the folder shown): moved there
  right.addEventListener("dragover", (ev) => { if (ev.dataTransfer.types.includes(DRAG.move)) { ev.preventDefault(); ev.dataTransfer.dropEffect = "move"; } });
  right.addEventListener("drop", (ev) => {
    if (!ev.dataTransfer.types.includes(DRAG.move)) return;
    ev.preventDefault();
    const row = ev.target.closest?.("tr[data-slot]");
    moveInto(JSON.parse(ev.dataTransfer.getData(DRAG.move)), row ? +row.dataset.slot.slice(1) : here);
  });

  // ---- sending (stage 2): each sample read, then BEGIN / WRITE / END into its folder; folders made level by level
  //      (FOLDER_IN) under the folder Send goes to; a whole folder keeps its own name (the User: "keeping at least
  //      the top level directory"); six levels at most on the instrument (deeper files go into the sixth) ----
  let sending = false, stopWanted = false;
  // Keep stereo: the page's one tick (its sample link holds it), shown here too; off and disabled with its reason when
  // the DN2 takes mono only
  const stereoIn = el("input", { type: "checkbox", disabled: true, onchange: () => { ctx.link()?.keepStereo?.(stereoIn.checked); syncStereo(); } });
  const stereoWhy = el("span", { class: "note" });
  function syncStereo() {
    const s = ctx.link()?.stereo || { takes: false, on: false, why: "connect first" };
    stereoIn.checked = s.on; stereoIn.disabled = !s.takes || sending;
    stereoWhy.textContent = s.why ? `(${s.why})` : "";
  }
  // the DN2's USB audio in use: fast transfer cannot start, said before anything is sent (the User, 2026-12-25). Asked when
  // the library is read and when the tab is shown again, then every 3 s only while the notice is up
  const audioNote = el("p", { class: "msg warn", role: "status", "data-notice": "usb-audio", hidden: true },
    `The DN2's USB audio is in use, so samples would go by MIDI, about 40 times slower. For fast transfer: ${FREE_AUDIO}.`);
  let asking = false, askedAt = 0, unsure = false;
  async function checkAudio() {
    const link = ctx.link();
    if (asking || sending || !link?.dev) return;
    asking = true;
    const used = await audioInUse(link);
    asking = false; askedAt = performance.now();
    unsure = used === null;
    if (!sending && !unsure) audioNote.hidden = !used;
  }
  // the samples that failed, each with its reason, under the line until the next send
  const failedBox = el("details", { hidden: true, "data-failed": "" });
  function showFailed(list) {
    failedBox.hidden = !list.length;
    failedBox.replaceChildren(el("summary", {}, `${list.length} failed`), ...list.map(([name, why]) => el("div", { class: "note" }, `${name}: ${why}`)));
  }
  const stopBtn = el("button", { class: "quiet", hidden: true, onclick: () => { stopWanted = true; stopBtn.disabled = true; } }, "Stop");
  async function readAudio(buf) {
    const D = dn2(), m = String.fromCharCode(...new Uint8Array(buf, 0, Math.min(12, buf.byteLength)));
    if (m.startsWith("RIFF") && m.slice(8) === "WAVE") return D.readWav(buf);
    if (m.startsWith("FORM") && /AIF[FC]/.test(m.slice(8))) return D.readAiff(buf);
    const ac = new OfflineAudioContext(1, 1, DSP_RATE);
    let ab;
    try { ab = await ac.decodeAudioData(buf); } catch (_) { throw new Error("this browser cannot decode it"); }
    return { ...D.mixed(Array.from({ length: ab.numberOfChannels }, (_, c) => ab.getChannelData(c))), rate: ab.sampleRate, cues: [] };
  }
  const folderBytes = (s) => [...String(s).toUpperCase()].map((ch) => ch.charCodeAt(0)).filter((c) => c >= 32 && c < 127).slice(0, FOLDER_MAX);
  /** JOBS [{rel: "Drums/808/kick.wav" (the path kept under the folder Send goes to), bytes: () => Promise<ArrayBuffer>}] */
  async function send(jobs) {
    const link = ctx.link(), why = linkWhy(), D = dn2();
    if (why) { st.set(why, "warn"); return; }
    if (!D) { st.set("Wishes' sample code is not on this page: nothing sent.", "bad"); return; }
    if (!lib) { st.set("Read the +Drive library first (↻).", "warn"); return; }
    if (!jobs.length) { st.set("No audio files in what was dropped.", "warn"); return; }
    const had = lib;                                       // (LIB is forgotten if the connection goes)
    const into = target, keep = !!link.stereo?.on;         // fixed for this send
    const nested = (link.dev.proto ?? 0) >= 7;
    const call = (cmd, payload, timeout, tries) => link.call(cmd, payload, timeout, tries);
    const made = new Map();                                // "parent/level" -> folder index
    async function folderFor(levels) {
      let at = into == null ? -1 : into, key = String(at);
      for (const lv of levels) {
        key += "/" + lv;
        if (!made.has(key)) {
          const make = () => call(LIB.FOLDER_IN, [at < 0 ? 0xFF : at, ...folderBytes(lv)], 10000);
          const got = await make().catch(async (e) => {
            throw new Error(/refused/.test(e.message) ? `folder ${lv}: the +Drive library has no room for another folder (${had.nf || 64} at most, every level counts)` : e.message);
          });
          const p = got.payload;
          if (p[0] === 0xFF) throw new Error(`folder ${lv}: refused (${had.nf || 64} folders at most)`);
          made.set(key, p[0]);
        }
        at = made.get(key);
      }
      return at < 0 ? (await call(LIB.FOLDER, folderBytes("INCOMING"))).payload[0] : at;
    }
    // the folders this send needs and the DN2 does not have, against the room left: said before, not at the 129th
    // (the User's send, 2026-12-25)
    if (nested) {
      const free = (had.nf || 64) - had.folders.filter(Boolean).length, fresh = new Set(), all = new Set();
      let out = 0;
      for (const j of jobs) {
        let at = into ?? -1, key = `${at}`, inside = at >= 0, want = [];
        for (const lv of D.folderLevels(j.rel.split("/").slice(0, -1).join("/"))) {
          const name = String.fromCharCode(...folderBytes(lv)).slice(0, inside ? FOLDER_MAX - 1 : FOLDER_MAX);
          const known = at === null ? -1 : had.folders.findIndex((n, f) => n === name && (had.parents[f] ?? -1) === at);
          at = known >= 0 ? known : null; key = known >= 0 ? `${known}` : `${key}/${name}`; inside = true;
          if (known < 0) want.push(key);
        }
        want.forEach((k) => all.add(k)); want = want.filter((k) => !fresh.has(k));
        if (fresh.size + want.length > free) out++; else want.forEach((k) => fresh.add(k));
      }
      const empty = had.folders.filter((n, f) => n && f >= 2 && !had.rows.some((e) => e.folder === f) && !had.parents.includes(f)).length;
      if (out && !(await ask([`Not enough folders on the DN2: these samples need ${all.size} more, and there is room for ${free}. It holds ${had.nf || 64} at most, every folder inside a folder counts.${empty ? ` ${empty} of them ${empty > 1 ? "are" : "is"} empty.` : ""}`,
        `Send what fits? ${out} of ${jobs.length} would be left out. Cancel to delete or merge some folders first.`]))) { st.set("Nothing sent.", "warn"); return; }
    }
    sending = true; stopWanted = false; stopBtn.hidden = false; stopBtn.disabled = false; panes?.sync();
    let ok = 0, same = 0, fast = null, sent = 0, spent = 0, next = 0, idle = 0, okThen = 0;
    const failed = [];                                     // [name, why]: listed under the line
    showFailed(failed);
    const total = jobs.length;
    // much to send: as raw USB blocks when the DN2 and this browser can (fastlink.js), switched before the job below holds
    // the engine and back after it; else by MIDI, the reason in the last line
    if (jobs.reduce((a, j) => a + (j.size || 0), 0) >= FAST_FROM) {
      st.set("Turning on fast transfer…");
      fast = (await ctx.job("Turning on fast transfer", () => openFast(ctx), { pause: false })) || null;
    }
    let raw = fast?.send ? fast : null;
    const midi = !raw;            // (fast.why after a fast send that ended is not about MIDI)
    // a long send by MIDI that the User can still avoid: asked first, not found out hours later (2026-12-25)
    const bytes = jobs.reduce((a, j) => a + (j.size || 0), 0);
    if (fast?.audio) audioNote.hidden = false;
    if (!raw && fast?.fix && bytes >= ASK_FROM && !(await ask([`Fast transfer cannot start: ${fast.why}.`,
      ...(fast.audio ? [`To use it: Cancel, ${FREE_AUDIO}, then send again.`] : []),
      `Send by MIDI instead? ${bytesText(bytes)} takes about ${timeText(bytes / MIDI_RATE)}.`]))) {
      sending = false; stopBtn.hidden = true; panes?.sync();
      st.set(`Nothing sent: ${fast.why}.`, "warn");
      return;
    }
    const slow = fast?.why ? ` · by MIDI: ${fast.why}` : "";
    // raw blocks go to the +Drive unread: the sample's identity (Used in goes by it) comes from here. Not taken: the DN2 works
    // it out by itself, later
    const tell = (k, sum, data, snd) => call(LIB.USED, [1, k & 255, k >> 8, ...D.le32(sum), ...D.le32(identityOf(data, snd.L ? 2 : 1))], 3000, 1).catch((e) => { if (!e.status) throw e; });
    const byMidi = async (data, step) => {
      for (let o = 0; o < data.length; o += 512) {
        await call(LIB.WRITE, [...D.le32(o), ...data.subarray(o, Math.min(o + 512, data.length))], 5000, 1);
        if ((o & 0xFFFF) === 0) step(o);
      }
    };
    try {
      // the engine held unless it is one small sample (the User, 2026-11-28: the manager decides; one item, no pause)
      const pause = jobs.length > 1 || !(jobs[0].size < 65536);
      const pass = () => linkTransfer(link, () => ctx.job(`Sending ${total} sample${total === 1 ? "" : "s"} to the +Drive`, async () => {
        for (; next < total; next++) {
          if (stopWanted) break;
          const n = next, j = jobs[n];
          const parts = j.rel.split("/"), file = parts.pop();
          const long = file.replace(/\.[^.]*$/, "").slice(0, LONG_MAX), stored = String.fromCharCode(...D.libBegin(0, 0, 0, long, 1).slice(10)).replace(/\0+$/, "");
          st.set(`Sending ${n + 1} of ${total}: ${j.rel}${slow}`);
          ctx.progress(n, total);
          try {
            const w = await readAudio(await j.bytes());
            if (!w.frames.length) throw new Error("no audio in it");
            const levels = D.folderLevels(parts.join("/"));
            const f = nested ? await folderFor(levels)
              : (await call(LIB.FOLDER, folderBytes(levels.join("/") || (into != null ? libName(into) : "INCOMING")))).payload[0];
            if (f === 0xFF) throw new Error("the folder was refused");
            const snd = keep && w.L ? { frames: w.frames, L: w.L, R: w.R } : { frames: w.frames };
            const data = D.libSample(snd);
            const step = (o) => { st.set(`Sending ${n + 1} of ${total}: ${j.rel} (${Math.floor(100 * o / data.length)} %)${slow}`); ctx.progress(n + o / data.length, total); };
            // the very same sample there already (a send taken up again): kept, not sent twice. Its sum is the DN2's own
            const sum = D.adler(data), twin = had.rows.find((e) => e.folder === f && e.frames === w.frames.length && e.fmt === D.fmtOf(snd) && e.name === stored);
            if (twin && await call(LIB.ENTRY, [twin.k & 255, twin.k >> 8], 3000, 1).then((r) => [0, 1, 2, 3].every((i) => r.payload[18 + i] === (sum >>> (8 * i) & 255)), () => false)) { if (uses?.unknown.has(twin.k)) await tell(twin.k, sum, data, snd); same++; continue; }
            const t0 = performance.now();
            let k = [];
            for (let left = raw ? 2 : 1; left; left--) {     // a raw send that broke off is tried once more, from its BEGIN
              k = (await call(LIB.BEGIN, D.libBegin(w.frames.length, f, w.rate, long, D.fmtOf(snd)), 10000)).payload;
              if (!raw) { await byMidi(data, step); break; }
              try { await raw.send(data, { progress: step, stopped: () => stopWanted }); break; } catch (e) { if (stopWanted || left === 1 || e.lost) throw e; }
            }
            await call(LIB.END, D.le32(sum), 20000, 1);
            if (raw && uses && k.length >= 2) await tell(k[0] | k[1] << 8, sum, data, snd);
            sent += data.length; spent += performance.now() - t0;
            ok++;
          } catch (e) {
            if (stopWanted) break;
            if (raw && (e.lost || /no answer/.test(errorText(e)))) return true;   // turned on again below, this sample first
            failed.push([j.rel, errorText(e)]); showFailed(failed);
            st.set(`${j.rel}: ${errorText(e)}`, "bad");
            if (/no answer/.test(errorText(e))) { next++; throw e; }   // nothing after it would land either
          }
        }
        return false;
      }, { pause }), { pause });
      // the DN2 left fast transfer, or the connection went (a cable, the computer's sleep): wait for it, turn fast transfer on
      // again and go on with the same sample; else ask, never on to MIDI by itself (the User, 2026-12-25). Outside the job:
      // the DN2 refuses the switch while the engine is held
      while (await pass()) {
        await raw.close().catch(() => {});
        idle = ok + same > okThen ? 0 : idle + 1; okThen = ok + same;
        for (let again = idle < 3; ; again = true) {
          fast = { why: "it stopped three times" };
          if (again) {
            st.set("Fast transfer stopped: connecting to the DN2 again…", "warn");
            fast = await reopenFast(ctx, { stopped: () => stopWanted, job: (f) => ctx.job("Turning on fast transfer again", f, { pause: false }) });
          }
          if (fast.send || stopWanted) break;
          if (!(await ask([`Fast transfer stopped: ${fast.why}.`, `Turn it on again and send the other ${total - next}? Check first that the DN2 is on and connected.`,
            "Cancel ends here. What was sent stays on the DN2, and is not sent twice when you send these files again."]))) break;
        }
        raw = fast.send ? fast : null;
        if (!raw) break;
      }
    } finally {
      let stuck = "";
      if (raw) await ctx.job("Turning off fast transfer", () => raw.close().catch((e) => { stuck = errorText(e); throw e; }), { pause: false });
      sending = false; stopBtn.hidden = true; ctx.progress(null);
      await read();
      if (into != null) chain(into).forEach((g) => opened.add(g));
      render(); panes?.sync();
      const bad = failed.length, never = total - ok - same - bad;
      st.set(`${ok} of ${total} sent${same ? `, ${same} there already` : ""}${bad ? `, ${bad} failed (listed below)` : ""}${never && !stopWanted ? `, ${never} not tried` : ""}${stopWanted ? ", stopped" : ""}${!midi && spent ? ` by fast transfer, ${(sent / 1000 / spent).toFixed(1)} MB/s` : ""}.`
        + (fast?.why && midi ? ` By MIDI: ${fast.why}.` : "") + (stuck ? ` The DN2 did not leave fast transfer (${stuck}); it does so by itself within 3 minutes.` : ""), bad || stuck || (never && !stopWanted) ? "warn" : "ok");
    }
  }
  /** the left pane's NAMES -> jobs, each kept below its base (a whole folder keeps its name) */
  const localJobs = (names) => local.units(names).map(({ name, base }) => ({ rel: base ? name.slice(base.length + 1) : name, size: local.files().find((f) => f.name === name)?.size,
    bytes: async () => (await local.read(name)).buffer }));
  /** a desktop drop's ENTRIES -> jobs (a dropped folder keeps its name and its tree) */
  async function entryJobs(entries) {
    const out = [];
    const take = (n) => AUDIO.some((x) => n.toLowerCase().endsWith(x)) && !n.startsWith(".");
    async function walk(entry, path) {
      if (entry.isFile) {
        if (!take(entry.name)) return;
        const f = await new Promise((res, rej) => entry.file(res, rej));
        out.push({ rel: path ? `${path}/${entry.name}` : entry.name, size: f.size, bytes: () => f.arrayBuffer() });
      } else if (entry.isDirectory) {
        const rd = entry.createReader(), sub = path ? `${path}/${entry.name}` : entry.name;
        for (;;) { const batch = await new Promise((res, rej) => rd.readEntries(res, rej)); if (!batch.length) break; for (const e of batch) await walk(e, sub); }
      }
    }
    for (const e of entries) await walk(e, "");
    return out.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }));
  }
  panes = twoPanes({
    left: { node: local.node, dragType: DRAG.local },
    right: { node: right, dragType: DRAG.device },
    toRight: {
      ready: () => (sending ? "Sending…" : !local.chosenFiles().length ? "Tick samples or folders on the left" : linkWhy() || (!lib ? "Read the +Drive library first (↻)" : "")),
      run: () => send(localJobs(local.chosenFiles().map((f) => f.name))),
      drop: async ({ items, entries, row }) => {
        if (sending) return;
        if (row?.dataset.slot?.startsWith("f")) pickTarget(+row.dataset.slot.slice(1));
        if (Array.isArray(items) && items.length) send(localJobs(items));
        else if (entries?.length) send(await entryJobs(entries));
      },
    },
    toLeft: { ready: () => "Samples come back from the DN2 through Backup", run: () => {}, drop: () => {} },
  });
  render();
  panes.node.classList.add("half");                   // the computer | the DN2, half each (the User, 2026-11-27)
  panel.append(el("section", {}, el("div", { class: "row" }, el("label", { class: "check keep-stereo" }, stereoIn, " Keep stereo ", stereoWhy), st.node, stopBtn), failedBox, audioNote, panes.node));   // (the sub-tab names it)
  // the sample link connects by itself when the DN2 does (the page's connection): read the library once it is up,
  // forget it when the link goes (a JS check a second, no traffic on the port)
  let wasUp = false, wasShown = false;
  setInterval(() => {
    const up = !!ctx.link()?.dev, shown = !panel.closest("[hidden]");
    if (shown) syncStereo();
    if (shown && up && lib && (!wasShown || ((unsure || !audioNote.hidden) && performance.now() - askedAt > 3000))) checkAudio();
    if (!up) audioNote.hidden = true;
    wasShown = shown && !!lib;
    if (sending) return;                               // a send takes care of a connection that goes and comes back
    if (up && !wasUp && shown) { wasUp = true; read(); }
    else if (!up) { wasUp = false; if (lib) { lib = null; panes?.sync(); } if (shown) render(); }   // the line follows the link
  }, 1000);
  return { read };
}
