/* SPDX-License-Identifier: AGPL-3.0-or-later
 * multitone-manager.js: the device manager, as one component a page mounts (docs/embedding.md).
 *
 *   MultitoneManager.mount(el, { base, flags, samples, link, midi, storageKey }) -> { show(name), tabs }
 *
 * A plain script, on purpose: it builds the tab bar, the panels, the WRITE switch and the dialog inside EL and
 * switches the tabs itself, synchronously, before any module loads. The tabs' contents come from manager/main.js
 * (an ES module, loaded beside: it fills a panel on the "manager-tab" event) and DNX behind it; when either is slow
 * or fails, the tabs still switch (2026-11-25, the User: "none of the tabs work": the tab code once sat behind the
 * DNX import). No page header, no site style: the host page gives both (common.css, then its own accent).
 *
 *   base        where manager/ and its dnx/ are served (default: this script's own folder)
 *   flags       { firmware: true }: false hides the Firmware tab (a host before Multitone is released)
 *   samples     an element the host owns (its sample import): moved into the Samples tab; none -> no Samples tab
 *   link        () -> the host's sample link (Wishes' window.WishesLink), for samples inside projects and backups
 *   midi        a MIDIAccess (with SysEx) the host already holds, or () -> Promise<MIDIAccess>
 *   storageKey  the localStorage key of the last tab (default "multitone.manager.tab")
 * The Firmware tab mounts MultitoneFw (multitone-fw.js, loaded by the page before this script).
 */
"use strict";
(function (root) {
  const TABS = [["firmware", "Firmware"], ["projects", "Projects"], ["presets", "Presets"], ["kits", "Kits"],
    ["backup", "Backup"], ["samples", "Samples"]];
  const DNX_TABS = ["projects", "presets", "kits", "backup"];
  const here = root.document && root.document.currentScript ? new URL(".", root.document.currentScript.src).href : "";
  const CSS = `
.mgr .mbar { display: flex; align-items: center; gap: var(--sp-2); flex-wrap: wrap; margin: 0 0 var(--sp-3); }
.mgr .mbar .tabs { flex-wrap: wrap; }
.mgr .wswitch { flex-direction: row; align-items: center; gap: var(--sp-2); padding: var(--sp-1) var(--sp-3); min-height: var(--ctl-h);
  border: 1px solid var(--line); border-radius: var(--r-ctl); background: var(--panel); color: var(--ink); font-size: var(--fs-2); font-weight: 600; cursor: pointer; }
body.writing { box-shadow: inset 0 0 0 4px var(--err); }
body.writing .mgr .wswitch { border-color: var(--err); color: var(--err); background: var(--err-soft); }
.mgr .wswitch input { accent-color: var(--err); }
.mgr #mgrState:empty { display: none; }
.mgr .banks .bankbtn { min-width: 2.6em; font-family: var(--font-mono); }
.mgr .slot { font-family: var(--font-mono); }`;

  function mount(el, opts = {}) {
    const doc = el.ownerDocument, win = doc.defaultView;
    const base = opts.base ? new URL(opts.base, win.location.href).href : here;
    const flags = Object.assign({ firmware: true }, opts.flags || {});
    const key = opts.storageKey || "multitone.manager.tab";
    const tabs = TABS.filter(([n]) => (n !== "firmware" || flags.firmware) && (n !== "samples" || opts.samples));
    if (!doc.getElementById("multitone-manager-css")) {
      const st = doc.createElement("style");
      st.id = "multitone-manager-css"; st.textContent = CSS;
      doc.head.appendChild(st);
    }
    el.classList.add("mgr");
    const loading = '<p class="note">Loading the manager (DNX)…</p>';
    el.innerHTML = `
  <div class="mbar">
    <div class="tabs" role="tablist" aria-label="Manager">${tabs.map(([n, label]) =>
      `<button class="mtab" role="tab" data-panel="${n}" aria-selected="false">${label}</button>`).join("")}</div>
    <span class="spacer"></span>
    <label class="check wswitch" title="Nothing is written to the instrument while this is off"><input type="checkbox" id="writeSw"> WRITE</label>
  </div>
  <p id="mgrState" class="note"></p>
  ${tabs.map(([n]) => `<div class="mpanel" id="p-${n}" hidden>${n === "firmware" ? '<section><h2>Firmwares</h2><div id="mtPanel"></div></section>'
      : DNX_TABS.includes(n) ? loading : ""}</div>`).join("\n  ")}
  <dialog id="mgrDlg"><form method="dialog"><div id="mgrDlgBody"></div><div class="row"><span class="spacer"></span><button value="no" class="quiet">Cancel</button> <button value="yes">Continue</button></div></form></dialog>`;
    if (opts.samples) { el.querySelector("#p-samples").append(opts.samples); opts.samples.hidden = false; }

    function show(name) {
      const tab = el.querySelector(`.mtab[data-panel="${name}"]`);
      if (!tab) return false;
      for (const b of el.querySelectorAll(".mtab")) b.setAttribute("aria-selected", String(b.dataset.panel === name));
      for (const p of el.querySelectorAll(".mpanel")) p.hidden = p.id !== "p-" + name;
      try { win.localStorage.setItem(key, name); } catch (_) { /* no storage: the page starts on the first tab */ }
      root.MultitoneManagerTab = name;
      doc.dispatchEvent(new win.CustomEvent("manager-tab", { detail: name }));
      return true;
    }
    for (const b of el.querySelectorAll(".mtab")) b.addEventListener("click", () => show(b.dataset.panel));
    // the WRITE switch's red edge round the page, here (DNX's own gate follows it in manager/main.js)
    el.querySelector("#writeSw").addEventListener("change", (e) => doc.body.classList.toggle("writing", e.target.checked));
    let saved = null;
    try { saved = win.localStorage.getItem(key); } catch (_) { /* none */ }
    if (!(saved && show(saved))) show(tabs[0][0]);

    // the contents: manager/main.js, beside the tabs (never in front of them)
    import(new URL("manager/main.js", base).href)
      .then((m) => m.start({ flags, link: opts.link, midi: opts.midi, fw: opts.fw || root.MultitoneFw }))
      .catch((e) => {
        const s = el.querySelector("#mgrState");
        s.className = "note bad";
        s.textContent = `The manager did not load (${e && e.message || e}): only the Samples tab works.`;
      });
    return { show, tabs: tabs.map(([n]) => n) };
  }

  root.MultitoneManager = { mount, TABS: TABS.map(([n]) => n) };
})(typeof self !== "undefined" ? self : this);
