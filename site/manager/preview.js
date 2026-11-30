// "Load in current track": the preview of a +Drive preset in the DN2's active track, and the banner that asks Keep or
// Discard (the User, 2026-11-30). Wishes' command 72 PRESET (docs/design/ui/preset-to-track.md in Wishes, sections 2 and 4):
//   0 LOAD (u8 bank 0..7, u16 slot 1..256, u8 track, 255 = the active one) -> status 0 "queued" (u8 2, u8 track, zeros): the UI
//     task applies it at its next pass, and the outcome is STATE's `how` (7 slot empty, 6 refused); only "another track holds a
//     pending preview" is an immediate status 6
//   1 KEEP, 2 DISCARD (status 0 with nothing pending: idempotent)
//   3 STATE -> u8 state (0 none, 1 pending, 2 a LOAD queued), u8 track (0-based), u16 seconds, u8 how, u8 machine, name[16]
//   (Wishes docs/design/live-control/live-control.md, stage 13)
// Live control must be on (command 44 LIVE: REMOTE CONTROL ON and a request every 10 s): STATE, asked once a second while
// a preview is pending, keeps the lease. The preview stays on the DN2 until YES / NO: when the link drops, the banner stays
// and says so (no timer anywhere). The banner is #mgrPreview, outside the tabs, so every tab shows it; it never uses the
// top line (errors only).
import { el, icon } from "./ui.js";

export const CMD_LIVE = 44, CMD_PRESET = 72, PROTO = 13;
const LIVE_STATUS = [0], LIVE_ON = [1, 1], LIVE_OFF = [2];   // LIVE ON's `what` bit 0 (the notes' push): `what` 0 would be OFF (live-control.md)
const POLL_MS = 1000, WATCH_MS = 2000, SETTLE_MS = 250, SETTLE_TRIES = 24;
const HOW = {
  5: "The kit or pattern changed on the DN2: the preview was dropped.",
  6: "The DN2 cannot load now: close its PRESET view, question or popup first, and the track must not be a MIDI track.",
  7: "The DN2 has no preset in that slot (or cannot read it).",
};

const STATUS_WORDS = { refused: 1, "unknown command": 2, "the +Drive refused the write": 3 };
/** the status of a failed link call: its own `status`, else the number (or the word) the host's call() put in its message */
export function statusOf(e) {
  if (e && Number.isInteger(e.status)) return e.status;
  const m = /^command \d+: (.+)$/.exec(String(e && e.message));
  if (!m) return null;
  return STATUS_WORDS[m[1]] ?? (/^\d+$/.test(m[1]) ? +m[1] : null);
}
const SAY = {
  2: "This Wishes build cannot load a preset into a track: update Wishes on the DN2.",
  4: "Live control is off: turn REMOTE CONTROL on in SETTINGS > SYSTEM > USB CONFIG, then try again.",
  5: "The DN2 is busy: try again.",
  6: "The DN2 cannot load now: close its PRESET view or question first, and the track must not be a MIDI track.",
  7: "Turn REMOTE CONTROL on in SETTINGS > SYSTEM > USB CONFIG.",
};
const cut = (bytes) => { let s = ""; for (const b of bytes) { if (!b) break; s += String.fromCharCode(b); } return s.trim(); };
const same = (a, b) => a.trim().toUpperCase() === b.trim().toUpperCase();

/** node: the banner's element (#mgrPreview); ctx: the manager's (link()). -> the preview's controller */
export function createPreview(ctx, node) {
  const link = () => ctx.link?.();
  let pending = null;            // {slot, name, track (1-based), lost} | null
  let proto = null, protoDev = null, lastDev = null, acting = false, inflight = false, timer = null;
  const listeners = new Set();
  const notify = () => { for (const f of listeners) f(); };

  const yes = el("button", { class: "quiet sm", "data-answer": "keep", "aria-label": "Keep (YES)", title: "Keep (YES)", onclick: () => answer(1) }, icon("yes"));
  const no = el("button", { class: "quiet sm", "data-answer": "discard", "aria-label": "Discard (NO)", title: "Discard (NO)", onclick: () => answer(2) }, icon("no"));
  const text = el("span", { class: "ptext" });
  node.replaceChildren(text, yes, no);
  node.hidden = true;

  function draw() {
    node.hidden = !pending;
    node.closest(".mgr")?.classList.toggle("previewing", !!pending);
    if (pending) {
      const where = `in track ${pending.track}`;
      const label = pending.name ? `${pending.name}${pending.slot ? ` (${pending.slot})` : ""}` : "";
      text.textContent = (label ? `Previewing ${label} ${where}. ` : `A preview is waiting ${where}. `)
        + (pending.lost ? "The link is lost: answer YES or NO on the DN2." : "YES keeps it, NO discards it.");
      node.classList.toggle("lost", !!pending.lost);
      yes.disabled = no.disabled = !!pending.lost || acting;
    }
    notify();
  }
  function clear() {
    pending = null;
    if (timer != null) { clearInterval(timer); timer = null; }
    draw();
  }
  function setPending(next) {
    pending = next;
    if (timer == null) timer = setInterval(tick, POLL_MS);
    draw();
  }

  /** one request on the sample link (command 72 or 44) -> its reply's data; errors carry .status */
  async function rpc(cmd, payload, timeout = 3000) {
    const l = link();
    if (!l?.dev || typeof l.call !== "function") throw Object.assign(new Error("Not connected: connect the DN2 (⏏ above)."), { status: null });
    try { return (await l.call(cmd, payload, timeout, 1)).payload || []; }
    catch (e) { e.status = statusOf(e); throw e; }
  }
  const failText = (e, slot = "that slot") => e.status === 3 ? `The DN2 has no preset in ${slot}.` : SAY[e.status] || (e.message || String(e));

  /** LIVE STATUS: the live-control protocol (kept for this link), and whether the lease is on */
  async function liveStatus() {
    const d = await rpc(CMD_LIVE, LIVE_STATUS);
    const dev = link()?.dev;
    proto = d[0] ?? 0; protoDev = dev;
    notify();
    return { proto, pushOn: !!d[1] };
  }
  /** true when this Wishes build has command 72 (LIVE STATUS protocol 13 or more) */
  const available = () => !!link()?.dev && protoDev === link().dev && proto != null && proto >= PROTO;
  const why = () => !link()?.dev ? "Connect the DN2 first (⏏ above)."
    : proto == null ? "Asking the DN2 whether it can load into a track…"
    : proto < PROTO ? "This Wishes build cannot load a preset into a track: update Wishes on the DN2." : "";
  async function ensureLive() {
    const s = await liveStatus();
    if (s.proto < PROTO) throw Object.assign(new Error(SAY[2]), { status: 2 });
    if (!s.pushOn) await rpc(CMD_LIVE, LIVE_ON);
  }

  /** LOAD the preset {bank "A".."H", index 1..256, name} into the active track; throws a sentence for the top line */
  async function load({ bank, index, name }) {
    const slot = `${bank}${String(index).padStart(3, "0")}`;
    try {
      await ensureLive();
      const q = await rpc(CMD_PRESET, [0, "ABCDEFGH".indexOf(bank), index >> 8, index & 255, 255], 5000);
      const d = await settle(q, slot);
      const got = cut(d.slice(6, 22));
      if (!same(got, name)) {
        await rpc(CMD_PRESET, [2]).catch(() => {});       // a rename or overwrite since the listing: not the preset the User picked
        clear();
        throw new Error(`${slot} is now ${got ? `"${got}"` : "something else"}, not "${name}": discarded. Read the bank again.`);
      }
      d[1] = d[1] ?? q[1];
      setPending({ slot, name, track: (d[1] ?? 0) + 1, lost: false });
    } catch (e) {
      if (e.status !== undefined) e.message = failText(e, slot);
      throw e;
    }
  }

  /** after LOAD's "queued": STATE until the UI task has applied it (state 2 = still queued) -> the pending STATE's data, or throws what `how` says */
  async function settle(queued, slot) {
    for (let i = 0; i < SETTLE_TRIES; i++) {
      await new Promise((r) => setTimeout(r, SETTLE_MS));
      const d = await rpc(CMD_PRESET, [3], 3000);
      if (d[0] === 1) return d;
      if (d[0] === 2) continue;
      throw Object.assign(new Error(HOW[d[4]] ? HOW[d[4]].replace("that slot", slot) : "The DN2 did not load it."), { status: undefined });
    }
    throw new Error("The DN2 did not answer the load in time: look at its screen, then try again.");
  }

  /** YES (1 KEEP) or NO (2 DISCARD) from the banner: the row hides on status 0 (whatever it was before) */
  async function answer(op) {
    if (!pending || acting) return;
    acting = true; draw();
    try { await rpc(CMD_PRESET, [op]); clear(); }
    catch (e) { ctx.say(failText(e), "bad"); }
    finally { acting = false; if (pending) draw(); }
  }

  /** once a second while pending: STATE (also the lease); 0 = the DN2 answered first: hide silently; no answer = lost */
  async function tick() {
    if (!pending || inflight) return;
    inflight = true;
    try {
      const d = await rpc(CMD_PRESET, [3], 1500);
      if (!d[0]) clear();
      else if (pending) { pending.track = (d[1] ?? 0) + 1; pending.lost = false; draw(); }
    } catch (e) {
      if (!pending) return;
      if (e.status === 4) { try { await ensureLive(); } catch (_) { /* the next tick finds out */ } }   // the lease ran out: arm it again
      else { pending.lost = true; draw(); }
    } finally { inflight = false; }
  }

  /** the link's coming and going (every WATCH_MS; no traffic unless it changed): ask once, and show a preview already pending */
  async function watch() {
    const dev = link()?.dev ?? null;
    if (dev === lastDev) return;
    lastDev = dev;
    if (!dev) { proto = null; protoDev = null; if (pending) { pending.lost = true; draw(); } else notify(); return; }
    if (pending) return;                       // the poll finds it again
    try {
      await liveStatus();
      if (!available()) return;
      let d;
      try { d = await rpc(CMD_PRESET, [3], 1500); }
      catch (e) {
        if (e.status !== 4) throw e;
        // live control is off (the lease ran out since): STATE needs it on. Turn it on to read, and off again when nothing waits
        await rpc(CMD_LIVE, LIVE_ON);
        d = await rpc(CMD_PRESET, [3], 1500);
        if (!d[0]) await rpc(CMD_LIVE, LIVE_OFF).catch(() => {});
      }
      if (d[0] === 1 && !pending) setPending({ slot: "", name: cut(d.slice(6, 22)), track: (d[1] ?? 0) + 1, lost: false });
    } catch (_) { /* no live control (stock firmware, or REMOTE CONTROL off): nothing to show */ }
  }
  setInterval(watch, WATCH_MS);
  watch();

  return {
    get pending() { return !!pending; },
    available, why, load,
    keep: () => answer(1), discard: () => answer(2),
    /** FN is called after every change of the banner or of what the link can do */
    watch: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
}
