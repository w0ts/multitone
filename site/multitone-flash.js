/* SPDX-License-Identifier: AGPL-3.0-or-later
 * multitone-flash.js: the flasher, one component both sites mount (docs/embedding.md; Wishes' tools/web/wishes-flash.js,
 * renamed, with a panel). Given a .syx, picked here or handed over by the host (Wishes' builder), it offers two targets:
 * (a) Flash: the Digitone II's own USB OS update, sent the way Elektron Transfer sends it (this file's protocol half,
 * below); (b) Send to the +Drive: into a Multitone slot, through multitone-fw.js (docs/protocol-7d03.md).
 * The protocol half also runs under node (scripts/web_flash_check.mjs, test/test_web_flash.py).
 *
 * What it copies, from one recording of Transfer updating a DN2 (2026-11-21, a read-only MIDI capture decoded
 * by scripts/usb_flash_decode.py of branch claude/flash-capture; replayed by scripts/web_flash_check.mjs):
 *   - framing: F0 00 20 3C 10 00 <8-in-7 of body> F7; body = seq:u16 BE, 00 00, opcode, payload.
 *     A reply's body = its own seq:u16, the request's seq:u16, opcode|0x80, payload.
 *   - 0x50 OsUpgradeStart: file size u32 BE, "sysex\0", 0x01 (the DN2 asks UPGRADE OS NOW? itself).
 *     Reply 0xD0: status u8 (0 ok), message string.
 *   - 0x51 OsUpgradeWrite: crc u32 BE, length u32 BE, offset u32 BE, data; 2,048 bytes a chunk, the last
 *     one shorter. The payload is the .syx file's bytes, unchanged.
 *     crc = CRC-32 (reflected, poly 0xEDB88320) with register init 0 and final xor 0xFFFFFFFF, i.e.
 *     zlib.crc32(data, 0xFFFFFFFF), elektroid's crc32(0xffffffff, ...). It is NOT zlib.crc32(data): the
 *     two differ by a constant XOR per length. Check value of "123456789": 0xD202D277.
 *   - Reply 0xD1 after EVERY chunk: next offset u32 BE, status u8 (0 ok, 1 last chunk, 2 bad CRC,
 *     3 error), message string. Transfer never has two writes outstanding; it sends the next one about
 *     5 ms after the reply (recorded: min 0.1, mean 5.1, max 13.2 ms). The last chunk's reply took 1.1 s.
 *   - Transfer sent NO 0x52 OsUpgradeEnd: after status 1 the DN2 asks UPGRADE OS NOW? on its own screen
 *     and the User's YES there is the commit. This code never sends a commit. Its Abort sends
 *     0x52 with one byte 0x00 (cancel, as elkflash documents it); that message is NOT in the recording.
 */
"use strict";
(function (root) {
  const HEADER = [0xF0, 0x00, 0x20, 0x3C, 0x10, 0x00];
  const OP = { PING: 0x01, VERSION: 0x02, START: 0x50, WRITE: 0x51, END: 0x52 };
  const ST = { OK: 0, LAST: 1, BAD_CRC: 2, ERROR: 3 };
  const C = {
    CHUNK: 2048,               // Transfer's and elektroid's chunk
    PACE_MS: 5,                // reply -> next write, Transfer's mean
    PROBE_TIMEOUT_MS: 2000,    // Ping/Version answer in ~1 ms
    START_TIMEOUT_MS: 5000,    // 0xD0 came after 92 ms
    WRITE_TIMEOUT_MS: 3000,    // 0xD1 came after 3.5..5 ms
    LAST_TIMEOUT_MS: 15000,    // the last 0xD1 came after 1,135 ms (the DN2 checks the whole image)
    CANCEL_WAIT_MS: 1000,
    MAX_CRC_RESENDS: 3,        // per chunk
    USB_BUFFER: 0x200000,      // the DN2's receive buffer (docs/usb-upgrade-limit.md)
    USB_PACKET_BYTES: 101,     // decoded bytes per 0x7E data packet
    DEVICE_ID: 0x2B,           // the file-API product id of the Digitone II (docs/midi-rpc.md)
    TRANSPORT_ID: 0x15,        // .syx byte 4 for the Digitone II
    STREAM_ID: 0x10,           // .syx header byte 8 for the Digitone II ("Incompatible OS" otherwise)
    OS_VERSION: "1.12",
  };

  // -- bytes --
  function encode87(src) {
    const out = [];
    for (let j = 0; j < src.length; j += 7) {
      let acc = 0;
      const n = Math.min(7, src.length - j);
      for (let k = 0; k < 7; k++) { acc <<= 1; if (k < n && (src[j + k] & 0x80)) acc |= 1; }
      out.push(acc);
      for (let k = 0; k < n; k++) out.push(src[j + k] & 0x7F);
    }
    return out;
  }
  function decode87(src) {
    const out = [];
    for (let i = 0; i < src.length; i += 8) {
      const acc = src[i];
      for (let k = 0; k < 7 && i + 1 + k < src.length; k++) out.push(src[i + 1 + k] | ((acc & (1 << (6 - k))) ? 0x80 : 0));
    }
    return Uint8Array.from(out);
  }
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  /** Transfer's chunk CRC: register init 0, final xor 0xFFFFFFFF (zlib.crc32(data, 0xFFFFFFFF)). */
  function crc32(data, start = 0, end = data.length) {
    let c = 0;
    for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ data[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function be32(n) { return [(n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF]; }
  function rd32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
  function cstr(b, o) { let s = ""; for (let i = o; i < b.length && b[i]; i++) s += String.fromCharCode(b[i]); return s; }

  /** One RPC request: F0 00 20 3C 10 00 <encode87(seq, 00 00, op, payload)> F7. */
  function rpc(seq, op, payload = []) {
    const body = [(seq >> 8) & 0xFF, seq & 0xFF, 0, 0, op];
    for (let i = 0; i < payload.length; i++) body.push(payload[i]);
    return Uint8Array.from([...HEADER, ...encode87(body), 0xF7]);
  }
  /** -> {seq, ref, op, payload} for an Elektron RPC message, else null. ref: the request's seq in a reply. */
  function parse(raw) {
    if (!raw || raw.length < HEADER.length + 2 || raw[raw.length - 1] !== 0xF7) return null;
    for (let i = 0; i < HEADER.length; i++) if (raw[i] !== HEADER[i]) return null;
    const body = decode87(raw.subarray(HEADER.length, raw.length - 1));
    if (body.length < 5) return null;
    return { seq: (body[0] << 8) | body[1], ref: (body[2] << 8) | body[3], op: body[4], payload: body.subarray(5) };
  }
  function startPayload(size) { return [...be32(size), 0x73, 0x79, 0x73, 0x65, 0x78, 0x00, 0x01]; }   // "sysex\0", ask on the DN2
  function chunkLength(size, off) { return Math.min(C.CHUNK, size - off); }
  /** The 0x51 message for the chunk at OFF of SYX. */
  function writeMessage(seq, syx, off) {
    const len = chunkLength(syx.length, off);
    const head = [...be32(crc32(syx, off, off + len)), ...be32(len), ...be32(off)];
    const payload = new Uint8Array(12 + len);
    payload.set(head, 0);
    payload.set(syx.subarray(off, off + len), 12);
    return rpc(seq, OP.WRITE, payload);
  }
  function cancelMessage(seq) { return rpc(seq, OP.END, [0x00]); }
  function parseStatus(p) { return { status: p.length ? p[0] : -1, text: cstr(p, 1) }; }
  function parseWriteReply(p) {
    if (p.length < 5) return null;
    return { next: rd32(p, 0), status: p[4], text: cstr(p, 5) };
  }
  function parsePing(p) {
    if (p.length < 2) return null;
    const n = p[1], ops = Array.from(p.subarray(2, 2 + n));
    return { id: p[0], ops, name: cstr(p, 2 + n) };
  }
  function parseVersion(p) {
    const build = cstr(p, 0);
    return { build, version: cstr(p, build.length + 1) };
  }

  // -- the checks --
  /** The Digitone II OS file, packet by packet: header, data packets in order with good checksums, trailer,
   *  and the 2 MiB receive limit. -> {ok, errors, packets, usbBytes, size} */
  function checkImage(syx) {
    const errors = [];
    const res = { ok: false, errors, packets: 0, usbBytes: 0, size: syx ? syx.length : 0 };
    if (!syx || !syx.length) { errors.push("no file"); return res; }
    const msgs = [];
    for (let i = 0; i < syx.length;) {
      if (syx[i] !== 0xF0) { errors.push(`byte ${i} is not the start of a SysEx message`); return res; }
      let j = i + 1;
      while (j < syx.length && syx[j] !== 0xF7) { if (syx[j] & 0x80) break; j++; }
      if (j >= syx.length || syx[j] !== 0xF7) { errors.push(`the message at byte ${i} has no end`); return res; }
      msgs.push([i, j + 1]);
      i = j + 1;
    }
    const m = (k) => syx.subarray(msgs[k][0], msgs[k][1]);
    const ctl = (b, kind) => b.length === 16 && b[1] === 0x00 && b[2] === 0x20 && b[3] === 0x3C && b[5] === 0x00 && b[6] === 0x7F && b[7] === kind;
    if (msgs.length < 3) { errors.push("too few messages for an OS file"); return res; }
    const head = m(0), tail = m(msgs.length - 1);
    if (!ctl(head, 1)) { errors.push("the first message is not an OS-file header"); return res; }
    if (!ctl(tail, 2)) errors.push("the last message is not an OS-file trailer");
    if (head[4] !== C.TRANSPORT_ID || head[8] !== C.STREAM_ID) errors.push("not a Digitone II OS file (another product's)");
    const three = (b, o) => (b[o] << 14) | (b[o + 1] << 7) | b[o + 2];
    const base = head[8], seq0 = three(head, 9), count = three(head, 12);
    const n = msgs.length - 2;
    if (count !== n) errors.push(`the header announces ${count} data packets, the file has ${n}`);
    if (!errors.length && (three(tail, 9) !== seq0 || three(tail, 12) !== count)) errors.push("header and trailer disagree");
    for (let k = 1; k <= n && errors.length < 5; k++) {
      const b = m(k);
      if (b.length !== 128 || b[4] !== head[4] || b[6] !== 0x7E) { errors.push(`packet ${k} is not a data packet`); continue; }
      if (three(b, 7) !== ((seq0 + k - 1) & 0x1FFFFF)) errors.push(`packet ${k} is out of order`);
      let acc = 0;
      for (let i = 0; i < 119; i++) acc += b[7 + i] ^ ((base + i) & 0xFF);
      if (((base + acc) & 0x7F) !== b[126]) errors.push(`packet ${k} has a bad checksum`);
    }
    res.packets = n;
    res.usbBytes = n * C.USB_PACKET_BYTES;
    if (res.usbBytes > C.USB_BUFFER) errors.push(`the image decodes to ${res.usbBytes} bytes, over the DN2's 2 MiB receive buffer (${C.USB_BUFFER})`);
    res.ok = !errors.length;
    return res;
  }
  /** The instrument on the port: a Digitone II on OS 1.12 that takes the OS update opcodes. */
  function checkDevice(ping, ver) {
    const errors = [];
    if (!ping) errors.push("no Ping answer");
    else {
      if (ping.id !== C.DEVICE_ID || !/^Digitone II\b/.test(ping.name)) errors.push(`not a Digitone II (id 0x${ping.id.toString(16)}, "${ping.name}")`);
      for (const op of [OP.START, OP.WRITE, OP.END]) if (!ping.ops.includes(op)) errors.push(`the device does not list opcode 0x${op.toString(16)}`);
    }
    if (!ver) errors.push("no SoftwareVersion answer");
    else if (ver.version !== C.OS_VERSION) errors.push(`the DN2 runs OS ${ver.version || "?"}; this page flashes only from OS ${C.OS_VERSION}`);
    return { ok: !errors.length, errors };
  }

  /** Reassembles SysEx messages from MIDI bytes (Chrome delivers whole messages; this also takes pieces). */
  function assembler() {
    let buf = null;
    return (bytes) => {
      const out = [];
      for (const b of bytes) {
        if (b >= 0xF8) continue;
        if (b === 0xF0) buf = [b];
        else if (buf) { buf.push(b); if (b === 0xF7) { if (buf.length > 2) out.push(Uint8Array.from(buf)); buf = null; } }
      }
      return out;
    };
  }

  class FlashError extends Error {
    constructor(code, message, info = {}) { super(message); this.code = code; Object.assign(this, info); }
  }

  /** The session. opts: send(bytes) (one SysEx message), log(text), progress(done, total),
   *  seq(op) -> u16 (default: a counter), paceMs and the *_TIMEOUT_MS of C, setTimeout/clearTimeout.
   *  Feed every incoming MIDI message to receive(). */
  function createFlasher(opts) {
    const o = Object.assign({}, C, opts);
    const tm = root.MultitoneFw && root.MultitoneFw.timers ? root.MultitoneFw.timers() : null;   // a hidden tab keeps pace
    const setT = o.setTimeout || (tm ? tm.setTimeout : (f, ms) => setTimeout(f, ms));
    const clearT = o.clearTimeout || (tm ? tm.clearTimeout : (t) => clearTimeout(t));
    const log = o.log || (() => {});
    const progress = o.progress || (() => {});
    let counter = (Math.random() * 0xFFFF) | 0;      // ids from a random start: pages on one DN2 never share them
    const nextSeq = o.seq || (() => { counter = (counter + 1) & 0xFFFF; return counter; });
    const feed = assembler();
    let pending = null;        // {seq, op, resolve, reject, timer}
    let state = "idle";        // idle, probing, ready, starting, writing, confirm, cancelled, failed, lost
    let abortWanted = false;

    function sleep(ms) { return ms > 0 ? new Promise(r => setT(r, ms)) : Promise.resolve(); }
    function settle(fn, v) {
      const p = pending; if (!p) return;
      pending = null; clearT(p.timer); fn === "ok" ? p.resolve(v) : p.reject(v);
    }
    function request(op, payload, timeoutMs, raw) {
      if (pending) return Promise.reject(new FlashError("busy", "a request is already waiting"));
      const seq = nextSeq(op);
      const msg = raw ? raw(seq) : rpc(seq, op, payload);
      return new Promise((resolve, reject) => {
        pending = { seq, op, resolve, reject,
          timer: setT(() => settle("no", new FlashError("timeout", `no answer to 0x${op.toString(16)} in ${timeoutMs} ms`)), timeoutMs) };
        try { o.send(msg); } catch (e) { settle("no", new FlashError("send", "the MIDI port refused the message: " + (e && e.message || e))); }
      });
    }
    function receive(bytes) {
      for (const raw of feed(bytes)) {
        const r = parse(raw);
        if (!r) { log(`ignored a message that is not an Elektron RPC (${raw.length} B)`); continue; }
        if (raw.length === 885) log("a reply of exactly 885 bytes: another application may hold the port (docs/midi-rpc.md)");
        if (pending && r.op === (pending.op | 0x80) && r.ref === pending.seq) settle("ok", r);
        else if (r.op & 0x80) log(`ignored a reply 0x${r.op.toString(16)} to request ${r.ref} (not this page's)`);
      }
    }
    async function probe() {
      state = "probing";
      try {
        const p = parsePing((await request(OP.PING, [], o.PROBE_TIMEOUT_MS)).payload);
        const v = parseVersion((await request(OP.VERSION, [], o.PROBE_TIMEOUT_MS)).payload);
        const chk = checkDevice(p, v);
        state = chk.ok ? "ready" : "idle";
        return { ping: p, version: v, ...chk };
      } catch (e) { state = "idle"; throw e; }
    }
    async function cancel(why) {
      log(`cancelling: 0x52 00 (${why})`);
      try {
        const r = await request(OP.END, null, o.CANCEL_WAIT_MS, cancelMessage);
        log(`cancel answered: ${Array.from(r.payload).map(b => b.toString(16).padStart(2, "0")).join(" ")}`);
      } catch (e) { log(`cancel: ${e.message}`); }
    }
    function stopIfAborted() { if (abortWanted) throw new FlashError("aborted", "stopped by the Abort button"); }

    /** Sends SYX. Resolves {state: "confirm"} once the DN2 took the last chunk (it then asks UPGRADE OS NOW?).
     *  Rejects with a FlashError; before that point every failure after the start sends the cancel. */
    async function flash(syx) {
      if (!(syx instanceof Uint8Array)) throw new FlashError("input", "no image");
      if (!["idle", "ready"].includes(state)) throw new FlashError("state", `cannot start while ${state}`);
      abortWanted = false;
      const img = checkImage(syx);
      if (!img.ok) throw new FlashError("image", "the file failed its checks: " + img.errors.join("; "));
      const dev = await probe();            // Ping and SoftwareVersion must answer, right before the start
      if (!dev.ok) throw new FlashError("device", dev.errors.join("; "));
      stopIfAborted();
      const size = syx.length;
      state = "starting";
      let started = false;
      try {
        const s = parseStatus((await request(OP.START, startPayload(size), o.START_TIMEOUT_MS)).payload);
        started = true;
        if (s.status !== 0) throw new FlashError("start", `the DN2 refused the update (status ${s.status}${s.text ? ": " + s.text : ""})`);
        state = "writing";
        log(`OsUpgradeStart accepted; ${Math.ceil(size / o.CHUNK)} chunks of ${o.CHUNK} B`);
        let off = 0, resends = 0;
        for (;;) {
          stopIfAborted();
          const len = chunkLength(size, off), last = off + len === size;
          const r = await request(OP.WRITE, null, last ? o.LAST_TIMEOUT_MS : o.WRITE_TIMEOUT_MS, (seq) => writeMessage(seq, syx, off));
          const w = parseWriteReply(r.payload);
          if (!w) throw new FlashError("reply", "a 0xD1 reply too short to read");
          if (w.status === ST.LAST) {
            if (!last || w.next !== size) throw new FlashError("reply", `the DN2 said "last chunk" at offset ${w.next} of ${size}`);
            progress(size, size);
            state = "confirm";
            log("the DN2 took the whole file; it now asks UPGRADE OS NOW? on its own screen");
            return { state };
          }
          if (w.status === ST.BAD_CRC) {
            if (++resends > o.MAX_CRC_RESENDS) throw new FlashError("crc", `bad CRC at offset ${off} more than ${o.MAX_CRC_RESENDS} times`);
            if (w.next > off) throw new FlashError("reply", `bad CRC but the DN2 asks for offset ${w.next}, past ${off}`);
            log(`bad CRC at offset ${off}: resending from ${w.next} (${resends}/${o.MAX_CRC_RESENDS})`);
            off = w.next;
          } else if (w.status === ST.OK) {
            if (w.next !== off + len || last) throw new FlashError("reply", `the DN2 asks for offset ${w.next} after the chunk at ${off} (+${len})${last ? ", after the last chunk" : ""}`);
            off = w.next; resends = 0;
          } else {
            throw new FlashError("device", `the DN2 stopped the update (status ${w.status}${w.text ? ": " + w.text : ""})`);
          }
          progress(off, size);
          await sleep(o.paceMs !== undefined ? o.paceMs : o.PACE_MS);
        }
      } catch (e) {
        const err = e instanceof FlashError ? e : new FlashError("internal", String(e && e.message || e));
        if (state !== "lost") {
          if (started || state === "starting") await cancel(err.message);
          state = err.code === "aborted" ? "cancelled" : "failed";
        }
        throw err;
      }
    }
    /** The Abort button: before the last chunk is taken, stops and sends the cancel. After it, no message:
     *  the User answers NO on the DN2. -> true when the cancel will be sent. */
    function abort() {
      if (!["probing", "starting", "writing"].includes(state)) return false;
      abortWanted = true;
      settle("no", new FlashError("aborted", "stopped by the Abort button"));
      return true;
    }
    /** The port went away: nothing more can be sent. */
    function portLost() {
      const was = state;
      if (["probing", "starting", "writing"].includes(state)) state = "lost";
      settle("no", new FlashError("lost", "the MIDI port disconnected"));
      return was;
    }
    return { probe, flash, abort, portLost, receive, get state() { return state; } };
  }


  // -- what may be flashed, and the defaults (the User, 2026-11-25: "we only allow to flash multitone and wishes to
  //    flash, other firmware must go on drive+"; the defaults: Multitone's proposal) --

  /** Is SYX a Multitone stage 1 the site has cleared? -> {ok, structural, listed, why}. The structure (multitone-fw.js
   *  stage1Info: stock 1.12's MAIN OS plus an area with the 'MTKT' kernel CODE chunk at 0x47F00000, at most its 'MTDB' debug chunk and its 'MTSV' services chunk (0x47EF0000), and no other CODE
   *  chunk) gives the message; the gate is the sha256 on the host's list of cleared stage-1 builds (Multitone's site:
   *  multitone.json; an empty list refuses everything). */
  function stage1Of(fw, syx, sha, listed) {
    if (!fw) return { ok: false, structural: false, listed: false, why: "multitone-fw.js is not loaded" };
    const c = fw.checkFirmware(syx);
    if (!c.bytes) return { ok: false, structural: false, listed: false, why: c.errors.join("; ") };
    const s = fw.stage1Info(c.bytes);
    const on = !!(s.ok && listed && listed(sha));
    return { ok: on, structural: s.ok, listed: on, buildId: s.buildId, why: s.ok && !on ? "a Multitone stage 1 that is not on the list of cleared builds" : s.why };
  }

  const TEXT = {
    only: "Only Multitone (stage 1) is flashed, with the Installer. Every other firmware, Wishes included, goes to the +Drive.",
    installer: "Multitone (stage 1): installed with the Installer, not from here.",
    guest: "Multitone is protecting the flash: OS updates are refused while a firmware from the +Drive runs. To replace Multitone itself, switch the DN2 off, hold STOP, switch it on (1.12 + Multitone), then flash.",
    replace: "This replaces Multitone in the DN2's flash. The DN2 will boot this firmware directly: no firmware list, no STOP recovery. Your firmwares on the +Drive stay and come back when you reinstall Multitone. To keep Multitone, choose Send to +Drive.",
    stage1: "Updating Multitone (stage 1).",
    stage1Unlisted: "This is a Multitone stage 1, but not one on the list of cleared builds: it is not flashed from here.",
    noMultitone: "Send to the +Drive needs Multitone on the Digitone II, and this one does not answer Multitone's receiver. Install Multitone first (the Installer page): then every other firmware lives on the +Drive.",
  };

  /** The rules as one function. kind: "stage1" | "wishes" | "other" | null (no file); mt: null (not connected yet),
   *  {present: false} (no 7D 03 INFO answer), {present: true, guest} (INFO answered; guest: booted from a slot);
   *  drive: target (b) offered by the host. -> {flash, drive, target, warning, confirm, why} */
  function policy(kind, mt, drive = true, flash = true) {
    // (the User, 2026-11-25: "we dont offer to flash wishes, only to drive+") only a stage 1 is flashed, and only where
    // the host offers Flash (the Installer); a stage 1 is never stored on the +Drive
    const flashable = flash && kind === "stage1";
    const p = { flash: flashable, drive, target: "flash", warning: "", confirm: kind === "stage1" ? "stage1" : "plain", why: "" };
    if (kind && !flashable) p.why = kind === "stage1" ? "installer" : "only";
    if (kind === "stage1") p.drive = false;
    if (mt && !mt.present) p.drive = false;
    if (mt && mt.present && mt.guest) { p.flash = false; p.warning = "guest"; }
    p.target = !flash || (p.drive && (!flashable || (mt && mt.present))) ? "drive" : "flash";
    return p;
  }

  // -- the panel: mount(el, opts) builds the flasher in EL: a .syx (picked here, or handed over by the host with
  //    setImage), then one of two targets. (a) Flash: the stock OS update above, only for Multitone's stage 1 or a
  //    Wishes build. (b) Send to the +Drive: Multitone's firmware receiver (multitone-fw.js, its own panel, mounted
  //    inside this one), into a slot. The host gives the MIDI access, the page header and the style.
  const DN2_PORT = /Digitone (II|OB)\b/i;              // the Digitone II's MIDI ports, Overbridge's ("Digitone OB") included
  const PANEL_CSS = `
.mfl p { margin: var(--sp-2, 8px) 0 0; }
.mfl .mfl-file { display: grid; grid-template-columns: 1fr auto; gap: var(--sp-1, 4px) var(--sp-3, 12px); align-items: center; background: var(--bg);
  border: 1px solid var(--line); border-left: 3px solid var(--s3); padding: var(--sp-2, 8px) var(--sp-3, 12px); }
.mfl .mfl-file small { color: var(--dim); grid-column: 1 / -1; overflow-wrap: anywhere; font-size: var(--fs-2, 14px); }
.mfl input[type=file] { display: none; }
.mfl .mfl-targets { display: flex; flex-wrap: wrap; gap: var(--sp-2, 8px) var(--sp-4, 16px); margin: var(--sp-3, 12px) 0 0; }
.mfl .mfl-targets label.off { opacity: .5; }
.mfl .mfl-bar { display: grid; grid-template-columns: 120px 1fr; gap: 2px var(--sp-3, 12px); align-items: center; margin: var(--sp-2, 8px) 0; }
.mfl .mfl-bar b { font-size: var(--fs-1, 13px); font-weight: 400; text-transform: uppercase; color: var(--dim); }
.mfl .mfl-track { height: 6px; background: var(--s3); overflow: hidden; } .mfl .mfl-fill { height: 100%; width: 0; background: var(--accent); }
.mfl .mfl-fig { grid-column: 2; color: var(--text); font: var(--fs-1, 13px) var(--font-mono, monospace); }
.mfl .mfl-msg:empty, .mfl .mfl-log:empty, .mfl .mfl-check:empty, .mfl .mfl-warn:empty { display: none; }
.mfl .mfl-log { font: var(--fs-1, 13px)/1.5 var(--font-mono, monospace); color: var(--dim); white-space: pre-wrap; max-height: 160px; overflow: auto;
  margin-top: var(--sp-2, 8px); background: var(--bg); border: 1px solid var(--line); padding: var(--sp-2, 8px); }
.mfl [hidden], .mfl .tag:empty { display: none !important; }
@media (max-width: 560px) { .mfl .mfl-bar { grid-template-columns: 1fr; } .mfl .mfl-fig { grid-column: 1; } }`;
  const PANEL_HTML = `
<label class="mfl-file" data-r="filebox"><span><b>Firmware</b> <span class="mono">.syx</span></span>
 <button type="button" data-r="choose">Choose…</button><small data-r="fname">not chosen</small><input type="file" accept=".syx" data-r="file"></label>
<p class="note mfl-check" data-r="check"></p>
<div class="row"><button type="button" class="quiet" data-r="connect">Connect to the Digitone II</button><span class="tag" data-r="dev">not connected</span><span class="tag" data-r="mt"></span></div>
<div class="mfl-targets" role="radiogroup" aria-label="Target" data-r="targets">
 <label class="check" data-r="tFlashBox"><input type="radio" name="mfl-target" value="flash" data-r="tFlash" checked> <b>Flash</b></label>
 <label class="check" data-r="tDriveBox"><input type="radio" name="mfl-target" value="drive" data-r="tDrive"> <b>Send to the +Drive</b></label>
</div>
<p class="note" data-r="why"></p>
<div data-r="flash">
 <div class="mfl-warn" data-r="warn"></div>
 <div class="checks"><label class="check" title="The +Drive and the projects are backed up.&#10;Stable power: the DN2 on its own power supply, the computer on mains or charged, set not to sleep.&#10;A DIN MIDI cable and Elektron's stock OS 1.12 .syx are at hand (the recovery route if the new OS does not start).&#10;I will answer UPGRADE OS NOW? on the DN2 myself, and leave the cable and this tab alone until it has restarted."><input type="checkbox" data-r="risk"> I understand the risks</label></div>
 <div class="row"><button type="button" class="primary" data-r="go" disabled>Flash…</button><button type="button" data-r="abort" disabled>Abort</button><span class="tag" data-r="state"></span></div>
 <div class="mfl-bar" data-r="bar" hidden><b>sent</b><div class="mfl-track"><div class="mfl-fill" data-r="fill"></div></div><span class="mfl-fig" data-r="fig"></span></div>
 <div class="mfl-msg" data-r="msg"></div>
 <pre class="mfl-log" data-r="log"></pre>
</div>
<div data-r="drive" hidden>
 <div data-r="fwPanel"></div>
</div>`;

  /** -> {setImage(bytes, name), target(name), connect(), state(), destroy(), busy}. opts: midi (a MIDIAccess with
   *  SysEx, or () -> Promise<MIDIAccess>), flags {drive: true} (false: no target (b)), pick (true: a Choose button),
   *  fw (MultitoneFw; default the page's), verify(bytes, sha256) -> Promise<boolean | string>: true (or the build's
   *  name) when the bytes are a Wishes build this host lets be flashed, stage1(sha256) -> true for a cleared stage-1
   *  build (the host's list), known(sha256) -> a name for a file the host lists, connection (a MultitoneMidi: it connects,
   *  this panel follows it, no Connect button), busy() -> true while the host uses
   *  the port, confirm(text), log(text). */
  function mount(el, opts = {}) {
    const doc = el.ownerDocument, win = doc.defaultView;
    const flags = Object.assign({ drive: true, flash: true }, opts.flags || {});
    const fw = opts.fw || win.MultitoneFw || null;
    const ask = opts.confirm || ((t) => win.confirm(t));
    const plog = opts.log || (() => {});
    if (!doc.getElementById("multitone-flash-css")) {
      const st = doc.createElement("style");
      st.id = "multitone-flash-css"; st.textContent = PANEL_CSS;
      doc.head.appendChild(st);
    }
    el.classList.add("mfl");
    el.innerHTML = PANEL_HTML;
    const r = (n) => el.querySelector(`[data-r="${n}"]`);
    const S = { bytes: null, name: "", img: null, kind: null, label: "", access: null, input: null, output: null, flasher: null,
      dev: null, mt: null, busy: false, fwPanel: null, target: "flash", chosen: false };
    const fmt = (n) => Number(n).toLocaleString("en-US");
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const log = (t) => { const l = r("log"); l.textContent += new Date().toISOString().slice(11, 23) + " " + t + "\n"; l.scrollTop = l.scrollHeight; plog(t); };
    const msg = (cls, html) => { r("msg").innerHTML = html ? `<p class="msg ${cls}">${html}</p>` : ""; };
    const dev = (cls, text) => { r("dev").className = "tag " + (cls || ""); r("dev").textContent = text; };
    // the bar (the User, 2026-12-05: as clear as Wishes' builder): share, bytes, time left; then what the DN2 does
    const pg = { t0: 0 };
    const progress = (n, total) => {
      if (n === 0) pg.t0 = performance.now();
      const s = (performance.now() - pg.t0) / 1000;
      r("bar").hidden = false; r("fill").style.width = (100 * n / total).toFixed(1) + "%";
      const left = n > 0 && n < total ? Math.max(1, Math.round(s * (total - n) / n)) : null;
      r("fig").textContent = n < total ? `${Math.floor(100 * n / total)} % · ${fmt(n)} of ${fmt(total)} bytes${left ? ` · about ${left} s left` : ""} · keep the DN2 connected`
        : `all ${fmt(total)} bytes sent in ${Math.round(s)} s · wait for the DN2, do not switch it off`;
    };
    const driveOffered = flags.drive && !!fw;

    if (opts.pick === false) r("filebox").hidden = true;
    const conn = opts.connection || null;          // a MultitoneMidi connection: it connects; this panel follows it
    if (conn) r("connect").hidden = true;
    if (!driveOffered) r("tDriveBox").hidden = true;
    const flashOffered = flags.flash !== false;           // false: no Flash target (the manager's Firmwares tab)
    if (!flashOffered) r("tFlashBox").hidden = true;
    // the manager's Firmwares tab (no Flash target): only the slot panel shows, with its own Install box; the
    // flasher's file box and target choice would repeat it (the User, 2026-11-26)
    if (!flashOffered) { r("filebox").hidden = true; r("check").hidden = true; r("targets").hidden = true; }

    async function access() {
      if (S.access) return S.access;
      S.access = conn ? await conn.access() : typeof opts.midi === "function" ? await opts.midi() : opts.midi || await win.navigator.requestMIDIAccess({ sysex: true });
      S.access.addEventListener("statechange", onState);
      return S.access;
    }
    const onMessage = (e) => {
      const b = e.data;
      if (S.flasher && b && b.length > 6 && b[4] === 0x10 && b[5] === 0x00) S.flasher.receive(b);   // the OS update's RPC only
    };
    function ports(a) {
      if (conn && conn.ports) {
        const { input, output } = conn.ports;
        if (S.input !== input) { if (S.input) S.input.removeEventListener("midimessage", onMessage); S.input = input; S.input.addEventListener("midimessage", onMessage); }
        S.output = output;
        return "";
      }
      const dn2 = (m) => [...m.values()].filter((p) => DN2_PORT.test(p.name || "") && p.state === "connected");
      const ins = dn2(a.inputs), outs = dn2(a.outputs);
      if (ins.length !== 1 || outs.length !== 1) return `${ins.length} Digitone input(s), ${outs.length} output(s)`;
      if (S.input !== ins[0]) {
        if (S.input) S.input.removeEventListener("midimessage", onMessage);
        S.input = ins[0];
        S.input.addEventListener("midimessage", onMessage);
      }
      S.output = outs[0];
      return "";
    }
    function onState(e) {
      const p = e.port;
      if (!p || p.state !== "disconnected" || (p !== S.input && p !== S.output)) return;
      if (S.flasher && S.flasher.state === "confirm") log("the DN2's USB port went away: expected once it installs the OS and restarts");
      else if (S.flasher && S.busy) { log("the USB port went away during the transfer"); S.flasher.portLost(); }
      if (S.input) S.input.removeEventListener("midimessage", onMessage);
      S.input = S.output = null; S.dev = null; S.mt = null;
      dev("", "not connected"); r("mt").textContent = "";
      draw();
    }
    const hostBusy = opts.busy || (() => false);         // the host's own use of the port (the manager's jobs)
    const fwBusy = () => !!(S.fwPanel && S.fwPanel.busy) || hostBusy();
    const rules = () => policy(S.kind, S.mt, driveOffered, flashOffered);

    function draw() {
      const p = rules();
      if (!S.chosen || (S.target === "flash" && !p.flash && p.drive) || (S.target === "drive" && !p.drive)) S.target = p.target;
      const drive = S.target === "drive";
      r("tFlash").checked = !drive; r("tDrive").checked = drive;
      r("tDriveBox").classList.toggle("off", !p.drive);
      r("tFlashBox").classList.toggle("off", !p.flash);
      const only = S.unlisted ? TEXT.stage1Unlisted + " " + TEXT.only : TEXT.only;
      r("why").textContent = p.why === "installer" ? TEXT.installer
        : !drive && !p.flash && p.why === "only" ? only
        : S.mt && !S.mt.present && driveOffered ? TEXT.noMultitone : "";
      const warn = p.warning ? TEXT[p.warning] : (!p.flash && p.why === "only" ? only : "");
      r("warn").innerHTML = warn ? `<p class="msg ${p.warning === "guest" ? "err" : "warn"}"><b>Multitone</b>${esc(warn)}</p>` : "";
      if (S.kind === "stage1" && !p.warning) r("warn").innerHTML = `<p class="msg ok"><b>Multitone</b>${esc(TEXT.stage1)}</p>`;
      r("flash").hidden = drive || !flashOffered;
      r("drive").hidden = !drive;
      const ticked = r("risk").checked;
      r("connect").disabled = S.busy || fwBusy();
      r("go").disabled = S.busy || fwBusy() || !p.flash || !(S.img && S.img.ok) || !(S.dev && S.dev.ok) || !ticked;
      r("abort").disabled = !S.busy;
      r("choose").disabled = S.busy || fwBusy();
      r("tFlash").disabled = S.busy || fwBusy();
      r("tDrive").disabled = S.busy || fwBusy() || !p.drive;
      if (drive && (S.access || S.chosen)) mountDrive();   // (MIDI is asked for only once there is a reason)
      if (S.fwPanel) S.fwPanel.redraw();
    }

    /** the image: checked as an OS file, classified (stage 1, a Wishes build, other), handed to the slot panel */
    async function setImage(bytes, name) {
      S.bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      S.name = String(name || "firmware.syx");
      S.img = checkImage(S.bytes);
      S.kind = null; S.label = "";
      r("fname").textContent = `${S.name} · ${fmt(S.bytes.length)} bytes`;
      let sha = "";
      try {
        const h = await win.crypto.subtle.digest("SHA-256", S.bytes);
        sha = [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
      } catch (_) { sha = ""; }
      let wishes = false;
      try { wishes = opts.verify ? await opts.verify(S.bytes, sha) : false; } catch (_) { wishes = false; }
      const st = stage1Of(fw, S.bytes, sha, opts.stage1);
      S.kind = st.ok ? "stage1" : wishes && !st.structural ? "wishes" : "other";
      S.unlisted = !!(st.structural && !st.ok);
      S.label = S.kind === "stage1" ? `Multitone (stage 1, build ${(st.buildId >>> 0).toString(16).padStart(8, "0")})`
        : S.kind === "wishes" ? (typeof wishes === "string" ? wishes : "a Wishes build")
        : st.structural ? "a Multitone stage 1 not on the cleared list"
        : fw && sha === fw.C.STOCK_112_SHA256 ? "Elektron's Digitone II OS 1.12" : (opts.known ? opts.known(sha) || "" : "");
      r("check").className = "note mfl-check " + (!S.img.ok ? "bad" : S.kind !== "other" ? "ok" : "");
      r("check").innerHTML = (!S.img.ok ? "Not an OS file the DN2's update takes: " + esc(S.img.errors.join("; ")) + "."
        : `${fmt(S.bytes.length)} bytes, ${fmt(S.img.packets)} packets in order, ${fmt(S.img.usbBytes)} of ${fmt(C.USB_BUFFER)} bytes of the DN2's receive buffer.`)
        + (S.label ? ` This is ${esc(S.label)}.` : " Not one this page knows.")
        + (S.kind === "other" ? " It can go to the +Drive only." : "");
      S.chosen = false;
      if (S.fwPanel) S.fwPanel.setFile({ name: S.name, size: S.bytes.length, arrayBuffer: async () => S.bytes.slice().buffer });
      draw();
      return { ok: S.img.ok, kind: S.kind, packets: S.img.packets, errors: S.img.errors };
    }
    r("choose").onclick = () => r("file").click();
    r("file").onchange = async () => {
      const f = r("file").files[0];
      if (!f) return;
      try { await setImage(new Uint8Array(await f.arrayBuffer()), f.name); } catch (e) { r("check").textContent = "The file could not be read."; }
    };

    let mounting = null;
    function mountDrive() {
      if (S.fwPanel || mounting || !fw) return mounting;
      mounting = (async () => {
        try {
          S.fwPanel = fw.mount(r("fwPanel"), await access(), {
            busy: () => S.busy || hostBusy(), onBusy: () => draw(), log: plog, known: opts.known, confirm: opts.confirm,
          });
          if (S.bytes) S.fwPanel.setFile({ name: S.name, size: S.bytes.length, arrayBuffer: async () => S.bytes.slice().buffer });
          if (S.mt && S.mt.present) S.fwPanel.detect();
        } catch (e) {
          r("fwPanel").textContent = "MIDI: " + (e && e.message || e);
        }
        draw();
      })();
      return mounting;
    }
    function target(name) {
      const p = rules();
      if (name === "drive" && !p.drive) return false;
      S.target = name === "drive" ? "drive" : "flash";
      S.chosen = true;
      draw();
      return true;
    }
    r("tFlash").onchange = () => target("flash");
    r("tDrive").onchange = () => target("drive");
    r("risk").onchange = draw;

    /** Multitone's receiver (7D 03 INFO): null (no answer: no Multitone), else {guest} */
    async function multitone() {
      if (!fw || !S.output || !S.input) return null;
      const out = S.output, inp = S.input;           // (the port may go while INFO waits: a DN2 restarting)
      const m = fw.createManager({ send: (b) => out.send(b), INFO_TIMEOUT_MS: 1500 });
      const listen = (e) => { const b = e.data; if (b && b.length > 6 && b[4] === 0x7D && b[5] === 0x03) m.receive(b); };
      inp.addEventListener("midimessage", listen);
      try { return { guest: !!(await m.info(1)).bootedAsGuest }; } catch (_) { return null; } finally { inp.removeEventListener("midimessage", listen); }
    }
    let connecting = null;                           // one connect at a time: a second request waits for the first
    function connect() {
      if (!connecting) connecting = connectOnce().finally(() => { connecting = null; });
      return connecting;
    }
    async function connectOnce() {
      if (S.busy || fwBusy()) return;
      // after a flash the DN2 asks UPGRADE OS NOW? and answers nothing until it has restarted: the flash's outcome stays
      // on screen, and a probe that gets no answer then says so in the tags only (the User, 2026-11-27)
      const after = S.waitRestart;
      if (!after) msg("", "");
      S.dev = null; S.mt = null; r("mt").textContent = ""; dev("", "connecting");
      let a;
      try { a = await access(); } catch (e) { dev("err", "no MIDI access"); msg("err", "The browser refused MIDI access with SysEx: " + esc(e && e.message || e) + ". Allow it for this site and try again."); draw(); return; }
      const why = ports(a);
      if (why) { dev("err", "no single Digitone II"); msg("err", esc(why)); draw(); return; }
      if (!S.flasher || S.flasherPort !== S.output) {   // one session a port: its outstanding request keeps its reply
        S.flasher = createFlasher({ send: (b) => S.output.send(b), log, progress });
        S.flasherPort = S.output;
      }
      try {
        const d = await S.flasher.probe();
        S.dev = d;
        const what = `${d.ping.name || "?"} · OS ${d.version.version || "?"} (build ${d.version.build || "?"})`;
        dev(d.ok ? "accent" : "err", what);
        if (after) { S.waitRestart = false; log("the DN2 answers again: " + what); msg("ok", "The DN2 answers again: " + esc(what) + "."); }
        if (!d.ok) msg("err", "Not flashed from here: " + esc(d.errors.join("; ")) + ".");
      } catch (e) {
        if (after) dev("", "waiting for the DN2 to restart");
        else { dev("err", "no answer"); msg("err", "No answer: " + esc(e.message)); }
      }
      const mt = await multitone();
      S.mt = mt ? { present: true, guest: mt.guest } : { present: false };
      r("mt").className = "tag " + (mt ? "accent" : "");
      r("mt").textContent = !mt ? "no Multitone" : mt.guest ? "Multitone: a firmware from the +Drive runs" : "Multitone answers";
      S.chosen = false;
      draw();
      if (S.fwPanel && mt) S.fwPanel.detect();
    }
    r("connect").onclick = connect;
    if (conn) conn.on((s) => {
      if (s.connected) { if (!S.busy) connect(); return; }
      if (S.flasher && S.busy) S.flasher.portLost();
      if (S.input) S.input.removeEventListener("midimessage", onMessage);
      S.input = S.output = null; S.dev = null; S.mt = null; S.chosen = false;
      dev("", "not connected"); r("mt").textContent = "";
      draw();
    });

    r("go").onclick = async () => {
      const p = rules();
      if (S.busy || fwBusy() || !p.flash || !S.flasher || !(S.dev && S.dev.ok) || !(S.img && S.img.ok)) return;
      const bytes = S.bytes;
      const head = p.confirm === "stage1" ? TEXT.stage1 + "\n\n" : p.confirm === "replace" ? TEXT.replace + "\n\n" : "";
      if (!ask(`${head}Flash ${S.name} (${S.label}, ${fmt(bytes.length)} bytes) to the Digitone II now?\n\n`
        + "When all of it is sent, the DN2 asks UPGRADE OS NOW? on its own screen: YES installs it, NO keeps the current OS. Do not switch it off or unplug it while it installs.")) return;
      S.busy = true; S.waitRestart = false; msg("", ""); r("log").textContent = ""; progress(0, bytes.length);
      r("state").className = "tag"; r("state").textContent = "sending";
      draw();
      let wake = null;
      try { wake = win.navigator.wakeLock ? await win.navigator.wakeLock.request("screen") : null; } catch (_) { wake = null; }
      try {
        await S.flasher.flash(bytes);
        S.waitRestart = true;
        r("state").className = "tag accent"; r("state").textContent = "answer on the DN2";
        msg("ok", `All ${fmt(bytes.length)} bytes sent and accepted. <b>The Digitone II now asks UPGRADE OS NOW? on its own screen.</b> YES installs it; NO keeps the current OS. After YES, do not switch it off or unplug it: it writes the OS and restarts by itself (its USB port disappears then; that is expected).`);
      } catch (e) {
        r("state").className = "tag err"; r("state").textContent = "stopped";
        const why = e.code === "lost" ? "The USB port disappeared before the end." : e.code === "aborted" ? "Stopped by Abort; the DN2 was told to cancel." : "Stopped: " + esc(e.message) + ".";
        msg("err", `${why} Nothing was written to the DN2's flash (it writes only after its own UPGRADE OS NOW? YES). Switch the DN2 off and on before trying again.`);
        log("stopped: " + e.message);
      } finally {
        S.busy = false;
        try { if (wake) await wake.release(); } catch (_) { /* the screen lock ends with the page anyway */ }
        S.dev = null; dev("", "connect again for another run");
        draw();
      }
    };
    r("abort").onclick = () => { if (S.busy && S.flasher && S.flasher.abort()) log("Abort pressed"); };
    const unload = (e) => { if (S.busy) { e.preventDefault(); e.returnValue = ""; } };
    win.addEventListener("beforeunload", unload);
    function destroy() {
      if (S.fwPanel) S.fwPanel.destroy();
      if (S.input) S.input.removeEventListener("midimessage", onMessage);
      if (S.access) S.access.removeEventListener("statechange", onState);
      win.removeEventListener("beforeunload", unload);
      el.innerHTML = ""; el.classList.remove("mfl");
    }
    draw();
    return { setImage, target, connect, destroy, state: () => ({ kind: S.kind, mt: S.mt, target: S.target, rules: rules(), dev: !!(S.dev && S.dev.ok) }),
      get busy() { return S.busy || fwBusy(); } };
  }

  const api = { C, OP, ST, encode87, decode87, crc32, rpc, parse, startPayload, chunkLength, writeMessage, cancelMessage,
    parseStatus, parseWriteReply, parsePing, parseVersion, checkImage, checkDevice, assembler, createFlasher, FlashError, mount, policy, stage1Of, TEXT };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.MultitoneFlash = api;
})(typeof self !== "undefined" ? self : this);
