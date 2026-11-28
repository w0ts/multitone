/* SPDX-License-Identifier: AGPL-3.0-or-later
 * multitone-midi.js: the connection to the Digitone II, shared by the manager, the flasher and the installer (Jank's
 * pattern: page/src/jank.html #c-midi, autoConnect, waitForJank). It finds the Digitone II's ports by name and
 * connects by itself; one icon connects (on a first visit, the browser's permission needs a click) or, connected,
 * ejects, which also turns the automatic connection off (remembered in this browser); a gear opens the port choice,
 * shown only when more than one Digitone II is seen. No text but a few words of state.
 *
 *   const c = MultitoneMidi.mount(el, { storageKey, match })
 *   c.access() -> Promise<MIDIAccess> (asks the browser when needed)   c.ports -> {input, output} | null
 *   c.on(fn)  fn({connected, input, output, access})                    c.connect(), c.disconnect(), c.connected
 */
"use strict";
(function (root) {
  const ICON = {
    plug: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M5 1v4M11 1v4M3 5h10v3a5 5 0 0 1-10 0zM8 13v2" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
    eject: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 2l6.5 7.5h-13zM1.5 11.5h13V14h-13z" fill="currentColor"/></svg>',
    gear: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6zM6.9 1h2.2l.4 1.9 1.3.6 1.7-1 1.6 1.6-1 1.7.6 1.3 1.9.4v2.2l-1.9.4-.6 1.3 1 1.7-1.6 1.6-1.7-1-1.3.6-.4 1.9H6.9l-.4-1.9-1.3-.6-1.7 1-1.6-1.6 1-1.7-.6-1.3L1 9.1V6.9l1.9-.4.6-1.3-1-1.7 1.6-1.6 1.7 1 1.3-.6z" fill="currentColor" fill-rule="evenodd"/></svg>',
  };
  const CSS = `
.mcon { display: inline-flex; align-items: center; gap: 4px; }
.mcon button { min-height: 28px; min-width: 30px; padding: 3px 8px; background: transparent; color: var(--ink); border: 1px solid var(--line); }
.mcon button.mc-main[aria-pressed="true"] { color: #000; background: var(--accent); border-color: var(--accent); }
.mcon .mc-main .eject { display: none; } .mcon .mc-main[aria-pressed="true"] .eject { display: inline; } .mcon .mc-main[aria-pressed="true"] .plug { display: none; }
.mcon .mc-state { font-size: 12px; color: var(--dim); white-space: nowrap; } .mcon .mc-state.bad { color: var(--err); }
.mc-pop label { display: flex; gap: var(--sp-2); align-items: center; margin: 0 0 var(--sp-2); }
.mc-pop { padding: var(--sp-3); border: 1px solid var(--line); border-radius: var(--r-ctl); background: var(--panel, var(--bg)); color: var(--ink, var(--text)); }`;

  let count = 0;
  function mount(el, opts = {}) {
    const doc = el.ownerDocument, win = doc.defaultView, nav = win.navigator;
    const key = opts.storageKey || "multitone.midi.auto", portKey = key + ".port";
    const match = opts.match || /Digitone (II|OB)\b/i;   // Overbridge's port ("Digitone OB") is a MIDI port too
    const id = "mcPop" + (++count);
    if (!doc.getElementById("multitone-midi-css")) {
      const st = doc.createElement("style"); st.id = "multitone-midi-css"; st.textContent = CSS; doc.head.appendChild(st);
    }
    el.classList.add("mcon");
    el.innerHTML = `<button type="button" class="mc-main" aria-pressed="false" aria-label="Connect"><span class="plug">${ICON.plug}</span><span class="eject">${ICON.eject}</span></button>`
      + `<button type="button" class="mc-gear" aria-label="Settings" popovertarget="${id}">${ICON.gear}</button><span class="mc-state"></span>`
      + `<div id="${id}" class="mc-pop" popover><label class="mc-ports">MIDI port <select></select></label>`
      + `<label class="mc-auto"><input type="checkbox"> Connect automatically</label></div>`;
    const btn = el.querySelector(".mc-main"), state = el.querySelector(".mc-state"), sel = el.querySelector(".mc-pop select"), box = el.querySelector(".mc-ports");
    const S = { access: null, input: null, output: null, listeners: [], auto: true };
    try { S.auto = win.localStorage.getItem(key) !== "0"; } catch (_) { S.auto = true; }
    const setAuto = (on) => { S.auto = on; const a = el.querySelector(".mc-auto input"); if (a) a.checked = on; try { win.localStorage.setItem(key, on ? "1" : "0"); } catch (_) { /* not remembered */ } };
    const say = (t, bad) => { state.textContent = t || ""; state.className = "mc-state" + (bad ? " bad" : ""); };
    const emit = () => { const s = { connected: !!S.input, input: S.input, output: S.output, access: S.access }; S.listeners.forEach((f) => { try { f(s); } catch (_) { /* a listener's own fault */ } }); };
    const paint = () => { btn.setAttribute("aria-pressed", String(!!S.input)); btn.setAttribute("aria-label", S.input ? "Disconnect" : "Connect"); };

    /** every port pair (an input and the output of the same name), the Digitone II ones first: the list shows them all
     *  (the User, 2026-11-27: "it does not open/list ports"); connecting by itself takes only a Digitone or the port
     *  picked before (pick() below) */
    function pairs() {
      if (!S.access) return [];
      const live = (m) => [...m.values()].filter((p) => p.state !== "disconnected");
      const outs = live(S.access.outputs);
      const all = live(S.access.inputs).map((input) => ({ input, output: outs.find((o) => o.name === input.name) })).filter((p) => p.output);
      const dn = (p) => (match.test(p.input.name || "") ? 0 : 1);
      return all.sort((a, b) => dn(a) - dn(b) || String(a.input.name).localeCompare(String(b.input.name)));
    }
    function fillChoice(list) {
      box.hidden = false;                       // always shown (the User, 2026-11-26: an empty popover looked dead)
      if (!list.length) { sel.innerHTML = '<option value="">no MIDI port found</option>'; sel.disabled = true; return null; }
      sel.disabled = false;
      sel.innerHTML = list.map((p, i) => `<option value="${i}">${String(p.input.name).replace(/[<&]/g, "")}${match.test(p.input.name || "") ? "" : " (not a Digitone II)"}</option>`).join("");
      let want = null;
      try { want = win.localStorage.getItem(portKey); } catch (_) { want = null; }
      // the port picked before; else the first Digitone II; else none (another device is never taken by itself)
      let k = list.findIndex((p) => p.input.id === want);
      if (k < 0) k = list.findIndex((p) => match.test(p.input.name || ""));
      if (S.input) { const cur = list.findIndex((p) => p.input === S.input); if (cur >= 0) k = cur; }
      sel.value = String(Math.max(0, k));
      return k >= 0 ? list[k] : null;
    }
    let attaching = null;          // one attach at a time: opening a port fires a statechange (Chrome), which must not start another
    function attach() {
      if (!attaching) attaching = attachOnce().finally(() => { attaching = null; });
      return attaching;
    }
    async function attachOnce() {
      const list = pairs(), pick = fillChoice(list);
      if (!pick) { say("waiting"); return false; }
      if (S.input === pick.input && S.output === pick.output) return true;      // the same pair: nothing to tell anyone
      try { await pick.output.open(); await pick.input.open(); } catch (e) { say("port busy", true); return false; }
      S.input = pick.input; S.output = pick.output;
      say(""); paint(); emit();
      return true;
    }
    function drop(text, bad) {
      const was = !!S.input;
      S.input = S.output = null;
      say(text, bad); paint();
      if (was) emit();
    }
    function onState() {
      if (attaching) return;                                  // (a port of ours opening)
      if (S.input && !pairs().some((p) => p.input === S.input)) { drop("waiting"); }
      if (!S.input && S.auto) attach();
      else fillChoice(pairs());
    }
    async function access() {
      if (S.access) return S.access;
      if (!nav.requestMIDIAccess) { say("no Web MIDI", true); throw new Error("this browser has no Web MIDI"); }
      try { S.access = await nav.requestMIDIAccess({ sysex: true }); } catch (e) { say("SysEx refused", true); throw e; }
      S.access.addEventListener("statechange", onState);
      return S.access;
    }
    async function connect() { setAuto(true); try { await access(); } catch (_) { return false; } return attach(); }
    function disconnect() { setAuto(false); drop(""); }
    btn.addEventListener("click", () => { if (S.input) disconnect(); else connect(); });
    const auto = el.querySelector(".mc-auto input");
    auto.checked = S.auto;
    auto.addEventListener("change", () => { setAuto(auto.checked); if (auto.checked) connect(); });
    // opening the settings lists the ports even when nothing is connected (the User, 2026-11-28: "it list nothing"):
    // the click allows the browser's MIDI prompt; until it was asked, the list said nothing at all
    sel.innerHTML = '<option value="">reading the ports…</option>';
    el.querySelector(".mc-pop").addEventListener("toggle", async (ev) => {
      if (ev.newState !== "open") return;
      try { await access(); } catch (_) { sel.innerHTML = '<option value="">MIDI refused by the browser</option>'; sel.disabled = true; return; }
      fillChoice(pairs());
    });
    sel.addEventListener("change", async () => {
      const p = pairs()[+sel.value];
      if (!p) return;
      try { win.localStorage.setItem(portKey, p.input.id); } catch (_) { /* not remembered */ }
      drop(""); await attach();
    });
    // at load: only when the browser already holds the permission with SysEx (nothing is asked, nothing prompted)
    (async () => {
      if (!S.auto || !nav.requestMIDIAccess || !nav.permissions) return;
      try { if ((await nav.permissions.query({ name: "midi", sysex: true })).state !== "granted") return; } catch (_) { return; }
      try { await access(); } catch (_) { return; }
      await attach();
    })();
    paint();
    return {
      access, connect, disconnect,
      on(fn) { S.listeners.push(fn); if (S.input) fn({ connected: true, input: S.input, output: S.output, access: S.access }); },
      get ports() { return S.input ? { input: S.input, output: S.output } : null; },
      get connected() { return !!S.input; },
      get auto() { return S.auto; },
    };
  }

  root.MultitoneMidi = { mount };
})(typeof self !== "undefined" ? self : this);
