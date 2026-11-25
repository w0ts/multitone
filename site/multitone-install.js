/* SPDX-License-Identifier: AGPL-3.0-or-later
 * multitone-install.js: the installer. Multitone's stage 1 is built in the browser from the user's own Elektron OS
 * 1.12 file (Elektron's OS is never shipped), as Wishes' builder builds Wishes: Pyodide in install-worker.js runs
 * Wishes' dnfw patcher (tools/patcher/dn2patch.py) with the mod list ["multitone"] alone, from the code bundle that
 * multitone.json lists (made by Wishes' scripts/web_bundle.py --multitone). The result is accepted only when its
 * sha256 is a cleared stage-1 build's, then handed to the shared flasher (multitone-flash.js) to be flashed.
 *
 *   MultitoneInstall.checkStock(bytes, sha256)                 -> [] or the reasons the input is not stock 1.12
 *   MultitoneInstall.checkResult({stock, result, sha256, cleared})  -> [] or the reasons the result is not flashed
 *   MultitoneInstall.mount(el, {flasher | flasherEl, cleared, worker, midi, confirm})
 * The checks need multitone-fw.js (MultitoneFw) and multitone-flash.js (MultitoneFlash), loaded first.
 */
"use strict";
(function (root) {
  const RECOVERY_URL = "https://github.com/w0ts/dn2-wishes/blob/main/docs/flashing.md";
  const mods = () => ({ fw: root.MultitoneFw || (typeof require === "function" ? require("./multitone-fw.js") : null),
    fl: root.MultitoneFlash || (typeof require === "function" ? require("./multitone-flash.js") : null) });
  const same = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]);

  /** check 1: the input is Elektron's stock Digitone II OS 1.12 file, by its sha256 */
  function checkStock(bytes, sha) {
    const { fw } = mods();
    if (!bytes || !bytes.length) return ["no file"];
    return sha === fw.C.STOCK_112_SHA256 ? [] : ["this is not Elektron's Digitone II OS 1.12 file (another OS, or a modified file): Multitone is built only from it"];
  }

  /** checks 2 and 3: the built file is a cleared stage-1 build (sha256 on the list), the DN2's update takes it
   *  (packets, checksums), its container is a Digitone II OS 1.12 one, its MAIN OS is a stage 1 (the 'MTKT' kernel
   *  alone), and its sections 2 (bootstrap) and 4 (updater) are byte for byte stock's */
  function checkResult({ stock, result, sha256, cleared }) {
    const { fw, fl } = mods();
    const errors = [];
    const row = (cleared || []).find((b) => b.sha256 === sha256);
    if (!row) errors.push("its sha256 is not a cleared Multitone build's (multitone.json)");
    const img = fl.checkImage(result);
    if (!img.ok) errors.push("the DN2's update would refuse it: " + img.errors.join("; "));
    const r = fw.checkFirmware(result), s = fw.checkFirmware(stock);
    if (!r.ok) errors.push("its container: " + r.errors.join("; "));
    if (r.bytes) {
      const st = fw.stage1Info(r.bytes);
      if (!st.ok) errors.push("not a Multitone stage 1: " + st.why);
      for (const [id, what] of [[2, "the bootstrap (section 2)"], [4, "the updater (section 4)"]]) {
        if (!s.bytes || !same(fw.sectionBytes(r.bytes, id), fw.sectionBytes(s.bytes, id))) errors.push(`${what} is not stock 1.12's, byte for byte`);
      }
    }
    return errors;
  }

  const HTML = `
<ol class="steps">
 <li><b>Stock OS 1.12</b> <span class="mono">.syx</span>
  <div class="row"><button type="button" data-r="choose">Choose…</button><span class="note" data-r="sname">not chosen</span></div>
  <p class="note" data-r="scheck"></p><input type="file" accept=".syx" data-r="file" hidden></li>
 <li><b>Build</b>
  <div class="row"><button type="button" class="primary" data-r="build" disabled>Build</button><span class="tag" data-r="bstate"></span></div>
  <p class="note" data-r="release"></p>
  <pre class="log" data-r="log" hidden></pre>
  <p class="note" data-r="rcheck"></p></li>
 <li><b>Flash</b></li>
</ol>`;

  /** the page: opts.flasher (a mounted MultitoneFlash the result goes to) or opts.flasherEl (where one mounts), opts.cleared (multitone.json's rows, newest first),
   *  opts.worker (the build worker's URL, default "install-worker.js"), opts.midi (passed to the flasher) */
  function mount(el, opts = {}) {
    const { fw, fl } = mods();
    const doc = el.ownerDocument, win = doc.defaultView;
    const cleared = opts.cleared || [];
    const newest = cleared[0] || null;
    el.innerHTML = HTML;
    const r = (n) => el.querySelector(`[data-r="${n}"]`);
    const S = { stock: null, stockOk: false, result: null, building: false, worker: null };
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const hex = async (b) => [...new Uint8Array(await win.crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
    const log = (t) => { const l = r("log"); l.hidden = false; l.textContent += t + "\n"; l.scrollTop = l.scrollHeight; };
    // the page's own flasher (opts.flasher), else one of the installer's own in opts.flasherEl (no picker, no +Drive)
    const flasher = opts.flasher || fl.mount(opts.flasherEl, {
      midi: opts.midi, connection: opts.connection, pick: false, flags: { drive: false },
      stage1: (sha) => cleared.some((b) => b.sha256 === sha),
      confirm: opts.confirm,
    });
    r("release").innerHTML = newest
      ? `Multitone ${esc(newest.version || "")}: the build must come out as <span class="mono">${esc(newest.sha256.slice(0, 16))}…</span>, the cleared file.`
      : "<b>No cleared Multitone build yet.</b>";
    const draw = () => { r("build").disabled = !newest || !S.stockOk || S.building; r("choose").disabled = S.building; };

    async function setStock(bytes, name) {
      S.stock = bytes; S.result = null;
      r("sname").textContent = `${name} · ${bytes.length.toLocaleString("en-US")} bytes`;
      const errors = checkStock(bytes, await hex(bytes));
      S.stockOk = !errors.length;
      r("scheck").className = "note " + (S.stockOk ? "ok" : "bad");
      r("scheck").textContent = S.stockOk ? "Elektron's Digitone II OS 1.12: checked (sha256)." : "Not used: " + errors.join("; ") + ".";
      draw();
      return errors;
    }
    /** checks 2 and 3 on a built file; when they pass, the flasher gets it */
    async function takeResult(bytes) {
      const sha = await hex(bytes);
      const errors = checkResult({ stock: S.stock, result: bytes, sha256: sha, cleared });
      r("rcheck").className = "note " + (errors.length ? "bad" : "ok");
      r("rcheck").textContent = errors.length ? "Not flashed: " + errors.join("; ") + "."
        : "Built: the cleared Multitone file (sha256), a stage 1, bootstrap and updater untouched. Flash it below.";
      if (!errors.length) { S.result = bytes; await flasher.setImage(bytes, `Multitone_${(newest && newest.version) || "stage1"}.syx`); }
      return errors;
    }
    r("choose").onclick = () => r("file").click();
    r("file").onchange = async () => {
      const f = r("file").files[0];
      if (f) await setStock(new Uint8Array(await f.arrayBuffer()), f.name);
    };
    r("build").onclick = () => {
      if (!newest || !S.stockOk || S.building) return;
      S.building = true; draw();
      r("bstate").className = "tag"; r("bstate").textContent = "building";
      r("log").textContent = "";
      S.worker = S.worker || new win.Worker(opts.worker || "install-worker.js");
      S.worker.onmessage = async (e) => {
        const d = e.data;
        if (d.log) { log(d.log); return; }
        S.building = false; draw();
        if (d.error) { r("bstate").className = "tag err"; r("bstate").textContent = "stopped"; log("stopped: " + d.error); return; }
        r("bstate").className = "tag accent"; r("bstate").textContent = "built";
        await takeResult(new Uint8Array(d.done));
      };
      S.worker.postMessage({ zip: newest.zip, zipSha: newest.zipSha, modVersion: newest.version, dn2Sha: fw.C.STOCK_112_SHA256,
        stock: S.stock.slice() });
    };
    draw();
    return { setStock, takeResult, flasher, RECOVERY_URL };
  }

  const api = { checkStock, checkResult, mount, RECOVERY_URL };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.MultitoneInstall = api;
})(typeof self !== "undefined" ? self : this);
