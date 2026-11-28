/* SPDX-License-Identifier: AGPL-3.0-or-later
 * multitone-install.js: the installer. Multitone's stage 1 is built in the browser from the user's own Elektron OS
 * 1.12 file (Elektron's OS is never shipped), as Wishes' builder builds Wishes: Pyodide in install-worker.js runs
 * Wishes' dnfw patcher (tools/patcher/dn2patch.py) with the mod list ["multitone"] alone, from the code bundle that
 * multitone.json lists (made by Wishes' scripts/web_bundle.py --multitone). The result is accepted only when its
 * sha256 is a cleared stage-1 build's, then handed to the shared flasher (multitone-flash.js) to be flashed.
 *
 *   MultitoneInstall.checkStock(bytes, sha256)                 -> [] or the reasons the input is not stock 1.12
 *   MultitoneInstall.checkResult({stock, result, sha256, cleared})  -> [] or the reasons the result is not flashed
 *   MultitoneInstall.mount(el, {flasher | flasherEl, cleared, worker, midi, connection, confirm, stock, remember, onState})
 *     -> {setInput, setStock, takeResult, build(), state(), flasher}; stock: {bytes, name} given by the host (its own
 *     stock 1.12, so the user is not asked twice); remember (default true): the file the user picked is kept in IndexedDB
 *     and picked again on the next visit ("Forget this file" drops it); onState({step, ok, text}) on every change: step "stock" | "build" |
 *     "result" | "blocked" (no cleared Multitone build: Build stays off)
 * The checks need multitone-fw.js (MultitoneFw) and multitone-flash.js (MultitoneFlash), loaded first.
 */
"use strict";
(function (root) {
  const RECOVERY_URL = "https://github.com/w0ts/dn2-wishes/blob/main/docs/guides/process/flashing.md";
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


  // -- the input: a .syx, or the published .zip holding exactly one (the User, 2026-11-25: "accept zip and sysex and
  //    validate it is the correct one") --
  const u16 = (b, i) => b[i] | (b[i + 1] << 8);
  const u32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
  /** a zip's entries from its central directory: [{name, method, crc, size, packed, local}] */
  function zipEntries(z) {
    let e = -1;
    for (let i = z.length - 22; i >= Math.max(0, z.length - 22 - 65535); i--) if (u32(z, i) === 0x06054B50) { e = i; break; }
    if (e < 0) throw new Error("not a zip");
    const n = u16(z, e + 10), out = [];
    let at = u32(z, e + 16);
    for (let k = 0; k < n; k++) {
      if (u32(z, at) !== 0x02014B50) throw new Error("a damaged zip");
      const nl = u16(z, at + 28), xl = u16(z, at + 30), cl = u16(z, at + 32);
      out.push({ name: new TextDecoder().decode(z.subarray(at + 46, at + 46 + nl)), method: u16(z, at + 10), crc: u32(z, at + 16),
        packed: u32(z, at + 20), size: u32(z, at + 24), local: u32(z, at + 42) });
      at += 46 + nl + xl + cl;
    }
    return out;
  }
  const isSyx = (name) => /\.syx$/i.test(name) && !/(^|\/)__MACOSX\//.test(name) && !/(^|\/)\._/.test(name);
  /** NAME, BYTES (a .syx or a .zip) -> {name, syx} (the zip's one .syx, its CRC checked); throws "not the right file" reasons */
  async function readInput(name, bytes) {
    if (!/\.zip$/i.test(name) && !(bytes.length > 4 && u32(bytes, 0) === 0x04034B50)) return { name, syx: bytes };
    const syx = zipEntries(bytes).filter((x) => isSyx(x.name));
    if (syx.length !== 1) throw new Error(syx.length ? "more than one .syx in the zip" : "no .syx in the zip");
    const x = syx[0], lo = x.local;
    if (u32(bytes, lo) !== 0x04034B50) throw new Error("a damaged zip");
    const data = bytes.subarray(lo + 30 + u16(bytes, lo + 26) + u16(bytes, lo + 28), lo + 30 + u16(bytes, lo + 26) + u16(bytes, lo + 28) + x.packed);
    let out;
    if (x.method === 0) out = data.slice();
    else if (x.method === 8) {
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      out = new Uint8Array(await new Response(stream).arrayBuffer());
    } else throw new Error("a zip method this page does not read");
    const fw = mods().fw;
    if (out.length !== x.size || fw.crc32(out) !== x.crc) throw new Error("a damaged zip");
    return { name: x.name.split("/").pop(), syx: out };
  }
  /** SYX (its SHA256) -> {kind: "stock" | "stage1" | "wrong", label, row}: stock 1.12 by sha256; a Multitone stage 1 by
   *  structure AND sha256 on CLEARED (multitone.json's rows); anything else is not the right file */
  function classify(syx, sha, cleared) {
    const { fw } = mods();
    if (sha === fw.C.STOCK_112_SHA256) return { kind: "stock", label: "stock 1.12 ✓" };
    const row = (cleared || []).find((b) => b.sha256 === sha);
    const c = fw.checkFirmware(syx);
    if (row && c.bytes && fw.stage1Info(c.bytes).ok) return { kind: "stage1", label: `Multitone stage 1 ${row.version || ""} ✓`.replace("  ", " "), row };
    return { kind: "wrong", label: "not the right file" };
  }

  const HTML = `
<ol class="steps">
 <li><b>Stock file (.syx or .zip)</b>
  <div class="row"><span>Digitone II OS 1.12, or a Multitone stage 1</span><button type="button" data-r="choose">Choose…</button><span class="note" data-r="sname">not chosen</span><span class="tag" data-r="scheck"></span><a href="#" class="note" data-r="forget" hidden>Forget this file</a></div>
  <input type="file" accept=".syx,.zip" data-r="file" hidden></li>
 <li><b>Build</b>
  <div class="row"><button type="button" class="primary" data-r="build" disabled>Build</button><span class="tag" data-r="bstate"></span></div>
  <p class="note" data-r="release"></p>
  <pre class="log" data-r="log" hidden></pre>
  <p class="note" data-r="rcheck"></p></li>
 <li><b>Flash</b></li>
</ol>`;

  // -- the picked file, remembered across visits (IndexedDB, as Wishes' builder keeps its files; a convenience: the page
  //    works without it). Only a file the user picked is kept, never one a host hands over (opts.stock) --
  const DB = "multitone-installer", KEY = "input";
  function idb(win) {
    return new Promise((ok, no) => {
      try {
        const q = win.indexedDB.open(DB, 1);
        q.onupgradeneeded = () => q.result.createObjectStore("files");
        q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error);
      } catch (e) { no(e); }
    });
  }
  async function keep(win, value) {          // value {name, bytes}, or null to forget
    try {
      const db = await idb(win);
      const st = db.transaction("files", "readwrite").objectStore("files");
      if (value) st.put(value, KEY); else st.delete(KEY);
    } catch (_) { /* not kept: the page still works */ }
  }
  async function recallKept(win) {
    try {
      const db = await idb(win);
      return await new Promise((ok) => { const q = db.transaction("files").objectStore("files").get(KEY); q.onsuccess = () => ok(q.result || null); q.onerror = () => ok(null); });
    } catch (_) { return null; }
  }

  /** the page: opts.flasher (a mounted MultitoneFlash the result goes to) or opts.flasherEl (where one mounts), opts.cleared (multitone.json's rows, newest first),
   *  opts.worker (the build worker's URL, default "install-worker.js"), opts.midi (passed to the flasher) */
  function mount(el, opts = {}) {
    const { fw, fl } = mods();
    const doc = el.ownerDocument, win = doc.defaultView;
    const cleared = opts.cleared || [];
    const newest = cleared[0] || null;
    const remember = opts.remember !== false && !!win.indexedDB;   // opts.remember: false keeps nothing
    el.innerHTML = HTML;
    const r = (n) => el.querySelector(`[data-r="${n}"]`);
    const S = { stock: null, stockOk: false, result: null, building: false, worker: null, last: null };
    const say = (step, ok, text) => { S.last = { step, ok, text }; if (opts.onState) { try { opts.onState(S.last); } catch (_) { /* the host's */ } } };
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const hex = async (b) => [...new Uint8Array(await win.crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
    const log = (t) => { const l = r("log"); l.hidden = false; l.textContent += t + "\n"; l.scrollTop = l.scrollHeight; };
    // the page's own flasher (opts.flasher), else one of the installer's own in opts.flasherEl (no picker, no +Drive)
    const flasher = opts.flasher || fl.mount(opts.flasherEl, {
      midi: opts.midi, connection: opts.connection, pick: false, flags: { drive: false, flash: true },
      stage1: (sha) => cleared.some((b) => b.sha256 === sha),
      confirm: opts.confirm,
    });
    r("release").innerHTML = newest
      ? `Multitone ${esc(newest.version || "")}: the build must come out as <span class="mono">${esc(newest.sha256.slice(0, 16))}…</span>, ${newest.local_test ? "the local test file (built from source here, not cleared by a gate)" : "the cleared file"}.`
      : "<b>No cleared Multitone build yet.</b>";
    const draw = () => { r("build").disabled = !newest || !S.stockOk || S.building; r("choose").disabled = S.building; };

    /** a picked .syx or .zip: stock 1.12 (Build opens), a cleared stage 1 (straight to the flasher), or not the right file */
    async function setInput(bytes, name) {
      S.stock = null; S.stockOk = false; S.result = null;
      r("sname").textContent = name;
      r("forget").hidden = false;
      let got;
      try { got = await readInput(name, bytes); } catch (e) { got = null; }
      const c = got ? classify(got.syx, await hex(got.syx), cleared) : { kind: "wrong", label: "not the right file" };
      r("scheck").className = "tag " + (c.kind === "wrong" ? "err" : "accent");
      r("scheck").textContent = c.label;
      if (c.kind === "stock") { S.stock = got.syx; S.stockOk = true; }
      if (c.kind === "stage1") { S.result = got.syx; await flasher.setImage(got.syx, got.name); }
      draw();
      say(c.kind === "stage1" ? "result" : "stock", c.kind !== "wrong", c.label);
      if (c.kind === "stock" && !newest) say("blocked", false, "no cleared Multitone build");
      return c;
    }
    /** (the build input alone: stock 1.12 by sha256) */
    async function setStock(bytes, name) {
      const c = await setInput(bytes, name);
      return c.kind === "stock" ? [] : ["this is not Elektron's Digitone II OS 1.12 file"];
    }
    /** checks 2 and 3 on a built file; when they pass, the flasher gets it */
    async function takeResult(bytes) {
      const sha = await hex(bytes);
      const errors = checkResult({ stock: S.stock, result: bytes, sha256: sha, cleared });
      r("rcheck").className = "note " + (errors.length ? "bad" : "ok");
      r("rcheck").textContent = errors.length ? "not the right file: " + errors.join("; ") : "Multitone stage 1 ✓";
      if (!errors.length) { S.result = bytes; await flasher.setImage(bytes, `Multitone_${(newest && newest.version) || "stage1"}.syx`); }
      say("result", !errors.length, errors.length ? "not the right file" : "Multitone stage 1 ✓");
      return errors;
    }
    r("choose").onclick = () => r("file").click();
    r("file").onchange = async () => {
      const f = r("file").files[0];
      if (!f) return;
      const bytes = new Uint8Array(await f.arrayBuffer());
      const c = await setInput(bytes, f.name);
      if (remember) keep(win, c.kind === "wrong" ? null : { name: f.name, bytes });   // only the right file is kept
    };
    r("forget").onclick = (e) => {
      e.preventDefault();
      if (S.building) return;
      keep(win, null);
      S.stock = null; S.stockOk = false; S.result = null;
      r("sname").textContent = "not chosen"; r("scheck").textContent = ""; r("scheck").className = "tag";
      r("forget").hidden = true; r("file").value = "";
      draw();
    };
    function build() {
      if (!newest || !S.stockOk || S.building) return false;
      S.building = true; draw();
      say("build", true, "building");
      r("bstate").className = "tag"; r("bstate").textContent = "building";
      r("log").textContent = "";
      S.worker = S.worker || new win.Worker(opts.worker || "install-worker.js");
      S.worker.onmessage = async (e) => {
        const d = e.data;
        if ("log" in d) { log(d.log); return; }       // a blank line ("") is a log line too, never the end of the build
        S.building = false; draw();
        if (d.error) { r("bstate").className = "tag err"; r("bstate").textContent = "stopped"; log("stopped: " + d.error); say("build", false, "stopped"); return; }
        r("bstate").className = "tag accent"; r("bstate").textContent = "built";
        say("build", true, "built");
        await takeResult(new Uint8Array(d.done));
      };
      S.worker.onerror = (e) => {                       // the worker itself died (out of memory, a script that did not load)
        S.building = false; S.worker = null; draw();
        r("bstate").className = "tag err"; r("bstate").textContent = "stopped";
        log("stopped: the build's worker stopped: " + ((e && e.message) || "no message (out of memory?)") + ". Reload the page and try again.");
        say("build", false, "stopped");
      };
      S.worker.postMessage({ zip: newest.zip, zipSha: newest.zipSha, modVersion: newest.version, dn2Sha: fw.C.STOCK_112_SHA256,
        stock: S.stock.slice() });
      return true;
    }
    r("build").onclick = build;
    draw();
    if (!newest) say("blocked", false, "no cleared Multitone build");
    if (opts.stock && opts.stock.bytes) setInput(opts.stock.bytes, opts.stock.name || "stock.syx");
    else if (remember) recallKept(win).then((k) => { if (k && k.bytes && !S.stock && !S.result && !S.building) setInput(new Uint8Array(k.bytes), k.name || "firmware.syx"); });
    return { setInput, setStock, takeResult, build, state: () => S.last, flasher, RECOVERY_URL };
  }

  const api = { checkStock, checkResult, readInput, classify, zipEntries, mount, RECOVERY_URL };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.MultitoneInstall = api;
})(typeof self !== "undefined" ? self : this);
