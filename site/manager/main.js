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

const $ = (id) => document.getElementById(id);

let started = false;

/** opts: {flags, link: () => the host's sample link, midi: MIDIAccess | () => Promise<MIDIAccess>, fw: MultitoneFw,
 *  flash: MultitoneFlash (the Firmwares tab; without it, MultitoneFw's slot panel alone), firmware: the flasher's options} */
export function start(opts = {}) {
  if (started) return;
  started = true;
  const state = $("mgrState");
  const say = (text, kind = "") => { state.textContent = text; state.className = `note ${kind}`; };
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

  async function job(label, fn) {
    if (busy()) { say(`Busy: ${running ?? "the firmware panel"}. Wait for it to finish.`, "warn"); return undefined; }
    running = label;
    say(`${label}…`);
    try {
      const r = await fn();
      say(`${label}: done.`, "ok");
      return r;
    } catch (e) {
      say(`${label}: ${errorText(e)}`, "bad");
      return undefined;
    } finally {
      running = null;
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

  const ctx = { get dnx() { return dnx; }, job, getDevice, say, link };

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
  document.addEventListener("manager-tab", (e) => { fill(e.detail); });
  if (window.MultitoneManagerTab) fill(window.MultitoneManagerTab);   // the tab shown before this module ran

  // ---- Firmware: the Multitone panel (multitone-fw.js; its protocol: docs/protocol-7d03.md), mounted as it is ----
  async function midiAccess() {
    if (opts.connection) return opts.connection.access();
    if (typeof opts.midi === "function") return opts.midi();
    if (opts.midi) return opts.midi;
    return link()?.midi || navigator.requestMIDIAccess({ sysex: true });
  }
  async function mountFirmware() {
    const panel = $("mtPanel");
    if (!panel) return;
    // Wishes' ERASE MOD DATA belongs with the firmwares (the User, 2026-11-26): its section moves here from the
    // Samples part, handlers and all (they find their elements by id)
    const erase = $("eraseBtn") && $("eraseBtn").closest("section");
    if (erase && panel.closest(".mpanel")) panel.closest(".mpanel").appendChild(erase);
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
