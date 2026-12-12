/* SPDX-License-Identifier: AGPL-3.0-or-later
 * multitone-manager.js: the device manager, as one component a page mounts (docs/embedding.md).
 *
 *   MultitoneManager.mount(el, { base, flags, samples, link, midi, firmware, storageKey }) -> { show(name), tabs }
 *
 * A plain script, on purpose: it builds the tab bar, the panels and the confirm dialog inside EL and
 * switches the tabs itself, synchronously, before any module loads. The tabs' contents come from manager/main.js
 * (an ES module, loaded beside: it fills a panel on the "manager-tab" event) and DNX behind it; when either is slow
 * or fails, the tabs still switch (2026-11-25, the User: "none of the tabs work": the tab code once sat behind the
 * DNX import). No page header, no site style: the host page gives both (common.css, then its own accent).
 *
 *   base        where manager/ and its dnx/ are served (default: this script's own folder)
 *   flags       { firmware: true }: false hides the Firmwares tab (a host before Multitone is released)
 *   samples     an element the host owns (its sample import): moved into the Samples tab; none -> no Samples tab
 *   lamps       an element the host owns (Wishes 2.0 lamps: site/parts/lamps.html's #lampsHold, the default when the
 *               page holds one; null: none): moved into the Lamps tab. The tab shows only while the running firmware
 *               answers LAMPS STATUS (the part's "lamps-status" event), or always with lampsShown: true. Never on stock
 *               or another member: plugins are Wishes' (the User)
 *   link        () -> the host's sample link (Wishes' window.WishesLink), for samples inside projects and backups
 *   midi        a MIDIAccess (with SysEx) the host already holds, or () -> Promise<MIDIAccess>
 *   firmware    the Firmwares tab's flasher options: { stage1(sha), verify(bytes, sha), known(sha) } (what may be flashed)
 *   help        an element the host owns (its notes): behind a (?) button beside the tab bar, in a popover
 *   instrument  an element the host owns: placed under the tab bar
 *   connection  a MultitoneMidi connection (multitone-midi.js); default: one of its own, at the row's left
 *   storageKey  the localStorage key of the last tab (default "multitone.manager.tab")
 * The Firmwares tab is the shared flasher (multitone-flash.js: pick a .syx; Send to the +Drive only, no Flash target: a
 * Multitone stage 1 points to the Installer), with MultitoneFw's slot panel (multitone-fw.js) as its +Drive target; both are
 * loaded by the page before this script.
 */
"use strict";
(function (root) {
  const TABS = [["firmware", "Firmwares"], ["projects", "Projects"], ["presets", "Presets"], ["kits", "Kits"],
    ["samples", "Samples"], ["lamps", "Lamps"], ["backup", "Backup"], ["system", "System"]];
  const DNX_TABS = ["projects", "presets", "kits", "backup"];
  const here = root.document && root.document.currentScript ? new URL(".", root.document.currentScript.src).href : "";
  const CSS = `
.mgr .mbar { display: flex; align-items: center; gap: var(--sp-2) var(--sp-3); flex-wrap: wrap; margin: 0 0 var(--sp-3); }
/* the tabs: the Optimist manual's sub-navigation (web/site_manual.py nav.manual): text links, right-aligned */
.mgr nav.mtabs { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px 14px; font-size: 14px; }
.mgr .mbar .spacer { flex: 1; }
.mgr nav.mtabs a { color: var(--accent-text); text-decoration: none; cursor: pointer; } .mgr nav.mtabs a:hover { text-decoration: underline; }
.mgr nav.mtabs a[aria-current="page"] { color: var(--ink); font-weight: 600; text-decoration: underline; text-underline-offset: 3px; }
.mgr #mgrState:empty { display: none; }
/* the preview's banner (manager/preview.js): over every tab while a preview waits for YES / NO; its own row, so the top line stays errors only */
.mgr .mpreview { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sp-1, 4px) var(--sp-2, 8px); margin: 0 0 var(--sp-2, 8px); padding: 4px var(--sp-2, 8px);
  border: 1px solid var(--accent); border-radius: var(--r-ctl); background: var(--accent-soft); }
.mgr .mpreview[hidden] { display: none; }
.mgr .mpreview .ptext { flex: 1 1 14em; min-width: 0; overflow-wrap: anywhere; }
.mgr .mpreview.lost { border-style: dashed; }
/* what changes the project is off while a preview waits (preview.js; manager/main.js also refuses the job) */
.mgr.previewing [data-changes] { opacity: .4; pointer-events: none; }
.mgr .banks .bankbtn { min-width: 2.6em; font-family: var(--font-mono); }
.mgr .slot { font-family: var(--font-mono); }
/* the two-pane browser (manager/twopanes.js): common.css's .panes > .pane (.pane-head, .pane-body), .mid between;
   here the DN2 side gets more room and both lists fill the window's height */
.mgr .panes { grid-template-columns: minmax(14em, 2fr) max-content minmax(0, 3fr); height: max(420px, calc(100vh - 280px)); }
/* Samples' two parts as sub-tabs */
.mgr .poolhead { align-items: flex-end; margin: 0 0 var(--sp-2); } .mgr .poolhead .note { margin: 0; }
.mgr .subtabs { display: flex; gap: 6px 14px; margin: 0 0 var(--sp-2); font-size: 14px; }
.mgr .subtabs a { cursor: pointer; text-decoration: none; color: var(--accent-text); }
.mgr .subtabs a[aria-selected="true"] { color: var(--ink); font-weight: 600; text-decoration: underline; text-underline-offset: 4px; }
.mgr .pane-body { flex: 1 1 0; height: auto; min-height: 0; }
.mgr .panes.half { grid-template-columns: minmax(0, 1fr) max-content minmax(0, 1fr); }
.mgr .pane-body table { margin: 0; }
.mgr .pane-body thead th { position: sticky; top: 0; z-index: 1; background: var(--panel); box-shadow: inset 0 -1px 0 var(--line); }
.mgr .pane .fname { font-family: var(--font-mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 16em; }
.mgr .pane tr.droprow td { background: var(--accent-soft); box-shadow: inset 0 2px 0 var(--accent); }
.mgr .pane tr[draggable="true"] { cursor: grab; }
.mgr .mid.arrows { width: auto; }   /* (the Samples part sets .mid { width: 120px } for its own panes) */
.mgr .arrows .arrow { font-size: 18px; min-width: 2.6em; }
/* trees (Samples, the User 2026-11-27): ▸ opens a folder (▾ open); on the DN2 side, the folder Send goes to */
.mgr .pane .tw { display: inline-block; width: 1.2em; color: var(--accent-text); font-size: 1.2em; line-height: 1; cursor: pointer; user-select: none; }
.mgr .pane tr.folder td { cursor: pointer; }
.mgr .pane tr.folder.here td { background: var(--accent-soft); }
.mgr .pane .lname:hover { text-decoration: underline; }
.mgr .pane .crumb { font-family: var(--font-mono); font-size: 13px; color: var(--dim); }
/* one line a header and a row (the User, 2026-11-27): icons, the search shrinks, long names cut with "…" */
.mgr .pane-head.oneline { flex-wrap: nowrap; overflow: hidden; }
.mgr .pane-head.oneline input[type=text] { flex: 1 1 5em; min-width: 3em; width: auto; }
.mgr .pane-head.oneline .where { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mgr .pane-head.oneline .bankbtn { min-width: 2em; padding-left: 6px; padding-right: 6px; }
.mgr table.oneline td { white-space: nowrap; }
.mgr table.oneline td:nth-child(3), .mgr table.oneline td:nth-child(5) { max-width: 12em; overflow: hidden; text-overflow: ellipsis; }
.mgr td.acts { white-space: nowrap; }
/* the computer's list fits its pane, one line a row (the User, 2026-11-27: "trashbin icon is cut"): fixed columns for
   the tick, the size and the trash; the name takes the rest, cut with "…" (its title holds the whole name) */
.mgr .mstatus { margin: 0 0 var(--sp-2); } .mgr .mstatus .note { margin: 0; }
.mgr .taggrid, #mgrDlg .taggrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(7.5em, 1fr)); gap: 0 var(--sp-2); max-height: 50vh; overflow: auto; }
#mgrDlg .taggrid label { display: flex; flex-direction: row; align-items: center; gap: 6px; margin: 0; padding: 2px 0; white-space: nowrap; }
#mgrDlg .taggrid input { margin: 0; }
.mgr .tagrow { flex: none; display: flex; align-items: flex-start; gap: var(--sp-2); margin: 0 0 var(--sp-2); }
.mgr .tagrow[hidden], .mgr .tagpanel[hidden] { display: none; } .mgr .tagrow { flex-direction: column; align-items: stretch; gap: 4px; }
.mgr .tagbar { display: flex; align-items: center; gap: 6px; } .mgr .tagbar input[type=text] { flex: 1 1 6em; min-width: 4em; width: auto; padding-top: 3px; padding-bottom: 3px; }
.mgr .tagbar .mini { flex: none; padding: 1px 8px; font-size: 13px; min-height: 0; line-height: 1.5; }
.mgr .tagchips { display: flex; flex-wrap: wrap; align-items: center; gap: 3px; margin: 0 0 3px; } .mgr .tagchips .glabel { flex: none; width: 5.5em; margin: 0; font-size: 12px; }
.mgr .tagchips button { padding: 0 7px; font-size: 13px; min-height: 0; line-height: 1.6; }
.mgr .tagchips button[aria-pressed="true"] { background: var(--accent, #4fd1c5); color: #000; }
#mgrDlg { width: min(640px, calc(100vw - 32px)); padding-top: var(--sp-2); padding-bottom: var(--sp-2); } #mgrDlg p { margin: 0 0 4px; } #mgrDlg .row { margin-top: var(--sp-2); }
.mgr-dlg-wide, #mgrDlg { max-width: min(640px, calc(100vw - 32px)); }
.mgr dl.sysinfo { display: grid; grid-template-columns: max-content 1fr; gap: 6px var(--sp-4); margin: 0; font-size: 14px; }
.mgr dl.sysinfo dt { color: var(--dim); margin: 0; } .mgr dl.sysinfo dd { margin: 0; font-family: var(--font-mono); }
.mgr .lockmark { display: inline-block; margin-right: 4px; color: var(--dim); vertical-align: -1px; }
.mgr .mprog { display: block; width: 100%; height: 6px; margin-top: 4px; }
.mgr .mprog:not([value]) { accent-color: var(--accent); }
.mgr table.fit { table-layout: fixed; width: 100%; }
.mgr table.fit td { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mgr table.fit td:first-child { width: 28px; padding-right: 0; }
.mgr table.fit td:nth-child(3) { width: 6.2em; text-align: right; }
.mgr table.fit td:nth-child(4) { width: 40px; padding-left: 2px; padding-right: 4px; overflow: visible; }
.mgr table.fit td[colspan] { white-space: normal; }
@media (max-width: 860px) {
  .mgr .panes, .mgr .panes.half { grid-template-columns: minmax(0, 1fr); height: auto !important; }
  .mgr .pane-body { flex: none; height: max(240px, 40vh); }
  .mgr .arrows { justify-content: center; }
  .mgr .arrows .arrow { transform: rotate(90deg); }
}
.mgr .mhelp { min-height: 28px; min-width: 28px; padding: 0 8px; border-radius: 50%; font-weight: 600; }
.mgr-pop { max-width: min(640px, calc(100vw - 32px)); padding: var(--sp-3); border: 1px solid var(--line); border-radius: var(--r-ctl);
  background: var(--panel, var(--bg)); color: var(--ink, var(--text)); }
.mgr-pop::backdrop { background: rgb(0 0 0 / .3); }`;

  function mount(el, opts = {}) {
    const doc = el.ownerDocument, win = doc.defaultView;
    const base = opts.base ? new URL(opts.base, win.location.href).href : here;
    const flags = Object.assign({ firmware: true }, opts.flags || {});
    const key = opts.storageKey || "multitone.manager.tab";
    // System: the host's memory, diagnostics and ERASE MOD DATA (Wishes' sample part), so only with it
    const lamps = opts.lamps !== undefined ? opts.lamps : doc.getElementById("lampsHold");
    const tabs = TABS.filter(([n]) => (n !== "firmware" || flags.firmware) && ((n !== "samples" && n !== "system") || opts.samples)
      && (n !== "lamps" || (lamps && opts.samples)));
    if (!doc.getElementById("multitone-manager-css")) {
      const st = doc.createElement("style");
      st.id = "multitone-manager-css"; st.textContent = CSS;
      doc.head.appendChild(st);
    }
    el.classList.add("mgr");
    const loading = '<p class="note">Loading the manager (DNX)…</p>';
    el.innerHTML = `
  <div class="mbar">
    <span class="mconn"></span>
    ${opts.help ? '<button type="button" class="quiet mhelp" popovertarget="mgrPop" aria-label="What each tab needs" title="What each tab needs">?</button>' : ""}
    <span class="spacer"></span>
    <nav class="mtabs" role="tablist" aria-label="Manager">${tabs.map(([n, label]) =>
      `<a href="#${n}" class="mtab" role="tab" data-panel="${n}" aria-selected="false"${n === "lamps" && !opts.lampsShown ? " hidden" : ""}>${label}</a>`).join("")}</nav>
  </div>
  <p id="mgrState" class="note"></p>
  <div id="mgrPreview" class="mpreview" role="status" hidden></div>
  ${tabs.map(([n]) => `<div class="mpanel" id="p-${n}" hidden>${n === "firmware" ? '<section><div id="mtPanel"></div></section>'
      : DNX_TABS.includes(n) ? loading : ""}</div>`).join("\n  ")}
  <dialog id="mgrDlg"><form method="dialog"><div id="mgrDlgBody"></div><div class="row"><span class="spacer"></span><button value="no" class="quiet">Cancel</button> <button value="yes">Continue</button></div></form></dialog>`;
    const connection = opts.connection || (root.MultitoneMidi ? root.MultitoneMidi.mount(el.querySelector(".mconn")) : null);
    if (opts.connection || !connection) el.querySelector(".mconn").remove();
    if (opts.instrument) { el.querySelector(".mbar").after(opts.instrument); opts.instrument.hidden = false; }
    if (opts.samples) { el.querySelector("#p-samples").append(opts.samples); opts.samples.hidden = false; }
    if (lamps && el.querySelector("#p-lamps")) { el.querySelector("#p-lamps").append(lamps); lamps.hidden = false; }
    if (opts.help) {
      const pop = doc.createElement("div");
      pop.id = "mgrPop"; pop.className = "mgr-pop"; pop.setAttribute("popover", "");
      pop.append(opts.help); opts.help.hidden = false;
      el.append(pop);
    }

    function show(name) {
      const tab = el.querySelector(`.mtab[data-panel="${name}"]`);
      if (!tab || tab.hidden) return false;
      for (const b of el.querySelectorAll(".mtab")) {
        b.setAttribute("aria-selected", String(b.dataset.panel === name));
        if (b.dataset.panel === name) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
      }
      for (const p of el.querySelectorAll(".mpanel")) p.hidden = p.id !== "p-" + name;
      try { win.localStorage.setItem(key, name); } catch (_) { /* no storage: the page starts on the first tab */ }
      root.MultitoneManagerTab = name;
      doc.dispatchEvent(new win.CustomEvent("manager-tab", { detail: name }));
      return true;
    }
    for (const b of el.querySelectorAll(".mtab")) b.addEventListener("click", (e) => { e.preventDefault(); show(b.dataset.panel); });
    // the Lamps tab: shown while the firmware answers LAMPS STATUS (site/parts/lamps.html says so on each connection)
    doc.addEventListener("lamps-status", (e) => {
      const tab = el.querySelector('.mtab[data-panel="lamps"]');
      if (!tab || opts.lampsShown) return;
      tab.hidden = !(e.detail && e.detail.ok);
      if (tab.hidden && tab.getAttribute("aria-selected") === "true") show(tabs[0][0]);
    });
    let saved = null;
    try { saved = win.localStorage.getItem(key); } catch (_) { /* none */ }
    if (!(saved && show(saved))) show(tabs[0][0]);

    // the contents: manager/main.js, beside the tabs (never in front of them)
    import(new URL("manager/main.js", base).href)
      .then((m) => m.start({ flags, link: opts.link, midi: opts.midi, fw: opts.fw || root.MultitoneFw,
        flash: opts.flash || root.MultitoneFlash, firmware: opts.firmware || {}, connection }))
      .catch((e) => {
        const s = el.querySelector("#mgrState");
        s.className = "note bad";
        s.textContent = `The manager did not load (${e && e.message || e}): only the Samples tab works.`;
      });
    return { show, tabs: tabs.map(([n]) => n), connection };
  }

  root.MultitoneManager = { mount, TABS: TABS.map(([n]) => n) };
})(typeof self !== "undefined" ? self : this);
