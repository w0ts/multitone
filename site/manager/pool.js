// Samples → Project pool as a two-pane browser, like the +Drive library (the User, 2026-11-28: "Native, like +Drive"):
// a sample folder of this computer on the left (the same remembered folder, as a tree), the loaded project's slots
// SAMP 1-122 on the right. The slots are read with Wishes' sample link (DIR, 10; as its page's readDir). The slot mode
// and the slicing are the host page's own choosers, moved into this header: the pool's send (stage 2) is Wishes' own
// code and reads them.
// Sending (stage 2, the User 2026-11-28: "wire sending") is the host page's own: Wishes' window.WishesPool (its list,
// slot rules, checks and send); this view gives it the files and the first slot, and asks the one question first.
import { el, statusLine, bytesText, errorText, ask } from "./ui.js";
import { localPane } from "./localdir.js";
import { twoPanes } from "./twopanes.js";

const AUDIO = [".wav", ".wave", ".aif", ".aiff", ".aifc", ".flac", ".mp3", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".caf"];
const DRAG = { local: "application/x-multitone-sample", device: "application/x-multitone-poolslot" };
const DIR = 10, SLOTS = 122, RATE = 48000;
const be32 = (p, o) => ((p[o] << 24) | (p[o + 1] << 16) | (p[o + 2] << 8) | p[o + 3]) >>> 0;

/** the loaded project's pool through LINK: [{k (0-based), frames, name, off, fmt}] (as Wishes' readDir) */
async function readPool(link, slots) {
  const out = [];
  for (let k0 = 0; k0 < slots; k0 += 5) {
    const p = (await link.call(DIR, [k0])).payload;
    for (let j = 0; j < 5 && k0 + j < slots; j++) {
      const fr = be32(p, 8 + 16 * j);
      if (!fr) continue;
      let name = ""; for (let c = 0; c < 8; c++) { const b = p[12 + 16 * j + c]; if (!b) break; name += String.fromCharCode(b); }
      out.push({ k: k0 + j, frames: fr, name, off: be32(p, 4 + 16 * j), fmt: p.length >= 89 ? p[84 + j] : 1 });
    }
  }
  return out;
}

export function mountPool(panel, ctx, { classic } = {}) {
  const st = statusLine();
  let pool = null;                     // the slots as last read
  let panes = null;
  const local = localPane({ key: "samples", ext: AUDIO, dragType: DRAG.local, tree: true, depth: 8,
    onChange: () => panes?.sync(), say: (t, k) => st.set(t, k) });

  // ---- the project's slots ----
  const tbody = el("tbody");
  const again = el("button", { class: "quiet", title: "Read the project's slots again", "aria-label": "Read the project's slots again", onclick: () => read() }, "↻");
  function linkWhy() {
    const link = ctx.link();
    if (link?.dev) return "";
    if (ctx.connection ? !ctx.connection.connected : !link?.midi) return "Not connected: connect the DN2 (⏏ above).";
    const info = document.getElementById("devInfo")?.textContent || "";
    return `The DN2 is connected, but Wishes' sample link does not answer${info ? `: ${info}` : ""}. The project pool needs Wishes running on the DN2.`;
  }
  function render() {
    if (!pool) { tbody.replaceChildren(el("tr", {}, el("td", { class: "note", colspan: "4" }, linkWhy() || "Reading the project's slots…"))); return; }
    const by = new Map(pool.map((s) => [s.k, s]));
    tbody.replaceChildren(...Array.from({ length: SLOTS }, (_, k) => {
      const s = by.get(k);
      return el("tr", { "data-slot": `s${k}` },
        el("td", { class: "slot" }, `SAMP ${k + 1}`),
        el("td", {}, s ? [s.name, s.fmt === 2 && el("span", { class: "tag", title: "stereo", style: "margin-left:6px" }, "ST")] : el("span", { class: "note" }, "empty")),
        el("td", { class: "num note" }, s ? `${(s.frames / RATE).toFixed(2)} s` : ""),
        el("td", { class: "num note" }, s ? bytesText((s.fmt === 0 || s.fmt === 2 ? 4 : 2) * s.frames) : ""));
    }));
  }
  async function read() {
    const why = linkWhy();
    if (why) { st.set(why, "warn"); pool = null; render(); return; }
    await ctx.job("Reading the project's slots", async () => {
      ctx.progress(0, 0);
      pool = await readPool(ctx.link(), SLOTS);
      st.set(`${pool.length} of ${SLOTS} slots hold a sample.`);
    }, { pause: false });
    render(); panes?.sync();
  }

  // ---- the header: the host page's slot mode and slicing choosers, moved here (they drive its send) ----
  const head = el("div", { class: "row poolhead" });
  for (const id of ["modeSel", "sliceSel", "stereoIn"]) { const lab = document.getElementById(id)?.closest("label"); if (lab) head.append(lab); }
  const modeNote = document.getElementById("modeNote");
  if (modeNote) head.append(modeNote);
  if (classic) head.append(el("span", { class: "spacer" }), el("a", { href: "#", class: "note", onclick: (ev) => { ev.preventDefault(); classic(); } }, "classic view"));

  const right = el("div", { class: "pane device" },
    el("div", { class: "pane-head oneline" }, el("b", {}, "Project slots"), el("span", { class: "spacer" }), again),
    el("div", { class: "pane-body" }, el("table", { class: "oneline" }, el("thead", {}, el("tr", {}, el("th", {}, "Slot"), el("th", {}, "Name"), el("th", { class: "num" }, "Length"), el("th", { class: "num" }, "Size"))), tbody)));
  // ---- sending: the host page's own (WishesPool) ----
  const P = () => window.WishesPool || null;
  let sending = false;
  /** NAMES of the left pane -> File objects, each with its folder below the part kept (a whole folder keeps its name) */
  async function filesOf(names) {
    const out = [];
    for (const { name, base } of local.units(names)) {
      const rel = base ? name.slice(base.length + 1) : name, parts = rel.split("/"), file = parts.pop();
      const f = new File([await local.read(name)], file);
      f.folder = parts.join("/");
      out.push(f);
    }
    return out;
  }
  const what = (mode, n, from) => mode === "fill"
    ? `Replace every sample of yours in the loaded project with these ${n} (SAMP 1–${n}, in order)? Recordings stay.`
    : mode === "pick" ? `Replace every sample of yours in the loaded project with these ${n}, from SAMP ${(from ?? 0) + 1} on? The other slots are left empty; recordings stay.`
    : `Add these ${n} into the loaded project's free slots${from != null ? ` from SAMP ${from + 1}` : ""}? Your other samples stay where they are.`;
  async function send(files, from = null) {
    const pool_ = P();
    if (!pool_) { st.set("Wishes' pool code is not on this page: nothing sent.", "bad"); return; }
    const why = linkWhy();
    if (why) { st.set(why, "warn"); return; }
    if (!files.length || sending || pool_.busy) return;
    sending = true; panes?.sync();
    try {
      st.set(`Reading ${files.length} file${files.length === 1 ? "" : "s"}…`);
      const list = await pool_.load(files, from);
      if (!list.length) { st.set("None of them could be read as audio.", "bad"); return; }
      const no = pool_.why();
      if (no) { st.set(no, "bad"); return; }
      if (!(await ask([what(pool_.mode, list.length, from), "Sending writes the project's pool on the +Drive, then loads it into the DSP."]))) { pool_.clear(); st.set("Nothing sent."); return; }
      await ctx.job(`Sending ${list.length} sample${list.length === 1 ? "" : "s"} to the project`, async () => {
        const tick = setInterval(() => { const s = pool_.state(); ctx.progress(s.done || 0, 1); st.set(s.text); }, 300);
        try { await pool_.send(); } finally { clearInterval(tick); }
        const s = pool_.state();
        if (s.bad) throw new Error(s.text || "the send failed");
        st.set(s.text || "Sent.", "ok");
      });
    } catch (e) { st.set(errorText(e), "bad"); }
    finally { sending = false; panes?.sync(); await read(); }
  }
  panes = twoPanes({
    left: { node: local.node, dragType: DRAG.local },
    right: { node: right, dragType: DRAG.device },
    toRight: {
      ready: () => (sending ? "Sending…" : !local.chosenFiles().length ? "Tick samples or folders on the left" : linkWhy() || (!P() ? "Wishes' pool code is not on this page" : "")),
      run: async () => send(await filesOf(local.chosenFiles().map((f) => f.name))),
      drop: async ({ items, files, row }) => {
        const from = row?.dataset.slot?.startsWith("s") ? +row.dataset.slot.slice(1) : null;
        if (Array.isArray(items) && items.length) send(await filesOf(items), from);
        else if (files?.length) send(files, from);
      },
    },
    toLeft: { ready: () => "Samples come back from the DN2 through Backup", run: () => {}, drop: () => {} },
  });
  panes.node.classList.add("half");
  render();
  panel.append(el("section", {}, head, st.node, panes.node));
  let wasUp = false;                   // the link connects by itself with the DN2: read once it is up
  setInterval(() => {
    const up = !!ctx.link()?.dev, shown = !panel.closest("[hidden]");
    if (up && !wasUp && shown) { wasUp = true; read(); }
    else if (!up) { wasUp = false; if (pool) { pool = null; panes?.sync(); } if (shown) render(); }
  }, 1000);
  return { read };
}
