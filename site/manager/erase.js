// System → Erase (the User, 2026-11-28; design: dn2-wishes docs/design/multitone/erase-split2.md). The web manager only
// SCHEDULES: stage 1 erases at the DN2's next power-on, before stock starts, and shows its progress there; one request
// waits at a time, and it can be cancelled until then. Here: the shared sample library, everything non-stock, the
// request waiting and the last result, and the slots whose firmware is not identified (listed, deletable).
// One firmware's data is asked for when its last slot is deleted (the Firmwares tab, multitone-fw.js).
import { el, ask, errorText } from "./ui.js";

export function mountErase(panel, ctx) {
  const Fw = window.MultitoneFw;
  const line = el("p", { class: "note" });
  const status = el("dl", { class: "kv sysinfo" });
  const unknown = el("div");
  const say = (t, k = "") => { line.textContent = t; line.className = `note ${k}`; };
  let ports = null, mgr = null;

  // a session of its own on the page's connection (replies matched by their ids: the Firmwares panel may talk too)
  function session() {
    if (!Fw || !ports) return null;
    if (mgr) return mgr;
    const m = Fw.createManager({ send: (b) => ports.output.send(b) });
    ports.input.addEventListener("midimessage", (e) => { const b = e.data; if (mgr === m && b && b.length > 6 && b[4] === 0x7D && b[5] === 0x03) m.receive(b); });
    mgr = m;
    return m;
  }
  ctx.connection?.on((s) => { ports = s.connected ? { input: s.input, output: s.output } : null; mgr = null; if (!panel.closest("[hidden]")) refresh(); });

  const OP = Fw ? Fw.ERASE_OP || { CANCEL: 0, SAMPLES: 1, DATA: 2, SLOT: 3, EVERYTHING: 4 } : {};
  const NAMES = ["cancel", "the shared sample library", "a firmware's data", "a slot", "everything not stock"];
  const row = (k, v) => [el("dt", {}, k), el("dd", {}, v)];

  async function refresh() {
    status.replaceChildren(); unknown.replaceChildren();
    const m = session();
    if (!m) { say("Connect the DN2 (⏏ above)."); return; }
    let info;
    try { info = await m.info(); } catch (e) { say(`Multitone does not answer: ${errorText(e)}`, "bad"); return; }
    if (info.proto < (Fw.C.ERASE_MIN || 6)) { say(`Erasing needs Multitone protocol ${Fw.C.ERASE_MIN || 6}; this DN2's stage 1 speaks ${info.proto}.`, "warn"); return; }
    say("");
    try {
      const st = await m.eraseStatus();
      const q = st.request, r = st.result;
      status.append(...row("Waiting", q.present ? `${NAMES[q.op] || `op ${q.op}`}${q.op === OP.DATA || q.op === OP.SLOT ? ` (${q.target})` : ""}: at the next power-on` : "nothing"));
      if (st.checkpoint.present) status.append(...row("Under way", `${st.checkpoint.phaseName}, ${st.checkpoint.done} sectors done`));
      if (r.outcome) status.append(...row("Last erase", `${r.outcomeName}${r.sectorsErased != null ? `, ${r.sectorsErased} sectors` : ""}`));
    } catch (e) { say(`Erase status: ${errorText(e)}`, "bad"); }
    try {
      const ids = await m.identities();
      const odd = ids.filter((x) => x.used && x.number == null);
      if (odd.length) unknown.append(el("p", { class: "note" }, "Slots whose firmware is not identified (they never block an erase):"),
        ...odd.map((x) => el("div", { class: "row" }, el("span", {}, `slot ${x.slot}: ${x.name || "no name"}`),
          el("button", { class: "quiet sm", onclick: () => forget(x) }, "Delete"))));
    } catch (e) { say(`Slots: ${errorText(e)}`, "bad"); }
  }
  async function forget(x) {
    if (!(await ask([`Delete slot ${x.slot} (${x.name || "no name"})?`, "Its header is zeroed: Multitone no longer boots it."]))) return;
    await ctx.job(`Deleting slot ${x.slot}`, async () => { await session().forget(x.slot); });
    refresh();
  }
  async function schedule(op) {
    const m = session();
    if (!m) return;
    await ctx.job(`Erase: ${NAMES[op]}`, async () => {
      if (op === OP.CANCEL) {
        if (!(await ask(["Cancel the erase waiting for the next power-on?"]))) return;
        await m.erase(OP.CANCEL, 0, { confirm: "STOP" });
        return;
      }
      const plan = await m.erasePlan(op, 0);
      const word = op === OP.SAMPLES ? "SMPL" : "EVRY";
      if (!(await ask([`Erase ${NAMES[op]} (${plan.total.toLocaleString()} sectors of the +Drive)?`,
        "The DN2 erases it at its next power-on, before anything starts, and shows the progress. Until then it can be cancelled here.",
        op === OP.EVERYTHING ? "Everything that is not Elektron's goes: every firmware's data, the samples, the slots." : "The shared sample library on the +Drive goes."]))) return;
      await m.erase(op, 0, { confirm: word, plan });
    });
    refresh();
  }

  panel.append(el("section", {}, el("h2", {}, "Erase"), line, status,
    el("div", { class: "row" },
      el("button", { class: "quiet", onclick: () => schedule(OP.SAMPLES) }, "Erase the shared sample library…"),
      el("button", { class: "quiet", onclick: () => schedule(OP.EVERYTHING) }, "Erase everything not stock…"),
      el("button", { class: "quiet", onclick: () => schedule(OP.CANCEL) }, "Cancel the waiting erase"),
      el("button", { class: "quiet", title: "Read again", "aria-label": "Read again", onclick: () => refresh() }, "↻")),
    unknown));
  document.addEventListener("manager-tab", (e) => { if (e.detail === "system") refresh(); });
  return { refresh };
}
