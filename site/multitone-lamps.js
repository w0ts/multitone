/* SPDX-License-Identifier: AGPL-3.0-or-later
 * multitone-lamps.js: Wishes 2.0 lamps over Wishes' sample link (7D 01), shared by the manager's Lamps tab
 * (site/parts/lamps.html) and any host that installs a release's lamps (dn2-wishes' builder page, site/wishes-lamps.js).
 * The commands and the lamp file are Wishes' (dn2-wishes docs/design/dsp-load/plugins.md 3.2 and 4; csrc/sampler/lamps.c
 * and lib.c; tools/dn2lamps.py is the same client on the command line). Nothing here opens a port.
 *
 *   DN2Lamps                      the lamp file and LAMPS STATUS parsers (also the global DN2Lamps in a page)
 *   createLink({send})            a sample-link client on a host's port: {call, transfer, receive}
 *   readStatus(link)              LAMPS STATUS: {sum, recs} (every lamp the last power-on read)
 *   plan(sum, recs, release)      what installing RELEASE's lamps takes (pure)
 *   apply(link, p, files, hooks)  runs a plan: deletes, sends, LAMP ORDER (ours first)
 *   verify(sum, recs, release)    after the restart: one row a lamp of the release
 *   byAbi(rows)                   a host's release list ([{release, lamp_abi, lamps}], newest first) -> Map ABI -> [release]
 *   groups(recs, byAbi, here)     the Lamps tab's groups: one a lamp ABI, HERE's first (pure)
 *   releaseFor(rows, want)        the release row whose lamps a slot takes: by its version, else by its lamp ABI (pure)
 *
 * Several slots may run different Wishes versions, each with its own lamp ABI (the User, 2026-12-25: "we will for sure
 * have 1.0 and 1.1 version when we build 2.1"): the library holds the lamps of each, and a Wishes loads only those of
 * its own lamp ABI. A lamp of another ABI is normal (state 11, 10 on 2.0.0: "for another Wishes"), never an error, and installing a
 * release replaces only its own lamps (the same id and the same ABI).
 *
 * A lamp is read at power-on only, so a release's lamps are installed with the DN2 restarted before (STATUS then lists
 * every lamp in the library) and after (the lamps sent are read). An unfinished send leaves nothing: lib.c writes the
 * library entry last, at END, and a new BEGIN replaces an open one (2026-12-20, read in lib.c w_begin / cmd 20).
 */
"use strict";
(function (root) {
  /* Lamp files and LAMPS STATUS replies, as dn2-wishes' dnfw.waverider.lamp and csrc/sampler/lamps.c define them (all
   * little-endian). Kept free of the page so a check can run it alone. */
  const DN2Lamps = (() => {
    const C = { STATUS: 84, ORDER: 85, BEGIN: 18, WRITE: 19, END: 20, DELETE: 22, FMT: 0x4C, MAGIC: 0x504D4C57,
      HDR: 64, FILE_MAX: 0x200000 };         // lamps.c LAMP_BIG_MAX (Wishes 2.2: 2 MiB, a big lamp read in pieces; 128 KiB before)
    const STATE = ["accepted", "accepted, some genies refused", "the +Drive refused the read", "not a lamp file",
      "a CRC failed", "built for another base", "too large", "a lib it needs is missing", "not read",
      "a lamp with this id is in already", "for another Wishes", "for another Wishes"];
    // 10 (2.0.0) and 11 (2.1 on, LS_OTHER "for another Wishes version"): a lamp of another lamp ABI, another slot's
    // Wishes' (normal, never an error; dn2-wishes claude/abiref, csrc/sampler/lamps.c)
    const other = (s) => s === 10 || s === 11;
    /** a lamp's version (+16 in the file, +6 in a LAMPS STATUS record). From 2.1 an ABI lamp's is its lamp ABI and a
     *  build (u16 major, u8 minor, u8 build: "1.1.0"; abiref's lamps.c); a keyed lamp's and 2.0.0's 0.x: u16.u16 */
    const lampVersion = (p, o, abi) => (abi && u16(p, o) >= 1 ? `${u16(p, o)}.${p[o + 2]}.${p[o + 3]}` : `${u16(p, o)}.${u16(p, o + 2)}`);
    const CRC = (() => { const t = new Uint32Array(256);
      for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
      return t; })();
    function crc32(b) { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
    const u16 = (p, o) => p[o] | p[o + 1] << 8;
    const u32 = (p, o) => (p[o] | p[o + 1] << 8 | p[o + 2] << 16 | p[o + 3] << 24) >>> 0;
    const text = (p, o, n) => { let s = ""; for (let i = 0; i < n && p[o + i]; i++) s += String.fromCharCode(p[o + i]); return s; };
    const hex = (v) => "0x" + (v >>> 0).toString(16).padStart(8, "0");
    /** "X.Y" of a lamp ABI word (major << 16 | minor), null for 0 */
    const abiText = (v) => (v >>> 0) ? `${v >>> 16}.${v & 0xFFFF}` : null;
    /** a lamp needing lamp ABI NEED ("X.Y") loads on a base of lamp ABI HAVE: the same ABI exactly (the User, 2026-12-25:
     *  "refuse. wrong abi": from Wishes 2.1 a lamp of another ABI is OTHER VERSION; 2.0.0, ABI 1.0, is the only earlier
     *  one, so the exact rule and its "same major, a minor up to the base's" agree on every released Wishes) */
    function fits(need, have) {
      if (!need || !have) return false;
      const [a, b] = need.split(".").map(Number), [c, d] = have.split(".").map(Number);
      return a === c && b === d;
    }
    /** a lamp file's bytes -> {id, name, version, key, abi, genies} or {bad: why}: the checks the Digitone II makes first.
     *  Format 1: a keyed lamp (key: the base it was built for, abi null). Format 2 (Wishes 2.0, lamp ABI 1.0): an ABI
     *  lamp, key 0, abi "X.Y" from +40: it loads on every base of that major whose minor is at least its own */
    function read(b) {
      if (b.length > C.FILE_MAX) return { bad: `too large (${b.length} bytes, ${C.FILE_MAX} at most)` };
      const fmt = b.length >= C.HDR ? u16(b, 4) : 0;
      if (b.length < C.HDR || u32(b, 0) !== C.MAGIC || (fmt !== 1 && fmt !== 2) || u16(b, 6) !== C.HDR) return { bad: "not a lamp file" };
      if (fmt === 2 && (u32(b, 36) !== 0 || !u32(b, 40))) return { bad: "not a lamp file (an ABI lamp names no base key, and the ABI it needs)" };
      if (u32(b, 44) !== b.length) return { bad: `cut short or padded (the header says ${u32(b, 44)} bytes, the file has ${b.length})` };
      if (crc32(b.subarray(0, 52)) !== u32(b, 52)) return { bad: "the header's CRC failed" };
      if (crc32(b.subarray(C.HDR)) !== u32(b, 48)) return { bad: "the body's CRC failed" };
      const abi = fmt === 2 ? abiText(u32(b, 40)) : null;
      return { id: text(b, 8, 8), version: lampVersion(b, 16, abi), name: text(b, 20, 12), key: u32(b, 36),
        abi, libs: b[33], entries: u16(b, 34) };
    }
    /** (Wishes 2.1, the User 2026-12-26: see what is in a lamp before installing it) a lamp file's bytes (read() passed)
     *  -> its descriptions in the file's order: [{kind: "insert" | "machine" | "wide machine", type, name, word}], the
     *  name as the Digitone II shows it (dn2-wishes dnfw.waverider.lamp.contents and lampgen.c lg_desc read them alike:
     *  a machine's 6 bytes at 65, a class 3 or wide machine's 6 at 8, an insert's 4 at 8, printable ASCII up to the
     *  first other byte); a wide machine's number (its last 4 bytes) in word. [] when an entry lies outside the file */
    const DKIND = { 1: "insert", 2: "machine", 3: "machine", 4: "wide machine" };
    function contents(b) {
      const libs = b[33], n = u16(b, 34), out = [];
      for (let k = 0; k < n; k++) {
        const e = C.HDR + 12 * libs + 24 * k;
        if (e + 24 > b.length) return [];
        const off = u32(b, e + 8), len = u32(b, e + 12);
        if (off + len > b.length) return [];
        if (b[e] !== 2 || len < 8) continue;
        const r = b.subarray(off, off + len), cls = r[4];
        const [at, w] = cls === 2 ? [65, 6] : cls === 3 || cls === 4 ? [8, 6] : [8, 4];
        let name = "";
        for (let i = 0; i < w && at + i < r.length; i++) { const c = r[at + i]; if (c < 0x20 || c >= 0x7F) break; name += String.fromCharCode(c); }
        out.push({ kind: DKIND[cls] || `class ${cls}`, type: r[5], name, word: cls === 4 && len >= 28 ? u32(r, len - 4) : 0 });
      }
      return out;
    }
    /** LAMPS STATUS op 0 -> the summary */
    function summary(p) {
      const s = { key: u32(p, 0), lamps: p[8], units: p[9], lib: u32(p, 10), format: p.length > 14 ? p[14] : 1,
        now: p.length > 15 ? p[15] : p[8], abi: null };
      if (s.format >= 2 && p.length >= 20) { const v = u32(p, 16); s.abi = `${v >>> 16}.${v & 0xFFFF}`; }
      return s;
    }
    /** LAMPS STATUS op 1 I -> lamp I's record */
    function record(p) {
      const abi = p.length >= 52 ? abiText(u32(p, 48)) : null;      // (Wishes 2.0: the lamp ABI it needs; null: a keyed lamp)
      return { k: u16(p, 0), state: p[2], genies: p[3], in: p[4], libs: p[5], version: lampVersion(p, 6, abi),
        order: u32(p, 12), id: text(p, 16, 8), name: text(p, 24, 12), key: u32(p, 36), bytes: u32(p, 40), mask: u32(p, 44), abi };
    }
    /** LAMPS STATUS op 3 I G -> lamp I's genies from G (Wishes 2.0 on; dn2-wishes docs/design/dsp-load/plugins.md 3.4). The
     * reply: format, the lamp's genies, G, m (0..8), then 18 bytes a genie: its entry in the lamp file, kind (1 insert,
     * 2 and 3 machine, 4 wide machine, 0 no description: dn2-wishes lampgen.c), state (0 in, 1 refused at power-on, 2 in but its description refused), why,
     * pool (0 not in the pool, 1 copying in, 2 live, 3 refused by the plan: POOL FULL, 0xFF refused at power-on), type,
     * and its name (12 bytes). Ask again from G + 8 while G + 8 < the lamp's genies. */
    const KIND = ["no description", "insert", "machine", "machine", "wide machine"];   // (the class of its description, as DKIND)
    const WHY = ["", "its entry is outside the file or its CRC failed", "its unit record does not check", "a relocation failed",
      "an earlier lamp has this machine", "no room in the library", "its description does not check",
      "its machine or place is taken"];
    const POOL = ["not loaded", "loading", "loaded", "POOL FULL"];
    function genies(p) {
      const out = { format: p[0], total: p[1], first: p[2], list: [] };
      for (let j = 0; j < p[3] && 4 + 18 * (j + 1) <= p.length; j++) {
        const o = 4 + 18 * j, state = p[o + 2], why = WHY[p[o + 3]] || (p[o + 3] ? `reason ${p[o + 3]}` : "");
        const stateText = state === 0 ? "in" : state === 2 ? `in, its description refused${why ? `: ${why}` : ""}` : `refused${why ? `: ${why}` : ""}`;
        out.list.push({ entry: p[o], kind: KIND[p[o + 1]] || `kind ${p[o + 1]}`, state, stateText,
          pool: p[o + 4] === 0xFF ? "" : POOL[p[o + 4]] || "", type: p[o + 5], name: text(p, o + 6, 12) });
      }
      return out;
    }
    /** LAMPS STATUS op 2 I -> its libs: [{name, major, minor, missing}] */
    function libs(p) {
      const out = [];
      for (let j = 0; j < p[0]; j++) { const o = 1 + 13 * j; out.push({ name: text(p, o, 8), major: u16(p, o + 8), minor: u16(p, o + 10), missing: p[o + 12] === 1 }); }
      return out;
    }
    function stateText(s) { return STATE[s] || `state ${s}`; }
    const le16 = (v) => [v & 255, (v >>> 8) & 255];
    const le32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
    /** BEGIN's payload for a lamp: its bytes as the length, the lamp format, folder 0, rate 0, the name */
    function begin(n, name) {
      const nm = [...String(name).toUpperCase().slice(0, 35)].map((ch) => { const c = ch.charCodeAt(0); return c >= 32 && c < 127 ? c : 63; });
      return [...le32(n), C.FMT, 0, ...le32(0), ...nm];
    }
    function adler(b) { let a = 1, h = 0; for (let i = 0; i < b.length; i++) { a = (a + b[i]) % 65521; h = (h + a) % 65521; } return ((h << 16) | a) >>> 0; }
    return { C, read, contents, fits, other, abiText, summary, record, libs, genies, stateText, begin, adler, crc32, hex, le16, le32 };
  })();

  // -- Wishes' sample link (7D 01): the framing of site/parts/samples.html's DN2.request / DN2.parse --
  const LINK = { HEADER: [0xF0, 0x00, 0x20, 0x3C, 0x7D, 0x01],
    STATUS: ["ok", "refused", "unknown command", "the +Drive refused the write"] };
  function pack7(data) {
    const out = [];
    for (let i = 0; i < data.length; i += 7) {
      const g = data.slice(i, i + 7);
      let h = 0;
      g.forEach((b, k) => { if (b & 0x80) h |= 1 << (6 - k); });
      out.push(h, ...Array.from(g, (b) => b & 0x7F));
    }
    return out;
  }
  function unpack7(data) {
    const out = [];
    for (let i = 0; i < data.length;) {
      const h = data[i++];
      for (let k = 1; k < 8 && i < data.length; k++) out.push(data[i++] | ((h << k) & 0x80));
    }
    return out;
  }
  function frame(seq, cmd, payload) {
    return Uint8Array.from([...LINK.HEADER, ...pack7([(seq >> 8) & 0xFF, seq & 0xFF, cmd, ...payload]), 0xF7]);
  }
  /** a reply's bytes -> {seq, cmd, status, payload} or null (not the sample link's) */
  function parseReply(sx) {
    const b = Array.from(sx);
    if (b.length < 8 || LINK.HEADER.some((x, k) => b[k] !== x) || b[b.length - 1] !== 0xF7) return null;
    const m = unpack7(b.slice(LINK.HEADER.length, -1));
    return m.length < 4 ? null : { seq: (m[0] << 8) | m[1], cmd: m[2], status: m[3], payload: Uint8Array.from(m.slice(4)) };
  }
  class LinkError extends Error {
    constructor(code, message, status) { super(message); this.code = code; this.status = status; }
  }
  /** a sample-link client: SEND(bytes) writes to the DN2's output; the host hands every input message to receive(). One
   *  request at a time. call() rejects with a LinkError: code "timeout" (no answer after TRIES), "device" (a status, its
   *  .status: 1 refused, 2 unknown command, 3 the +Drive refused), "send" (the port refused the message) */
  function createLink({ send, setT = setTimeout, clearT = clearTimeout }) {
    let seq = 0, waiting = null, transferring = 0;
    function receive(bytes) {
      const r = parseReply(bytes);
      if (!r || !waiting || r.seq !== waiting.seq || r.cmd !== (waiting.cmd | 0x80)) return;
      const w = waiting; waiting = null; clearT(w.timer); w.done(r);
    }
    function call(cmd, payload = [], timeout = 3000, tries = 3) {
      return new Promise((resolve, reject) => {
        const go = (left) => {
          seq = ((seq + 1) & 0x7FFF) || 1;
          const s = seq | (transferring ? 0x8000 : 0);           // PAUSE on a transfer's messages (samples.html)
          const timer = setT(() => {
            waiting = null;
            if (left > 1) go(left - 1); else reject(new LinkError("timeout", `no answer to command ${cmd}`));
          }, timeout);
          waiting = { seq: s, cmd, timer, done: (r) => (r.status
            ? reject(new LinkError("device", `command ${cmd}: ${LINK.STATUS[r.status] || `status ${r.status}`}`, r.status))
            : resolve(r)) };
          try { send(frame(s, cmd, payload)); } catch (e) {
            clearT(timer); waiting = null; reject(new LinkError("send", "the MIDI port refused the message"));
          }
        };
        go(tries);
      });
    }
    async function transfer(fn) { transferring++; try { return await fn(); } finally { transferring--; } }
    return { call, transfer, receive };
  }

  const L = DN2Lamps, C = L.C;
  const LIB_LAMPS_MAX = 32;               // lib.c LIB_LAMPS_MAX: lamp entries the +Drive library holds
  const CHUNK = 512;

  /** LAMPS STATUS: op 0 (the summary), then op 1 for every lamp the last power-on read */
  async function readStatus(link) {
    const sum = L.summary((await link.call(C.STATUS, [0])).payload);
    const recs = [];
    for (let i = 0; i < sum.lamps; i++) recs.push(L.record((await link.call(C.STATUS, [1, i])).payload));
    return { sum, recs };
  }

  /** what installing RELEASE ({key, lamps: [{id, name, bytes}] in its order}) takes, from LAMPS STATUS. Pure.
   *  OPTS.other: the lamps are for another Wishes than the one running (a slot's, for its next power-on): the running
   *  one's lamp ABI need not fit them.
   *  -> {error, text} when it cannot start; else
   *  {drop: the release's own lamps already in (its ids, of its ABI or keyed; every one: ours are always sent again, the
   *   record has no CRC to tell them the same),
   *   dead: other lamps built for another base (keyed lamps, refused at power-on): the user is asked, one by one,
   *   others: every other lamp, those of another Wishes' lamp ABI included: kept, asked only when the library has no room,
   *   send: the release's lamps, need: entries to free among dead and others before sending (0: room enough)} */
  function plan(sum, recs, release, opts = {}) {
    if (release.abi) {                 // (Wishes 2.0) ABI lamps: the DN2's lamp ABI (LAMPS STATUS op 0) must fit them
      if (!opts.other && !L.fits(release.abi, sum.abi))
        return { error: "abi", text: sum.abi ? `the Digitone II runs lamp ABI ${sum.abi}, these lamps need ${release.abi}: it does not run a Wishes build they fit` : `the Digitone II's Wishes has no lamp ABI (before 2.0), these lamps need ${release.abi}` };
    } else if (sum.key >>> 0 !== release.key >>> 0)
      return { error: "key", text: `the Digitone II runs base ${L.hex(sum.key)}, these lamps are for ${L.hex(release.key)}: it does not run this Wishes build` };
    if (sum.now !== sum.lamps)
      return { error: "unlisted", text: `${sum.now - sum.lamps} lamp entr${Math.abs(sum.now - sum.lamps) === 1 ? "y" : "ies"} changed since the power-on: restart the Digitone II first` };
    if (release.lamps.length > LIB_LAMPS_MAX)
      return { error: "count", text: `${release.lamps.length} lamps: the library holds ${LIB_LAMPS_MAX}` };
    const ids = new Set(release.lamps.map((l) => l.id));
    // ours: the same id and the same ABI, or the same id keyed (a test build's before 2.0: no ABI Wishes loads it); the
    // same id of another ABI is another Wishes' lamp and stays (2.0's WISHES SYNTH beside 2.1's)
    const ours = (r) => ids.has(r.id) && (release.abi ? r.abi === release.abi || !r.abi : !r.abi);
    const drop = recs.filter(ours);
    const dead = recs.filter((r) => !ours(r) && r.state === 5);    // built for another base
    const others = recs.filter((r) => !ours(r) && r.state !== 5);
    const need = Math.max(0, sum.now - drop.length + release.lamps.length - LIB_LAMPS_MAX);
    return { drop, dead, others, send: release.lamps.slice(), need };
  }

  /** LAMP ORDER after the sends (the User, 2026-12-20: ours first): our lamps 0..n-1 in the release's order; every other
   *  lamp kept whose order is below n moves after them, its rank among the others kept. Pure. -> [{k, order}] to send */
  function orders(sent, kept) {
    const n = sent.length, out = sent.map((s, i) => ({ k: s.k, order: i }));
    const rest = kept.slice().sort((a, b) => a.order - b.order || a.k - b.k);
    if (rest.some((r) => r.order < n)) rest.forEach((r, j) => out.push({ k: r.k, order: n + j }));
    return out.filter((o) => !kept.some((r) => r.k === o.k && r.order === o.order));
  }

  /** one lamp into the library: BEGIN, WRITE in order, END -> its entry k. A refused BEGIN (status 2: no room on the
   *  +Drive, or the library's lamps are full) stops; nothing is kept of a send that does not reach END */
  async function sendOne(link, bytes, name, onBytes) {
    let r;
    try { r = (await link.call(C.BEGIN, L.begin(bytes.length, name), 10000)).payload; } catch (e) {
      if (e.status === 2) throw new LinkError("room", `${name}: the +Drive has no room for it, or its lamp library is full`, 2);
      throw e;
    }
    const k = (r[0] | r[1] << 8 | r[2] << 16 | (r[3] << 24)) >>> 0;
    for (let o = 0; o < bytes.length; o += CHUNK) {
      await link.call(C.WRITE, [...L.le32(o), ...bytes.subarray(o, Math.min(o + CHUNK, bytes.length))], 5000, 1);
      if (onBytes) onBytes(Math.min(o + CHUNK, bytes.length));
    }
    await link.call(C.END, L.le32(L.adler(bytes)), 20000, 1);
    return k;
  }

  const recName = (r) => r.name || r.id || `entry ${r.k}`;

  /** runs plan P: FILES maps a lamp id to its bytes (checked by the host: sha256, header, key). HOOKS: log(text),
   *  ask(text) -> Promise<bool> (one question a lamp not ours), progress(n, total).
   *  -> {deleted: [names], sent: [{id, k}]}; throws a LinkError (code "room" when the library has no room left) */
  async function apply(link, p, files, hooks = {}) {
    const log = hooks.log || (() => {}), ask = hooks.ask || (async () => false), progress = hooks.progress || (() => {});
    const deleted = [], gone = new Set();
    const del = async (r) => { await link.call(C.DELETE, L.le16(r.k)); deleted.push(recName(r)); gone.add(r.k); log(`deleted ${recName(r)} (entry ${r.k})`); };
    for (const r of p.drop) await del(r);
    for (const r of p.dead)
      if (await ask(`The lamp ${recName(r)} (entry ${r.k}) is not part of Wishes and was built for another firmware `
          + `(base ${L.hex(r.key)}): the Digitone II refuses it at power-on. Delete it from the +Drive?`)) await del(r);
    let need = Math.max(0, p.need - p.dead.filter((r) => gone.has(r.k)).length);
    for (const r of p.others) {
      if (need <= 0) break;
      if (await ask(`The lamp library is full: ${need} more entr${need === 1 ? "y is" : "ies are"} needed for Wishes' lamps. `
          + `Delete the lamp ${recName(r)} (entry ${r.k}${r.abi ? `, lamp ABI ${r.abi}` : ""}) from the +Drive to make room?`)) { await del(r); need--; }
    }
    if (need > 0)
      throw new LinkError("room", `the lamp library is full: ${need} more entr${need === 1 ? "y" : "ies"} needed. Nothing was sent; delete lamps you no longer use (the manager's Lamps tab) and install the lamps again`);
    const total = p.send.reduce((a, l) => a + files[l.id].length, 0), sent = [];
    let done = 0;
    progress(0, total);
    await link.transfer(async () => {
      for (const l of p.send) {
        const k = await sendOne(link, files[l.id], l.name || l.id, (n) => progress(done + n, total));
        done += files[l.id].length;
        sent.push({ id: l.id, k });
        log(`sent ${l.name || l.id} (entry ${k}, ${files[l.id].length} bytes)`);
      }
    });
    const kept = [...p.dead, ...p.others].filter((r) => !gone.has(r.k));
    for (const o of orders(sent, kept)) await link.call(C.ORDER, [...L.le16(o.k), ...L.le32(o.order)]);
    return { deleted, sent };
  }

  /** after the restart: one row a lamp of RELEASE -> [{id, name, ok, text}] (ok: accepted, its genies in or some refused) */
  function verify(sum, recs, release) {
    return release.lamps.map((l) => {
      const mine = recs.filter((r) => r.id === l.id);
      const r = mine.find((x) => x.state <= 1 && (release.abi ? x.abi === release.abi : x.key >>> 0 === sum.key >>> 0)) || mine[0];
      if (!r) return { id: l.id, name: l.name || l.id, ok: false, text: "not in the library" };
      return { id: l.id, name: l.name || l.id, ok: r.state <= 1, k: r.k, text: r.state <= 1 ? `${L.stateText(r.state)}, ${r.in} of ${r.genies} genies in` : L.stateText(r.state) };
    });
  }

  // -- the host's releases (Wishes' wishes.json rows: {release, mod_version, lamp_abi, lamps}, newest first) --
  const ABI_RE = /^[1-9]\d*\.\d+$/;
  const hasLamps = (r) => r && ABI_RE.test(String(r.lamp_abi || "")) && Array.isArray(r.lamps) && r.lamps.length > 0;
  /** ROWS -> Map lamp ABI ("X.Y") -> [release, ...] oldest first: which Wishes version needs which lamp ABI */
  function byAbi(rows) {
    const m = new Map();
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!hasLamps(r)) continue;
      const a = String(r.lamp_abi);
      if (!m.has(a)) m.set(a, []);
      m.get(a).unshift(String(r.release));       // (oldest first: "Wishes 2.0.0, 2.0.1")
    }
    return m;
  }
  const abiKey = (a) => { const [x, y] = String(a).split(".").map(Number); return x * 65536 + y; };
  /** "Wishes 2.0.0, 2.0.1" for lamp ABI A, or "" when no release of the list has it */
  function wishesOf(map, a) { const v = map && a ? map.get(a) : null; return v && v.length ? `Wishes ${v.join(", ")}` : ""; }
  /** the Lamps tab's groups of RECS (LAMPS STATUS records): one a lamp ABI, then the keyed lamps (before 2.0). HERE (a
   *  lamp ABI): its group first and marked; the others newest ABI first. Pure.
   *  -> [{abi (null: keyed), title, here, recs}] */
  function groups(recs, map, here) {
    const by = new Map();
    for (const r of recs) { const a = r.abi || null; if (!by.has(a)) by.set(a, []); by.get(a).push(r); }
    const keys = [...by.keys()].sort((a, b) => (a === null) - (b === null) || (b === here) - (a === here) || (a && b ? abiKey(b) - abiKey(a) : 0));
    return keys.map((a) => {
      const w = wishesOf(map, a);
      const title = a === null ? "Keyed lamps (before Wishes 2.0)" : w ? `For ${w} · lamp ABI ${a}` : `Lamp ABI ${a} (no Wishes release listed)`;
      return { abi: a, title, here: !!here && a === here, recs: by.get(a) };
    });
  }
  /** "2.1", "2.1.0" and "2.1.0.0" name one version (a slot's identity drops trailing zeros: MultitoneFw.versionText) */
  const sameVersion = (a, b) => {
    const n = (v) => { const p = String(v).split(".").map(Number); while (p.length > 1 && p[p.length - 1] === 0) p.pop(); return p.join("."); };
    return /^\d+(\.\d+)*$/.test(String(a)) && /^\d+(\.\d+)*$/.test(String(b)) && n(a) === n(b);
  };
  /** the row whose lamps a Wishes takes. WANT: {version (its slot's identity, "2.1"), abi (the running one's)}: the row
   *  of that version (its release or mod_version), else, with no version, the newest row of that lamp ABI.
   *  -> {row} or {error: a plain reason} */
  function releaseFor(rows, want) {
    const list = Array.isArray(rows) ? rows : [];
    if (want.version) {
      const v = String(want.version);
      const row = list.find((r) => r && (sameVersion(r.release, v) || sameVersion(r.mod_version, v)));
      if (!row) return { error: `Wishes ${v} is not a release listed here: no lamps to add` };
      if (!hasLamps(row)) return { error: `Wishes ${v} has no lamps (lamps came with Wishes 2.0)` };
      return { row };
    }
    if (!want.abi) return { error: "this Wishes has no lamp ABI (before 2.0): no lamps to add" };
    const row = list.find((r) => hasLamps(r) && String(r.lamp_abi) === want.abi);
    return row ? { row } : { error: `no Wishes release listed here has lamp ABI ${want.abi}` };
  }

  const api = { DN2Lamps, LIB_LAMPS_MAX, createLink, parseReply, frame, LinkError, readStatus, plan, orders, apply, verify,
    byAbi, wishesOf, groups, releaseFor };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else { root.DN2Lamps = DN2Lamps; root.MultitoneLamps = api; }
})(typeof self !== "undefined" ? self : this);
