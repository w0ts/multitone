// The device manager's contents: the instrument (through DNX) and one job at a time on the
// port. Each tab is its own module with mount(panel, ctx). Design: docs/design/device-manager.md in Wishes.
//
// multitone-manager.js builds the tabs and switches them itself (a plain script), then imports this module and
// calls start(): this module only fills a panel when its tab is shown (the "manager-tab" event). (2026-11-25: the
// tab code used to wait behind `await import("./dnx.js")`; one DNX module request left pending kept every tab but
// Samples dead, with no error anywhere.)
import { ask, download, errorText } from "./ui.js";
import { mountProjects } from "./projects.js";
import { mountLibrary } from "./library.js";
import { mountBackup } from "./backup.js";
import { mountSamples } from "./samples.js";
import { mountPool } from "./pool.js";
import { mountErase } from "./erase.js";
import { createPreview } from "./preview.js";

const $ = (id) => document.getElementById(id);

let started = false;

/** opts: {flags, link: () => the host's sample link, midi: MIDIAccess | () => Promise<MIDIAccess>, fw: MultitoneFw,
 *  flash: MultitoneFlash (the Firmwares tab; without it, MultitoneFw's slot panel alone), firmware: the flasher's options} */
export function start(opts = {}) {
  if (started) return;
  started = true;
  const state = $("mgrState");
  // the top line shows errors and warnings only (the User, 2026-11-28: "remove these top messages ... only show
  // errors"); anything else clears it (the progress bar says a job runs)
  const say = (text, kind = "") => {
    const shown = kind === "bad" || kind === "warn";
    state.textContent = shown ? text : ""; state.className = `note ${shown ? kind : ""}`;
  };
  // the progress bar of every job on the port, in every tab (the User, 2026-11-27: "a progress bar ... on all manager
  // screens that load from drive+"): moving while the amount is unknown, counted once a tab says how far it is
  const bar = document.createElement("progress");
  bar.className = "mprog"; bar.value = 0; bar.max = 1;   // always shown: an empty track when idle (the User, 2026-11-28)
  // the preview's banner (#mgrPreview) sits between the top line and the bar, outside the tabs
  let prevNode = $("mgrPreview");
  if (!prevNode) { prevNode = document.createElement("div"); prevNode.id = "mgrPreview"; prevNode.className = "mpreview"; state.after(prevNode); }
  prevNode.after(bar);
  let preview = null;                  // manager/preview.js, made once ctx exists
  // (at the top, under the status line, on every tab: the User, 2026-11-28: "progress bar was at the top. it was nice
  // like that")
  /** done, total (0: unknown: a moving bar); null: idle (an empty track) */
  function progress(done, total = 0) {
    if (done == null) { bar.max = 1; bar.value = 0; return; }
    if (total > 0) { bar.max = total; bar.value = Math.min(done, total); } else bar.removeAttribute("value");
  }
  const link = () => (opts.link ? opts.link() : window.WishesLink);

  // ---- DNX (scripts/build_dnx.sh), loaded beside the tabs: without it, Samples and Firmware still work ---
  let dnx = null;
  let dnxError = "";
  const dnxReady = import("./dnx.js").then((m) => {
    dnx = m;
    // DNX keeps its own backup-first writes; its gate is simply open
    m.setHooks({ confirm: ask, backup: ({ name, bytes }) => download(name, bytes) });
    m.setWriteEnabled(true);   // writing is what this page is for: no switch (the User, 2026-11-25)
    return m;
  }, (e) => {
    dnxError = errorText(e);
    say(`DNX did not load (${dnxError}): Projects, Presets, Kits and Backup are off.`, "bad");
    return null;
  });
  const SLOW_MS = 10_000;
  setTimeout(() => {
    if (!dnx && !dnxError) say(`DNX is still loading after ${SLOW_MS / 1000} s: Projects, Presets, Kits and Backup wait for it. Reload the page if it stays so.`, "warn");
  }, SLOW_MS);


  // ---- one job at a time on the port --------------------------------------------------------------
  let running = null;
  let mt = null;                       // the Multitone panel, once mounted
  const busy = () => running !== null || !!mt?.busy;

  // PAUSE for every transfer (the User, 2026-11-28: "it should be for every transfer ... manager decide if it is
  // transfer just one preset, no pause"): a job with {pause: true} holds the DN2's engine while it runs. DNX's transfers
  // (presets, kits, projects, backups) speak Elektron's file protocol, which has no flag: Wishes' sample-link STATUS
  // (7D 01 command 3, no arguments, seq | 0x8000) every second holds it; Wishes reads the flag on any 7D 01/7D 03
  // message and resumes 2 s after the last one (protocol-7d03.md section 1). STATUS reads RAM only (not 7D 03 INFO: that
  // reads the +Drive's root sector every time, the spec owner 2026-11-28). Sent only while Wishes' link is up (another
  // firmware answers no 7D 01 and runs nothing of ours to pause); its replies are nobody's and are left alone.
  const STATUS = 3;
  function holdEngine() {
    const D = typeof DN2 !== "undefined" ? DN2 : null;          // the host page's sample code (Wishes' index.html)
    const Fw = opts.fw || window.MultitoneFw;
    if (!D || !D.request) return () => {};
    const T = Fw && Fw.timers ? Fw.timers()
      : { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t) };   // (the bare functions throw as T's methods)
    let n = (Math.random() * 0x7FFF) | 0, t = null, on = true;
    const beat = () => {
      if (!on) return;
      if (mtPorts && link()?.dev) { try { mtPorts.output.send(D.request(0x8000 | (n = (n + 1) & 0x7FFF), STATUS, [])); } catch (_) { /* the port went: nothing held */ } }
      t = T.setTimeout(beat, 1000);
    };
    beat();
    return () => { on = false; if (t != null) T.clearTimeout(t); };
  }
  // {changes: true}: the job changes the project, a kit or a preset (a write, a delete, a lock, a restore): refused while
  // a preview waits for YES / NO on the DN2 (the User, 2026-11-30); its buttons are off too (data-changes)
  async function job(label, fn, { pause = true, changes = false } = {}) {
    if (changes && preview?.pending) { say("A preview is waiting: answer YES or NO first (the banner above).", "warn"); return undefined; }
    if (busy()) { say(`Busy: ${running ?? "the firmware panel"}. Wait for it to finish.`, "warn"); return undefined; }
    running = label;
    say(`${label}…`);
    progress(0, 0);
    const release = pause ? holdEngine() : () => {};
    try {
      const r = await fn();
      say(`${label}: done.`, "ok");
      return r;
    } catch (e) {
      say(`${label}: ${errorText(e)}`, e && e.code === "permission" ? "warn" : "bad");   // (permission: the user presses something first)
      return undefined;
    } finally {
      release();
      running = null;
      progress(null);
    }
  }

  // ---- the instrument, through DNX (stock's file API: works on stock firmware too) ----------------
  let device = null;
  async function getDevice() {
    if (device) return device;
    const port = link()?.inName || undefined;
    device = await dnx.connect(port, (s) => say(s));
    say(`${device.name}${device.firmwareVersion ? `, OS ${device.firmwareVersion}` : ""}.`, "ok");
    return device;
  }
  $("connectBtn")?.addEventListener("click", () => { device?.close?.(); device = null; });   // (the host's sample link)

  // one Multitone (7D 03) session for the tabs on the page's connection: LOCK (Presets, Kits, Projects), the erase tools
  // (System); replies are matched by their ids, so the Firmwares panel's own session can talk too
  let mtPorts = null, mtSession = null;
  opts.connection?.on((st) => { mtPorts = st.connected ? { input: st.input, output: st.output } : null; mtSession = null; });
  function mtManager() {
    const Fw = opts.fw || window.MultitoneFw;
    if (!Fw || !mtPorts) return null;
    if (mtSession) return mtSession;
    const m = Fw.createManager({ send: (b) => mtPorts.output.send(b), allow: (t) => { if (t) say(t, "warn"); else if (running) say(`${running}…`); } });
    mtPorts.input.addEventListener("midimessage", (e) => { const b = e.data; if (mtSession === m && b && b.length > 6 && b[4] === 0x7D && (b[5] === 0x03 || b[5] === 0x01)) m.receive(b); });
    return (mtSession = m);
  }
  // the Lamps part (a plain script, site/parts/lamps.html) asks the selected slot through it: which Wishes boots next
  window.MultitoneManagerMt = mtManager;
  const ctx = { get dnx() { return dnx; }, job, getDevice, say, link, progress, mt: mtManager, connection: opts.connection || null, preview: null };
  ctx.preview = preview = createPreview(ctx, prevNode);
  // the tabs' context, for the page checks that drive a tab's module straight (scripts/web_fast_many_check.mjs "read")
  window.MultitoneManagerCtx = ctx;

  // ---- System (named Maintenance until 2026-11-28): the host's Diagnostics and Erase mod data move into their own tab
  //      (the User, 2026-11-27: "this has nothing to do in samples"), handlers and all (they find their elements by id) ----
  {
    const maint = $("p-system");
    // the pool's Memory panel too (the User, 2026-11-28: "memory should go to maintenance")
    for (const id of ["bar", "diagBtn", "eraseBtn"]) { const sec = $(id)?.closest("section"); if (maint && sec) maint.append(sec); }
  }

  // ---- filling a tab's panel the first time it is shown ----------------------------------------------
  const mounted = new Set();
  const dnxMounts = {
    projects: (p) => mountProjects(p, ctx),
    presets: (p) => mountLibrary(p, ctx, "preset"),
    kits: (p) => mountLibrary(p, ctx, "kit"),
    backup: (p) => mountBackup(p, ctx),
  };

  async function fill(name) {
    const panel = $(`p-${name}`);
    if (!panel || mounted.has(name)) return;
    if (name === "firmware") { mounted.add(name); mountFirmware(); return; }
    // System shows the Firmwares panel's status block: the panel is built when System is opened first too
    if (name === "system") {
      mounted.add(name);
      if (!mounted.has("firmware")) fill("firmware");
      mountErase(panel, ctx).refresh();              // the erase tools (erase.js), under the status block
      return;
    }
    // Samples (the User, 2026-11-27): the +Drive library is the two-pane tree (manager/samples.js; no DNX: Wishes'
    // sample link); the host's own sample part stays below it for the project pool alone (SAMP 1-122, its memory,
    // transfers and diagnostics): its "+Drive library" mode is taken out, so nothing shows twice
    if (name === "samples") {
      mounted.add(name);
      // two sub-tabs (the User, 2026-11-27: "can they be tabs?"): the +Drive library (the two-pane tree) and the project
      // pool (the host's own part in its project-slot mode: its panes, its memory and its transfers)
      const tabLib = $("tabLib"), tabProj = $("tabProj");
      if (tabLib && tabProj) { tabProj.click(); tabLib.closest(".tabs").hidden = true; }
      const lib = document.createElement("div"), pool = document.createElement("div");
      // the project pool: the native two-pane view (pool.js); the host's own part behind "classic view" until the
      // native one sends (stage 2)
      const native = document.createElement("div"), classic = document.createElement("div");
      classic.hidden = true;
      for (const id of ["xfer", "queue"]) { const sec = id === "xfer" ? $(id) : $(id)?.closest("section"); if (sec) classic.append(sec); }
      pool.append(native, classic);
      const subs = [["lib", "+Drive library", lib], ["pool", "Project pool (SAMP 1–122)", pool]];
      const nav = document.createElement("nav");
      nav.className = "subtabs";
      const showSub = (k) => {
        for (const [n, , node] of subs) node.hidden = n !== k;
        for (const a of nav.children) a.setAttribute("aria-selected", String(a.dataset.sub === k));
        try { localStorage.setItem("multitone.samples.sub", k); } catch (_) { /* none */ }
        requestAnimationFrame(fit);
      };
      for (const [n, label] of subs) {
        const a = document.createElement("a");
        a.dataset.sub = n; a.textContent = label; a.setAttribute("role", "tab");
        a.onclick = () => showSub(n);
        nav.append(a);
      }
      panel.prepend(nav, lib, pool);
      mountSamples(lib, ctx);
      mountPool(native, ctx, { classic: () => { classic.hidden = !classic.hidden; requestAnimationFrame(fit); } });
      let first = "lib";
      try { first = localStorage.getItem("multitone.samples.sub") || "lib"; } catch (_) { /* none */ }
      showSub(subs.some(([n]) => n === first) ? first : "lib");
      return;
    }
    if (!dnxMounts[name]) return;
    mounted.add(name);
    const m = await dnxReady;
    panel.replaceChildren();                       // the "Loading" line the page holds until now
    if (!m) {
      const p = document.createElement("p");
      p.className = "note bad";
      p.textContent = `DNX did not load (${dnxError}): this tab needs it.`;
      panel.append(p);
      return;
    }
    dnxMounts[name](panel);
  }
  // the lists use the window's full height (the User, 2026-11-27): each shown two-pane browser ends at the window's
  // bottom (narrow windows stack the panes instead: CSS)
  function fit() {
    if (window.matchMedia("(max-width: 860px)").matches) return;
    for (const p of document.querySelectorAll(".mpanel:not([hidden]) .panes")) {
      // whatever the page shows under the lists (a note, the box's padding, the page's foot) stays in view too: the
      // lists end that far above the window's bottom (the User, 2026-11-27: "the bottom is cropped")
      // what the tab shows under the lists, measured inside the tab (the page's own height also counts the window's
      // empty space on a short page: the lists then shrank, 2026-11-28)
      const r = p.getBoundingClientRect(), panel = p.closest(".mpanel").getBoundingClientRect();
      const below = Math.max(0, panel.bottom - r.bottom) + 24;
      p.style.height = `${Math.max(320, Math.floor(window.innerHeight - r.top - below))}px`;
    }
  }
  window.addEventListener("resize", fit);
  document.addEventListener("manager-tab", (e) => { fill(e.detail); setTimeout(fit, 0); setTimeout(fit, 300); });
  setTimeout(fit, 300);
  if (window.MultitoneManagerTab) fill(window.MultitoneManagerTab);   // the tab shown before this module ran

  // ---- Firmware: the Multitone panel (multitone-fw.js; its protocol: docs/protocol-7d03.md), mounted as it is ----
  async function midiAccess() {
    if (opts.connection) return opts.connection.access();
    if (typeof opts.midi === "function") return opts.midi();
    if (opts.midi) return opts.midi;
    return link()?.midi || navigator.requestMIDIAccess({ sysex: true });
  }
  // the Firmwares slot panel's status block (selected, last boots, this firmware) shows in System (the User,
  // 2026-11-28); the panel keeps drawing it there (multitone-fw.js finds its parts once)
  function moveStatus(panel) {
    const sys = $("p-system");
    if (!sys) return;
    const take = () => {
      const info = panel.querySelector(".mtp-info");
      if (!info) return false;
      const sec = document.createElement("section");
      const h = document.createElement("h2"); h.textContent = "Multitone";
      info.classList.add("kv", "sysinfo");             // the site's label | value table (the User, 2026-11-28: "style this")
      sec.append(h, info);
      sys.prepend(sec);
      return true;
    };
    if (take()) return;
    const watch = new MutationObserver(() => { if (take()) watch.disconnect(); });
    watch.observe(panel, { childList: true, subtree: true });
  }
  async function mountFirmware() {
    const panel = $("mtPanel");
    if (!panel) return;
    moveStatus(panel);
    // (ERASE MOD DATA has its own tab now, with the diagnostics: Maintenance, the User 2026-11-27)
    if (!opts.fw) { panel.textContent = "The firmware panel did not load."; return; }
    // the shared flasher (multitone-flash.js), here with no Flash target: a .syx to the +Drive (the slot panel below
    // it); a Multitone stage 1 points to the Installer (the User, 2026-11-25: "we dont offer to flash wishes, only to
    // drive+"); MIDI is asked for on its Connect
    if (opts.flash) {
      const fwo = opts.firmware || {};
      mt = opts.flash.mount(panel, Object.assign({}, fwo, {
        flags: Object.assign({}, fwo.flags, { flash: false }),
        midi: midiAccess, connection: opts.connection, fw: opts.fw, busy: () => running !== null, log: (text) => say(text),
      }));
      return;
    }
    try {
      mt = opts.fw.mount(panel, await midiAccess(), {
        busy: () => running !== null,
        onBusy: (on) => { if (on) say("Firmware panel working: other jobs wait."); },
        // no `confirm`: the panel reads its answer synchronously, so it keeps the browser's own
        log: (text) => say(text),
      });
    } catch (e) {
      panel.textContent = `MIDI: ${errorText(e)}`;
    }
  }
}
