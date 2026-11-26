/* SPDX-License-Identifier: AGPL-3.0-or-later
 * multitone-fw.js: the firmware manager for Multitone, one self-contained module (Wishes' tools/web/wishes-multitone.js,
 * renamed, with the protocol-2 patch). It stores a firmware's OS container in one of Multitone's slots on the +Drive,
 * for stage 1 to boot, picks the slot stage 1 boots, forgets a slot, and lists them. It speaks protocol 1, 2 and 3.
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
 *   2 BEGIN   u32 slot, u32 length, u32 CRC-32, u32 base (0x0112), 32 B name (the slot's header is zeroed first)
 *   3 WRITE   u32 offset, one 512 B sector (the last: the rest), in order -> u32 next
 *   4 END     -> u32 the CRC-32 read back (every sector read back, then the header written, last)
 *   5 PICK    u32 slot (0: none)     6 FORGET u32 slot     7 SLOT u32 slot -> the header's 64 B (protocol 2: 128 B)
 *   8 BEGIN2  (protocol 2) as BEGIN, then u32 img_len, img_crc, nranges, 4 x (off, len, crc): a slot in format v2
 *             (struct mt1_slot2: the MAIN OS stored unpacked, then the container's other bytes)
 *   9 ROUTE   (protocol 3) u32 flags: bit 0 into the root's flags (1 the route without the reset, 0 the reset route);
 *             never sent to a receiver below protocol 3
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
  const CMD = { INFO: 1, BEGIN: 2, WRITE: 3, END: 4, PICK: 5, FORGET: 6, SLOT: 7, BEGIN2: 8, ROUTE: 9 };
  const STATUS = { 0: "ok", 1: "refused", 2: "unknown command", 3: "a +Drive error", 4: "no +Drive, or ERASE MOD DATA running" };
  const C = {
    PROTO: 3,                  // guestrx.c PROTO: 2 takes BEGIN2 (format v2; protocol 1 gets v1), 3 takes ROUTE
    PROTO_MIN: 1,
    ROUTE_MIN: 3,              // the first protocol with ROUTE and INFO's 12th word (the root's flags)
    ROOT_NOBS: 1,              // s1.h MT1_ROOT_NOBS: the root's flags, bit 0
    SLOTS: 63,                 // csrc/multitone/s1.h MT_SLOTS: slots 1..62 hold firmwares
    FIRST: 1,
    LAST: 62,
    SECTOR: 512,
    ROOM: 0x300000 - 512,      // s1.h MT1_CONT_MAX - 512 (guestrx.c CONT_ROOM)
    MIN_LEN: 0x20,
    BASE: 0x0112,              // the guest's stock version: stage 1 takes 1.12 only
    NAME_BYTES: 32,            // 31 characters and a NUL
    PRODUCT_DN2: 52,           // the ELE3 product code of the Digitone II (dnfw.container.ele3)
    MAGIC_SLOT: 0x4D54534C,    // 'MTSL'
    VERSION: 1,
    VERSION2: 2,
    IMAGE: 0x40000400,         // mt.h MT_IMAGE
    IMG_MIN: 0x00100000,       // mt.h MT_IMG_MIN
    IMG_MAX: 0x00400000,       // s1.h MT1_IMG_MAX
    V2_ROOM: 0x300000 - 512,   // s1.h MT1_V2_ROOM: a v2 slot's ranges, each padded to 4
    NOR_SPAN: 0x00380000,      // mt.h MT_CONT_HI - MT_CONT_LO
    RANGES: 4,                 // mt.h MT_RANGES
    TRIES_MAX: 2,              // s1.h MT1_TRIES_MAX
    STOCK_112_SHA256: "7e5b8a733d4ab1fdf7e5d22757f7d8eddaa3cbf71d0858874a791844c02ceb35",   // Elektron's .syx (src/dnfw/safety.py)
    INFO_TIMEOUT_MS: 2000,
    WRITE_TIMEOUT_MS: 3000,    // one +Drive sector write
    END_TIMEOUT_MS: 120000,    // the DN2 reads every sector back (v1 up to 6,143, v2 up to 14,335)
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

  function message(seq, cmd, args) {
    return Uint8Array.from([...HEADER, ...pack7([(seq >> 8) & 0xFF, seq & 0xFF, cmd, ...args]), 0xF7]);
  }
  /** -> {seq, cmd, status, data} for one of our replies, else null */
  function parse(bytes) {
    if (!bytes || bytes.length < 8 || bytes[bytes.length - 1] !== 0xF7) return null;
    for (let k = 0; k < 6; k++) if (bytes[k] !== HEADER[k]) return null;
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
    if (res.version !== "1.12") errors.push(`built on OS ${res.version || "?"}: Multitone takes firmwares built on OS 1.12 only`);
    if (c.length > C.ROOM) errors.push(`the container is ${c.length} B, more than a slot takes (${C.ROOM} B)`);
    res.crc = crc32(c);
    res.ok = !errors.length;
    if (res.ok) {                // format v2 (a receiver of protocol 2 takes it); its failure leaves v1
      try { res.v2 = slotV2(c); } catch (e) { res.v2 = null; res.v2error = e.message; }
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
    return { imgLen: img.length, imgCrc: crc32(img), ranges, payload, len, crc: crc32(payload) };
  }
  // -- what a MAIN OS image is: stock 1.12, a Multitone stage 1, or something with another platform area --
  //    (Wishes' src/dnfw/mods/platform.py split(), src/dnfw/patch/area.py, src/dnfw/mods/multitone.py; branch
  //    claude/multitone-s1. The area after stock's 3,196,288 bytes: 'DNFW', u32 total, u32 count, then per chunk a
  //    4-byte id, u32 offset from the area's start, u32 length. A CODE chunk: u32 load, u32 image length, u32 bss,
  //    u32 init, then the image.)
  const STAGE1 = { STOCK_MAIN_LEN: 3196288, AREA_MAGIC: 0x444E4657, CODE: 0x434F4445, MT_LOAD: 0x47F00000, MAGIC_HEAD: 0x4D544B54 };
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
    if (codes.length !== 1) return { ok: false, why: "Multitone's kernel with other code beside it: a stage 1 carries the kernel alone" };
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

  /** BEGIN2's arguments */
  function begin2Args(n, v2, name) {
    const rr = v2.ranges.concat(Array(C.RANGES - v2.ranges.length).fill({ off: 0, len: 0, crc: 0 }));
    return [...be32(n), ...be32(v2.len), ...be32(v2.crc), ...be32(C.BASE), ...nameBytes(name),
      ...be32(v2.imgLen), ...be32(v2.imgCrc), ...be32(v2.ranges.length), ...rr.flatMap((r) => [...be32(r.off), ...be32(r.len), ...be32(r.crc)])];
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
    return { proto, receiving, rxSlot, next, pick, pending, tries, bootedAsGuest, slots, healthState, healthCalls, rootFlags };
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
    return { slot: n, used: true, empty: false, format: version, name, base: get32(d, 8), len: get32(d, 12), crc: get32(d, 16), flags: get32(d, 20) };
  }

  class MtError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }

  /** The session. opts: send(bytes), log(text), progress(done, total), setTimeout/clearTimeout and C's values.
   *  Feed every incoming 7D 03 message to receive(). One request at a time. */
  function createManager(opts) {
    const o = Object.assign({}, C, opts);
    const setT = o.setTimeout || ((f, ms) => setTimeout(f, ms));
    const clearT = o.clearTimeout || ((t) => clearTimeout(t));
    const log = o.log || (() => {});
    const progress = o.progress || (() => {});
    let seq = (Math.random() * 0xFFFF) | 0, pending = null, aborted = false;   // ids from a random start (pages on one DN2)

    function settle(ok, v) {
      const p = pending; if (!p) return;
      pending = null; clearT(p.timer); ok ? p.resolve(v) : p.reject(v);
    }
    function once(cmd, args, ms) {
      if (pending) return Promise.reject(new MtError("busy", "a request is already waiting"));
      seq = (seq + 1) & 0xFFFF;
      const s = seq;
      return new Promise((resolve, reject) => {
        pending = { seq: s, cmd, resolve, reject,
          timer: setT(() => settle(false, new MtError("timeout", `no answer to command ${cmd} in ${ms} ms`)), ms) };
        try { o.send(message(s, cmd, args)); } catch (e) { settle(false, new MtError("send", "the MIDI port refused the message")); }
      });
    }
    async function request(cmd, args, ms, tries = o.TRIES) {
      for (let k = 1; ; k++) {
        if (aborted) throw new MtError("aborted", "stopped");
        try { return await once(cmd, args, ms); } catch (e) {
          if (e.code !== "timeout" || k >= tries) throw e;
          log(`${e.message}: sent again (${k + 1}/${tries})`);
        }
      }
    }
    function receive(bytes) {
      const r = parse(bytes);
      if (r && pending && r.seq === pending.seq && r.cmd === pending.cmd) settle(true, r);
    }
    function device(r, what) {
      if (r.status !== 0) throw new MtError("device", `${what}: ${statusText(r.status)}`);
      return r;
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
    /** one slot's header -> parseSlot() */
    function slot(n) { aborted = false; return readSlot(n); }
    /** every slot, FIRST..LAST, in order; each() sees each one as it arrives */
    async function slots(each = () => {}) {
      aborted = false;
      const out = [];
      for (let n = o.FIRST; n <= o.LAST; n++) { const s = await readSlot(n); out.push(s); each(s); }
      return out;
    }
    async function writeSector(c, off) {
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
        throw new MtError("device", `WRITE at ${off}: ${statusText(w.status)}, next ${next}`);
      }
    }
    /** stores FW (checkFirmware's result, ok) in SLOT under NAME: format v2 (fw.v2) to a receiver of protocol 2,
     *  else v1 (the container); the header is written last, by the DN2, only when every sector read back gives the
     *  CRC. -> {slot, format, len, crc, readBack} */
    async function install(fw, n, name) {
      if (!fw || !fw.ok || !(fw.bytes instanceof Uint8Array)) throw new MtError("input", "no checked firmware");
      checkSlot(n, false);
      aborted = false;
      if (crc32(fw.bytes) !== fw.crc) throw new MtError("input", "the container changed since it was checked");
      const i = await readInfo(o.TRIES);
      const v2 = i.proto >= 2 && fw.v2 ? fw.v2 : null;
      const c = v2 ? v2.payload : fw.bytes, crc = crc32(c);
      if (v2 && crc !== v2.crc) throw new MtError("input", "the v2 payload changed since it was made");
      const b = v2 ? await request(CMD.BEGIN2, begin2Args(n, v2, name), o.WRITE_TIMEOUT_MS)
        : await request(CMD.BEGIN, [...be32(n), ...be32(c.length), ...be32(crc), ...be32(o.BASE), ...nameBytes(name)], o.WRITE_TIMEOUT_MS);
      device(b, v2 ? "BEGIN2" : "BEGIN");
      log(`BEGIN${v2 ? "2" : ""} slot ${n}: format v${v2 ? 2 : 1}, ${c.length} B, CRC ${hex8(crc)}, ${Math.ceil(c.length / o.SECTOR)} sectors; the slot's header is now zero`);
      progress(0, c.length);
      for (let off = 0; off < c.length;) { off = await writeSector(c, off); progress(off, c.length); }
      let e;
      try { e = await request(CMD.END, [], o.END_TIMEOUT_MS, 1); } catch (err) {
        if (err.code === "timeout") throw new MtError("unknown", `no answer to END in ${o.END_TIMEOUT_MS / 1000} s: whether slot ${n} holds the firmware is not known (refresh the list)`);
        throw err;
      }
      const got = e.data.length >= 4 ? get32(e.data, 0) : 0;
      if (e.status !== 0) throw new MtError("device", `END: read back CRC ${hex8(got)}, sent ${hex8(crc)}, ${statusText(e.status)}; no header written`);
      if (got !== crc) throw new MtError("unknown", `END answered 0 but read back CRC ${hex8(got)}, sent ${hex8(crc)}: forget slot ${n}`);
      log(`END: the DN2 read slot ${n} back, CRC ${hex8(got)}, and wrote its header`);
      return { slot: n, format: v2 ? 2 : 1, len: c.length, crc, readBack: got };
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
      device(await request(CMD.FORGET, be32(n), o.WRITE_TIMEOUT_MS), `FORGET ${n}`);
      return readInfo(o.TRIES);
    }
    /** ROUTE (protocol 3): NOBS true sets the root's flag for the route without the reset, false the reset route.
     *  INFO first: a receiver below protocol 3 gets nothing (MtError "proto"). -> readInfo() after it */
    async function route(nobs) {
      aborted = false;
      const i = await readInfo(o.TRIES);
      if (i.proto < o.ROUTE_MIN) throw new MtError("proto", `the receiver speaks protocol ${i.proto}: no ROUTE (protocol ${o.ROUTE_MIN} and later)`);
      device(await request(CMD.ROUTE, be32(nobs ? o.ROOT_NOBS : 0), o.WRITE_TIMEOUT_MS), "ROUTE");
      return readInfo(o.TRIES);
    }
    function abort() { aborted = true; settle(false, new MtError("aborted", "stopped")); }
    function portLost() { aborted = true; settle(false, new MtError("lost", "the MIDI port disconnected")); }
    return { info, slot, slots, install, pick, forget, route, abort, portLost, receive };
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
<div class="mtp-wrap"><table><thead><tr><th>slot</th><th>name</th><th>size</th><th>CRC-32</th><th></th></tr></thead><tbody data-r="slots"></tbody></table></div>
<h3>Install a firmware</h3>
<label class="mtp-file"><span><b>Firmware</b> <span class="mono">.syx</span></span>
 <button type="button" data-r="choose">Choose…</button><small data-r="fname">not chosen</small><input type="file" accept=".syx" data-r="file"></label>
<p class="note mtp-check" data-r="check"></p>
<div class="row" style="margin-top:var(--sp-2, 8px)"><label><b>Slot</b> <select data-r="slot"></select></label>
 <label><b>Name</b> <input type="text" maxlength="31" spellcheck="false" autocomplete="off" data-r="name"></label></div>
<div class="row" style="margin-top:var(--sp-2, 8px)"><button type="button" class="primary" data-r="go" disabled>Install…</button>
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
    const el = (r) => panelEl.querySelector(`[data-r="${r}"]`);
    const S = { info: null, slots: [], fw: null, known: "", chosen: 0, busy: false, input: null, output: null };

    const log = (t) => { const l = el("log"); l.textContent += new Date().toISOString().slice(11, 23) + " " + t + "\n"; l.scrollTop = l.scrollHeight; };
    const msg = (cls, html) => { el("msg").innerHTML = html ? `<p class="note ${cls}">${html}</p>` : ""; };
    const state = (cls, html) => { el("state").className = "pill " + cls; el("state").innerHTML = html; };
    const spin = '<span class="mtp-spin"></span> ';
    const hex8 = (v) => (v >>> 0).toString(16).padStart(8, "0");
    const slotOf = (n) => S.slots.find((s) => s.slot === n) || null;
    const label = (n) => { const s = slotOf(n); return `slot ${n}` + (s && s.used ? ` (${s.name || "no name"})` : ""); };
    const progress = (n, total) => {
      el("bar").hidden = false;
      el("fill").style.width = (100 * n / total).toFixed(1) + "%";
      el("fig").textContent = `${fmt(n)} of ${fmt(total)} B`;
    };
    const mgr = createManager({ send: (b) => { if (!S.output) throw new Error("no port"); S.output.send(b); }, log, progress });
    const onMessage = (e) => { const b = e.data; if (b && b.length > 6 && b[4] === 0x7D && b[5] === 0x03) mgr.receive(b); };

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
      el("info").innerHTML =
        row("selected", !i.pick ? "0 (flash): 1.12 + Multitone"
          : esc(label(i.pick)) + (S.slots.length === C.LAST && !(slotOf(i.pick) || {}).used ? ": not valid, 1.12 + Multitone starts" : ""))
        + row("last boots", (i.pending ? "booted by stage 1, no healthy report yet" : "none waiting for a healthy report") + `; ${i.tries} of ${C.TRIES_MAX} tries`)
        + row("this firmware", i.bootedAsGuest ? "booted by Multitone from a slot" : "started from the flash")
        + (i.receiving ? row("receiver", `an install into slot ${i.rxSlot} is open (${fmt(i.next)} B received)`) : "");
    }
    function drawSlots() {
      const pick = S.info ? S.info.pick : 0;
      // slot 0: the flash, 1.12 + Multitone (stage 1 itself); selecting it = PICK 0 (the User, 2026-11-26)
      const zero = `<tr class="${pick === 0 ? "mtp-picked" : ""}"><td>0 (flash)${pick === 0 ? ' <span class="pill ok">selected</span>' : ""}</td>`
        + `<td class="mtp-name">1.12 + Multitone</td><td></td><td></td><td><div class="row"><button type="button" data-none="1">Select…</button></div></td></tr>`;
      const rows = [zero].concat(S.slots.filter((s) => !s.empty).map((s) => {
        const name = s.used ? esc(s.name || "(no name)") : (s.error ? `not read: ${esc(s.error)}` : "not valid (an unfinished install, or damaged)");
        const pk = s.slot === pick ? ' <span class="pill ok">selected</span>' : "";
        const acts = `<div class="row">${s.used ? `<button type="button" data-pick="${s.slot}">Select…</button>` : ""}`
          + (s.error ? "" : `<button type="button" data-forget="${s.slot}">Delete…</button>`) + "</div>";
        return `<tr class="${s.slot === pick ? "mtp-picked" : ""}"><td>${s.slot}${pk}</td><td class="mtp-name">${name}</td>`
          + `<td class="mono">${s.used ? fmt(s.len) + " B" : ""}</td><td class="mono">${s.used ? hex8(s.crc) : ""}</td><td>${acts}</td></tr>`;
      }));
      const empty = S.slots.filter((s) => s.empty).length, read = S.slots.length;
      rows.push(`<tr><td colspan="5" class="mtp-name">${read < C.LAST ? `${read} of ${C.LAST} slots read` : `${empty} of ${C.LAST} slots empty`}</td></tr>`);
      el("slots").innerHTML = rows.join("");
      el("slots").querySelectorAll("button").forEach((b) => {
        if (b.dataset.pick) b.onclick = () => pickSlot(+b.dataset.pick);
        if (b.dataset.forget) b.onclick = () => forgetSlot(+b.dataset.forget);
        if (b.dataset.none) b.onclick = pickNone;
      });
      // the install's slot: the one chosen, else the first empty one
      const sel = el("slot"), firstEmpty = (S.slots.find((s) => s.empty) || {}).slot || 0;
      sel.innerHTML = "";
      for (let n = C.FIRST; n <= C.LAST; n++) {
        const s = slotOf(n), o = doc.createElement("option");
        o.value = n;
        o.textContent = `${n} · ` + (!s ? "not read" : s.used ? `${s.name || "(no name)"} (replaced)` : s.empty ? "empty" : "not valid");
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
      el("slot").disabled = el("name").disabled = S.busy;
    }
    function draw() { drawInfo(); drawSlots(); }
    function fail(e, what) {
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
      await mgr.slots((s) => { S.slots = [...S.slots, s]; drawSlots(); });
      state("ok", "receiver answers");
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
        plog("Multitone's receiver (7D 03) answers");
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
      if (!ask(`Select slot ${n} (${s.name || "no name"}) for Multitone to boot?\n\nAt the next power-on with no key held, stage 1 boots this firmware. Pending and tries go back to 0.`)) return;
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
    async function forgetSlot(n) {
      const s = slotOf(n), picked = S.info && S.info.pick === n;
      if (!ask(`Delete slot ${n}${s && s.used ? ` (${s.name || "no name"})` : ""}?\n\nIts header is zeroed: Multitone no longer boots it, and the slot counts as empty.`
        + (picked ? " It is the selected slot: nothing is selected afterwards (1.12 + Multitone at the next power-on)." : ""))) return;
      await run(async () => {
        try {
          S.info = await mgr.forget(n);
          const fresh = await mgr.slot(n);
          S.slots = S.slots.map((x) => x.slot === n ? fresh : x);
          msg("ok", `Slot ${n} is deleted.`); log(`FORGET ${n}: done`);
        } catch (e) { msg("bad", "Not deleted: " + fail(e, "FORGET")); }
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
      S.known = sha === C.STOCK_112_SHA256 ? "Elektron's Digitone II OS 1.12" : known(sha);
      el("name").value = cleanName(f.name.replace(/\.syx$/i, ""));
      el("check").className = "note mtp-check " + (S.known ? "ok" : "warn");
      el("check").innerHTML = `Container ${fmt(r.len)} B (OS ${esc(r.version)}, build ${esc(r.build)}), CRC-32 ${hex8(r.crc)}, ${fmt(Math.ceil(r.len / C.SECTOR))} sectors.`
        + (r.v2 ? ` Format v2 (sent to a receiver of protocol 2): the MAIN OS unpacked here, ${fmt(r.v2.imgLen)} B, ${fmt(r.v2.len)} B in all, ${fmt(Math.ceil(r.v2.len / C.SECTOR))} sectors; stage 1 unpacks nothing at power-on.`
          : ` Format v2 not possible (${esc(r.v2error || "?")}): sent as v1.`)
        + (S.known ? ` Checked: ${esc(S.known)}.`
          : " <b>Unchecked file:</b> not one this page lists (a cleared Wishes build, Elektron's OS 1.12). It is stored as it is; nothing here checks what it does on the DN2.");
      redraw();
    }
    el("choose").onclick = () => el("file").click();
    el("file").onchange = () => { const f = el("file").files[0]; if (f) setFile(f); };
    el("slot").onchange = () => { S.chosen = +el("slot").value; };
    el("go").onclick = async () => {
      if (!free() || !(S.fw && S.fw.ok)) return;
      const fw = S.fw, n = +el("slot").value, name = cleanName(el("name").value);
      const s = slotOf(n), picked = S.info && S.info.pick === n;
      if (!ask(`Store ${name || "(no name)"} (${fmt(fw.len)} B${S.known ? "" : ", UNCHECKED file"}) in slot ${n}?`
        + (s && s.used ? `\n\nSlot ${n} holds ${s.name || "a firmware with no name"}: it is replaced (gone even if the install fails).` : "")
        + (picked ? `\n\nSlot ${n} is the selected one: after the install stage 1 boots this new firmware at power-on.` : "")
        + "\n\nThe flash is not written.")) return;
      await run(async () => {
        msg("", ""); progress(0, fw.len);
        el("istate").className = "pill"; el("istate").innerHTML = spin + "storing";
        let wake = null;
        try { wake = win.navigator.wakeLock ? await win.navigator.wakeLock.request("screen") : null; } catch (_) { wake = null; }
        const t0 = Date.now();
        try {
          const r = await mgr.install(fw, n, name);
          el("istate").className = "pill ok"; el("istate").textContent = "stored";
          S.chosen = 0;                                  // the next install defaults to an empty slot again
          msg("ok", `Slot ${n} holds ${esc(name || "(no name)")}: ${fmt(r.len)} B, read back by the DN2 with CRC-32 ${hex8(r.readBack)} (sent ${hex8(r.crc)}), in ${((Date.now() - t0) / 1000).toFixed(0)} s.`
            + (picked ? " It is the selected slot." : " Select it to boot it."));
        } catch (e) {
          el("istate").className = "pill bad"; el("istate").textContent = e.code === "unknown" ? "not known" : "not stored";
          msg("bad", e.code === "unknown" ? esc(e.message)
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

  const api = { C, CMD, STATUS, HEADER, pack7, unpack7, crc32, message, parse, nameBytes, cleanName, decodeSyx, checkFirmware,
    mainOs, depack, slotV2, begin2Args, STAGE1, platformArea, stage1FromImage, stage1Info, sectionBytes,
    parseInfo, parseSlot, statusText, createManager, MtError, mount };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.MultitoneFw = api;
})(typeof self !== "undefined" ? self : this);
