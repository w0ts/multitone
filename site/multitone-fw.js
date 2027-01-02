/* SPDX-License-Identifier: AGPL-3.0-or-later
 * multitone-fw.js: the firmware manager for Multitone, one self-contained module (Wishes' tools/web/wishes-multitone.js,
 * renamed, with the protocol-2 patch). It stores a firmware's OS container in one of Multitone's slots on the +Drive,
 * for stage 1 to boot, picks the slot stage 1 boots, forgets a slot, and lists them. It speaks protocol 1 to 4 (4: the
 * install checks, docs/protocol-7d03.md 2.8: format v2 only, the reason words, the same checks run here before sending).
 *
 * THE PROTOCOL IS docs/protocol-7d03.md (frames, commands 1-9, replies, slot formats v1 and v2); this summary only
 * points there. The DN2's side is csrc/multitone/guestrx.c in the Wishes repository (github.com/w0ts/dn2-wishes), in
 * Wishes and (protocol 3) in stage 1 itself; paths below (csrc/multitone/..., scripts/mt_slot.py, scripts/mt_cli.py,
 * src/dnfw/...) are that repository's.
 *
 *   request  F0 00 20 3C 7D 03 <8-in-7 of: u16 seq, u8 cmd, args> F7
 *   reply    F0 00 20 3C 7D 03 <8-in-7 of: u16 seq, u8 cmd|0x80, u8 status, data> F7
 *   1 INFO    -> u32 proto, receiving, its slot, next offset, the root's pick, pending, tries, booted as a guest, slots,
 *             the healthy report's state and calls (protocol 2), the root's flags (protocol 3)
 *   2 BEGIN   u32 slot, u32 length, u32 CRC-32, u32 base (0x0112; BEGIN2 0x0111 too), 32 B name (the slot's header is zeroed first)
 *   3 WRITE   u32 offset, one 512 B sector (the last: the rest), in order -> u32 next
 *   4 END     -> u32 the CRC-32 read back (every sector read back, then the header written, last)
 *   5 PICK    u32 slot (0: none)     6 FORGET u32 slot     7 SLOT u32 slot -> the header's 64 B (protocol 2: 128 B)
 *   8 BEGIN2  (protocol 2) as BEGIN, then u32 img_len, img_crc, nranges, 4 x (off, len, crc): a slot in format v2
 *             (struct mt1_slot2: the MAIN OS stored unpacked, then the container's other bytes)
 *   9 ROUTE   (protocol 3) u32 flags: bit 0 into the root's flags (1 the route without the reset, 0 the reset route);
 *             never sent to a receiver below protocol 3
 *  11 LOCK    (protocol 5) u32 kind (0 sound, 1 kit, 2 project), u32 state, u32 bank, u32 count, count x u32 n ->
 *             u32 count, count x u8 item: stock's own protection SET (never a toggle), answered by the UI task
 *  12 ERASE   (protocol 6) u32 op, u32 target, u32 plan id, u32 confirm -> u32 reason: SCHEDULES an erase (a request
 *             record); stage 1 runs it at the next power-on. 13 ERASE STATUS -> 96 B. SLOT gains u32 part (1: the
 *             slot's MTID identity record). INFO words 12..15. Never sent below protocol 6 (the ERASE section below).
 * Status: 0 ok, 1 refused, 2 unknown command, 3 a +Drive error, 4 no +Drive, ERASE MOD DATA running, or stage 1 held.
 *
 * The container is the .syx decoded (Elektron's 126-byte packets, 8-in-7), from its ELE3 magic to the end of the
 * stream, exactly as stage 1 reads it from the slot (format v1). To a receiver of protocol 2 the page sends format v2
 * instead: the MAIN OS unpacked here, with stage 1's own bounds (mainOs: stage1.c main_os; depack: depack.S, step for
 * step), then the container's other bytes; stage 1 then reads and checks it and unpacks nothing at power-on.
 * mount(panelEl, midi, opts) builds the whole panel (its DOM, its CSS) inside panelEl and uses the MIDIAccess it is
 * given; no globals but MultitoneFw. manager.html mounts it in its Firmware tab (manager/main.js). The protocol half
 * also runs under node (scripts/web_mt_check.mjs, test/test_web_mt.py).
 */
"use strict";
(function (root) {
  const HEADER = [0xF0, 0x00, 0x20, 0x3C, 0x7D, 0x03];
  const CMD = { INFO: 1, BEGIN: 2, WRITE: 3, END: 4, PICK: 5, FORGET: 6, SLOT: 7, BEGIN2: 8, ROUTE: 9, RESTART: 10, LOCK: 11, ERASE: 12, ERASE_STATUS: 13, NOTE: 14, SIDECAR: 16 };
  const STATUS = { 0: "ok", 1: "refused", 2: "unknown command", 3: "a +Drive error", 4: "no +Drive, ERASE MOD DATA running, or stage 1 held",
    5: "ROUTE: the jump needs a stage 1 that decides early; nothing written" };
  // Digiwerk (registry number 7) takes RESTART, an install (BEGIN, BEGIN2, WRITE, END), FORGET, ERASE (not CANCEL), ROUTE and LOCK with 0
  // (unlock) over USB only after a YES to FIRMWARE CONTROL? on the Digitone II. Without it they are answered with status 1 and no data. Its
  // remote control puts the question, on the channel 7D 01 (elekloader examples/multitone-dn2/allow.c and remote-dn2). CONFIRM's last byte
  // says which: 0 REMOTE CONTROL? (the keys: a YES to it allows none of these), 2 FIRMWARE CONTROL?; the answer's second byte is 2 while it holds
  const REMOTE = { CHANNEL: 1, ARM: 41, ASK: 0, CONFIRM: 1, WORD: [0x41, 0x52, 0x4D, 0x21], FIRMWARE: 2, REFUSED: 4, BUSY: 5, OFF: 7 };
  const ALLOW_TEXT = {
    press: "Press YES on the Digitone II. It asks: FIRMWARE CONTROL?",
    setting: "This firmware does not allow it yet. On the Digitone II set SETTINGS > PERSONALIZE > USB REMOTE to KEYS, go back to the main screen and try again here",
    home: "The Digitone II asks for your YES only on its main screen. Close what is open there, or answer the question it shows, and try again here",
    no: "It was not allowed on the Digitone II: NO, or no answer within 20 seconds. Wait 30 seconds, try again and press YES",
    silent: "This firmware wants a YES on the Digitone II first, and it did not answer when this page asked for it",
    ended: "The permission on the Digitone II ended, so the install was dropped and the slot is empty. Start the install again and press YES",
  };
  const C = {
    NEEDS_YES: 7,              // the registry number whose reasonless refusal means: ask for the YES
    YES_WAIT_MS: 60000,        // the question stands for 20 s, longer when a key woke the screen; its end is seen before this
    YES_POLL_MS: 500,
    PAUSE: 0x8000,             // seq bit 15: pause the engine for this transfer (protocol-7d03.md section 1)
    SEQ_MASK: 0x7FFF,          // the seq counter's bits
    PROTO: 7,                  // guestrx.c PROTO: 2 takes BEGIN2 (format v2; protocol 1 gets v1), 3 takes ROUTE, 4 the install
                               // checks, 5 LOCK (11), 6 ERASE (12, 13) and INFO 16 words (dn2-wishes claude/lock-erase 56e1373b),
                               // 7 NOTE (14) and BEGIN2's note (dn2-wishes claude/slotnote)
    CHECKS_MIN: 4,             // the first protocol with the install checks: BEGIN refused (V1), the reason words (2.8)
    LOCK_MIN: 5,               // the first protocol with LOCK (dn2-wishes docs/design/multitone/lock.md 4)
    CAP_LOCK: 1,               // INFO word 12 (protocol 6), bit 0: LOCK
    LOCK_MAX: 32,              // items in one LOCK message (one bank each)
    LOCK_TIMEOUT_MS: 3000,     // LOCK is answered by the UI task after stock's writes: the host waits about 3 s, then asks again
    LOCK_BUSY_TRIES: 20,       // status 6 (an earlier LOCK not answered yet): asked again after LOCK_BUSY_MS, this many times
    LOCK_BUSY_MS: 250,
    PROTO_MIN: 1,
    ROUTE_MIN: 3,              // the first protocol with ROUTE and INFO's 12th word (the root's flags)
    ROOT_NOBS: 1,              // s1.h MT1_ROOT_NOBS: the root's flags, bit 0
    SLOTS: 63,                 // csrc/multitone/s1.h MT_SLOTS: slots 1..62 hold firmwares
    FIRST: 1,
    LAST: 62,
    SECTOR: 512,
    ROOM: 0x1F0000 - 512,      // s1.h MT1_CONT_MAX (2 MiB - 64 KiB since 1.3.0; 3 MiB - 64 KiB in 1.1..1.2.x) - 512: a v1 container
    MIN_LEN: 0x20,
    BASE: 0x0112,              // a v1 slot's stock version (v1: 1.12 only); a v2 slot's is its image's (BASES, baseOf)
    NAME_BYTES: 32,            // 31 characters and a NUL
    PRODUCT_DN2: 52,           // the ELE3 product code of the Digitone II (dnfw.container.ele3)
    MAGIC_SLOT: 0x4D54534C,    // 'MTSL'
    VERSION: 1,
    VERSION2: 2,
    IMAGE: 0x40000400,         // mt.h MT_IMAGE
    IMG_MIN: 0x00100000,       // mt.h MT_IMG_MIN
    IMG_MAX: 0x00500000,       // s1.h MT1_IMG_MAX (5 MiB since 1.3.0; 4 MiB until 1.2.x: the receiver checks the booting stage 1's)
    V2_ROOM: 0x1F0000 - 512,   // s1.h MT1_V2_ROOM: a v2 slot's ranges, each padded to 4
    NOR_SPAN: 0x00380000,      // mt.h MT_CONT_HI - MT_CONT_LO
    RANGES: 4,                 // mt.h MT_RANGES
    TRIES_MAX: 2,              // s1.h MT1_TRIES_MAX
    // ERASE (Wishes docs/design/multitone/erase-split2.md, 6580a277): protocol 6 (LOCK took 5, the install checks 4)
    ERASE_MIN: 6,              // the first protocol with ERASE 12, ERASE STATUS 13, SLOT part 1 and INFO words 12..15
    CAP_ERASE: 2,              // INFO word 12 (capabilities), bit 1: ERASE scheduling (bit 0 LOCK, bit 2 identity records)
    CAP_IDENT: 4,
    // the slot's note (protocol 7; the User, 2026-11-29: "we should have comment/name for slots"): the MTNT record at
    // bytes 192..255 of the header sector (SLOT part 1's second half), outside everything stage 1 checks
    NOTE_MIN: 7,
    CAP_NOTE: 8,               // INFO word 12, bit 3: NOTE (14) and BEGIN2's note
    CAP_SIDECAR: 32,           // INFO word 12, bit 5: SIDECAR (16; Wishes). Stage 1 answers it without the bit: ask it, status 2 = none
    SIDECAR_CHUNK: 128,        // SIDECAR's bytes a reply (spec/sample-sidecar.md 6.1)
    SIDECAR_PLACES: 129,       // places 0..127 (the project slots) and 128 (stock's temp slot)
    MAGIC_NOTE: 0x4D544E54,    // 'MTNT'
    NOTE_MAX: 32,              // its text: printable ASCII, up to 32 bytes
    PART: 0x4000,              // sectors in one part of Multitone's range (8 MiB): part 0 the root, part n slot n
    DRIVE_LO: 0x4D8000,        // the root's sector: no erase ever names a sector below it (stock's store, sector 0)
    TOP_RESERVE: 0x200000,     // the top 1 GiB above the library ceiling (registry: CEIL)
    CEIL_ALIGN: 0x800,         // the ceiling is rounded down to 1 MiB
    NUMBER_MAX: 0x3FFF,        // the largest registry number
    MAGIC_ID: 0x4D544944,      // 'MTID', the identity record (spec/identity.md 3.2) at bytes 128..191 of a slot's header sector
    STOCK_IMG_CRC: 0x16E8F3F1, // stock 1.12's MAIN OS image CRC: a v2 slot with it and no MTID record is STOK (number 0)
    ERASE_STATUS_BYTES: 96,
    STOCK_112_SHA256: "7e5b8a733d4ab1fdf7e5d22757f7d8eddaa3cbf71d0858874a791844c02ceb35",   // Elektron's .syx (src/dnfw/safety.py)
    INFO_TIMEOUT_MS: 2000,
    RESTART_WAIT_MS: 75000, RESTART_AGAIN_MS: 9000, RESTART_POLL_MS: 1000,   // RESTART asked again while the DN2 stays up (restart)
    REPORT_WAIT_MS: 75000, REPORT_POLL_MS: 3000,   // an install waits for the running firmware's healthy report (afterReport)
    WRITE_TIMEOUT_MS: 3000,    // one +Drive sector write
    END_TIMEOUT_MS: 120000,    // the DN2 reads every sector back (v1 up to 6,143, v2 up to 14,335)
    END_SENDS: 3,              // END, then up to two resends while the receiver still waits for it (29 Nov 2026)
    TRIES: 4,                  // per message (a lost request or reply)
  };

  // -- bytes --
  /** 8-in-7, guestrx.c's pack7: data byte k of a group takes bit (6 - k) of the group's leading byte */
  function pack7(src) {
    const out = [];
    for (let j = 0; j < src.length; j += 7) {
      let top = 0;
      const n = Math.min(7, src.length - j);
      for (let k = 0; k < n; k++) if (src[j + k] & 0x80) top |= 0x40 >> k;
      out.push(top);
      for (let k = 0; k < n; k++) out.push(src[j + k] & 0x7F);
    }
    return out;
  }
  function unpack7(src) {
    const groups = Math.ceil(src.length / 8);
    const out = new Uint8Array(Math.max(0, src.length - groups));
    let o = 0;
    for (let i = 0; i < src.length; i += 8) {
      const top = src[i];
      for (let k = 0; k < 7 && i + 1 + k < src.length; k++) out[o++] = src[i + 1 + k] | ((top & (0x40 >> k)) ? 0x80 : 0);
    }
    return out.subarray(0, o);
  }
  const TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();
  /** zlib's CRC-32 (the DN2's ~s7_crc_more(0xFFFFFFFF, ...)) */
  function crc32(data, start = 0, end = data.length) {
    let c = 0xFFFFFFFF;
    for (let i = start; i < end; i++) c = TABLE[(c ^ data[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  const be32 = (v) => [(v >>> 24) & 0xFF, (v >>> 16) & 0xFF, (v >>> 8) & 0xFF, v & 0xFF];
  const get32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  const hex8 = (v) => (v >>> 0).toString(16).padStart(8, "0");

  function message(seq, cmd, args, channel = HEADER[5]) {
    return Uint8Array.from([...HEADER.slice(0, 5), channel, ...pack7([(seq >> 8) & 0xFF, seq & 0xFF, cmd, ...args]), 0xF7]);
  }
  /** -> {seq, cmd, status, data} for one of our replies, else null */
  function parse(bytes, channel = HEADER[5]) {
    if (!bytes || bytes.length < 8 || bytes[bytes.length - 1] !== 0xF7) return null;
    for (let k = 0; k < 5; k++) if (bytes[k] !== HEADER[k]) return null;
    if (bytes[5] !== channel) return null;
    const b = unpack7(bytes.subarray(6, bytes.length - 1));
    if (b.length < 4 || !(b[2] & 0x80)) return null;
    return { seq: (b[0] << 8) | b[1], cmd: b[2] & 0x7F, status: b[3], data: b.subarray(4) };
  }
  function statusText(s) { return `status ${s}` + (STATUS[s] ? ` (${STATUS[s]})` : ""); }

  /** a slot's name as the header stores it: printable ASCII, 31 characters at most, NUL-padded to 32 bytes */
  function nameBytes(name) {
    const out = new Array(C.NAME_BYTES).fill(0);
    const s = String(name || "");
    for (let i = 0, o = 0; i < s.length && o < C.NAME_BYTES - 1; i++) {
      const c = s.charCodeAt(i);
      out[o++] = c >= 0x20 && c <= 0x7E ? c : 0x5F;          // anything else: '_'
    }
    return out;
  }
  function cleanName(name) { return String.fromCharCode(...nameBytes(name).filter(c => c)); }

  // -- the .syx: Elektron's block transport (src/dnfw/syx/transport.py), then the ELE3 container --
  /** -> {stream, packets, bad}; null when the file has no start marker (not an Elektron OS file) */
  function decodeSyx(raw) {
    const bodies = [];
    for (let i = 0; i < raw.length;) {
      if (raw[i] !== 0xF0) { i++; continue; }
      let j = i + 1;
      while (j < raw.length && raw[j] !== 0xF7) j++;
      if (j >= raw.length) break;
      bodies.push([i + 1, j]);
      i = j + 1;
    }
    let base = -1;
    for (const [s, e] of bodies) if (e - s >= 14 && raw[s + 5] === 0x7F) { base = raw[s + 7]; break; }
    if (base < 0) return null;
    const data = bodies.filter(([s, e]) => e - s === 126 && raw[s + 5] === 0x7E);
    const stream = new Uint8Array(data.length * 101);
    let o = 0, bad = 0;
    for (const [s] of data) {
      const d = unpack7(raw.subarray(s + 9, s + 125));
      stream.set(d, o); o += d.length;
      let acc = 0;
      for (let i = 0; i < 119; i++) acc += raw[s + 6 + i] ^ ((base + i) & 0xFF);
      if (((base + acc) & 0x7F) !== raw[s + 125]) bad++;
    }
    return { stream: stream.subarray(0, o), packets: data.length, bad };
  }
  function text(b, start, end) {
    let i = start, s = "";
    while (i < end && !/[0-9A-Za-z.]/.test(String.fromCharCode(b[i]))) i++;
    for (; i < end && /[0-9A-Za-z.]/.test(String.fromCharCode(b[i])); i++) s += String.fromCharCode(b[i]);
    return s;
  }
  /** A firmware .syx -> {ok, errors, bytes (the container), len, crc, product, version, build, sections} */
  function checkFirmware(raw) {
    const errors = [];
    const res = { ok: false, errors, bytes: null, len: 0, crc: 0, product: 0, version: "", build: "", sections: [] };
    if (!(raw instanceof Uint8Array) || !raw.length) { errors.push("no file"); return res; }
    const d = decodeSyx(raw);
    if (!d) { errors.push("not an Elektron OS file (no SysEx start marker)"); return res; }
    if (d.bad) errors.push(`${d.bad} of ${d.packets} data packets have a bad checksum (a damaged file)`);
    let at = -1;
    for (let i = 8; i + 4 <= d.stream.length; i++) {
      if (d.stream[i] === 0x45 && d.stream[i + 1] === 0x4C && d.stream[i + 2] === 0x45 && d.stream[i + 3] === 0x33) { at = i; break; }
    }
    if (at < 0) { errors.push("no ELE3 container in this file"); return res; }
    const c = d.stream.subarray(at);
    res.bytes = c; res.len = c.length;
    if (c.length < 0x20) { errors.push("the container is too short"); return res; }
    res.product = get32(c, 4);
    res.build = text(c, 0x08, 0x13);
    res.version = text(c, 0x13, 0x1C);
    const count = get32(c, 0x1C);
    if (!(count > 0 && count <= 64) || 0x20 + count * 16 > c.length) { errors.push(`an implausible section count (${count})`); return res; }
    for (let k = 0; k < count; k++) res.sections.push(get32(c, 0x20 + k * 16));
    if (res.product !== C.PRODUCT_DN2) errors.push(`not a Digitone II firmware (product code ${res.product})`);
    if (!res.sections.includes(3)) errors.push("the file has no MAIN OS (section 3)");
    // (MT111, 2026-12-28) the header's version text is shown, never checked: the base is read from the code (baseOf,
    // the install checks; Digiwerk 0.6.0, built on 1.12, says "DW07" there)
    // (a v2 slot stages only the ranges: the container is bound by its SPI NOR span; v1, the whole container, by ROOM)
    if (c.length > C.NOR_SPAN) errors.push(`the container is ${c.length} B, more than the OS container's span (${C.NOR_SPAN} B)`);
    if (c.length > C.ROOM) res.v1error = `the container is ${c.length} B, more than a v1 slot takes (${C.ROOM} B)`;
    res.crc = crc32(c);
    res.ok = !errors.length;
    if (res.ok) {                // format v2 (a receiver of protocol 2 takes it); its failure leaves v1
      try { res.v2 = slotV2(c); } catch (e) { res.v2 = null; res.v2error = e.message; }
      // the install checks (protocol 4): shown with the file; install() refuses to send a failing one to protocol 4
      if (res.v2) res.checks = installChecks(res.v2);
      // its identity (the MTFW descriptor), as a receiver with identity records will be told it (protocol 6)
      if (res.v2) res.identity = findDescriptor(res.v2.payload, res.v2.imgLen);
    }
    return res;
  }

  // -- format v2 (csrc/multitone/s1.h struct mt1_slot2; scripts/mt_slot.py is the same in Python) --
  /** stage1.c main_os(): -> {stream, off, stored} of section 3, or null */
  function mainOs(c) {
    if (c.length < 0x20 || get32(c, 0) !== 0x454C4533) return null;
    const count = get32(c, 0x1C);
    if (count === 0 || count > 16 || 0x20 + 16 * count > c.length) return null;
    for (let k = 0; k < count; k++) {
      const e = 0x20 + 16 * k, id = get32(c, e), off = get32(c, e + 4), stored = get32(c, e + 8), dest = get32(c, e + 12);
      if (id !== 3) continue;
      if (dest !== C.IMAGE || stored < 8 || off > c.length || stored > c.length - off) return null;
      const n = get32(c, off), sum = get32(c, off + 4);
      if (n > stored - 8) return null;
      const stream = c.subarray(off + 8, off + 8 + n);
      let t = 0;
      for (let i = 0; i < stream.length; i++) t = (t + stream[i]) >>> 0;
      return t === sum ? { stream, off, stored } : null;
    }
    return null;
  }
  /** csrc/multitone/depack.S, bounded, step for step: -> the output, or null where it returns 0 (a byte past the
   *  stream, a literal or a copy past outMax, a gamma over 0x02000000, an offset of 0 or before the output, the end
   *  marker not the stream's last byte) */
  function depack(src, outMax) {
    const end = src.length, out = new Uint8Array(outMax);
    let p = 0, o = 0, tag = 0, left = 0, last = 1;
    const FAIL = {};
    const byte = () => { if (p >= end) throw FAIL; return src[p++]; };
    const bit = () => { if (left === 0) { tag = byte(); left = 8; } left--; return (tag >> left) & 1; };
    const gamma = () => {
      let v = 1;
      for (;;) {
        v = v * 2 + bit();
        if (bit()) return v;
        if (v > 0x02000000) throw FAIL;
      }
    };
    try {
      for (;;) {
        if (bit()) { const v = byte(); if (o >= outMax) throw FAIL; out[o++] = v; continue; }
        const g = gamma();
        let off;
        if (g === 2) off = last;
        else {
          const raw = ((g * 256) + byte()) >>> 0;           // (32-bit, as depack.S's lsl.l #8)
          if (raw === 767) return p === end ? out.slice(0, o) : null;
          off = (raw - 767) >>> 0;
          last = off;
        }
        const hi = bit();
        let n = 2 * hi + bit();
        if (n === 0) n = gamma() + 2;
        if (off > 3328) n++;
        n++;
        if (off === 0 || off > o || n > outMax - o) throw FAIL;
        for (let i = 0; i < n; i++, o++) out[o] = out[o - off];   // forward, byte by byte (overlaps included)
      }
    } catch (e) {
      if (e === FAIL) return null;
      throw e;
    }
  }
  /** s1.h mt1_slot2_room: -> the ranges' staged bytes, or 0 */
  function room2(imgLen, ranges, len) {
    if (imgLen < C.IMG_MIN || imgLen > C.IMG_MAX || ranges.length < 1 || ranges.length > C.RANGES || ranges[0].off !== 0) return 0;
    let total = 0, next = 0;
    for (const r of ranges) {
      if (r.len === 0 || r.off < next || r.len > C.NOR_SPAN || r.off > C.NOR_SPAN - r.len) return 0;
      next = r.off + r.len;
      const padded = (r.len + 3) & ~3;
      if (padded > C.V2_ROOM - total) return 0;
      total += padded;
    }
    return len === ((imgLen + 511) & ~511) + total ? total : 0;
  }
  /** the container C -> its v2 slot {imgLen, imgCrc, ranges [{off, len, crc}], payload, len, crc}; throws an Error
   *  with the reason when stage 1 would refuse it */
  function slotV2(c) {
    const m = mainOs(c);
    if (!m) throw new Error("no MAIN OS stage 1 takes (section 3: its table entry, stream length or byte sum)");
    const img = depack(m.stream, C.IMG_MAX);
    if (!img || img.length < C.IMG_MIN) throw new Error("section 3 does not unpack inside stage 1's bounds");
    const parts = [[0, c.subarray(0, m.off)]];
    if (m.off + m.stored < c.length) parts.push([m.off + m.stored, c.subarray(m.off + m.stored)]);
    const rngAt = (img.length + 511) & ~511;
    let len = rngAt;
    for (const [, d] of parts) len += (d.length + 3) & ~3;
    const payload = new Uint8Array(len);
    payload.set(img, 0);
    const ranges = [];
    let at = rngAt;
    for (const [off, d] of parts) { payload.set(d, at); ranges.push({ off, len: d.length, crc: crc32(d) }); at += (d.length + 3) & ~3; }
    if (!room2(img.length, ranges, len)) throw new Error("the v2 slot is out of stage 1's bounds");
    return { imgLen: img.length, imgCrc: crc32(img), ranges, payload, len, crc: crc32(payload), base: baseOf(img).version };
  }
  // -- what a MAIN OS image is: stock 1.12, a Multitone stage 1, or something with another platform area --
  //    (Wishes' src/dnfw/mods/platform.py split(), src/dnfw/patch/area.py, src/dnfw/mods/multitone.py; branch
  //    claude/multitone-s1. The area after stock's 3,196,288 bytes: 'DNFW', u32 total, u32 count, then per chunk a
  //    4-byte id, u32 offset from the area's start, u32 length. A CODE chunk: u32 load, u32 image length, u32 bss,
  //    u32 init, then the image.)
  const STAGE1 = { STOCK_MAIN_LEN: 3196288, AREA_MAGIC: 0x444E4657, CODE: 0x434F4445, MT_LOAD: 0x47F00000, MAGIC_HEAD: 0x4D544B54,
    DBG_LOAD: 0x46A40000, DBG_HEAD: 0x4D544442, SV_LOAD: 0x47EF0000, SV_HEAD: 0x4D545356 };
  /** the platform area appended to IMG -> {chunks: [{id, data}]}, or {error}; null when IMG is stock's length */
  function platformArea(img) {
    if (img.length === STAGE1.STOCK_MAIN_LEN) return null;
    if (img.length < STAGE1.STOCK_MAIN_LEN) return { error: `the MAIN OS is ${img.length} B, shorter than stock 1.12's` };
    const a = img.subarray(STAGE1.STOCK_MAIN_LEN);
    if (a.length < 12 || get32(a, 0) !== STAGE1.AREA_MAGIC) return { error: "bytes after stock 1.12's MAIN OS that are not a DNFW area" };
    const total = get32(a, 4), count = get32(a, 8);
    if (total > a.length || 12 + 12 * count > total) return { error: "a DNFW area that runs past its end" };
    const chunks = [];
    for (let i = 0; i < count; i++) {
      const e = 12 + 12 * i, off = get32(a, e + 4), n = get32(a, e + 8);
      if (off + n > total) return { error: "a DNFW chunk that runs past the area" };
      chunks.push({ id: get32(a, e), data: a.subarray(off, off + n) });
    }
    return { chunks };
  }
  /** a MAIN OS image -> {ok, why, buildId}: a stage 1 is stock 1.12's MAIN OS with an area holding exactly one CODE
   *  chunk, loaded at 0x47F00000, whose image starts with 'MTKT' (then its u32 build id), and no other CODE chunk */
  function stage1FromImage(img) {
    const area = platformArea(img);
    if (!area) return { ok: false, why: "stock 1.12's MAIN OS: no Multitone kernel" };
    if (area.error) return { ok: false, why: area.error };
    const codes = area.chunks.filter((c) => c.id === STAGE1.CODE).map((c) => {
      const d = c.data;
      if (d.length < 16) return { load: -1, image: new Uint8Array(0) };
      const n = get32(d, 4);
      return { load: get32(d, 0), image: d.subarray(16, 16 + n) };
    });
    const mt = codes.filter((c) => c.load === STAGE1.MT_LOAD && c.image.length >= 8 && get32(c.image, 0) === STAGE1.MAGIC_HEAD);
    if (!mt.length) return { ok: false, why: "a platform area without Multitone's kernel (a Wishes build, or another mod)" };
    // besides the kernel, a stage 1 carries at most its debug channel (dn2-wishes csrc/multitone/s1dbg.c, since
    // 2026-11-30: its own CODE chunk at DBG_LOAD, its image starting with 'MTDB') and its services table (stage 1
    // 1.1.0, 2026-12-11: a CODE chunk at SV_LOAD, its image starting with 'MTSV'); any other code is not a stage 1
    const own = (load, head) => codes.filter((c) => c.load === load && c.image.length >= 8 && get32(c.image, 0) === head);
    const dbg = own(STAGE1.DBG_LOAD, STAGE1.DBG_HEAD), sv = own(STAGE1.SV_LOAD, STAGE1.SV_HEAD);
    if (mt.length !== 1 || dbg.length > 1 || sv.length > 1 || codes.length !== mt.length + dbg.length + sv.length)
      return { ok: false, why: "Multitone's kernel with other code beside it: a stage 1 carries the kernel, its debug channel and its services alone" };
    return { ok: true, why: "", buildId: get32(mt[0].image, 4) };
  }
  /** a container -> stage1FromImage of its MAIN OS (unpacked with depack.S's bounds) */
  function stage1Info(c) {
    const m = mainOs(c);
    if (!m) return { ok: false, why: "no MAIN OS (section 3) stage 1 could read" };
    const img = depack(m.stream, C.IMG_MAX);
    if (!img) return { ok: false, why: "the MAIN OS does not unpack" };
    return stage1FromImage(img);
  }
  /** a container's section ID as stored (its table's offset and stored length), or null */
  function sectionBytes(c, id) {
    if (c.length < 0x20 || get32(c, 0) !== 0x454C4533) return null;
    const count = get32(c, 0x1C);
    if (count === 0 || count > 64 || 0x20 + 16 * count > c.length) return null;
    for (let k = 0; k < count; k++) {
      const e = 0x20 + 16 * k;
      if (get32(c, e) !== id) continue;
      const off = get32(c, e + 4), stored = get32(c, e + 8);
      return off <= c.length && stored <= c.length - off ? c.subarray(off, off + stored) : null;
    }
    return null;
  }

  // -- the install checks (protocol 4, docs/protocol-7d03.md 2.8; Wishes docs/design/multitone/format-guard.md 9). The
  //    rules are the kit's (conformance/mtkit/guest.py at fb31664: SITES, ANCHORS, receiver_reason, store-writers),
  //    ported line for line: the page runs them on the v2 slot before it sends a byte, so a firmware the receiver would
  //    refuse at END is never sent. The constants are Wishes' csrc/multitone/fgsites.h. --
  const hexBytes = (s) => Uint8Array.from(s.match(/../g).map((x) => parseInt(x, 16)));
  // the sites the kernel patches in a guest (kernel.c sites_ok): R1 the SPI NOR read routine's entry, U OsUpgradeStart's
  // job call, FG the boot task's +Drive state call with its whole format decision (the format guard); stock 1.12's
  const SITES = [
    { k: 1, id: "R1", what: "the SPI NOR read routine's entry", va: 0x401353AE, stock: hexBytes("4FEFFFF448D7040C") },
    { k: 2, id: "U", what: "OsUpgradeStart's job call", va: 0x4012681C, stock: hexBytes("4EB940129C56") },
    { k: 3, id: "FG", what: "the boot task's +Drive state call and its format decision", va: 0x4002ED56,
      stock: hexBytes("4EB94018E0A82F004EB94012D484588F7201B280670E2A3940287A600805000467000E6878017A01") },
  ];
  // the stock code the format guard relies on (fgsites.h ANCHOR 1..6)
  const ANCHORS = [
    { k: 1, what: "the start-up's store of the bootstrap's flags word", va: 0x400004E8, stock: hexBytes("41EF000423D040287A60") },
    { k: 2, what: "the eMMC init's store of MT_READY", va: 0x4012C3AE, stock: hexBytes("4461C6B0720123C14461C68C") },
    { k: 3, what: "the test of MT_READY before the mount", va: 0x4012C48C, stock: hexBytes("4AB94461C68C56C071004480") },
    { k: 4, what: "MmcFs's state routine", va: 0x4012D484, stock: hexBytes("4FEFFFEC48D7040C207C0001E030246F") },
    { k: 5, what: "the boot job's FORMAT call", va: 0x4002EB40, stock: hexBytes("4EB94012F612") },
    { k: 6, what: "the boot job's factory content call", va: 0x4002EBB2, stock: hexBytes("4EB94012F8E8") },
  ];
  const STORE_WRITERS = [{ fn: 0x4012F612, what: "FORMAT", stock: 2 }, { fn: 0x4012F8E8, what: "the factory content", stock: 1 }];
  // the stock bases (MT111, 2026-12-28; the kit's mtkit/bases.py, fgsites.h's 1.11 table): 1.12 and 1.11, the same
  // sites where the two OSes' alignment puts them. A v2 slot's base is the one whose every site and anchor it holds
  // (baseOf: what the receiver and the kernel check); the stock-base test then needs half of that base's sectors.
  const B112 = { version: 0x0112, name: "1.12", mainLen: 3196288, sites: SITES, anchors: ANCHORS, writers: STORE_WRITERS,
    table: "stock112_sectors.crc" };
  const re = (list, rows) => list.map((x, i) => ({ ...x, ...rows[i] }));
  const B111 = { version: 0x0111, name: "1.11", mainLen: 3192192,
    sites: re(SITES, [{ va: 0x401350CE, stock: hexBytes("4FEFFFF448D7040C") }, { va: 0x4012653C, stock: hexBytes("4EB940129976") },
      { va: 0x4002ED56, stock: hexBytes("4EB94018DDC82F004EB94012D1A4588F7201B280670E2A39402875200805000467000E6878017A01") }]),
    anchors: re(ANCHORS, [{ va: 0x400004E8, stock: hexBytes("41EF000423D040287520") },
      { va: 0x4012C0CE, stock: hexBytes("4461B6B0720123C14461B68C") }, { va: 0x4012C1AC, stock: hexBytes("4AB94461B68C56C071004480") },
      { va: 0x4012D1A4, stock: hexBytes("4FEFFFEC48D7040C207C0001E030246F") }, { va: 0x4002EB40, stock: hexBytes("4EB94012F332") },
      { va: 0x4002EBB2, stock: hexBytes("4EB94012F608") }]),
    writers: re(STORE_WRITERS, [{ fn: 0x4012F332 }, { fn: 0x4012F608 }]), table: "stock111_sectors.crc" };
  const BASES = [B112, B111];
  const baseBy = (v) => BASES.find((b) => b.version === v) || null;
  /** a MAIN OS image -> the base whose every site and anchor holds its stock bytes, else 1.12 (the checks then name
   *  what differs) */
  function baseOf(img) {
    const holds = (b) => [...b.sites, ...b.anchors].every((t) => {
      const at = t.va - C.IMAGE;
      if (at + t.stock.length > img.length) return false;
      for (let i = 0; i < t.stock.length; i++) if (img[at + i] !== t.stock[i]) return false;
      return true;
    });
    return BASES.find(holds) || B112;
  }
  const VERSION_TEXT = hexBytes("20312E313200000000");   // stock 1.12's header text at 0x13..0x1C (no longer checked)
  const MT_RAM = [0x47800000, 0x47F10000];               // mt.h: the window, then the kernel
  // the reason word: code << 8 | index (2.8)
  const REASON = { V1: 1, HEADER: 2, PRODUCT: 3, VERSION: 4, ENTRY: 5, SITE: 6, ANCHOR: 7, RAM: 8, SLOT: 9, BASE: 10, ROOM: 11, IDENT: 12 };
  const REASON_NAME = Object.fromEntries(Object.entries(REASON).map(([k, v]) => [v, k]));
  /** a reason word -> one plain sentence for the user ("" for 0) */
  function reasonText(why) {
    if (!why) return "";
    const code = why >>> 8, i = why & 0xFF;
    const site = SITES.find((s) => s.k === i), anchor = ANCHORS.find((a) => a.k === i);
    switch (code) {
      case REASON.V1: return "this DN2 takes firmwares in format v2 only, and this file could not be made into format v2";
      case REASON.HEADER: return "the file's container header is not one Multitone takes (ELE3, 1 to 16 sections)";
      case REASON.PRODUCT: return "this is not a Digitone II firmware";
      case REASON.VERSION: return "this firmware is not built on OS 1.12 (an older receiver's check)";
      case REASON.ENTRY: return "the firmware's start address lies outside its own code (a damaged or wrong file)";
      case REASON.SITE: return `the stock code that Multitone patches is changed here (${site ? `${site.id}: ${site.what}` : `site ${i}`}): Multitone cannot boot this firmware safely`;
      case REASON.ANCHOR: return `the stock code the +Drive guard relies on is changed here (anchor ${i}${anchor ? `: ${anchor.what}` : ""}): Multitone could not protect the +Drive from it`;
      case REASON.RAM: return i >= 0x81 ? "the firmware's added code area cannot be read (it runs past the image)"
        : `the firmware's code chunk ${i} loads into Multitone's own memory (0x47800000..0x47F10000)`;
      case REASON.SLOT: return "the slot number is not 1 to 62";
      case REASON.BASE: return "the slot's base version is not one this DN2's Multitone boots (1.12, and 1.11 from stage 1 1.3.0)";
      case REASON.ROOM: return i === 1 ? "the install request was too short" : i === 2 ? "the firmware does not fit a slot's bounds" : "the firmware's length is outside a slot's bounds";
      // protocol 6: the firmware's identity (its MTFW descriptor, at BEGIN2's desc_off), checked at END
      case REASON.IDENT: return "the firmware's identity (its MTFW descriptor) " + ({
        1: "is not where the install said it is",
        2: "has a layout this DN2 does not know",
        3: "has a size no descriptor has",
        4: "runs past the firmware's code",
        5: "is damaged (its CRC-32 does not check)",
        6: "has a registry number above 0x3FFF",
        7: "names a registered firmware number with another brand or name than the registry's",
        8: "is registry line 0 (Elektron . DN2): this is a Multitone stage 1 image (stock 1.12 + the kernel), the OS "
          + "of the flash, never a slot's firmware",
      }[i] || `failed check ${i}`);
      default: return `reason ${hex8(why)}`;
    }
  }
  /** the receiver's install checks at END (guestrx.c, protocol 4; the kit's receiver_reason) on a v2 payload of
   *  BEGIN2's BASE: 0 when they pass, else the reason word of the first failure in its order: the sites past the image,
   *  the entry, the base's sites and anchors, the container's header (magic and count, product), then the RAM (the area
   *  after the base's MAIN OS). The header's version text is not checked (MT111: the sites are the base's proof) */
  function receiverReason(payload, imgLen, r0Len, base = C.BASE) {
    const b = baseBy(base);
    if (!b) return REASON.BASE << 8 | 1;
    const img = payload.subarray(0, imgLen), p0 = (imgLen + 511) & ~511;
    const table = [...b.sites.map((s) => ({ va: s.va, stock: s.stock, why: REASON.SITE << 8 | s.k })),
      ...b.anchors.map((a) => ({ va: a.va, stock: a.stock, why: REASON.ANCHOR << 8 | a.k }))];
    for (const t of table) if (t.va - C.IMAGE + t.stock.length > imgLen) return t.why;
    const e = get32(img, 0);
    if (e & 1 || e < C.IMAGE + 4 || e - C.IMAGE >= imgLen) return REASON.ENTRY << 8 | 1;
    for (const t of table) {
      const at = t.va - C.IMAGE;
      for (let i = 0; i < t.stock.length; i++) if (img[at + i] !== t.stock[i]) return t.why;
    }
    if (payload.length < p0 + 0x20) return REASON.HEADER << 8 | 1;
    const h = payload.subarray(p0, p0 + 0x20), count = get32(h, 0x1C);
    if (get32(h, 0) !== 0x454C4533 || count < 1 || count > 16 || 0x20 + 16 * count > r0Len) return REASON.HEADER << 8 | 1;
    if (get32(h, 4) !== C.PRODUCT_DN2) return REASON.PRODUCT << 8 | 1;
    if (imgLen > b.mainLen) {
      const a = img.subarray(b.mainLen);
      if (a.length < 12) return REASON.RAM << 8 | 0x81;
      if (get32(a, 0) === STAGE1.AREA_MAGIC) {
        const total = get32(a, 4), n = get32(a, 8);
        if (n > 64 || 12 + 12 * n > a.length || total > a.length) return REASON.RAM << 8 | 0x82;
        const codes = [];
        for (let i = 0; i < n; i++) {
          const id = get32(a, 12 + 12 * i), off = get32(a, 16 + 12 * i), ln = get32(a, 20 + 12 * i);
          if (id !== STAGE1.CODE) continue;
          if (codes.length >= 16 || off > a.length || 12 > a.length - off || ln < 12) return REASON.RAM << 8 | 0x83;
          codes.push(off);
        }
        const [lo, hi] = MT_RAM;
        for (let j = 0; j < codes.length; j++) {
          const load = get32(a, codes[j]), len = get32(a, codes[j] + 4), bss = get32(a, codes[j] + 8);
          if (load < hi && (load >= lo || len + bss > lo - load)) return REASON.RAM << 8 | (j + 1);
        }
      }
    }
    return 0;
  }
  /** store-writers (2.8, the page and the kit only): absolute calls (jsr 0x4EB9) of stock's FORMAT and factory content,
   *  no more than stock's 2 and 1 (the base's: BASE, a base word) -> {ok, counts: [{what, got, stock}]} */
  function storeWriters(img, base = C.BASE) {
    const counts = (baseBy(base) || B112).writers.map((w) => {
      const pat = [0x4E, 0xB9, ...be32(w.fn)];
      let got = 0;
      for (let i = 0; i + 6 <= img.length; i++) {
        if (img[i] !== 0x4E || img[i + 1] !== 0xB9) continue;
        let k = 2;
        while (k < 6 && img[i + k] === pat[k]) k++;
        if (k === 6) got++;
      }
      return { what: w.what, got, stock: w.stock };
    });
    return { ok: counts.every((c) => c.got <= c.stock), counts };
  }
  /** stock-base (2.8, the page and the kit only): at least half of the base's MAIN OS sectors unchanged (1.12: 6,242,
   *  1.11: 6,234), by TABLE (the CRC-32 of each sector, conformance/mtkit/stock11x_sectors.crc: big-endian u32) ->
   *  {ok, same, of}, or null without a table (the page does not carry it yet) */
  // the bases' sector CRCs (conformance/mtkit/stock112_sectors.crc, stock111_sectors.crc, served beside this script):
  // the stock-base check (found from the page's own script list when an install runs: the library never reaches into
  // the page by itself)
  const stockTableP = {};
  function stockTable(base = C.BASE) {
    const d = root && root.document, me = d && [...d.scripts].find((x) => /multitone-fw\.js(\?|$)/.test(x.src));
    const b = baseBy(base);
    if (!me || !b || typeof fetch !== "function") return Promise.resolve(null);
    stockTableP[b.version] = stockTableP[b.version] || fetch(new URL(b.table, me.src)).then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((x) => (x ? new Uint8Array(x) : null)).catch(() => null);
    return stockTableP[b.version];
  }
  function stockBase(img, table, base = C.BASE) {
    const n = Math.floor(((baseBy(base) || B112).mainLen) / 512);
    if (!table || table.length !== n * 4) return null;
    let same = 0;
    for (let i = 0; i < n; i++) if (crc32(img, 512 * i, Math.min(img.length, 512 * i + 512)) === get32(table, 4 * i)) same++;
    return { ok: same >= 0.5 * n, same, of: n };
  }
  /** every install check the page runs on a v2 slot (V2: slotV2's result, its base too) -> {ok, reason, text, writers,
   *  base}; base is null unless OPTS.stockTable (the table of V2's base) is given */
  function installChecks(v2, opts = {}) {
    const bw = v2.base || C.BASE, b = baseBy(bw) || B112;
    const reason = receiverReason(v2.payload, v2.imgLen, v2.ranges[0] ? v2.ranges[0].len : 0, bw);
    const writers = storeWriters(v2.payload.subarray(0, v2.imgLen), bw);
    const base = stockBase(v2.payload.subarray(0, v2.imgLen), opts.stockTable, bw);
    const text = reason ? reasonText(reason)
      : base && !base.ok ? `only ${base.same} of stock ${b.name}'s ${base.of.toLocaleString("en-US")} code sectors are unchanged (at least half needed): not a firmware built on stock ${b.name}`
        : "";
    // store writers: a WARNING, never a refusal (the spec owner, 2026-11-28: a byte-pattern heuristic cannot tell code
    // from data; the format guard's own table held one FORMAT and one factory call pattern as data; the receiver does not
    // enforce it, and the kit's check_store_writers warns too)
    const extra = writers.counts.filter((c) => c.got > c.stock);
    const warning = extra.length ? `${extra.map((c) => `${c.got - c.stock} more ${c.what.replace(/^the /, "")} call pattern${c.got - c.stock === 1 ? "" : "s"}`).join(" and ")} than stock: check this firmware` : "";
    return { ok: !text, reason, text, warning, writers, base };
  }

  /** BEGIN2's arguments (108 B); with DESCOFF (protocol 6 with identity records) a trailing u32 desc_off: the MTFW
   *  descriptor's offset in the image, 0xFFFFFFFF none. The name field is ignored by the receiver from protocol 6 on;
   *  install() sends zeros there (the User, 2026-11-28: no slot name, the identity in the protocol) */
  function begin2Args(n, v2, name, descOff, note) {
    const rr = v2.ranges.concat(Array(C.RANGES - v2.ranges.length).fill({ off: 0, len: 0, crc: 0 }));
    const withNote = note !== undefined && note !== null;     // protocol 7: 32 B after desc_off (0xFFFFFFFF when none)
    const d = descOff === undefined || descOff === null ? (withNote ? 0xFFFFFFFF : null) : descOff;
    return [...be32(n), ...be32(v2.len), ...be32(v2.crc), ...be32(v2.base || C.BASE), ...nameBytes(name),
      ...be32(v2.imgLen), ...be32(v2.imgCrc), ...be32(v2.ranges.length), ...rr.flatMap((r) => [...be32(r.off), ...be32(r.len), ...be32(r.crc)]),
      ...(d === null ? [] : be32(d)), ...(withNote ? noteBytes(note).concat(Array(C.NOTE_MAX).fill(0)).slice(0, C.NOTE_MAX) : [])];
  }

  /** a note's text -> its bytes: printable ASCII (anything else '?'), C.NOTE_MAX at most */
  function noteBytes(text) {
    return Array.from(String(text || "").slice(0, C.NOTE_MAX), (c) => { const k = c.charCodeAt(0); return k >= 0x20 && k <= 0x7E ? k : 0x3F; });
  }
  /** the note a file's name gives (dn2-wishes scripts/mt_cli.py auto_note): its version, its tags, its commit's first 6
   *  hex digits: DN2wishes_v0.76.1_11-29_usbfs2_5932e578_TEST.syx -> "0.76.1 usbfs2 5932e5"; the product prefix, dates
   *  and TEST left out; the name itself when nothing is recognised */
  function autoNote(fileName) {
    const parts = String(fileName || "").replace(/\.[^.]*$/, "").split("_");
    let ver = "", sha = ""; const tags = [];
    parts.forEach((t, i) => {
      if (!ver && /^v?\d+(\.\d+)+$/.test(t)) ver = t.replace(/^v/, "");
      else if (!sha && /^[0-9a-f]{7,40}$/.test(t)) sha = t.slice(0, 6);
      else if (i === 0 || t.toUpperCase() === "TEST" || /^(\d{2}-\d{2}|\d{4}-\d{2}-\d{2})$/.test(t)) { /* left out */ }
      else tags.push(t);
    });
    const words = [ver, ...tags, sha].filter(Boolean);
    return (words.length ? words.join(" ") : parts.join("_")).slice(0, C.NOTE_MAX);
  }
  /** the note record (SLOT part 1's bytes 64..127; guestrx.c note_make): 0 'MTNT', 4 u16 layout 1, 6 u16 the text's
   *  length 1..32, 8 the text, 60 CRC-32 of 0..59 -> its text, or "" (none, or one that does not check) */
  function parseNote(d, at = 0) {
    if (!d || d.length < at + 64 || get32(d, at) !== C.MAGIC_NOTE) return "";
    const n = (d[at + 6] << 8) | d[at + 7];
    if (((d[at + 4] << 8) | d[at + 5]) !== 1 || n < 1 || n > C.NOTE_MAX || crc32(d, at, at + 60) !== get32(d, at + 60)) return "";
    let s = "";
    for (let i = 0; i < n; i++) { const k = d[at + 8 + i]; s += k >= 0x20 && k <= 0x7E ? String.fromCharCode(k) : "?"; }
    return s;
  }

  // -- the replies --
  function parseInfo(d) {
    if (!d || d.length < 36) return null;
    const v = [];
    for (let i = 0; i < 9; i++) v.push(get32(d, 4 * i));
    const [proto, receiving, rxSlot, next, pick, pending, tries, bootedAsGuest, slots] = v;
    // words 10 and 11 (docs/protocol-7d03.md): what the healthy report did, and its calls; older receivers send 9
    const healthState = d.length >= 44 ? get32(d, 36) : null, healthCalls = d.length >= 44 ? get32(d, 40) : null;
    // word 12 (protocol 3): the root's flags (bit 0, C.ROOT_NOBS: the route without the reset); null before
    const rootFlags = proto >= C.ROUTE_MIN && d.length >= 48 ? get32(d, 44) : null;
    // words 12..15 (protocol 6, erase-split2.md 2.1): the capabilities (bit 1 ERASE), the answering firmware's registry
    // number (0 stage 1's stock 1.12, 3 Wishes), the device's sectors (the plan's CEIL and END), the pending erase's op
    // (0 none); null before protocol 6 or when the reply is shorter
    const ext = proto >= C.ERASE_MIN && d.length >= 64;
    const caps = ext ? get32(d, 48) : null, fwNumber = ext ? get32(d, 52) : null;
    const sectors = ext ? get32(d, 56) : null, eraseOp = ext ? get32(d, 60) : null;
    return { proto, receiving, rxSlot, next, pick, pending, tries, bootedAsGuest, slots, healthState, healthCalls, rootFlags,
      caps, fwNumber, sectors, eraseOp };
  }
  /** a slot's header (v1: 64 B; v2: 128 B) -> {slot, used, empty, format, name, len, crc, base, flags} */
  function parseSlot(n, d) {
    if (!d || d.length < 64) return { slot: n, used: false, empty: false, error: "a short answer" };
    const magic = get32(d, 0), version = get32(d, 4);
    const ok = magic === C.MAGIC_SLOT && (version === C.VERSION ? crc32(d, 0, 60) === get32(d, 60)
      : version === C.VERSION2 && d.length >= 128 && crc32(d, 0, 124) === get32(d, 124));
    if (!ok) return { slot: n, used: false, empty: d.subarray(0, Math.min(d.length, 128)).every(b => b === 0) };
    let name = "";
    for (let i = 24; i < 56 && d[i]; i++) name += String.fromCharCode(d[i]);
    // (v2: the image's length and CRC too; the CRC names a stock 1.12 slot that has no identity record, erase-split2.md 2.5)
    const v2 = version === C.VERSION2;
    // (stage 1 1.3.0 and later stage a v1 container only up to ROOM: a larger v1 slot boots stock instead, its PICK is refused)
    const v1Big = !v2 && get32(d, 12) > C.ROOM;
    return { slot: n, used: true, empty: false, format: version, name, base: get32(d, 8), len: get32(d, 12), crc: get32(d, 16), flags: get32(d, 20),
      imgLen: v2 ? get32(d, 56) : null, imgCrc: v2 ? get32(d, 60) : null, v1Big };
  }

  class MtError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }

  // -- ERASE (protocol 6): the manager only SCHEDULES; stage 1 erases at the next power-on, before stock starts --
  //    The design: Wishes' docs/design/multitone/erase-split2.md (branch claude/erase-split, 6580a277), sections 2
  //    (the wire; 2.6 byte for byte: the argument rules, the plan's id and its worked examples, the records, ERASE
  //    STATUS), 4 (the safety rules, the plan) and 2.5 (the slot's identity). Stage 1's side: kit/csrc/multitone/s1erase.c.
  const ERASE_OP = { CANCEL: 0, SAMPLES: 1, DATA: 2, SLOT: 3, EVERYTHING: 4 };
  const ERASE_NAME = ["CANCEL", "SAMPLES", "DATA", "SLOT", "EVERYTHING"];
  const ERASE_CONFIRM = ["STOP", "SMPL", "DATA", "SLOT", "EVRY"];          // each op's confirm word (2.1)
  const ERASE_REASON = { 0: "scheduled", 1: "OP", 2: "TARGET", 3: "OPEN", 4: "PENDING", 5: "IN_USE" };   // the receiver's refusal (2.3)
  const ERASE_OUTCOME = { 0: "none", 1: "DONE", 2: "CHANGED", 3: "HELD", 4: "UNKNOWN_NUMBER", 5: "FAILED", 6: "GAVE_UP", 7: "REFUSED", 8: "STOPPED" };
  const ERASE_PHASE = { 0: "extents", 1: "headers", 2: "bulk", 3: "cells", 4: "read-back" };
  const ERASE_FAIL = { 1: "GUARD", 2: "TRIM", 3: "READ", 4: "NOT_ERASED", 5: "DRIVE", 6: "CARD_BUSY" };   // FAILED's reason (erase.c)
  const SAMPLE_FORMATS = ["DN2L", "DN2X", "DN2F"];   // the shared library: only SAMPLES erases it (4.2 rule 7)
  const KEEP_FORMATS = ["DN2V"];                     // Wishes' move record: never erased by any op (4.1 rule 5)
  const KERNEL = 1;                                   // the kernel's line (MTRO, MTWS, MTER, MTSP, MTSL, DN2W): never DATA's
  const word4 = (s) => get32(Array.from(s, (c) => c.charCodeAt(0)), 0);

  // the registry's lines the plan reads (registry/firmwares.txt, registry/formats.txt without its "what" column);
  // scripts/web_mt_check.mjs checks they are the files' lines. A new member needs a new line here (and a stage-1 update:
  // until then stage 1 answers UNKNOWN_NUMBER, 4.3 rule 4).
  const REGISTRY_LINES = {
    firmwares: [
      "0 | STOK | Elektron   | DN2       | 0..4   | 0x000000..0x4D7FFF                     | 0x40000000..0x466B84D0 | MTRO, MTSL, MTWS, DN2W, MTSP",
      "1 | MBK1 | w0ts       | Multitone | -      | 0x4D8000..0x5D7FFF, 0x5D8000..0x5EE7FF | 0x47800000..0x47F10000 | -",
      "2 | DPAT | De-Pattern | dn2mk2    | 5..30  | 0x600000..0x6FFFFF, 0x700000..CEIL-1   | -                      | -",
      "3 | WISH | w0ts       | Wishes    | 50..62 | 0x5EE800..0x5FFFFF                     | 0x4670C000..0x47800000 | MTRO, MTSL, MTWS, DN2W, DN2Q, DN2J, DN2K, DN2T, DN2P, DN2B, DN2X, DN2S, DN2F, DN2L, MTSP",
      "4 | RIFT | w0ts       | RIFT      | 35..48 | END-0x7FF..END                         | 0x4670C000..0x47800000 | MTRO, MTSL, MTWS, DN2W, DN2Q, DN2J, DN2K, DN2T, DN2X, DN2S, DN2F, DN2L",
      "5 | OVTN | w0ts       | Overtone  | 31..34, 49 | END-0x17FF..END-0x1000                 | 0x46800000..0x46920000 | MTRO, MTSL, MTWS, DN2W",
      "6 | DRST | w0ts       | DigiRust  | -      | END-0xFFF..END-0x800                   | 0x46740000..0x46800000 | MTRO, MTSL, MTWS, DN2W",
      "7 | DWRK | naturarum  | Digiwerk  | -      | -                                      | 0x46800000..0x47800000 | MTRO, MTSL, MTWS, DN2W, DN2X, DN2F, DN2L",
    ],
    formats: [
      "MTRO | 1 | 0x4D8000..0x4D8000", "MTWS | 1 | 0x4D8001..0x4D8082", "MTSL | 1 | 0x4DC000..0x5D7FFF", "DN2W | 1 | 0x5D8000..0x5EE7FF",
      "DN7S | 3 | 0x5EE800..0x5EF000", "DN2I | 3 | 0x5FF000..0x5FF101", "DN2M | 3 | 0x5FF102..0x5FF102", "DN7C | 3 | 0x5FF200..0x5FFA00",
      "DN2B-SM | 3 | 0x5FFB00..0x5FFB00", "DN2V | 3 | 0x5FFC00..0x5FFC00", "WSET | 3 | 0x5FFD00..0x5FFD00",
      "DN2Q | 2 | 0x600000..0x6C8000", "DN2J | 2 | 0x6D0000..0x6D0001", "DN2K | 2 | 0x6D0100..0x6E02FF", "DN2T | 2 | 0x6E0400..0x6E04FF",
      "DN2P | 2 | 0x6E0500..0x6E05FF", "DN2B | 2 | 0x6E0600..0x6EEDFF, 0x6F0800..0x6FEFFF", "DN2X | 2 | 0x6F0000..0x6F0700",
      "DN2S | 2 | 0x6FF000..0x6FF000", "DN2F | 2 | 0x6FF800..0x6FF80E", "DN2L | 2 | 0x700000..CEIL-1",
      "MTSP | 1 | 0x4D8100..0x4DA13F", "DN2H | 3 | 0x5EF100..0x5EF1FF",   // format lines 22, 23 (2026-12-10): a line's place is its ERASE kept bit
      "RSET | 4 | END-0x7FF..END-0x7FF",                                   // format line 24 (RIFT's settings, 2026-12-11)
      "DRSS | 6 | END-0xFFF..END-0xFFF",                                   // format line 25 (DigiRust's settings, 2026-12-12)
      "OVSS | 5 | END-0x17FF..END-0x17FF",                                 // format line 26 (Overtone's settings, 2026-12-12)
      "DN2Y | 3 | 0x5F0000..0x5FC000",                                     // format line 27 (Wishes' stored sample analysis, 2026-12-25)
    ],
  };
  /** a sector value of the registry: hex, or END / CEIL with an optional +/- offset -> {base, off} (conformance/mtkit/registry.py _value) */
  function registryValue(t) {
    const m = /^(?:(END|CEIL)\s*(?:([+-])\s*(0x[0-9A-Fa-f]+|[0-9]+))?|(0x[0-9A-Fa-f]+))$/.exec(String(t).trim());
    if (!m) throw new Error(`registry: ${t} is not a hex number, or END / CEIL with an offset`);
    if (m[4]) return { base: "", off: parseInt(m[4], 16) };
    const off = m[3] ? Number(m[3]) : 0;
    return { base: m[1], off: m[2] === "-" ? -off : off };
  }
  function registryRanges(t) {
    const s = String(t).trim();
    if (s === "-") return [];
    return s.split(",").map((part) => {
      const [lo, hi] = part.split("..");
      if (hi === undefined) throw new Error(`registry: ${part.trim()} is not a range LO..HI`);
      return [registryValue(lo), registryValue(hi)];
    });
  }
  const dataLines = (x) => (Array.isArray(x) ? x : String(x).split("\n")).filter((l) => l.trim() && !l.trim().startsWith("#"));
  /** the registry's two files (their text, or arrays of lines) -> {firmwares: [{number, id, brand, name, drive, formats}],
   *  formats: [{id, owner, drive}]}; drive: [[lo, hi]] of {base, off}, both ends included */
  function parseRegistry(firmwares = REGISTRY_LINES.firmwares, formats = REGISTRY_LINES.formats) {
    const fw = dataLines(firmwares).map((l) => {
      const f = l.split("|").map((x) => x.trim());
      if (f.length !== 8) throw new Error(`registry: ${f.length} fields in a firmware line, 8 expected`);
      return { number: Number(f[0]), id: f[1], brand: f[2], name: f[3], drive: registryRanges(f[5]),
        formats: f[7] === "-" ? [] : f[7].split(",").map((x) => x.trim()) };
    });
    const fm = dataLines(formats).map((l) => {
      const f = l.split("|").map((x) => x.trim());
      if (f.length < 3) throw new Error("registry: a format line needs its id, owner and ranges");
      return { id: f[0], owner: Number(f[1]), drive: registryRanges(f[2]) };
    });
    return { firmwares: fw, formats: fm };
  }
  const REGISTRY = parseRegistry();
  /** the library ceiling on a device of SECTORS sectors (spec/data-rule.md 2): the first sector the library never takes */
  function ceiling(sectors) { return Math.floor((sectors - C.TOP_RESERVE) / C.CEIL_ALIGN) * C.CEIL_ALIGN; }
  function sectorAt(v, sectors) { return v.base === "END" ? sectors - 1 + v.off : v.base === "CEIL" ? ceiling(sectors) + v.off : v.off; }
  const spansAt = (drive, sectors) => drive.map(([lo, hi]) => [sectorAt(lo, sectors), sectorAt(hi, sectors)]);

  /** spans [[first, last]] (both included) -> sorted by first sector, overlapping and touching ones (next first <= this
   *  last + 1) merged, across format boundaries: the one form the plan id hashes (2.6.2) */
  function normSpans(spans) {
    const s = spans.filter(([a, b]) => a <= b).map(([a, b]) => [a, b]).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    const out = [];
    for (const [a, b] of s) {
      const last = out[out.length - 1];
      if (last && a <= last[1] + 1) out[out.length - 1] = [last[0], Math.max(last[1], b)];
      else out.push([a, b]);
    }
    return out;
  }
  /** SPANS less every span of CUTS */
  function cutSpans(spans, cuts) {
    let out = normSpans(spans);
    for (const [ca, cb] of normSpans(cuts)) {
      out = out.flatMap(([a, b]) => (cb < a || ca > b) ? [[a, b]] : [...(a < ca ? [[a, ca - 1]] : []), ...(b > cb ? [[cb + 1, b]] : [])]);
    }
    return out;
  }
  const overlaps = (spans, cuts) => spans.some(([a, b]) => cuts.some(([c, d]) => a <= d && c <= b));

  /** the plan's id (2.6.2): zlib's CRC-32 of big-endian u32 op, u32 target, then u32 first and u32 last (both included)
   *  of each span (normSpans), then u32 cells (1 for DATA, 0 for every other op); no span count. CANCEL's id is 0
   *  (nothing hashed; erase() sends 0). The worked ids of 2.6.2 are checks in scripts/web_mt_check.mjs. */
  function planId(op, target, spans, cells) {
    const b = [...be32(op), ...be32(target)];
    for (const [a, z] of spans) b.push(...be32(a), ...be32(z));
    b.push(...be32(cells ? 1 : 0));
    return crc32(Uint8Array.from(b));
  }

  /** the op and its target, by 2.6.1's rules (the receiver's: an op above 4, SLOT outside 1..62, a target other than 0
   *  for CANCEL, SAMPLES and EVERYTHING, DATA above 0x3FFF: OP; DATA 0 or 1: TARGET), checked here before anything is
   *  sent; throws MtError "input" */
  function checkEraseTarget(op, target) {
    if (!Number.isInteger(op) || op < 0 || op > 4) throw new MtError("input", `erase op ${op}: 0 CANCEL, 1 SAMPLES, 2 DATA, 3 SLOT, 4 EVERYTHING`);
    const t = target;
    if (op === ERASE_OP.SLOT) { if (!Number.isInteger(t) || t < C.FIRST || t > C.LAST) throw new MtError("input", `ERASE SLOT ${t}: slot ${C.FIRST}..${C.LAST}`); return; }
    if (op === ERASE_OP.DATA) {
      if (!Number.isInteger(t) || t < 0 || t > C.NUMBER_MAX) throw new MtError("input", `ERASE DATA ${t}: a registry number 2..${C.NUMBER_MAX}`);
      if (t === 0 || t === KERNEL) throw new MtError("input", `ERASE DATA ${t}: ${t ? "the kernel's" : "stock's"} data is never erased (reason TARGET)`);
      return;
    }
    if (t !== 0) throw new MtError("input", `ERASE ${ERASE_NAME[op]}: its target is 0, not ${t}`);
  }

  /** What an erase would erase on this device (4.2-4.4), worked out from the registry, the device's size (INFO word 14)
   *  and each slot's identity; stage 1 works out the same at the power-on and erases only when its id is the same.
   *  slots: [{slot, number}] (number: the slot's registry number, null when not identified: it shares nothing).
   *  -> {op, target, sectors, spans, total, cells, kept: [{format, owner, slots}], held: [slot], id}. DATA of a number a
   *  slot holds: held lists those slots, spans [] and id null (stage 1 would answer HELD: nothing is sent). Throws
   *  MtError "input" for a target out of range or a number the registry does not know (stage 1: UNKNOWN_NUMBER). */
  function planErase(op, target, { sectors, slots = [], registry = REGISTRY } = {}) {
    checkEraseTarget(op, target);
    if (op === ERASE_OP.CANCEL) throw new MtError("input", "CANCEL has no plan");
    if (!Number.isInteger(sectors) || sectors > 0xFFFFFFFF || ceiling(sectors) <= 0x700000) throw new MtError("input", `the device's size ${sectors} (INFO word 14) is not one a plan can use`);
    const END = sectors - 1;
    const fw = (n) => registry.firmwares.find((f) => f.number === n) || null;
    const fmt = (id) => registry.formats.find((f) => f.id === id) || null;
    const fmtSpans = (ids) => ids.flatMap((id) => (fmt(id) ? spansAt(fmt(id).drive, sectors) : []));
    const kernel = spansAt((fw(KERNEL) || { drive: [] }).drive, sectors);
    const samples = fmtSpans(SAMPLE_FORMATS), keep = fmtSpans(KEEP_FORMATS);
    let spans = [], cells = 0, held = [];
    const kept = [];
    if (op === ERASE_OP.SAMPLES) spans = samples;                                   // the library, its index extension, its folders
    else if (op === ERASE_OP.SLOT) spans = [[C.DRIVE_LO + target * C.PART, C.DRIVE_LO + target * C.PART + C.PART - 1]];
    else if (op === ERASE_OP.EVERYTHING) spans = cutSpans([[C.DRIVE_LO, END]], keep);   // MTER included: erased last (4.4)
    else {                                                                          // DATA(n): only THAT firmware's (4.2)
      const me = fw(target);
      if (!me) throw new MtError("input", `ERASE DATA ${target}: a number this page's registry does not know (stage 1: UNKNOWN_NUMBER)`);
      held = slots.filter((s) => s && s.number === target).map((s) => s.slot);
      if (held.length) return { op, target, sectors, spans: [], total: 0, cells: 0, kept: [], held, id: null };
      const others = slots.filter((s) => s && s.number !== null && s.number !== undefined && s.number !== target);
      // its formats: those it owns and those its line implements, never the kernel's, the samples or DN2V
      const mine = registry.formats.filter((f) => (f.owner === target || me.formats.includes(f.id))
        && f.owner !== KERNEL && !SAMPLE_FORMATS.includes(f.id) && !KEEP_FORMATS.includes(f.id));
      // a format stays while another identified slot's firmware owns or implements it
      const keptBy = (f) => others.filter((s) => s.number === f.owner || ((fw(s.number) || { formats: [] }).formats.includes(f.id))).map((s) => s.slot);
      const gone = [];
      for (const f of mine) {
        const by = keptBy(f);
        if (by.length) kept.push({ format: f.id, owner: f.owner, slots: by });
        else if (f.owner !== target) gone.push(f);                                  // (its own formats are inside its line)
      }
      const keptSpans = kept.flatMap((k) => spansAt(fmt(k.format).drive, sectors));
      spans = cutSpans([...spansAt(me.drive, sectors), ...gone.flatMap((f) => spansAt(f.drive, sectors))], [...keptSpans, ...kernel, ...samples]);
      cells = 1;
    }
    spans = cutSpans(spans, [...keep, [0, C.DRIVE_LO - 1]]);
    // the guard (4.1): nothing below the root or past the device's end; SAMPLES and DATA never a kernel range; never DN2V
    if (spans.some(([a, b]) => a < C.DRIVE_LO || b > END) || overlaps(spans, keep)
      || ((op === ERASE_OP.SAMPLES || op === ERASE_OP.DATA) && overlaps(spans, kernel))) throw new Error("erase plan: a span outside the guard");
    const total = spans.reduce((t, [a, b]) => t + b - a + 1, 0);
    return { op, target, sectors, spans, total, cells, kept, held, id: planId(op, target, spans, cells) };
  }

  const DATA_WHAT = { DN2Q: "the samples loaded into projects", DN2J: "the samples loaded into projects", DN2K: "the samples loaded into projects",
    DN2B: "the samples loaded into projects", DN2T: "microtuning", DN2P: "PERFORM", DN2S: "the settings of dn2mk2" };
  /** what an erase of one firmware's data takes and leaves, for the question before it */
  function dataText(plan) {
    const kept = plan.kept.map((k) => k.format), me = REGISTRY.firmwares.find((f) => f.number === plan.target) || { formats: [] };
    const what = (ids) => [...new Set(ids.map((id) => DATA_WHAT[id]).filter(Boolean))].join(", ");
    const gone = what(me.formats.filter((id) => !kept.includes(id))), left = what(kept);
    return `Erased: its own settings and records${gone ? `, ${gone}` : ""}.`
      + (left ? ` Left, another slot's firmware uses them: ${left}.` : "")
      + " Left too: the shared sample library, and your projects and sounds. The firmware itself is not wiped: the slot's sectors stay until another is stored there.";
  }

  /** ERASE's 16 bytes of arguments: u32 op, u32 target, u32 plan id, u32 confirm (the op's word) */
  function eraseArgs(op, target, id) {
    return [...be32(op), ...be32(target), ...be32(id >>> 0), ...be32(word4(ERASE_CONFIRM[op]))];
  }

  const asciiAt = (d, a, n) => { let s = ""; for (let i = a; i < a + n && d[i]; i++) s += String.fromCharCode(d[i]); return s; };
  const dateAt = (d, a) => { const s = asciiAt(d, a, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : ""; };
  /** the identity record a slot carries (SLOT part 1, bytes 0..63; the spec owner's final layout, 2026-11-28): 0 'MTID',
   *  4 u16 layout 1, 6 u16 size 64, 8..47 the descriptor's u16 number, u16 flags, u32 version (major, minor, patch,
   *  build), 16 B brand, 16 B name; 48..57 the build date "YYYY-MM-DD" (zeros: none), 58..59 zero, 60 CRC-32 of 0..59
   *  -> {number, flags, version, brand, name, date}, or null */
  function parseIdentity(d) {
    if (!d || d.length < 64 || get32(d, 0) !== C.MAGIC_ID) return null;
    const u16 = (i) => (d[i] << 8) | d[i + 1];
    if (u16(4) !== 1 || u16(6) !== 64 || crc32(d, 0, 60) !== get32(d, 60)) return null;
    return { number: u16(8), flags: u16(10), version: get32(d, 12), brand: asciiAt(d, 16, 16), name: asciiAt(d, 32, 16), date: dateAt(d, 48) };
  }
  /** a version word (major, minor, patch, build: a byte each) -> "0.72.1", "1.12" (the kit's version_text) */
  function versionText(v) {
    const p = [v >>> 24 & 255, v >>> 16 & 255, v >>> 8 & 255, v & 255];
    while (p.length > 2 && p[p.length - 1] === 0) p.pop();
    return p.join(".");
  }
  /** what the page calls a slot (the User, 2026-11-28: "no slot name, id in the protocol"): its MTID's name and version
   *  (and the date with DATE), else "Slot n (stock 1.12)" for stock's image, else "Slot n"; the header's free-text name
   *  is never shown. S: a slot with its identity (identities(), slotIdentity) */
  function slotText(s, { date = false } = {}) {
    const id = s && s.identity;
    if (id) return `${id.name || id.brand || "?"} ${versionText(id.version)}` + (date && id.date ? `, ${id.date}` : "");
    if (s && s.note) return s.note;   // no identity: the note is the name (the User, 2026-12-06)
    return `Slot ${s ? s.slot : "?"}` + (s && s.by === "stock 1.12" ? " (stock 1.12)" : "");
  }

  // -- the MTFW descriptor a build carries (spec/identity.md 3.4; layout 2 = layout 1 plus "YYYY-MM-DD" and two zero
  //    bytes just before the CRC). The page finds it in the MAIN OS image as the kit does (conformance/mtkit/identity.py
  //    find/parse: the magic, then a descriptor that parses and whose CRC checks), sends its offset as BEGIN2's desc_off
  //    (protocol 6 with identity records) and runs the receiver's END checks on it first; the reason IDENT, 12 << 8 | k --
  const MAGIC_FW = 0x4D544657;   // 'MTFW'
  // STAGE1 (the User, 2026-11-28: "we should actually refuse such image"): number 0 is Multitone's stage 1, which goes
  // into the flash as the OS; plain stock 1.12 carries no descriptor and still installs
  const IDENT = { MAGIC: 1, LAYOUT: 2, SIZE: 3, OUTSIDE: 4, CRC: 5, NUMBER: 6, REGISTRY: 7, STAGE1: 8 };
  const IDENT_SIZE = [76, 2140];  // the receiver's bounds on a descriptor's size (with its CRC)
  /** the receiver's END checks on the descriptor at OFF in IMG (its first IMGLEN bytes) -> 0, or IDENT's k (the order the
   *  rules were given: magic, layout 1 or 2, size 76..2140, inside the image, the CRC, number <= 0x3FFF, then for numbers
   *  0..3 brand and name the registry's, then number 0 refused: a stage-1 image, never a slot's) */
  function identReason(img, imgLen, off, registry = REGISTRY) {
    if (off >= imgLen || imgLen - off < 8) return IDENT.OUTSIDE;
    if (get32(img, off) !== MAGIC_FW) return IDENT.MAGIC;
    const layout = (img[off + 4] << 8) | img[off + 5], size = (img[off + 6] << 8) | img[off + 7];
    if (layout !== 1 && layout !== 2) return IDENT.LAYOUT;
    if (size < IDENT_SIZE[0] || size > IDENT_SIZE[1]) return IDENT.SIZE;
    if (size > imgLen - off) return IDENT.OUTSIDE;
    if (crc32(img, off, off + size - 4) !== get32(img, off + size - 4)) return IDENT.CRC;
    const number = (img[off + 8] << 8) | img[off + 9];
    if (number > C.NUMBER_MAX) return IDENT.NUMBER;
    const line = number <= 3 ? registry.firmwares.find((f) => f.number === number) : null;
    if (number <= 3 && (!line || asciiAt(img, off + 16, 16) !== line.brand || asciiAt(img, off + 32, 16) !== line.name)) return IDENT.REGISTRY;
    if (number === 0) return IDENT.STAGE1;
    return 0;
  }
  /** the descriptor at OFF (its structure already checked) -> {layout, size, number, flags, version, brand, name, date,
   *  countsOk}: countsOk is the kit's rule that its open list and ranges fill it exactly (it then counts as one) */
  function descriptorAt(img, off) {
    const u16 = (i) => (img[off + i] << 8) | img[off + i + 1];
    const layout = u16(4), size = u16(6), nr = u16(50), no = u16(68);
    const countsOk = no <= 16 && nr <= 64 && 72 + 48 * no + 20 * nr + (layout === 2 ? 12 : 0) + 4 === size;
    return { layout, size, number: u16(8), flags: u16(10), version: get32(img, off + 12), brand: asciiAt(img, off + 16, 16),
      name: asciiAt(img, off + 32, 16), date: layout === 2 ? dateAt(img, off + size - 16) : "", countsOk };
  }
  /** the MTFW descriptor of a MAIN OS image (its first IMGLEN bytes) -> {off (0xFFFFFFFF: none), desc, reason (0, or
   *  IDENT << 8 | k for one whose number or registry line is wrong), text, found (descriptors that check), stray ('MTFW'
   *  bytes that are not one)}. Two descriptors: text says so (the kit's member check wants exactly one). */
  function findDescriptor(img, imgLen = img.length, registry = REGISTRY) {
    const good = [];
    let stray = 0;
    for (let at = 0; at + 8 <= imgLen; at++) {
      if (img[at] !== 0x4D || get32(img, at) !== MAGIC_FW) continue;
      const k = identReason(img, imgLen, at, registry);
      const d = k === 0 || k === IDENT.NUMBER || k === IDENT.REGISTRY || k === IDENT.STAGE1 ? descriptorAt(img, at) : null;
      if (d && d.countsOk) good.push({ off: at, desc: d, k }); else stray++;
    }
    if (!good.length) return { off: 0xFFFFFFFF, desc: null, reason: 0, text: "", found: 0, stray };
    if (good.length > 1) return { off: 0xFFFFFFFF, desc: null, reason: 0, found: good.length, stray, text: `the firmware carries ${good.length} identities (MTFW descriptors), one expected` };
    const g = good[0];
    return { off: g.off, desc: g.desc, reason: g.k ? REASON.IDENT << 8 | g.k : 0, text: g.k ? reasonText(REASON.IDENT << 8 | g.k) : "", found: 1, stray };
  }
  /** FW (checkFirmware's result) -> its identity (findDescriptor) when it is a Multitone stage-1 image (registry line 0,
   *  IDENT STAGE1), else null: such an image is never sent to a slot (scripts/mt_cli.py stage1_image, guestrx.c IDENT 8) */
  function stage1Image(fw) {
    const id = fw && (fw.identity || (fw.v2 ? findDescriptor(fw.v2.payload, fw.v2.imgLen) : null));
    return id && id.reason === (REASON.IDENT << 8 | IDENT.STAGE1) ? id : null;
  }
  /** a slot (parseSlot) and its record (parseIdentity, or null) -> {number, by}: the record's number; else stock 1.12
   *  (number 0) by its image CRC; else null, not identified (2.5, 4.3 rule 1) */
  function slotIdentity(s, rec) {
    if (!s || !s.used) return { number: null, by: "" };
    if (rec) return { number: rec.number, by: "MTID", identity: rec };
    if (s.format === C.VERSION2 && s.imgCrc === C.STOCK_IMG_CRC) return { number: 0, by: "stock 1.12" };
    return { number: null, by: "" };
  }

  /** ERASE STATUS's 96 bytes (2.6.4, big-endian) -> {request, checkpoint, result}, or null when short. Each part's
   *  fields are zeros when its present byte is 0.
   *    0 request: u8 present, u8 op, u16 0, u32 target, plan id, serial, confirm
   *   20 checkpoint: u8 present, u8 phase, u8 tries, u8 0, u32 serial, sectors erased, sectors in the plan, sequence
   *   40 result: u8 present, u8 outcome, u8 reason (the driver's, FAILED and GAVE_UP), u8 op, u32 target, plan id
   *      (stage 1's), serial, sectors erased, sectors in the plan, u16 checks done, u16 checks in the plan, u32 the
   *      failing sector, the driver's return or the sector's first word, cells erased, cells kept, formats kept, u64
   *      slots at 88 (bit k - 1 = slot k). The result is this request's when its serial is the request's.
   *      SAMPLES names no kept format; its bit 31 (stage 1 1.3.0): the sample library of a firmware that has not joined
   *      was there and is left (libraryKept; spec/sample-library.md 9). */
  function parseEraseStatus(d) {
    if (!d || d.length < C.ERASE_STATUS_BYTES) return null;
    const u16 = (i) => (d[i] << 8) | d[i + 1];
    const hi = get32(d, 88), lo = get32(d, 92);
    const slots = [];
    for (let k = C.FIRST; k <= C.LAST; k++) if (k <= 32 ? (lo >>> (k - 1)) & 1 : (hi >>> (k - 33)) & 1) slots.push(k);
    const outcome = d[41], phase = d[21];
    return {
      request: { present: d[0] === 1, op: d[1], target: get32(d, 4), planId: get32(d, 8), serial: get32(d, 12), confirm: get32(d, 16) },
      checkpoint: { present: d[20] === 1, phase, phaseName: ERASE_PHASE[phase] || "?", tries: d[22], serial: get32(d, 24),
        done: get32(d, 28), planned: get32(d, 32), sequence: get32(d, 36) },
      result: { present: d[40] === 1, outcome, outcomeName: ERASE_OUTCOME[outcome] || "?", reason: d[42],
        reasonName: outcome === 5 || outcome === 6 ? ERASE_FAIL[d[42]] || "?" : "", op: d[43], target: get32(d, 44), planId: get32(d, 48),
        serial: get32(d, 52), sectorsErased: get32(d, 56), sectorsPlanned: get32(d, 60), checksDone: u16(64), checksPlanned: u16(66),
        failingSector: get32(d, 68), failValue: get32(d, 72), cellsErased: get32(d, 76), cellsKept: get32(d, 80), formatsKept: d[43] === 1 ? 0 : get32(d, 84),
        libraryKept: d[43] === 1 && d[84] >>> 7 === 1, slots },
    };
  }
  // -- LOCK (11, protocol 5; dn2-wishes docs/design/multitone/lock.md 4, guestrx.c lock_take at claude/lock-erase
  //    56e1373b): stock 1.12's own protection SET for sounds (presets), kits and projects. One bank per message, at
  //    most 32 items; n is 0-based in the bank. A SET, never a toggle: asking twice gives the same state. --
  const LOCK_KINDS = [
    { kind: 0, name: "sound", banks: 8, per: 256 },          // banks A..H, 256 sounds each
    { kind: 1, name: "kit", banks: 8, per: 128 },            // banks A..H, 128 kits each
    { kind: 2, name: "project", banks: 1, per: 128 },        // bank 0, projects 0..127 (never stock's slot 128)
  ];
  const LOCK_STATUS = { 0: "done", 1: "refused (a bad field, or an install open)", 2: "unknown command (a build before protocol 5)",
    3: "stock's protection list could not be written", 4: "no +Drive, or the receiver is held", 5: "done, some items not in the asked state",
    6: "busy: an earlier LOCK is not answered yet" };
  /** a kind as a number (0..2) or a name ("sound" or "preset", "kit", "project") -> its LOCK_KINDS entry, or null */
  function lockKind(k) {
    const n = typeof k === "string" ? { sound: 0, preset: 0, kit: 1, project: 2 }[k.toLowerCase()] : k;
    return LOCK_KINDS.find((x) => x.kind === n) || null;
  }
  /** the receiver's limits (lock_take), checked before anything is sent; throws MtError "input" */
  function checkLock(kind, bank, items) {
    const k = lockKind(kind);
    if (!k) throw new MtError("input", `LOCK: kind ${kind}: sound (or preset), kit or project`);
    if (!Number.isInteger(bank) || bank < 0 || bank >= k.banks) throw new MtError("input", `LOCK ${k.name}: bank ${bank}: ${k.banks > 1 ? `0..${k.banks - 1} (A..H)` : "0 (projects have one bank)"}`);
    if (!Array.isArray(items) || !items.length) throw new MtError("input", "LOCK: no items");
    const bad = items.find((n) => !Number.isInteger(n) || n < 0 || n >= k.per);
    if (bad !== undefined) throw new MtError("input", `LOCK ${k.name}: item ${bad}: 0..${k.per - 1} in the bank`);
    return k;
  }
  /** LOCK's arguments for one message (at most LOCK_MAX items) */
  function lockArgs(kind, bank, items, locked) {
    return [...be32(kind), ...be32(locked ? 1 : 0), ...be32(bank), ...be32(items.length), ...items.flatMap((n) => be32(n))];
  }
  /** LOCK's reply data (u32 count, count x u8 item: bit 0 the item's bit after, bit 1 stock's query now, bit 7 stock's
   *  SET refused it) for ITEMS asked LOCKED -> [{n, ok, locked, query, refused, text}], or null when short */
  function parseLock(d, k, items, locked) {
    if (!d || d.length < 4 || get32(d, 0) !== items.length || d.length < 4 + items.length) return null;
    const want = locked ? 1 : 0;
    return items.map((n, i) => {
      const b = d[4 + i], bit = b & 1, query = (b >> 1) & 1, refused = !!(b & 0x80), ok = bit === want;
      const text = ok ? (bit ? "locked" : "unlocked") + (query !== bit ? `, though stock reads it as ${query ? "protected" : "not protected"} now${query ? " (a project opened read-only this session)" : ""}` : "")
        : refused ? `not ${locked ? "locked" : "unlocked"}: stock refused it (${k.kind === 2 ? "an empty project slot" : `an empty slot, or a ${k.name} with no name`})`
          : `not ${locked ? "locked" : "unlocked"}: it stays ${bit ? "locked" : "unlocked"}`;
      return { n, ok, locked: !!bit, query: !!query, refused, text };
    });
  }

  /** formats kept's bits -> the format ids: bit i (bit 0 the least significant) = the i-th format line of formats.txt,
   *  0-based, comments skipped (2.6.3). REGISTRY_LINES.formats must keep the file's order (the check compares them). */
  function keptFormats(mask, registry = REGISTRY) { return registry.formats.filter((_, i) => i < 32 && (mask >>> i) & 1).map((f) => f.id); }

  /** The page's timers for a transfer, run in a dedicated Worker: Chrome holds a hidden tab's own timers to about one
   *  wake-up a second (the pace between packets then stalls a transfer when the user switches tabs); a worker's
   *  timers are not held that way. -> {setTimeout(f, ms) -> id, clearTimeout(id)}; the plain timers outside a page
   *  (Node, tests) or when no worker can start. If the worker fails later, its waiting timers move to the plain ones. */
  let bgTimers = null;
  function timers() {
    if (bgTimers) return bgTimers;
    const g = root;
    const plain = { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t) };
    if (!g || typeof g.Worker !== "function" || typeof g.Blob !== "function" || !g.URL || typeof g.document === "undefined") return (bgTimers = plain);
    const src = "const T=new Map();onmessage=(e)=>{const[id,ms]=e.data;if(ms<0){clearTimeout(T.get(id));T.delete(id);return}"
      + "T.set(id,setTimeout(()=>{T.delete(id);postMessage(id)},ms))}";
    const waiting = new Map();                     // id -> {f, due, plainId}
    let worker = null, n = 0, failed = false;
    const fail = () => {                           // the worker stopped: every waiting timer goes to the plain timers
      if (failed) return;
      failed = true;
      const now = Date.now();
      for (const [id, w] of waiting) w.plainId = setTimeout(() => { waiting.delete(id); w.f(); }, Math.max(0, w.due - now));
    };
    try {
      worker = new g.Worker(g.URL.createObjectURL(new g.Blob([src], { type: "text/javascript" })));
      worker.onmessage = (e) => { const w = waiting.get(e.data); if (!w) return; waiting.delete(e.data); w.f(); };
      worker.onerror = fail;
    } catch (_) { return (bgTimers = plain); }
    bgTimers = {
      setTimeout(f, ms) {
        const id = ++n, d = Math.max(0, Number(ms) || 0), w = { f, due: Date.now() + d, plainId: null };
        waiting.set(id, w);
        if (failed) w.plainId = setTimeout(() => { waiting.delete(id); f(); }, d);
        else { try { worker.postMessage([id, d]); } catch (_) { fail(); } }
        return id;
      },
      clearTimeout(id) {
        const w = waiting.get(id);
        if (!w) return;
        waiting.delete(id);
        if (w.plainId !== null) clearTimeout(w.plainId);
        else if (!failed) { try { worker.postMessage([id, -1]); } catch (_) { /* gone: its message is dropped anyway */ } }
      },
    };
    return bgTimers;
  }

  /** The session. opts: send(bytes), log(text), progress(done, total), setTimeout/clearTimeout and C's values.
   *  allow(text): the user has to press YES on the Digitone II (text says so); allow("") when that is over.
   *  Feed every incoming 7D 03 and 7D 01 message to receive(). One request at a time. */
  function createManager(opts) {
    const o = Object.assign({}, C, opts);
    const setT = o.setTimeout || timers().setTimeout;
    const clearT = o.clearTimeout || timers().clearTimeout;
    const log = o.log || (() => {});
    const progress = o.progress || (() => {});
    let seq = (Math.random() * 0x7FFF) | 0, pending = null, aborted = false;   // ids from a random start (pages on one DN2)
    // PAUSE (docs/protocol-7d03.md section 1, the User 2026-11-28): bit 15 of the seq on every message of a transfer
    // whose "pause engine" is on (o.pause, default on): the DN2 holds its engine and resumes 2 s after the last one;
    // the counter runs in bits 0..14, replies echo all 16 bits
    let pausing = false;
    async function transfer(fn) {
      const was = pausing;
      pausing = o.pause !== false;
      try { return await fn(); } finally { pausing = was; }
    }

    function settle(ok, v) {
      const p = pending; if (!p) return;
      pending = null; clearT(p.timer); ok ? p.resolve(v) : p.reject(v);
    }
    function once(cmd, args, ms, channel = HEADER[5]) {
      if (pending) return Promise.reject(new MtError("busy", "a request is already waiting"));
      seq = (seq + 1) & C.SEQ_MASK;
      const s = seq | (pausing && channel === HEADER[5] ? C.PAUSE : 0);
      return new Promise((resolve, reject) => {
        pending = { seq: s, cmd, channel, resolve, reject,
          timer: setT(() => settle(false, new MtError("timeout", `no answer to command ${cmd} in ${ms} ms`)), ms) };
        try { o.send(message(s, cmd, args, channel)); } catch (e) { settle(false, new MtError("send", "the MIDI port refused the message")); }
      });
    }
    async function request(cmd, args, ms, tries = o.TRIES, channel = HEADER[5]) {
      for (let k = 1; ; k++) {
        if (aborted) throw new MtError("aborted", "stopped");
        try { return await once(cmd, args, ms, channel); } catch (e) {
          if (e.code !== "timeout" || k >= tries) throw e;
          log(`${e.message}: sent again (${k + 1}/${tries})`);
        }
      }
    }
    function receive(bytes) {
      const r = pending && parse(bytes, pending.channel);
      if (r && r.seq === pending.seq && r.cmd === pending.cmd) settle(true, r);
    }
    function device(r, what) {
      if (r.status !== 0) throw new MtError("device", `${what}: ${statusText(r.status)}`);
      return r;
    }
    /** as request(); a firmware that wants a YES on the Digitone II first (C.NEEDS_YES) is asked to put the question, and the request is sent
     *  again after the YES. MtError "permission" without it: nothing was done, and the text says what to press */
    async function allowed(cmd, args, ms, tries = o.TRIES) {
      const r = await request(cmd, args, ms, tries);
      if (r.status !== 1 || r.data.length) return r;             // (a refusal with data has its own reason)
      if ((await readInfo(o.TRIES)).fwNumber !== o.NEEDS_YES) return r;
      await askYes();
      return request(cmd, args, ms, tries);
    }
    const permission = (k, untouched) => Object.assign(new MtError("permission", ALLOW_TEXT[k]), { untouched, need: k });
    /** CONFIRM is sent again and again: while the question stands or the YES holds it changes nothing and its answer tells of the YES; after a
     *  NO, or the question's 20 s (which start again when a key only wakes a dimmed screen), it is refused for 30 s */
    async function askYes() {
      const arm = (args, tries) => request(REMOTE.ARM, args, o.INFO_TIMEOUT_MS, tries, REMOTE.CHANNEL);
      const why = (st) => permission({ [REMOTE.OFF]: "setting", [REMOTE.BUSY]: "home", [REMOTE.REFUSED]: "no" }[st] || "silent", true);
      let up = false;
      try {
        for (const end = Date.now() + o.YES_WAIT_MS; ;) {
          const q = await arm([REMOTE.ASK], o.TRIES);
          if (q.status !== 0 || q.data.length < 4) throw why(q.status);
          const number = [...q.data.subarray(0, 4)];
          let c = null;                                          // (its number is good once: never the same message twice)
          try { c = await arm([REMOTE.CONFIRM, ...REMOTE.WORD, ...number, REMOTE.FIRMWARE], 1); } catch (e) { if (e.code !== "timeout") throw e; }
          if (c && c.status !== 0) throw why(c.status);
          if (c && c.data[1] === REMOTE.FIRMWARE) return;
          if (c && !up) { up = true; log(ALLOW_TEXT.press); if (o.allow) o.allow(ALLOW_TEXT.press); }
          if (Date.now() >= end) throw permission(up ? "no" : "silent", true);
          await new Promise((f) => setT(f, o.YES_POLL_MS));
        }
      } catch (e) {
        throw e.code === "timeout" ? permission("silent", true) : e;
      } finally {
        if (up && o.allow) o.allow("");
      }
    }
    /** -> parseInfo(); MtError "nochannel" when the firmware has no 7D 03 receiver */
    function info(tries = 1) { aborted = false; return readInfo(tries); }
    async function readInfo(tries) {
      let r;
      try { r = await request(CMD.INFO, [], o.INFO_TIMEOUT_MS, tries); } catch (e) {
        if (e.code === "timeout") throw new MtError("nochannel", "the Digitone II did not answer Multitone's receiver (a firmware without it, or not started yet)");
        throw e;
      }
      const i = parseInfo(device(r, "INFO").data);
      if (!i) throw new MtError("device", "INFO answered too short");
      if (i.proto < o.PROTO_MIN || i.proto > o.PROTO) throw new MtError("device", `the receiver speaks protocol ${i.proto}; this page speaks ${o.PROTO_MIN} to ${o.PROTO}`);
      return i;
    }
    function checkSlot(n, zero) {
      if (!Number.isInteger(n) || n < (zero ? 0 : o.FIRST) || n > o.LAST) throw new MtError("input", `slot ${n}: 1..${o.LAST}${zero ? " (or 0: none)" : ""}`);
    }
    async function readSlot(n) {
      checkSlot(n, false);
      const r = await request(CMD.SLOT, be32(n), o.INFO_TIMEOUT_MS);
      if (r.status !== 0) return { slot: n, used: false, empty: false, error: statusText(r.status) };
      return parseSlot(n, r.data);
    }
    /** SIDECAR (16, spec/sample-sidecar.md 6.1): place PLACE (0..128) -> {place, state, length, bytes}: state 0 current,
     *  1 none, 2 stale, 3 the slot empty, 4 does not read; bytes (all LENGTH of them) for 0 and 2, else null. A receiver
     *  without SIDECAR (status 2): {place, state: null} (stage 1 answers it from 2026-12-10 without INFO's bit 5) */
    async function sidecar(place) {
      if (!Number.isInteger(place) || place < 0 || place >= o.SIDECAR_PLACES) throw new MtError("input", `place ${place}: 0..${o.SIDECAR_PLACES - 1}`);
      aborted = false;
      let out = null, length = 0, state = null;
      for (let off = 0; off === 0 || off < length; off += o.SIDECAR_CHUNK) {
        const r = await request(CMD.SIDECAR, [place, off >> 8, off & 0xFF], o.INFO_TIMEOUT_MS);
        if (r.status === 2 && off === 0) return { place, state: null, length: 0, bytes: null };
        device(r, `SIDECAR ${place}`);
        if (r.data.length < 5) throw new MtError("device", `SIDECAR ${place} answered ${r.data.length} B`);
        const st = r.data[0], len = get32(r.data, 1);
        if (off === 0) {
          state = st; length = len;
          if ((st !== 0 && st !== 2) || !len) return { place, state, length: 0, bytes: null };
          if (len > 64 * 512) throw new MtError("device", `SIDECAR ${place}: length ${len}`);
          out = new Uint8Array(len);
        } else if (st !== state || len !== length) {
          throw new MtError("changed", `SIDECAR ${place} changed while it was read`);
        }
        const part = r.data.subarray(5, 5 + Math.min(o.SIDECAR_CHUNK, length - off));
        if (part.length !== Math.min(o.SIDECAR_CHUNK, length - off)) throw new MtError("device", `SIDECAR ${place} at ${off}: ${part.length} B`);
        out.set(part, off);
      }
      return { place, state, length, bytes: out };
    }
    /** one slot's header -> parseSlot() */
    function slot(n) { aborted = false; return readSlot(n); }
    /** every slot, FIRST..LAST, in order; each() sees each one as it arrives */
    async function slotsNow(each = () => {}) {
      aborted = false;
      const out = [];
      for (let n = o.FIRST; n <= o.LAST; n++) { const s = await readSlot(n); out.push(s); each(s); }
      return out;
    }
    async function writeSector(c, off, asks) {
      const n = Math.min(o.SECTOR, c.length - off);
      const args = [...be32(off), ...c.subarray(off, off + n)];
      for (let k = 1; ; k++) {
        if (aborted) throw new MtError("aborted", "stopped");
        let w;
        try { w = await once(CMD.WRITE, args, o.WRITE_TIMEOUT_MS); } catch (e) {
          if (e.code !== "timeout" || k >= o.TRIES) throw e;
          log(`${e.message}: sent again (${k + 1}/${o.TRIES})`);
          continue;
        }
        const next = w.data.length >= 4 ? get32(w.data, 0) : -1;
        if (w.status === 0 && next === off + n) return next;
        // a resend whose first copy the DN2 took (its reply was lost): guestrx.c takes a full sector again but
        // refuses a short last one (status 1) while its next offset already stands past it
        if (k > 1 && w.status === 1 && next === off + n) { log(`the sector at ${off} was already taken`); return next; }
        // (no YES any more: refused without data. A new YES given since: the install is dropped all the same, the kit says so with its offset)
        if (asks && w.status === 1 && (!w.data.length || !(await readInfo(o.TRIES)).receiving)) throw permission("ended", false);
        throw new MtError("device", `WRITE at ${off}: ${statusText(w.status)}, next ${next}`);
      }
    }
    /** a refusal of BEGIN / BEGIN2 / END with its reason word (protocol 4, 2.8) -> MtError "refused" with .reason */
    function refusedBy(what, why, tail) {
      const e = new MtError("refused", `${what}: the DN2 refused the firmware: ${reasonText(why)} (reason ${REASON_NAME[why >>> 8] || "?"} ${why & 0xFF})${tail}`);
      e.reason = why;
      return e;
    }
    /** stores FW (checkFirmware's result, ok) in SLOT under NAME: format v2 (fw.v2) to a receiver of protocol 2,
     *  else v1 (the container); the header is written last, by the DN2, only when every sector read back gives the
     *  CRC. Protocol 4 (CHECKS_MIN): format v2 only, and the install checks (installChecks) run here first: a firmware
     *  that fails one is never sent (MtError "checks", INFO alone sent); the DN2's reason words are read and said.
     *  Below protocol 4: as before (no checks here; the receiver has none). Protocol 6 with identity records (INFO word
     *  12 bit 2): the image's MTFW descriptor is found here (findDescriptor) and its offset sent as BEGIN2's desc_off
     *  (0xFFFFFFFF: none, the slot is not identified); one the receiver would refuse (IDENT) is never sent. NAME is no
     *  longer used (the User, 2026-11-28): zeros are sent in its place, a slot is named by its identity. Protocol 7
     *  (INFO word 12 bit 3): NOTE (text, up to 32 characters; "" none) goes with BEGIN2 and END writes it with the
     *  header; a receiver without notes gets none (the note is then not stored: result note null).
     *  -> {slot, format, len, crc, readBack, descOff, note} */
    async function installNow(fw, n, name, note = "") {
      void name;                                   // (kept in the signature; never sent)
      if (!fw || !fw.ok || !(fw.bytes instanceof Uint8Array)) throw new MtError("input", "no checked firmware");
      checkSlot(n, false);
      aborted = false;
      if (crc32(fw.bytes) !== fw.crc) throw new MtError("input", "the container changed since it was checked");
      // a Multitone stage-1 image (descriptor line 0) is never sent, whatever the receiver: it is the flash's OS
      const s1 = stage1Image(fw);
      if (s1) throw Object.assign(new MtError("checks", `Not sent: ${s1.text}.`), { reason: s1.reason, untouched: true });
      const i = await afterReport(await readInfo(o.TRIES));
      const checks = i.proto >= o.CHECKS_MIN;
      const v2 = i.proto >= 2 && fw.v2 ? fw.v2 : null;
      const untouched = (e) => Object.assign(e, { untouched: true });   // nothing reached the slot
      if (checks && !v2) throw untouched(new MtError("checks", `Not sent: ${reasonText(REASON.V1 << 8 | 1)}${fw.v2error ? ` (${fw.v2error})` : ""}.`));
      if (!v2 && fw.v1error) throw untouched(new MtError("checks", `Not sent: ${fw.v1error}${fw.v2error ? ` (format v2: ${fw.v2error})` : ""}.`));
      const c = v2 ? v2.payload : fw.bytes, crc = crc32(c);
      if (v2 && crc !== v2.crc) throw new MtError("input", "the v2 payload changed since it was made");
      if (checks) {
        const k = installChecks(v2, { stockTable: o.stockTable || await stockTable(v2.base || C.BASE) });
        if (!k.ok) throw untouched(Object.assign(new MtError("checks", `Not sent: ${k.text}.`), { reason: k.reason }));
      }
      let descOff = null;                          // (no trailing word: a receiver without identity records)
      if (v2 && i.proto >= o.ERASE_MIN && i.caps !== null && (i.caps & o.CAP_IDENT)) {
        const id = findDescriptor(v2.payload, v2.imgLen);
        if (id.reason || id.text) throw untouched(Object.assign(new MtError("checks", `Not sent: ${id.text}.`), { reason: id.reason }));
        descOff = id.off;
      }
      const notes = !!v2 && i.proto >= o.NOTE_MIN && i.caps !== null && !!(i.caps & o.CAP_NOTE);
      const b = v2 ? await allowed(CMD.BEGIN2, begin2Args(n, v2, "", descOff, notes ? note : null), o.WRITE_TIMEOUT_MS)
        : await allowed(CMD.BEGIN, [...be32(n), ...be32(c.length), ...be32(crc), ...be32(o.BASE), ...nameBytes("")], o.WRITE_TIMEOUT_MS);
      const bWhy = checks && b.data.length >= 4 ? get32(b.data, 0) : 0;
      if (b.status === 1 && bWhy) throw untouched(refusedBy(v2 ? "BEGIN2" : "BEGIN", bWhy, "; nothing written."));
      device(b, v2 ? "BEGIN2" : "BEGIN");
      log(`BEGIN${v2 ? "2" : ""} slot ${n}: format v${v2 ? 2 : 1}, ${c.length} B, CRC ${hex8(crc)}, ${Math.ceil(c.length / o.SECTOR)} sectors; the slot's header is now zero`);
      progress(0, c.length);
      const asks = i.fwNumber === o.NEEDS_YES;       // (the YES has to last to the END; an install that lost it is never gone on with)
      for (let off = 0; off < c.length;) { off = await writeSector(c, off, asks); progress(off, c.length); }
      const e = await endOrRecover(n, c.length, crc, asks);
      if (e.recovered) {
        log(`END: its answer was lost; slot ${n}'s header holds this firmware (${c.length} B, CRC ${hex8(crc)})`);
        return { slot: n, format: v2 ? 2 : 1, len: c.length, crc, readBack: crc, descOff };
      }
      const got = e.data.length >= 4 ? get32(e.data, 0) : 0;
      const eWhy = checks && e.data.length >= 8 ? get32(e.data, 4) : 0;   // protocol 4: the reason word after the CRC
      if (asks && e.status === 1 && !eWhy) throw permission("ended", false);
      if (e.status === 1 && eWhy) throw refusedBy("END", eWhy, "; no header written");
      if (e.status !== 0) throw new MtError("device", `END: read back CRC ${hex8(got)}, sent ${hex8(crc)}, ${statusText(e.status)}; no header written`);
      if (got !== crc) throw new MtError("unknown", `END answered 0 but read back CRC ${hex8(got)}, sent ${hex8(crc)}: forget slot ${n}`);
      log(`END: the DN2 read slot ${n} back, CRC ${hex8(got)}, and wrote its header`);
      return { slot: n, format: v2 ? 2 : 1, len: c.length, crc, readBack: got, descOff, note: notes ? String.fromCharCode(...noteBytes(note)) : null };
    }
    /** NOTE (14, protocol 7): slot N's note rewritten to TEXT ("" removes it), nothing else of the slot changed. INFO
     *  first: a receiver without notes gets nothing (MtError "proto"). -> the note as the DN2 now holds it */
    async function setNote(n, text) {
      checkSlot(n, false);
      aborted = false;
      const i = await readInfo(o.TRIES);
      if (i.proto < o.NOTE_MIN || i.caps === null || !(i.caps & o.CAP_NOTE)) throw new MtError("proto", `the receiver speaks protocol ${i.proto}: no slot notes (protocol ${o.NOTE_MIN} and later)`);
      const r = await request(CMD.NOTE, [...be32(n), ...noteBytes(text)], o.WRITE_TIMEOUT_MS);
      if (r.status === 1) throw new MtError("refused", `NOTE ${n}: refused (an empty slot, or an install is open)`);
      device(r, `NOTE ${n}`);
      const p = await request(CMD.SLOT, [...be32(n), ...be32(1)], o.INFO_TIMEOUT_MS);
      return p.status === 0 ? parseNote(p.data, 64) : "";
    }
    /** END, recovering when its answer does not come (29 Nov 2026 on the DN2: twice no answer in 120 s, the slot left
     *  without a header, the next command answered). INFO tells which case it is: the receiver still open on slot N with
     *  every byte in = END never arrived (sent again; END closes the receiver, so it is resent only then); the receiver
     *  closed = END ran and only its answer was lost (the slot's header decides). -> END's reply, or {recovered: true} */
    async function endOrRecover(n, len, crc, asks) {
      for (let k = 1; k <= o.END_SENDS; k++) {
        try { return await request(CMD.END, [], o.END_TIMEOUT_MS, 1); } catch (err) { if (err.code !== "timeout") throw err; }
        let i;
        try { i = await readInfo(o.TRIES); } catch (err) {
          throw new MtError("unknown", `no answer to END, nor to INFO: the receiver is stuck; whether slot ${n} holds the firmware is not known`);
        }
        log(`no answer to END in ${o.END_TIMEOUT_MS / 1000} s (${k}/${o.END_SENDS}); INFO: receiving ${i.receiving}, slot ${i.rxSlot}, next ${i.next}`);
        if (i.receiving && i.rxSlot === n && i.next === len) { log("the receiver still waits for END (it never arrived): sent again"); continue; }
        if (i.receiving) throw new MtError("unknown", `no answer to END; the receiver is open on slot ${i.rxSlot} at ${i.next} B: install again`);
        const s = await readSlot(n);
        if (s.used && s.len === len && s.crc === crc) return { recovered: true };
        if (asks) throw new MtError("unknown", `no answer to END, and slot ${n} holds no firmware: start the install again`);   // (or the YES ended)
        throw new MtError("unknown", `no answer to END; it ran (the receiver closed) but slot ${n} holds no header of this firmware: install again`);
      }
      throw new MtError("unknown", `END sent ${o.END_SENDS} times, never answered, the receiver still waiting: install again`);
    }
    /** An install waits for the running firmware's healthy report (30 s of UI after its start). Firmwares before Wishes 2.2.0
     *  write that report through the sector buffer an install fills: in the middle of one it could wipe the root, and the
     *  pick was gone (measured on a DN2, 2026-12-31). I: INFO's answer. Nothing to wait for: no guest, no pending start,
     *  a report made, or a receiver that does not say. A firmware that never reports is waited for REPORT_WAIT_MS. */
    async function afterReport(i) {
      const due = (x) => !!x.bootedAsGuest && !!x.pending && x.healthState === 0;
      if (!due(i)) return i;
      log("the DN2 started a moment ago: the install begins when its firmware has reported a good start (30 s after it)");
      (o.waiting || (() => {}))(true);
      try {
        for (let left = o.REPORT_WAIT_MS; left > 0 && due(i); left -= o.REPORT_POLL_MS) {
          await new Promise((f) => setT(f, o.REPORT_POLL_MS));
          i = await readInfo(o.TRIES);
        }
      } catch (e) {
        throw Object.assign(e, { untouched: true });     // (Abort or a lost port while waiting: nothing was sent)
      } finally { (o.waiting || (() => {}))(false); }
      return i;
    }

    /** SLOT 0: none (stage 1 goes on as itself, 1.12 + Multitone). The root's pending and tries are cleared. */
    async function pick(n) {
      checkSlot(n, true);
      aborted = false;
      device(await request(CMD.PICK, be32(n), o.WRITE_TIMEOUT_MS), `PICK ${n}`);
      return readInfo(o.TRIES);
    }
    /** the slot's header zeroed; the pick cleared if it was that slot */
    async function forget(n) {
      checkSlot(n, false);
      aborted = false;
      device(await allowed(CMD.FORGET, be32(n), o.WRITE_TIMEOUT_MS), `FORGET ${n}`);
      return readInfo(o.TRIES);
    }
    /** ROUTE (protocol 3): false sets the reset route. NOBS true (the route without the reset) is REFUSED here, before
     *  anything is sent: proven on the DN2 to wipe the +Drive (2026-11-27, Wishes claude/drive-wipe e92a7709: the
     *  guest's +Drive start-up fails, the next stock boot reformats it). The pages never offer it.
     *  INFO first: a receiver below protocol 3 gets nothing (MtError "proto"). -> readInfo() after it */
    async function route(nobs) {
      if (nobs) throw new MtError("refused", "the route without the reset wipes the +Drive: this page never sends it");
      aborted = false;
      const i = await readInfo(o.TRIES);
      if (i.proto < o.ROUTE_MIN) throw new MtError("proto", `the receiver speaks protocol ${i.proto}: no ROUTE (protocol ${o.ROUTE_MIN} and later)`);
      device(await allowed(CMD.ROUTE, be32(nobs ? o.ROOT_NOBS : 0), o.WRITE_TIMEOUT_MS), "ROUTE");
      return readInfo(o.TRIES);
    }
    /** RESTART (command 10, as Wishes' scripts/mt_cli.py restart): the running firmware restarts the DN2 200 ms after
     *  its answer (Wishes from 2.2.0 and stage 1 from 1.3.0 write the working project first, about 13 MB: a second or two more, not
     *  measured on a DN2; if the +Drive refuses a write the DN2 stays up, and nothing is lost: the page then asks for off and on).
     *  For about 30 s after its start the OS still works through jobs of its own (it saves the working project, reads the +Drive), and
     *  such a receiver drops a RESTART it answered with 0 (measured on a DN2, 2026-12-31: 0 of 133 at 10 to 27 s, 67 of 67 from 36 s).
     *  So: it is asked again while the DN2 still answers, RESTART_WAIT_MS at most; STILL() at the first time. Never throws: -> {ok, status, why}; not ok (no answer, refused: REMOTE CONTROL OFF or an install open,
     *  a firmware without RESTART, no +Drive or an erase under way): the user switches the DN2 off and on.
     *  A firmware that wants a YES first is asked (allowed()); .need says what was missing: "setting", "home", "no", "silent" */
    async function restart(still = () => {}) {
      aborted = false;
      for (const end = Date.now() + o.RESTART_WAIT_MS, first = { yes: true }; ; first.yes = false) {
        const r = await restartOnce();
        if (!r.ok || await left()) return r;
        if (aborted) return { ok: false, status: null, why: "stopped" };
        if (Date.now() >= end) return { ok: false, status: 0, why: "the DN2 took RESTART but did not restart" };
        if (first.yes) still();
        log("RESTART taken, but the DN2 is still up (it works on something): asked again");
      }
    }
    /** after a RESTART: true once INFO goes unanswered twice (the DN2 left), false when it still answers after RESTART_AGAIN_MS */
    async function left() {
      let missed = 0;
      for (const end = Date.now() + o.RESTART_AGAIN_MS; Date.now() < end && !aborted;) {
        await new Promise((f) => setT(f, o.RESTART_POLL_MS));
        try { await request(CMD.INFO, [], o.INFO_TIMEOUT_MS, 1); missed = 0; } catch (e) {
          if (e.code === "aborted") return false;
          if (e.code !== "timeout" || ++missed === 2) return true;   // (not a timeout: the port is gone)
        }
      }
      return false;
    }
    async function restartOnce() {
      let r;
      try { r = await allowed(CMD.RESTART, [], o.INFO_TIMEOUT_MS, 1); } catch (e) {
        if (e.code === "permission") return { ok: false, status: 1, why: e.message, need: e.need };
        return { ok: false, status: null, why: e.code === "timeout" ? "no answer to RESTART" : String(e.message || e) };
      }
      const why = { 1: "refused: REMOTE CONTROL is OFF (USB CONFIG) or an install is open", 2: "this firmware has no RESTART",
        4: "no +Drive, or an erase under way" };
      return r.status === 0 ? { ok: true, status: 0, why: "" } : { ok: false, status: r.status, why: why[r.status] || statusText(r.status) };
    }

    // -- ERASE (protocol 6, the block above createManager): INFO first, every time; a receiver below protocol 6, or one
    //    whose capabilities lack ERASE, gets nothing but INFO (MtError "proto") --
    function eraseReady(i) {
      if (i.proto < o.ERASE_MIN) throw new MtError("proto", `the receiver speaks protocol ${i.proto}: no ERASE (protocol ${o.ERASE_MIN} and later)`);
      if (i.caps === null || !(i.caps & o.CAP_ERASE)) throw new MtError("proto", "the receiver's capabilities (INFO word 12) do not include ERASE");
    }
    /** every slot's header and identity -> [parseSlot() + {number, by}]; each() sees each one. SLOT part 1 (the MTID
     *  record) is asked only when INFO's capabilities say the receiver writes identity records (bit 2): a receiver
     *  without them (claude/lock-erase 56e1373b: bit 2 is 0, and SLOT ignores the part word) is never asked, and its
     *  slots are not identified (stock 1.12 by its image CRC alone): they share nothing and block nothing (4.2 rule 5) */
    async function readIdentities(i, each = () => {}) {
      const out = [];   // (each: SLOT part 1, its bytes 64..127 the note, when the capabilities say so: readIdentity)
      for (let n = o.FIRST; n <= o.LAST; n++) { const x = await readIdentity(i, n); out.push(x); each(x); }
      return out;
    }
    async function readIdentity(i, n) {
      const records = i.proto >= o.ERASE_MIN && i.caps !== null && !!(i.caps & o.CAP_IDENT);
      const notes = i.proto >= o.NOTE_MIN && i.caps !== null && !!(i.caps & o.CAP_NOTE);
      const s = await readSlot(n);
      let rec = null, note = "";
      if (s.used && (records || notes)) {
        const r = await request(CMD.SLOT, [...be32(n), ...be32(1)], o.INFO_TIMEOUT_MS);
        rec = r.status === 0 && records ? parseIdentity(r.data) : null;
        note = r.status === 0 && notes ? parseNote(r.data, 64) : "";
      }
      return Object.assign({}, s, slotIdentity(s, rec), { note, notes });
    }
    /** the slots with their identities (a receiver below protocol 6: only stock 1.12 slots are identified) */
    async function identitiesNow(each) { aborted = false; const i = await readInfo(o.TRIES); return readIdentities(i, each); }
    /** the selected slot (INFO's pick) with its identity, as identities() gives each slot -> {info, slot} (slot null:
     *  slot 0, the flash, is selected). The manager's Lamps tab asks it: which Wishes boots next, and so which lamps */
    async function picked() {
      aborted = false;
      const i = await readInfo(1);
      return { info: i, slot: i.pick ? await readIdentity(i, i.pick) : null };
    }
    async function freshPlan(op, target, i, each) {
      const slots = op === ERASE_OP.DATA ? await readIdentities(i, each) : [];
      return planErase(op, target, { sectors: i.sectors, slots });
    }
    /** what ERASE op TARGET would erase on this DN2 now (planErase), to show before asking; DATA reads every slot */
    async function erasePlan(op, target, each) {
      checkEraseTarget(op, target);
      aborted = false;
      const i = await readInfo(o.TRIES);
      eraseReady(i);
      return freshPlan(op, target, i, each);
    }
    async function readEraseStatus() {
      const r = device(await request(CMD.ERASE_STATUS, [], o.INFO_TIMEOUT_MS), "ERASE STATUS");
      const st = parseEraseStatus(r.data);
      if (!st) throw new MtError("device", `ERASE STATUS answered ${r.data.length} B, ${o.ERASE_STATUS_BYTES} expected`);
      return st;
    }
    /** ERASE STATUS: the pending request, the newest checkpoint, the last result (parseEraseStatus) */
    async function eraseStatus() {
      aborted = false;
      eraseReady(await readInfo(o.TRIES));
      return readEraseStatus();
    }
    /** SCHEDULES an erase (ERASE 12); stage 1 runs it at the next power-on, the DN2 is never restarted from here.
     *  opts.confirm must be the op's word ("STOP", "SMPL", "DATA", "SLOT", "EVRY"): the caller says what it asks for.
     *  opts.plan: the plan shown to the user (erasePlan); the plan is worked out again here and a different id stops it
     *  (MtError "changed": the +Drive changed since). DATA held by a slot: MtError "held", nothing sent. SLOT n: the slot
     *  must be FORGOTTEN first (4.4). CANCEL (op 0, target 0): the pending request withdrawn, plan id 0.
     *  Refusals: MtError "refused" with .reason (1 OP, 2 TARGET, 3 OPEN, 4 PENDING, 5 IN_USE); "proto" for a receiver below
     *  protocol 6 (only INFO sent) or status 2. -> {op, target, planId, plan, info (INFO after it: eraseOp)} */
    async function erase(op, target, opts = {}) {
      checkEraseTarget(op, target);
      if (opts.confirm !== ERASE_CONFIRM[op]) throw new MtError("input", `ERASE ${ERASE_NAME[op]} needs the confirm word ${ERASE_CONFIRM[op]}`);
      aborted = false;
      const i = await readInfo(o.TRIES);
      eraseReady(i);
      let plan = null;
      if (op === ERASE_OP.SLOT) {
        const s = await readSlot(target);
        if (s.used || s.error) throw new MtError("input", `ERASE SLOT ${target}: ${s.error ? "the slot was not read" : "the slot still holds a firmware: FORGET it first"}`);
      }
      if (op !== ERASE_OP.CANCEL) {
        plan = await freshPlan(op, target, i);
        if (plan.held.length) throw new MtError("held", `ERASE DATA ${target}: slot ${plan.held.join(", ")} holds the same firmware: delete it first`);
        if (opts.plan && opts.plan.id !== plan.id) throw new MtError("changed", "the +Drive changed since the plan was shown: look at it again");
      }
      const id = plan ? plan.id : 0;
      let r;
      try { r = await allowed(CMD.ERASE, eraseArgs(op, target, id), o.WRITE_TIMEOUT_MS, op === ERASE_OP.CANCEL ? o.TRIES : 1); } catch (e) {
        // ERASE is not sent twice (a second copy would be refused PENDING): ERASE STATUS says whether the lost reply's
        // request was written
        if (e.code !== "timeout") throw e;
        const st = await readEraseStatus();
        const q = st.request;
        if (!(q.present && q.op === op && q.target === target && q.planId === id)) throw new MtError("unknown", `no answer to ERASE ${ERASE_NAME[op]}, and no such request pending`);
        log(`ERASE ${ERASE_NAME[op]}: the reply was lost; ERASE STATUS shows the request pending`);
        r = { status: 0, data: Uint8Array.from(be32(0)) };
      }
      const reason = r.data.length >= 4 ? get32(r.data, 0) : null;
      if (r.status === 1) {
        const e = new MtError("refused", `ERASE ${ERASE_NAME[op]}: refused, reason ${reason} (${ERASE_REASON[reason] || "?"})`
          + (reason === 4 ? ": a request is already pending, CANCEL it first" : reason === 3 ? ": an install is open"
            : reason === 5 ? `: slot ${target} holds a firmware again, FORGET it first` : ""));
        e.reason = reason;
        throw e;
      }
      if (r.status === 2) throw new MtError("proto", `ERASE: ${statusText(2)} (a build before protocol ${o.ERASE_MIN})`);
      device(r, `ERASE ${ERASE_NAME[op]}`);
      log(`ERASE ${ERASE_NAME[op]}${op ? ` ${target}` : ""}: ${op ? `scheduled, plan ${hex8(id)}, ${plan.total} sectors; the DN2 erases at its next power-on` : "the pending request withdrawn"}`);
      return { op, target, planId: id, plan, info: await readInfo(o.TRIES) };
    }
    /** LOCK (11, protocol 5): sets ITEMS (0-based numbers in BANK) of KIND ("sound" or "preset", "kit", "project", or
     *  0..2) to LOCKED (true) or unlocked (false) with stock 1.12's own SET. More than 32 items go as several messages
     *  of one bank each. INFO first: below protocol 5, or with INFO word 12 present and its bit 0 (LOCK) off, nothing
     *  else is sent (MtError "proto"); bad fields: MtError "input", nothing sent. A lost reply: asked again (a SET);
     *  busy (6, an earlier LOCK still running): asked again after LOCK_BUSY_MS.
     *  -> {kind, bank, locked, ok (every item in the asked state), items: [{n, ok, locked, query, refused, text}]}.
     *  Status 3 (stock's list not written: stock then shows everything protected until a later good write or the next
     *  start): MtError "bitmap" with .results so far; 1: "refused"; 4 and 6 left: "device" (each with .results). */
    async function lock(kind, bank, items, locked) {
      const k = checkLock(kind, bank, items);
      aborted = false;
      const i = await readInfo(o.TRIES);
      if (i.proto < o.LOCK_MIN) throw new MtError("proto", `the receiver speaks protocol ${i.proto}: no LOCK (protocol ${o.LOCK_MIN} and later)`);
      if (i.caps !== null && !(i.caps & o.CAP_LOCK)) throw new MtError("proto", "the receiver's capabilities (INFO word 12) do not include LOCK");
      const results = [];
      const fail = (code, text) => Object.assign(new MtError(code, text), { results });
      const wait = (ms) => new Promise((res) => setT(res, ms));
      for (let at = 0; at < items.length; at += o.LOCK_MAX) {
        const part = items.slice(at, at + o.LOCK_MAX);
        let r;
        for (let b = 0; ; b++) {
          try { r = await (locked ? request : allowed)(CMD.LOCK, lockArgs(k.kind, bank, part, locked), o.LOCK_TIMEOUT_MS); } catch (e) {
            throw e.code === "permission" ? Object.assign(e, { results }) : e;
          }
          if (r.status !== 6 || b >= o.LOCK_BUSY_TRIES) break;
          await wait(o.LOCK_BUSY_MS);
        }
        if (r.status === 2) throw fail("proto", `LOCK: ${statusText(2)} (a build before protocol ${o.LOCK_MIN})`);
        if (r.status === 1) throw fail("refused", `LOCK ${k.name}: ${LOCK_STATUS[1]}; nothing changed`);
        if (r.status !== 0 && r.status !== 3 && r.status !== 5) throw fail("device", `LOCK ${k.name}: ${LOCK_STATUS[r.status] || statusText(r.status)}`);
        const got = parseLock(r.data, k, part, locked);
        if (!got) throw fail("device", `LOCK ${k.name}: the answer is short (${r.data.length} B for ${part.length} items)`);
        results.push(...got);
        if (r.status === 3) throw fail("bitmap", `LOCK ${k.name}: stock's protection list could not be written: until a later LOCK writes it, or the DN2 starts again, stock shows EVERYTHING as protected. Try again.`);
      }
      log(`LOCK ${k.name} bank ${bank}: ${results.filter((x) => x.ok).length} of ${results.length} ${locked ? "locked" : "unlocked"}`);
      return { kind: k.name, bank, locked: !!locked, ok: results.every((x) => x.ok), items: results };
    }
    function abort() { aborted = true; settle(false, new MtError("aborted", "stopped")); }
    function portLost() { aborted = true; settle(false, new MtError("lost", "the MIDI port disconnected")); }
    // an install is a transfer: its messages carry PAUSE when o.pause is on (default); the slot list and the identities
    // are short reads: the manager decides they hold nothing (the User, 2026-11-28)
    const install = (...a) => transfer(() => installNow(...a));
    const slots = slotsNow, identities = identitiesNow;
    const note = setNote;
    return { info, slot, slots, install, pick, forget, route, restart, identities, picked, erasePlan, erase, eraseStatus, lock, note, sidecar, abort, portLost, receive };
  }

  // -- the panel: mount(panelEl, midi, opts) builds its own DOM in panelEl and talks over MIDI (a MIDIAccess with
  //    SysEx) it is given. It listens with addEventListener, so the page's own onmidimessage / onstatechange stay its.
  const CSS = `
.mtp p { margin: var(--sp-2, 8px) 0 0; }
.mtp .mtp-info { display: grid; grid-template-columns: max-content 1fr; gap: 2px var(--sp-3, 12px); margin: var(--sp-2, 8px) 0; font-size: var(--fs-2, 14px); }
.mtp .mtp-info dt { color: var(--dim); } .mtp .mtp-info dd { margin: 0; color: var(--text); overflow-wrap: anywhere; }
.mtp .mtp-info:empty, .mtp [hidden] { display: none; }
.mtp h3 { font-size: var(--fs-1, 13px); font-weight: 400; text-transform: uppercase; color: var(--fg); margin: var(--sp-3, 12px) 0 var(--sp-2, 8px); }
.mtp .mtp-wrap { overflow-x: auto; margin-top: var(--sp-2, 8px); border: 1px solid var(--line); background: var(--bg); }
.mtp table { width: 100%; border-collapse: collapse; font-size: var(--fs-2, 14px); }
.mtp th, .mtp td { text-align: left; padding: 3px var(--sp-2, 8px); border-bottom: 1px solid var(--line); white-space: nowrap; color: var(--text); }
.mtp th { color: var(--dim); font-weight: 400; }
.mtp td.mtp-name { white-space: normal; overflow-wrap: anywhere; min-width: 120px; }
.mtp tr.mtp-picked td:first-child { box-shadow: inset 3px 0 var(--accent); }
.mtp td .row { flex-wrap: nowrap; justify-content: flex-end; }
.mtp .mtp-file { display: grid; grid-template-columns: 1fr auto; gap: var(--sp-1, 4px) var(--sp-3, 12px); align-items: center; background: var(--bg);
  border: 1px solid var(--line); border-left: 3px solid var(--s3); padding: var(--sp-2, 8px) var(--sp-3, 12px); }
.mtp .mtp-file small { color: var(--dim); grid-column: 1 / -1; overflow-wrap: anywhere; font-size: var(--fs-2, 14px); }
.mtp input[type=file] { display: none; }
.mtp input[type=text] { font: inherit; font-size: var(--fs-3, 14px); color: var(--fg); background: var(--bg); border: 1px solid var(--s3); border-radius: 0;
  min-height: var(--ctl-h, 28px); padding: 3px 6px; width: 260px; max-width: 100%; box-sizing: border-box; }
.mtp .mtp-bar { display: grid; grid-template-columns: 120px 1fr; gap: 2px var(--sp-3, 12px); align-items: center; margin: var(--sp-2, 8px) 0; }
.mtp .mtp-bar b { font-size: var(--fs-1, 13px); font-weight: 400; text-transform: uppercase; color: var(--dim); }
.mtp .mtp-track { height: 6px; background: var(--s3); overflow: hidden; } .mtp .mtp-fill { height: 100%; width: 0; background: var(--accent); }
.mtp .mtp-fig { grid-column: 2; color: var(--text); font: var(--fs-1, 13px) var(--font-mono, monospace); }
.mtp .mtp-msg:empty, .mtp .mtp-check:empty, .mtp .mtp-log:empty { display: none; }
.mtp .mtp-msg > .note { padding: var(--sp-1, 4px) var(--sp-3, 12px); background: var(--bg); border-left: 3px solid var(--s3); color: var(--text); }
.mtp .mtp-msg > .note.ok { border-left-color: var(--accent); } .mtp .mtp-msg > .note.bad { border-left-color: var(--err); background: var(--err-soft); }
.mtp .mtp-log { font: var(--fs-1, 13px)/1.5 var(--font-mono, monospace); color: var(--dim); white-space: pre-wrap; max-height: 160px; overflow: auto;
  margin-top: var(--sp-2, 8px); background: var(--bg); border: 1px solid var(--line); padding: var(--sp-2, 8px); }
.mtp .mtp-spin { display: inline-block; width: 12px; height: 12px; border: 2px solid var(--s3); border-top-color: var(--accent); border-radius: 50%;
  animation: mtp-s 1s linear infinite; vertical-align: -2px; }
@keyframes mtp-s { to { transform: rotate(360deg); } }
@media (max-width: 560px) { .mtp .mtp-bar { grid-template-columns: 1fr; } .mtp .mtp-fig { grid-column: 1; } .mtp .mtp-info { grid-template-columns: 1fr; } }`;
  const HTML = `
<dl class="mtp-info" data-r="info"></dl>
<div class="row"><button type="button" class="mtp-icon" data-r="refresh" aria-label="Refresh" title="Refresh"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3.2h-3.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button><span class="pill" data-r="state"></span></div>
<div class="mtp-wrap"><table><thead><tr><th>slot</th><th>name</th><th>note</th><th>size</th><th>CRC-32</th><th></th></tr></thead><tbody data-r="slots"></tbody></table></div>
<h3>Install a firmware</h3>
<label class="mtp-file"><span><b>Firmware</b> <span class="mono">.syx</span></span>
 <button type="button" data-r="choose">Choose…</button><small data-r="fname">not chosen</small><input type="file" accept=".syx" data-r="file"></label>
<p class="note mtp-check" data-r="check"></p>
<div class="row" style="margin-top:var(--sp-2, 8px); align-items:flex-end; flex-wrap:wrap"><label><b>Slot</b> <select data-r="slot"></select></label>
 <label><b>Note</b> <input type="text" data-r="note" maxlength="32" placeholder="what this build is" title="up to 32 characters, shown in the PLAY list and here"></label>
 <button type="button" class="primary" data-r="go" disabled>Install…</button>
 <button type="button" data-r="abort" disabled>Abort</button><span class="pill" data-r="istate"></span></div>
<div class="mtp-bar" data-r="bar" hidden><b>stored</b><div class="mtp-track"><div class="mtp-fill" data-r="fill"></div></div><span class="mtp-fig" data-r="fig"></span></div>
<div class="mtp-msg" data-r="msg"></div>
<pre class="mtp-log" data-r="log"></pre>`;

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const fmt = (n) => Number(n).toLocaleString("en-US");

  /** -> {detect(), redraw(), abort(), destroy()}. opts: busy() (the page holds the port: true), onBusy(bool),
   *  onReceiver(answers), known(sha256) -> a name for a file the page lists ("" otherwise), log(text), confirm(text). */
  function mount(panelEl, midi, opts = {}) {
    const doc = panelEl.ownerDocument, win = doc.defaultView;
    const pageBusy = opts.busy || (() => false);
    const onBusy = opts.onBusy || (() => {});
    const onReceiver = opts.onReceiver || (() => {});
    const known = opts.known || (() => "");
    const plog = opts.log || (() => {});
    const ask = opts.confirm || ((t) => win.confirm(t));
    if (!doc.getElementById("multitone-fw-css")) {
      const st = doc.createElement("style");
      st.id = "multitone-fw-css"; st.textContent = CSS;
      doc.head.appendChild(st);
    }
    panelEl.classList.add("mtp");
    panelEl.innerHTML = HTML;
    // its parts, found once: a host may move one elsewhere (the manager shows the status block in its System tab, the
    // User 2026-11-28) and it is still the one drawn
    const parts = new Map([...panelEl.querySelectorAll("[data-r]")].map((n) => [n.dataset.r, n]));
    const el = (r) => parts.get(r) || panelEl.querySelector(`[data-r="${r}"]`);
    const S = { info: null, slots: [], fw: null, known: "", chosen: 0, busy: false, input: null, output: null };

    const log = (t) => { const l = el("log"); l.textContent += new Date().toISOString().slice(11, 23) + " " + t + "\n"; l.scrollTop = l.scrollHeight; };
    const msg = (cls, html) => { el("msg").innerHTML = html ? `<p class="note ${cls}">${html}</p>` : ""; };
    const state = (cls, html) => { el("state").className = "pill " + cls; el("state").innerHTML = html; };
    const spin = '<span class="mtp-spin"></span> ';
    const hex8 = (v) => (v >>> 0).toString(16).padStart(8, "0");
    const slotOf = (n) => S.slots.find((s) => s.slot === n) || null;
    // a slot as the page names it (the User, 2026-11-28: its identity, never the header's free-text name): "Wishes
    // 0.72.1 (slot 5)", "Slot 5 (stock 1.12)", "Slot 5"
    const title = (n) => { const s = slotOf(n); return s && s.used && (s.identity || s.note) ? `${slotText(s)} (slot ${n})` : s && s.used ? slotText(s) : `Slot ${n}`; };
    const label = (n) => title(n);
    // the bar (the User, 2026-12-05: as clear as Wishes' builder): share, bytes, time left; then the DN2's read-back
    const pg = { t0: 0 };
    const progress = (n, total) => {
      if (n === 0) pg.t0 = performance.now();
      const s = (performance.now() - pg.t0) / 1000;
      el("bar").hidden = false;
      el("fill").style.width = (100 * n / total).toFixed(1) + "%";
      const left = n > 0 && n < total ? Math.max(1, Math.round(s * (total - n) / n)) : null;
      el("fig").textContent = n < total ? `${Math.floor(100 * n / total)} % · ${fmt(n)} of ${fmt(total)} bytes${left ? ` · about ${left} s left` : ""} · keep the DN2 connected`
        : `all ${fmt(total)} bytes sent in ${Math.round(s)} s · the DN2 reads the slot back and checks it`;
    };
    const mgr = createManager({ send: (b) => { if (!S.output) throw new Error("no port"); S.output.send(b); }, log, progress,
      waiting: (on) => msg("", on ? "The Digitone II started a moment ago. The install begins by itself within about 30 seconds." : ""), allow: (t) => msg("", esc(t)) });
    const onMessage = (e) => { const b = e.data; if (b && b.length > 6 && b[4] === 0x7D && (b[5] === 0x03 || b[5] === REMOTE.CHANNEL)) mgr.receive(b); };

    /** the one Digitone II's ports; our listener on its input */
    function ports() {
      const dn2 = (m) => [...m.values()].filter((p) => /Digitone (II|OB)\b/i.test(p.name || "") && p.state === "connected");
      const ins = dn2(midi.inputs), outs = dn2(midi.outputs);
      if (ins.length !== 1 || outs.length !== 1) return false;
      if (S.input !== ins[0]) {
        if (S.input) S.input.removeEventListener("midimessage", onMessage);
        S.input = ins[0];
        S.input.addEventListener("midimessage", onMessage);
      }
      S.output = outs[0];
      return true;
    }
    function onState(e) {
      const p = e.port;
      if (!p || p.state !== "disconnected" || (p !== S.input && p !== S.output)) return;
      if (S.busy) mgr.portLost();
      if (S.input) S.input.removeEventListener("midimessage", onMessage);
      S.input = S.output = null; S.info = null; S.slots = [];
      state("", "not connected: connect the Digitone II again");
      draw();
    }
    midi.addEventListener("statechange", onState);

    function free() { return !!(S.output && S.info) && !S.busy && !pageBusy(); }
    function drawInfo() {
      const i = S.info;
      if (!i) { el("info").innerHTML = ""; return; }
      const row = (k, v) => `<dt>${k}</dt><dd>${v}</dd>`;
      // two rows that say different things (the User, 2026-11-28: "line 1 and 2 are a bit the same. line 3 is not
      // clear"): what runs now, and what starts at the next power-on (with the healthy-report wait only when there is one)
      const FLASH = "1.12 + Multitone (from the flash)";
      const named = (n) => esc(title(n));
      const invalid = i.pick && S.slots.length === C.LAST && !(slotOf(i.pick) || {}).used;
      const now = i.bootedAsGuest ? (i.pick ? named(i.pick) : "a firmware from a slot") : FLASH;
      let next = !i.pick ? FLASH : invalid ? `slot ${i.pick} is empty: ${FLASH} starts` : (i.bootedAsGuest ? `the same, ${named(i.pick)}` : named(i.pick));
      if (i.pick && !invalid && i.pending) next += ` · not confirmed healthy yet: try ${i.tries} of ${C.TRIES_MAX}; after ${C.TRIES_MAX} failed starts, ${FLASH} starts instead`;
      el("info").innerHTML =
        row("Running now", now)
        + row("At power-on", next)
        + (i.receiving ? row("receiver", `an install into slot ${i.rxSlot} is open (${fmt(i.next)} B received)`) : "");
    }
    function drawSlots() {
      const pick = S.info ? S.info.pick : 0;
      // slot 0: the flash, 1.12 + Multitone (stage 1 itself); selecting it = PICK 0 (the User, 2026-11-26)
      const zero = `<tr class="${pick === 0 ? "mtp-picked" : ""}"><td>0 (flash)${pick === 0 ? ' <span class="pill ok">selected</span>' : ""}</td>`
        + `<td class="mtp-name">1.12 + Multitone</td><td></td><td></td><td></td><td><div class="row"><button type="button" data-none="1">Select…</button></div></td></tr>`;
      const rows = [zero].concat(S.slots.filter((s) => !s.empty).map((s) => {
        const big = s.used && s.v1Big ? ` · format v1, ${fmt(s.len)} B: stage 1 1.3.0 and later boot a v1 slot only up to ${fmt(C.ROOM)} B; install it again (format v2)` : "";
        const name = s.used ? esc(slotText(s, { date: true }) + big) : (s.error ? `not read: ${esc(s.error)}` : "not valid (an unfinished install, or damaged)");
        const pk = s.slot === pick ? ' <span class="pill ok">selected</span>' : "";
        const acts = `<div class="row">${s.used ? `<button type="button" data-pick="${s.slot}">Select…</button>` : ""}`
          + (s.used && s.notes ? `<button type="button" data-note="${s.slot}">Note…</button>` : "")
          + (s.error ? "" : `<button type="button" data-forget="${s.slot}">Delete…</button>`) + "</div>";
        return `<tr class="${s.slot === pick ? "mtp-picked" : ""}"><td>${s.slot}${pk}</td><td class="mtp-name">${name}</td><td class="mtp-name">${s.used && s.identity ? esc(s.note || "") : ""}</td>`
          + `<td class="mono">${s.used ? fmt(s.len) + " B" : ""}</td><td class="mono">${s.used ? hex8(s.crc) : ""}</td><td>${acts}</td></tr>`;
      }));
      const empty = S.slots.filter((s) => s.empty).length, read = S.slots.length;
      rows.push(`<tr><td colspan="6" class="mtp-name">${read < C.LAST ? `${read} of ${C.LAST} slots read` : `${empty} of ${C.LAST} slots empty`}</td></tr>`);
      el("slots").innerHTML = rows.join("");
      el("slots").querySelectorAll("button").forEach((b) => {
        if (b.dataset.pick) b.onclick = () => pickSlot(+b.dataset.pick);
        if (b.dataset.forget) b.onclick = () => forgetSlot(+b.dataset.forget);
        if (b.dataset.note) b.onclick = () => noteSlot(+b.dataset.note);
        if (b.dataset.none) b.onclick = pickNone;
      });
      // the install's slot: the one chosen, else the first empty one
      const sel = el("slot"), firstEmpty = (S.slots.find((s) => s.empty) || {}).slot || 0;
      sel.innerHTML = "";
      for (let n = C.FIRST; n <= C.LAST; n++) {
        const s = slotOf(n), o = doc.createElement("option");
        o.value = n;
        o.textContent = `${n} · ` + (!s ? "not read" : s.used ? `${slotText(s)}${s.note && s.identity ? ` · ${s.note}` : ""} (replaced)` : s.empty ? "empty" : "not valid");
        sel.appendChild(o);
      }
      sel.value = String(S.chosen || firstEmpty || C.FIRST);
      redraw();
    }
    /** the buttons only (the page calls it when its own use of the port starts or ends) */
    function redraw() {
      const ok = free(), pick = S.info ? S.info.pick : -1;
      el("slots").querySelectorAll("button").forEach((b) => { b.disabled = !ok || (!!b.dataset.pick && +b.dataset.pick === pick) || (!!b.dataset.none && pick === 0); });
      el("choose").disabled = S.busy;
      el("refresh").disabled = !S.output || S.busy || pageBusy();
      el("go").disabled = !ok || !(S.fw && S.fw.ok);
      el("abort").disabled = !S.busy;
      el("slot").disabled = S.busy;
      el("note").disabled = S.busy;
    }
    function draw() { drawInfo(); drawSlots(); }
    function fail(e, what) {
      if (e.code === "permission") { state("", ""); log(`${what}: ${e.message}`); return esc(e.message); }   // (not an error of the DN2)
      state("bad", e.code === "nochannel" ? "no receiver" : "stopped");
      log(`${what}: ${e.message}`);
      return esc(e.message);
    }
    /** FN with the port held; the panel's buttons and the page's are off meanwhile */
    async function run(fn) {
      if (S.busy || pageBusy()) return;
      if (!ports()) { state("bad", "no single Digitone II"); return; }
      S.busy = true; onBusy(true); draw();
      try { await fn(); } finally { S.busy = false; onBusy(false); draw(); }
    }
    async function load() {
      S.info = await mgr.info(C.TRIES);
      S.slots = [];
      draw();
      state("", spin + "reading the slots");
      // the slots counted as they are read (the User, 2026-11-27: a progress bar on every screen that reads the +Drive)
      const total = C.LAST - C.FIRST + 1;
      const what = el("bar").querySelector("b");
      const count = (k) => { el("bar").hidden = false; el("fill").style.width = (100 * k / total).toFixed(1) + "%"; el("fig").textContent = `slot ${k} of ${total}`; };
      what.textContent = "read"; count(0);
      // each slot with its identity (SLOT part 1 where the receiver writes identity records): what the panel names it by
      try { await mgr.identities((s) => { S.slots = [...S.slots, s]; drawSlots(); count(S.slots.length); }); }
      finally { el("bar").hidden = true; what.textContent = "stored"; }
      state("", "");                     // nothing said when it works (the User, 2026-11-28: errors only)
    }
    /** asks INFO once; the panel fills when the firmware answers. -> true when it does */
    async function detect() {
      let ok = false;
      await run(async () => {
        try { S.info = await mgr.info(); } catch (e) {
          S.info = null;
          plog("Multitone's receiver (7D 03): " + (e.code === "nochannel" ? "no answer (this firmware has none)" : e.message));
          msg("bad", (e.code === "nochannel" ? "The Digitone II does not answer Multitone's receiver: " : "The receiver answered with an error: ") + fail(e, "INFO"));
          onReceiver(false);
          return;
        }
        ok = true; msg("", "");
        log(`INFO: protocol ${S.info.proto}, ${S.info.slots} slots, pick ${S.info.pick}`);
        onReceiver(true);
        try { await load(); } catch (e) { msg("bad", "Reading the slots stopped: " + fail(e, "SLOT")); }
      });
      return ok;
    }
    el("refresh").onclick = () => run(async () => {
      msg("", "");
      try { await load(); } catch (e) { msg("bad", "Refresh stopped: " + fail(e, "refresh")); }
    });
    async function pickSlot(n) {
      const s = slotOf(n);
      if (!s || !s.used) return;
      if (!ask(`Select ${title(n)} for Multitone to boot?\n\nAt the next power-on with no key held, stage 1 boots this firmware. Pending and tries go back to 0.`)) return;
      await run(async () => {
        try { S.info = await mgr.pick(n); msg("ok", `Slot ${n} is selected: stage 1 boots it at the next power-on.`); log(`PICK ${n}: done`); }
        catch (e) { msg("bad", "Not selected: " + fail(e, "PICK")); }
      });
    }
    async function pickNone() {
      if (!ask("Select slot 0 (flash): 1.12 + Multitone?\n\nAt the next power-on, stage 1 boots nothing from the +Drive: 1.12 + Multitone starts. The slots stay as they are.")) return;
      await run(async () => {
        try { S.info = await mgr.pick(0); msg("ok", "Slot 0 (flash) is selected: 1.12 + Multitone starts at the next power-on."); log("PICK 0: done"); }
        catch (e) { msg("bad", "Not changed: " + fail(e, "PICK 0")); }
      });
    }
    /** the slot's note rewritten without reinstalling (protocol 7, NOTE 14) */
    async function noteSlot(n) {
      const s = slotOf(n);
      if (!s || !s.used) return;
      const text = (opts.prompt || ((t, v) => win.prompt(t, v)))(`Note for ${title(n)} (up to ${C.NOTE_MAX} characters; empty removes it). Shown in stage 1's PLAY list and here.`, s.note || "");
      if (text === null || text === undefined) return;
      await run(async () => {
        try {
          const got = await mgr.note(n, String(text).trim());
          S.slots = S.slots.map((x) => x.slot === n ? Object.assign({}, x, { note: got }) : x);
          msg("ok", got ? `Slot ${n}'s note: ${esc(got)}.` : `Slot ${n} has no note now.`); log(`NOTE ${n}: '${got}'`);
        } catch (e) { msg("bad", "Note not changed: " + fail(e, "NOTE")); }
      });
    }
    async function forgetSlot(n) {
      const s = slotOf(n), picked = S.info && S.info.pick === n;
      if (!ask(`Delete ${title(n)}?\n\nIts header is zeroed: Multitone no longer boots it, and the slot counts as empty.`
        + (picked ? " It is the selected slot: nothing is selected afterwards (1.12 + Multitone at the next power-on)." : ""))) return;
      await run(async () => {
        // which firmware the slot holds, and whether another slot holds the same one (by its registry number, the
        // version left out): read before the slot is gone (protocol 6 and later; below, nothing more is asked)
        let mine = null, others = [];
        if (S.info && S.info.proto >= C.ERASE_MIN) {
          try {
            const ids = await mgr.identities();
            mine = ids.find((x) => x.slot === n) || null;
            others = mine && mine.number != null ? ids.filter((x) => x.slot !== n && x.used && x.number === mine.number) : [];
          } catch (e) { log("identities: " + fail(e, "SLOT")); }
        }
        try {
          S.info = await mgr.forget(n);
          const fresh = await mgr.slot(n);
          S.slots = S.slots.map((x) => x.slot === n ? fresh : x);
          msg("ok", `Slot ${n} is deleted.`); log(`FORGET ${n}: done`);
        } catch (e) { msg(e.code === "permission" ? "" : "bad", "Not deleted: " + fail(e, "FORGET")); return; }
        // the last slot of that firmware gone: its data too? (the User, 2026-11-28). Scheduled, never run from here:
        // stage 1 erases at the next power-on, before stock starts (erase-split2)
        if (mine && mine.number > 1 && !others.length) {
          try {
            const plan = await mgr.erasePlan(ERASE_OP.DATA, mine.number);
            if (!plan.total) return;
            if (!ask(`No other slot holds ${mine.identity ? slotText(mine) : "this firmware"}.\n\nErase its data too (${fmt(plan.total)} sectors of the +Drive)?`
              + `\n\n${dataText(plan)}`
              + "\n\nThe DN2 erases it at its next power-on, before anything starts; until then it can be cancelled (System), or by holding STOP at that power-on (Multitone 1.3.0 and later).")) return;
            await mgr.erase(ERASE_OP.DATA, mine.number, { confirm: "DATA", plan });
            msg("ok", `Slot ${n} is deleted. Its firmware's data is erased at the DN2's next power-on (cancel in System until then).`);
          } catch (e) { msg(e.code === "permission" ? "" : "bad", `Slot ${n} is deleted; its data was not scheduled: ` + fail(e, "ERASE")); }
        }
      });
    }

    // the firmware file: checked here (checkFirmware), its sha256 against the files the page knows
    async function sha256(bytes) {
      const h = await win.crypto.subtle.digest("SHA-256", bytes);
      return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
    }
    async function setFile(f) {
      S.fw = null; S.known = "";
      el("fname").textContent = `${f.name} · ${fmt(f.size)} bytes`;
      el("check").className = "note mtp-check"; el("check").textContent = "checking…";
      redraw();
      let raw;
      try { raw = new Uint8Array(await f.arrayBuffer()); } catch (e) { el("check").className = "note bad mtp-check"; el("check").textContent = "The file could not be read."; return; }
      const r = checkFirmware(raw);
      if (!r.ok) { el("check").className = "note bad mtp-check"; el("check").textContent = "Not stored: " + r.errors.join("; ") + "."; redraw(); return; }
      const sha = await sha256(raw);
      S.fw = r;
      el("note").value = autoNote(f.name);              // (the build's version, tag and commit; the User edits it)
      S.known = sha === C.STOCK_112_SHA256 ? "Elektron's Digitone II OS 1.12" : known(sha);
      el("check").className = "note mtp-check " + (S.known ? "ok" : "warn");
      el("check").innerHTML = `Container ${fmt(r.len)} B (OS ${esc(r.version)}, build ${esc(r.build)}), CRC-32 ${hex8(r.crc)}, ${fmt(Math.ceil(r.len / C.SECTOR))} sectors.`
        + (r.v2 ? ` Format v2 (sent to a receiver of protocol 2): the MAIN OS unpacked here, ${fmt(r.v2.imgLen)} B, ${fmt(r.v2.len)} B in all, ${fmt(Math.ceil(r.v2.len / C.SECTOR))} sectors; stage 1 unpacks nothing at power-on.`
          : ` Format v2 not possible (${esc(r.v2error || "?")}): sent as v1 to a receiver below protocol ${C.CHECKS_MIN}; one of protocol ${C.CHECKS_MIN} refuses it.`)
        // the install checks (protocol 4, docs/protocol-7d03.md 2.8): run here before a byte is sent to such a receiver
        + (r.checks ? (r.checks.ok ? ` Install checks (sites, anchors, entry, header, RAM${r.checks.base ? `, built on stock ${(baseBy(r.v2 && r.v2.base) || B112).name}` : ""}): passed.${r.checks.warning ? ` <b>Warning:</b> ${esc(r.checks.warning)}.` : ""}`
          : ` <b>Install checks fail:</b> ${esc(r.checks.text)}. A DN2 of protocol ${C.CHECKS_MIN} or later refuses it; this page does not send it there.`) : "")
        // its identity (protocol 6 with identity records: the slot is named by it; without one the slot shows as "Slot n")
        + (!r.identity ? "" : r.identity.desc
          ? ` Identity: ${esc(r.identity.desc.brand)} . ${esc(r.identity.desc.name)} . ${esc(versionText(r.identity.desc.version))}${r.identity.desc.date ? `, built ${esc(r.identity.desc.date)}` : ""}, registry number ${r.identity.desc.number}.`
            + (stage1Image(r) ? ` <b>${esc(r.identity.text)}</b>: this page never stores it in a slot.`
              : r.identity.reason ? ` <b>${esc(r.identity.text)}</b>: a DN2 with identity records refuses it.` : "")
          : r.identity.text ? ` <b>Identity: ${esc(r.identity.text)}</b>.` : " No identity (no MTFW descriptor): its slot shows as \"Slot n\".")
        + (S.known ? ` Checked: ${esc(S.known)}.`
          : " <b>Unchecked file:</b> not one this page lists (a cleared Wishes build, Elektron's OS 1.12). It is stored as it is; nothing here checks what it does on the DN2.");
      redraw();
    }
    el("choose").onclick = () => el("file").click();
    el("file").onchange = () => { const f = el("file").files[0]; if (f) setFile(f); };
    el("slot").onchange = () => { S.chosen = +el("slot").value; };
    el("go").onclick = async () => {
      if (!free() || !(S.fw && S.fw.ok)) return;
      const fw = S.fw, n = +el("slot").value;
      // the file named by its identity (its MTFW descriptor), as the slot will be: no free-text name (the User, 2026-11-28)
      const fd = fw.identity && fw.identity.desc, name = fd ? `${fd.name || fd.brand} ${versionText(fd.version)}` : "this firmware";
      const s = slotOf(n), picked = S.info && S.info.pick === n;
      if (!ask(`Store ${name} (${fmt(fw.len)} B${S.known ? "" : ", UNCHECKED file"}) in slot ${n}?`
        + (s && s.used ? `\n\n${title(n)} is replaced once the sending starts (gone then, even if the install fails; a firmware the checks refuse is never sent and the slot stays as it is).` : "")
        + (picked ? `\n\nSlot ${n} is the selected one: after the install stage 1 boots this new firmware at power-on.` : "")
        + "\n\nThe flash is not written.")) return;
      await run(async () => {
        msg("", ""); progress(0, fw.len);
        el("istate").className = "pill"; el("istate").innerHTML = spin + "storing";
        let wake = null;
        try { wake = win.navigator.wakeLock ? await win.navigator.wakeLock.request("screen") : null; } catch (_) { wake = null; }
        const t0 = Date.now();
        try {
          const r = await mgr.install(fw, n, name, el("note").value.trim());
          el("istate").className = "pill ok"; el("istate").textContent = "stored";
          S.chosen = 0;                                  // the next install defaults to an empty slot again
          msg("ok", `Slot ${n} holds ${esc(name)}${r.note ? ` (note: ${esc(r.note)})` : ""}: ${fmt(r.len)} B, read back by the DN2 with CRC-32 ${hex8(r.readBack)} (sent ${hex8(r.crc)}), in ${((Date.now() - t0) / 1000).toFixed(0)} s.`
            + (picked ? " It is the selected slot." : " Select it to boot it."));
        } catch (e) {
          const asks = e.code === "permission";          // (the user has something to press: not an error of the DN2)
          el("istate").className = asks ? "pill" : "pill bad"; el("istate").textContent = e.code === "unknown" ? "not known" : "not stored";
          // (a firmware the checks refuse, here or at BEGIN, never reached the slot: it is as it was)
          msg(asks ? "" : "bad", e.code === "unknown" ? esc(e.message) : asks ? `${esc(e.message)}.${e.untouched ? ` Slot ${n} is unchanged.` : ""}` : e.untouched ? `${esc(e.message)} Slot ${n} is unchanged.`
            : `${e.code === "aborted" ? "Stopped by Abort" : e.code === "lost" ? "The USB port disappeared" : esc(e.message)}. Slot ${n} stays empty (no header).`);
          log("install: " + e.message);
        } finally {
          try { if (wake) await wake.release(); } catch (_) { /* the screen lock ends with the page anyway */ }
        }
        try { await load(); } catch (e) { log("refresh after the install: " + e.message); }
      });
    };
    function abort() { if (S.busy) { mgr.abort(); log("Abort pressed"); } }
    el("abort").onclick = abort;
    const unload = (e) => { if (S.busy) { e.preventDefault(); e.returnValue = ""; } };
    win.addEventListener("beforeunload", unload);
    function destroy() {
      abort();
      midi.removeEventListener("statechange", onState);
      win.removeEventListener("beforeunload", unload);
      if (S.input) S.input.removeEventListener("midimessage", onMessage);
      panelEl.innerHTML = ""; panelEl.classList.remove("mtp");
    }
    draw();
    return { detect, redraw, abort, destroy, setFile, get busy() { return S.busy; } };
  }

  const api = { C, CMD, STATUS, HEADER, REMOTE, ALLOW_TEXT, pack7, unpack7, crc32, message, parse, nameBytes, cleanName, decodeSyx, checkFirmware,
    mainOs, depack, slotV2, begin2Args, STAGE1, SITES, ANCHORS, BASES, baseOf, REASON, REASON_NAME, reasonText, receiverReason, storeWriters, stockBase, installChecks, platformArea, stage1FromImage, stage1Info, sectionBytes,
    parseInfo, parseSlot, statusText, createManager, MtError, mount, timers,
    ERASE_OP, ERASE_NAME, ERASE_CONFIRM, ERASE_REASON, ERASE_OUTCOME, ERASE_PHASE, ERASE_FAIL, REGISTRY_LINES, REGISTRY, parseRegistry,
    ceiling, normSpans, cutSpans, planId, planErase, checkEraseTarget, eraseArgs, parseIdentity, slotIdentity, parseNote, noteBytes, autoNote,
    versionText, slotText, IDENT, identReason, descriptorAt, findDescriptor, stage1Image, parseEraseStatus, keptFormats, dataText,
    LOCK_KINDS, LOCK_STATUS, lockKind, checkLock, lockArgs, parseLock };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.MultitoneFw = api;
})(typeof self !== "undefined" ? self : this);
