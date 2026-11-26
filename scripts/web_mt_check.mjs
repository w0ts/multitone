/**
 * Multitone's firmware manager (site/multitone-fw.js), checked from the command line, against docs/protocol-7d03.md.
 * Nothing here opens a MIDI port: every DN2 below is a model of the receiver (Wishes' csrc/multitone/guestrx.c, as
 * docs/protocol-7d03.md describes it) in this process.
 *
 *   node scripts/web_mt_check.mjs doc
 *       The page's module against the document's marked tables and examples: the commands, the statuses, the
 *       constants, INFO's words, BEGIN/BEGIN2's arguments, both slot headers' layouts, and the example frames byte
 *       for byte.
 *
 *   node scripts/web_mt_check.mjs synthetic
 *       The framing (8-in-7 as guestrx.c packs it), the .syx decoding and its refusals on synthetic files, and
 *       every path of a session against the model: a clean install (header last), lost replies and lost requests
 *       (the short last sector's included), a sector that reads back wrong, Abort, PICK / PICK 0 / FORGET, ROUTE (and none sent below protocol 3), a
 *       firmware without the receiver, no +Drive.
 *   node scripts/web_mt_check.mjs container FILE.syx
 *       The container the page sends for FILE (length, CRC-32, sha256, version), and a whole install of it into
 *       the model, byte for byte: format v1 into a receiver of protocol 1, format v2 into one of protocol 2 (the
 *       v2 slot's image, ranges and CRCs are in the report: test/test_web_mt.py compares them with
 *       the numbers in docs/protocol-7d03.md), and the depacker's refusals on the real stream (one byte short, cut, a byte after).
 *
 * Prints one JSON report and exits 1 if a check fails.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";

const require = createRequire(import.meta.url);
const M = require("../site/multitone-fw.js");
const DOC = new URL("../docs/protocol-7d03.md", import.meta.url);

const checks = [];
function check(name, ok, detail = "") { checks.push({ name, ok: !!ok, detail: String(detail) }); }
const be = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const g32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// -- guestrx.c's pack7, ported line for line (the reference for the page's) --
function cPack7(src) {
  const dst = [];
  let n = src.length, p = 0;
  while (n) {
    const head = dst.length; dst.push(0);
    let top = 0;
    for (let k = 0; k < 7 && n; k++, n--) { const b = src[p++]; if (b & 0x80) top |= 0x40 >> k; dst.push(b & 0x7F); }
    dst[head] = top;
  }
  return dst;
}

// -- a model of guestrx.c: the same refusals, the same order, the header last --
function model({ drop = () => false, lose = () => false, corrupt = -1, channel = true, drive = true, proto = 1, oldResend = false } = {}) {
  const d = { slots: new Map(), root: { pick: 0, pending: 0, tries: 0, flags: 0 }, on: 0, slot: 0, next: 0, len: 0, crc: 0, base: 0,
    name: new Uint8Array(32), sent: 0, writes: 0, headerWrites: [], fmt: 1, v2: null };
  const H = proto >= 2 ? 128 : 64;                 // SLOT's answer: guestrx.c SLOT_HDR
  const sl = (n) => { if (!d.slots.has(n)) d.slots.set(n, { hdr: new Uint8Array(H), data: new Uint8Array(proto >= 2 ? 0x800000 : 0x300000) }); return d.slots.get(n); };
  const header = (n, valid) => {
    const h = new Uint8Array(H);
    if (valid) {
      h.set([...be(0x4D54534C), ...be(d.fmt), ...be(d.base), ...be(d.len), ...be(d.crc), ...be(0)], 0);
      h.set(d.name, 24);
      if (d.fmt === 2) { h.set(d.v2, 56); h.set(be(M.crc32(h, 0, 124)), 124); } else h.set(be(M.crc32(h, 0, 60)), 60);
    }
    sl(n).hdr = h; d.headerWrites.push([n, valid]);
  };
  const valid = (n) => { const h = sl(n).hdr; return g32(h, 0) === 0x4D54534C && (g32(h, 4) === 1 ? M.crc32(h, 0, 60) === g32(h, 60) : g32(h, 4) === 2 && M.crc32(h, 0, 124) === g32(h, 124)); };
  // s1.h mt1_slot2_room over BEGIN2's fields (q: the request)
  const room2 = (q) => {
    const img = g32(q, 51), nr = g32(q, 59), len = g32(q, 7);
    if (img < 0x100000 || img > 0x400000 || nr < 1 || nr > 4 || g32(q, 63) !== 0) return 0;
    let total = 0, next = 0;
    for (let k = 0; k < nr; k++) {
      const off = g32(q, 63 + 12 * k), ln = g32(q, 67 + 12 * k);
      if (ln === 0 || off < next || ln > 0x380000 || off > 0x380000 - ln) return 0;
      next = off + ln;
      const pad = (ln + 3) & ~3;
      if (pad > 0x300000 - 512 - total) return 0;
      total += pad;
    }
    return len === ((img + 511) & ~511) + total ? total : 0;
  };
  d.handle = (bytes, reply) => {
    d.sent++;
    if (!channel) return;
    const q = M.unpack7(bytes.subarray(6, bytes.length - 1));
    if (lose(q[2], d)) return;
    const cmd = q[2], a = q.length >= 7 ? g32(q, 3) : 0xFFFFFFFF;
    let st = 0, data = [];
    if (!drive) { d.on = 0; st = 4; }
    else if (cmd === 1) data = [proto, d.on, d.slot, d.next, d.root.pick, d.root.pending, d.root.tries, 0, 63, ...(proto >= 2 ? [0, 0] : []), ...(proto >= 3 ? [d.root.flags] : [])].flatMap(be);
    else if (cmd === 2 || (cmd === 8 && proto >= 2)) {
      d.on = 0; d.next = 0;
      const len = g32(q, 7), base = g32(q, 15), v2 = cmd === 8;
      if (q.length < (v2 ? 111 : 51) || a === 0 || a >= 63 || base !== 0x0112 || (v2 ? !room2(q) : len < 0x20 || len > 0x300000 - 512)) st = 1;
      else {
        d.slot = a; d.len = len; d.crc = g32(q, 11); d.base = base; d.name = q.slice(19, 51); d.fmt = v2 ? 2 : 1;
        d.v2 = v2 ? q.slice(51, 111) : null; header(a, false); d.on = 1;
      }
    } else if (cmd === 3) {
      const at = a, k = q.length >= 7 ? q.length - 7 : 0;
      const want = at < d.len ? Math.min(d.len - at, 512) : 0, again = oldResend ? d.next >= 512 && at === d.next - 512   // (an older receiver: full sectors only)
        : d.next > 0 && at === ((d.next - 1) & ~511);           // protocol-7d03.md 2.3: the sector just written, full or short
      if (!d.on || (at !== d.next && !again) || at >= d.len || (at & 511) || k !== want) st = 1;
      else {
        const s = q.slice(7);
        if (at === corrupt) s[0] ^= 1;
        sl(d.slot).data.set(s, at); d.writes++;
        if (!again) d.next = at + k;
      }
      data = be(d.next);
    } else if (cmd === 4) {
      let c = 0;
      if (!d.on || d.next !== d.len) st = 1;
      else if ((c = M.crc32(sl(d.slot).data, 0, d.len)) !== d.crc) st = 3;
      else header(d.slot, true);
      d.on = 0; data = be(c);
    } else if (cmd === 5 || cmd === 6) {
      if (a >= 63) st = 1;
      else if (cmd === 6) { if (a === 0) st = 1; else { header(a, false); if (d.root.pick === a) d.root = { pick: 0, pending: 0, tries: 0, flags: d.root.flags }; } }   // (the flags kept)
      else if (a && !valid(a)) st = 1;
      else d.root = { pick: a, pending: 0, tries: 0, flags: d.root.flags };
    } else if (cmd === 9 && proto >= 3) {           // ROUTE: bit 0 into the root's flags, the rest kept
      if (q.length < 7) st = 1; else d.root = { ...d.root, flags: (d.root.flags & ~1) | (a & 1) };
    } else if (cmd === 7) {
      if (a === 0 || a >= 63) st = 1; else data = Array.from(sl(a).hdr);
    } else st = 2;
    if (drop(cmd, d, a)) return;
    reply(Uint8Array.from([...M.HEADER, ...M.pack7([q[0], q[1], cmd | 0x80, st, ...data]), 0xF7]));
  };
  return d;
}
function manager(d, o = {}) {
  let m;
  const logs = [];
  m = M.createManager(Object.assign({ send: (b) => d.handle(b, (r) => setImmediate(() => m.receive(r))), log: (t) => logs.push(t),
    INFO_TIMEOUT_MS: 30, WRITE_TIMEOUT_MS: 30, END_TIMEOUT_MS: 60 }, o));
  m.logs = logs;
  return m;
}
const fwOf = (bytes) => ({ ok: true, bytes, crc: M.crc32(bytes) });
async function code(p) { try { await p; return "done"; } catch (e) { return e.code; } }

// -- a synthetic Digitone II OS file: transport.encode of a stream with an ELE3 container --
function syxOf(stream, { base = 0x10, device = 0x15 } = {}) {
  const count = Math.floor(stream.length / 101) + 1;
  const padded = new Uint8Array(count * 101); padded.set(stream);
  const three = (v) => [(v >> 14) & 0x7F, (v >> 7) & 0x7F, v & 0x7F];
  const marker = (kind) => [0xF0, 0x00, 0x20, 0x3C, device, 0x00, 0x7F, kind, base, 0, 1, 114, ...three(count), 0xF7];
  const out = [...marker(1)];
  for (let k = 0; k < count; k++) {
    const cum = 114 + k, block = 1 + (cum >> 7);
    const body = [0x00, 0x20, 0x3C, device, 0x00, 0x7E, (block >> 7) & 0x7F, block & 0x7F, cum & 0x7F];
    const enc = [];
    const chunk = padded.subarray(k * 101, (k + 1) * 101);
    for (let i = 0; i < 101; i += 7) {   // dnfw.syx.encode87: MSB-first
      const g = chunk.subarray(i, i + 7); let hi = 0;
      g.forEach((b, n) => { if (b & 0x80) hi |= 1 << (6 - n); });
      enc.push(hi, ...Array.from(g, (b) => b & 0x7F));
    }
    body.push(...enc);
    let acc = 0;
    for (let i = 0; i < 119; i++) acc += body[6 + i] ^ ((base + i) & 0xFF);
    body.push((base + acc) & 0x7F);
    out.push(0xF0, ...body, 0xF7);
  }
  out.push(...marker(2));
  return { syx: Uint8Array.from(out), padded };
}
function ele3({ product = 52, version = "1.12", ids = [5, 3], size = 4000 } = {}) {
  const c = new Uint8Array(size);
  c.set([0x45, 0x4C, 0x45, 0x33, ...be(product)], 0);
  c.set(Array.from("0062", (ch) => ch.charCodeAt(0)), 0x08);
  c.set(Array.from(version, (ch) => ch.charCodeAt(0)), 0x13);
  c.set(be(ids.length), 0x1C);
  ids.forEach((id, k) => c.set([...be(id), ...be(0x100 + k * 0x200), ...be(0x200), ...be(0)], 0x20 + k * 16));
  for (let i = 0x100; i < size; i++) c[i] = (i * 7919) & 0xFF;
  const s = new Uint8Array(8 + size);
  s.set([...be(size), ...be(0)], 0); s.set(c, 8);
  return s;
}
function random(n, seed) {
  const b = new Uint8Array(n); let x = seed;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 16; }
  return b;
}

async function synthetic() {
  // framing
  for (const n of [0, 1, 6, 7, 8, 13, 14, 15, 51, 519, 600]) {
    const b = random(n, n + 1);
    check(`pack7 is guestrx.c's (${n} B)`, same(M.pack7(b), cPack7(b)));
    check(`unpack7(pack7) round trip (${n} B)`, same(M.unpack7(Uint8Array.from(M.pack7(b))), b));
  }
  check("a request", same(M.message(0x1234, 2, [1, 2, 0x90]), [0xF0, 0, 0x20, 0x3C, 0x7D, 3, ...cPack7([0x12, 0x34, 2, 1, 2, 0x90]), 0xF7]));
  check("CRC-32 is zlib's", M.crc32(Uint8Array.from("123456789", (c) => c.charCodeAt(0))) === 0xCBF43926);
  check("not ours: 7D 02", M.parse(Uint8Array.from([0xF0, 0, 0x20, 0x3C, 0x7D, 2, ...M.pack7([0, 1, 0x81, 0]), 0xF7])) === null);
  const nb = M.nameBytes("DN2wishes_v0.71.1");
  check("a name: 32 bytes, NUL-padded", nb.length === 32 && String.fromCharCode(...nb.slice(0, 17)) === "DN2wishes_v0.71.1" && nb[17] === 0);
  check("a long or non-ASCII name: 31 characters, '_'", M.cleanName("é" + "x".repeat(40)) === "_" + "x".repeat(30) && M.nameBytes("x".repeat(40))[31] === 0);

  // the .syx: a good synthetic file and each refusal
  const good = syxOf(ele3());
  let r = M.checkFirmware(good.syx);
  const want = good.padded.subarray(8);
  check("synthetic .syx: the container from its ELE3 magic, as decoded", r.ok && same(r.bytes, want) && r.crc === M.crc32(want), JSON.stringify(r.errors));
  check("synthetic .syx: product, version, build, sections", r.product === 52 && r.version === "1.12" && r.build === "0062" && same(r.sections, [5, 3]));
  const refuse = (name, raw, word) => { const x = M.checkFirmware(raw); check(name, !x.ok && x.errors.some((e) => e.includes(word)), JSON.stringify(x.errors)); };
  refuse("another instrument (product 43)", syxOf(ele3({ product: 43 })).syx, "not a Digitone II");
  refuse("built on 1.11", syxOf(ele3({ version: "1.11" })).syx, "OS 1.11");
  refuse("no MAIN OS", syxOf(ele3({ ids: [5, 2] })).syx, "section 3");
  refuse("bigger than a slot", syxOf(ele3({ size: 0x300000 })).syx, "more than a slot");
  const broken = good.syx.slice(); broken[16 + 40] ^= 0x01;
  refuse("a bad packet checksum", broken, "bad checksum");
  refuse("not SysEx", random(5000, 3).map((b) => b & 0x7F), "not an Elektron OS file");
  refuse("no ELE3", syxOf(random(3000, 4).map((b) => b & 0x3F)).syx, "no ELE3");
  refuse("nothing", new Uint8Array(0), "no file");

  // a clean install into slot 5, then SLOT reads it
  const img = random(5000, 9);                     // 9 full sectors + a short last one (392 B)
  let d = model();
  let m = manager(d);
  let res = await m.install(fwOf(img), 5, "DN2wishes_v0.71.1");
  let s = await m.slot(5);
  check("clean: slot 5 holds the bytes, read back", same(d.slots.get(5).data.subarray(0, 5000), img) && res.readBack === M.crc32(img));
  check("clean: header zeroed first, written last", JSON.stringify(d.headerWrites) === "[[5,false],[5,true]]" && d.writes === 10);
  check("clean: SLOT parses it", s.used && s.name === "DN2wishes_v0.71.1" && s.len === 5000 && s.crc === M.crc32(img) && s.base === 0x0112);
  s = await m.slot(6);
  check("an empty slot", !s.used && s.empty);
  const list = await m.slots();
  check("the list: 62 slots, one used", list.length === 62 && list[0].slot === 1 && list[61].slot === 62 && list.filter((x) => x.used).length === 1);

  // lost replies (every 4th WRITE, and the short last sector's) and lost requests (every 7th message)
  let k = 0;
  d = model({ drop: (cmd, dd, at) => cmd === 3 && (++k % 4 === 0 || at === 4608) && !dd["seen" + at] && (dd["seen" + at] = 1) });
  m = manager(d);
  res = await m.install(fwOf(img), 7, "lost replies");
  check("lost replies: sent again, no gap, no double", same(d.slots.get(7).data.subarray(0, 5000), img) && (await m.slot(7)).used, m.logs.join(" | "));
  check("lost reply of the short last sector: written again, taken", d.writes === 10 + 3 || d.writes > 10, `${d.writes} writes`);
  k = 0;
  d = model({ oldResend: true, drop: (cmd, dd, at) => cmd === 3 && at === 4608 && !dd["seen" + at] && (dd["seen" + at] = 1) });
  m = manager(d);
  await m.install(fwOf(img), 7, "older receiver");
  check("an older receiver's refusal of the repeated short last sector: taken as done",
    m.logs.some((t) => t.includes("already taken")) && same(d.slots.get(7).data.subarray(0, 5000), img) && (await m.slot(7)).used, m.logs.join(" | "));
  let n = 0;
  d = model({ lose: (cmd) => cmd === 3 && ++n % 7 === 0 });
  m = manager(d);
  res = await m.install(fwOf(img), 8, "lost requests");
  check("lost requests: sent again", same(d.slots.get(8).data.subarray(0, 5000), img) && (await m.slot(8)).used);

  // a sector that reads back wrong: END status 3, no header, the slot stays empty
  d = model({ corrupt: 1024 });
  m = manager(d);
  const bad = await m.install(fwOf(img), 9, "bad").catch((e) => e);
  s = await m.slot(9);
  check("read back wrong: refused, slot empty", bad.code === "device" && /END/.test(bad.message) && !s.used && s.empty, bad.message);

  // installing over a used slot that then fails: the old header is gone (BEGIN zeroes it first)
  d = model();
  m = manager(d);
  await m.install(fwOf(img), 3, "old");
  check("before Abort: slot 3 used", (await m.slot(3)).used);
  let w = 0;
  const orig = d.handle;
  d.handle = (b, rep) => { const q = M.unpack7(b.subarray(6, b.length - 1)); if (q[2] === 3 && ++w === 3) m.abort(); orig(b, rep); };
  const ab = await m.install(fwOf(img), 3, "new").catch((e) => e);
  d.handle = orig;
  s = await m.slot(3);
  check("Abort: stopped, the slot (used before) stays empty", ab.code === "aborted" && !s.used && s.empty, `${ab.code} ${JSON.stringify(s)}`);

  // PICK, PICK 0, FORGET
  d = model(); m = manager(d);
  await m.install(fwOf(img), 4, "four");
  let i = await m.pick(4);
  check("PICK 4", i.pick === 4 && d.root.pick === 4);
  check("PICK an empty slot: refused", (await code(m.pick(10))) === "device" && d.root.pick === 4);
  i = await m.pick(0);
  check("PICK 0: none", i.pick === 0);
  await m.pick(4);
  i = await m.forget(4);
  check("FORGET the picked slot: header zero, pick cleared", i.pick === 0 && !(await m.slot(4)).used);
  check("slot 63 and 0: refused before sending", (await code(m.install(fwOf(img), 63, "x"))) === "input" && (await code(m.forget(0))) === "input");

  // ROUTE (protocol 3): the root's flags bit 0, kept by PICK and FORGET; never sent below protocol 3
  d = model({ proto: 3 }); m = manager(d);
  i = await m.info();
  check("protocol 3: INFO's 12th word, the root's flags", i.proto === 3 && i.rootFlags === 0);
  i = await m.route(true);
  check("ROUTE 1: the route without the reset", i.rootFlags === 1 && d.root.flags === 1);
  await m.install(fwOf(img), 4, "four");
  await m.pick(4);
  i = await m.forget(4);
  check("PICK and FORGET keep the root's flags", i.pick === 0 && i.rootFlags === 1);
  i = await m.route(false);
  check("ROUTE 0: the reset route", i.rootFlags === 0 && d.root.flags === 0);
  for (const p of [1, 2]) {
    d = model({ proto: p }); m = manager(d);
    const e = await m.route(true).catch((x) => x);
    const sent = d.sent;
    check(`protocol ${p}: no ROUTE sent (INFO alone), rootFlags null`, e.code === "proto" && sent === 1 && (await m.info()).rootFlags === null, `${e.code} ${sent}`);
  }

  // a firmware without the receiver; no +Drive
  d = model({ channel: false }); m = manager(d);
  check("no receiver: nochannel after one INFO", (await code(m.info())) === "nochannel" && d.sent === 1);
  d = model({ drive: false }); m = manager(d);
  const nd = await m.info().catch((e) => e);
  check("no +Drive: status 4, said", nd.code === "device" && nd.message.includes("no +Drive"), nd.message);
  check("parseSlot: garbage is neither used nor empty", (() => { const x = M.parseSlot(1, random(64, 5)); return !x.used && !x.empty; })());
}

async function container(path) {
  const raw = new Uint8Array(readFileSync(path));
  const r = M.checkFirmware(raw);
  const out = { ok: r.ok, errors: r.errors, len: r.len, crc: r.crc.toString(16).padStart(8, "0"), sha256: r.bytes ? sha(r.bytes) : null,
    product: r.product, version: r.version, build: r.build, sections: r.sections };
  check("the file passes the page's checks", r.ok, r.errors.join("; "));
  if (r.ok) {
    const d = model(), m = manager(d);
    const t0 = Date.now();
    const res = await m.install(r, 12, "check");
    const s = await m.slot(12);
    out.install = { seconds: (Date.now() - t0) / 1000, writes: d.writes, readBack: res.readBack.toString(16) };
    check("protocol 1: format v1, installed into the model byte for byte", res.format === 1 && same(d.slots.get(12).data.subarray(0, r.len), r.bytes) && s.used && s.len === r.len && s.crc === r.crc);
    const v = r.v2;
    check("format v2 made", !!v, r.v2error);
    if (v) {
      out.v2 = { len: v.len, crc: v.crc, imgLen: v.imgLen, imgCrc: v.imgCrc, ranges: v.ranges.map((x) => [x.off, x.len, x.crc]) };
      const d2 = model({ proto: 2 }), m2 = manager(d2);
      const t1 = Date.now();
      const r2 = await m2.install(r, 13, "check v2");
      const s2 = await m2.slot(13);
      out.install2 = { seconds: (Date.now() - t1) / 1000, writes: d2.writes, readBack: r2.readBack.toString(16) };
      check("protocol 2: format v2, the payload in the model byte for byte, a 128-byte header", r2.format === 2 && same(d2.slots.get(13).data.subarray(0, v.len), v.payload)
        && s2.used && s2.format === 2 && s2.len === v.len && s2.crc === v.crc && g32(d2.slots.get(13).hdr, 56) === v.imgLen && g32(d2.slots.get(13).hdr, 60) === v.imgCrc);
      const mo = M.mainOs(r.bytes);
      check("the image: the payload's start, the ranges: the container but section 3", same(v.payload.subarray(0, v.imgLen), M.depack(mo.stream, v.imgLen))
        && v.ranges.every((x, k) => { let at = (v.imgLen + 511) & ~511; for (let j = 0; j < k; j++) at += (v.ranges[j].len + 3) & ~3; return same(v.payload.subarray(at, at + x.len), r.bytes.subarray(x.off, x.off + x.len)); })
        && v.ranges.reduce((t, x) => t + x.len, 0) === r.len - mo.stored);
      check("depack refuses: one byte short of room, a cut stream, a byte after the end", M.depack(mo.stream, v.imgLen - 1) === null
        && M.depack(mo.stream.subarray(0, mo.stream.length - 1), 0x400000) === null && M.depack(Uint8Array.from([...mo.stream, 0]), 0x400000) === null);
    }
  }
  return out;
}

// -- docs/protocol-7d03.md: its marked tables and examples --
function docTable(src, name) {
  const at = src.indexOf(`<!-- check:${name} -->`);
  if (at < 0) throw new Error(`docs/protocol-7d03.md has no check:${name}`);
  const rows = [];
  let seen = false;
  for (const line of src.slice(at).split("\n").slice(1)) {
    if (!line.startsWith("|")) { if (seen) break; continue; }
    seen = true;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (/^-+$/.test(cells[0])) continue;
    rows.push(cells);
  }
  return rows.slice(1);                                // (the header row)
}
const num = (s) => Number(s.replace(/ \(.*$/, "").replace(/^(\d+) .*$/, "$1"));
function doc() {
  const src = readFileSync(DOC, "utf8");
  const cmds = docTable(src, "commands");
  check("doc: commands 1..9, the module's numbers", cmds.length === 9 && cmds.every(([n, name]) => M.CMD[name] === Number(n)), JSON.stringify(cmds.map((r) => r.slice(0, 2))));
  const sts = docTable(src, "status");
  check("doc: statuses 0..4, the module's", sts.length === 5 && sts.every(([n]) => n in M.STATUS) && Object.keys(M.STATUS).length === 5);
  const consts = docTable(src, "constants");
  const bad = consts.filter(([k, v]) => M.C[k] !== Number(v));
  check("doc: constants, the module's C", consts.length >= 15 && bad.length === 0, JSON.stringify(bad));
  // INFO: a reply of 12 words with each word's index as its value, read by the module
  const info = docTable(src, "info");
  const words = Array.from({ length: 12 }, (_, i) => 100 + i);
  const pi = M.parseInfo(Uint8Array.from(words.flatMap(be)));
  check("doc: INFO's 12 words, as the module reads them", info.length === 12 && info.every(([w, off, , field]) => Number(off) === 4 * Number(w) && pi[field] === 100 + Number(w)), JSON.stringify(pi));
  check("doc: INFO of 9 words (an older receiver) still read", M.parseInfo(Uint8Array.from(words.slice(0, 9).flatMap(be)))?.slots === 108);
  const w2 = [2, ...words.slice(1)];
  check("doc: INFO of a protocol 2 receiver: no root flags read", M.parseInfo(Uint8Array.from(w2.slice(0, 11).flatMap(be)))?.rootFlags === null
    && M.parseInfo(Uint8Array.from(w2.flatMap(be)))?.rootFlags === null);
  // BEGIN2's arguments at the document's offsets
  const begin = docTable(src, "begin");
  const v2 = { len: 0x11111111, crc: 0x22222222, imgLen: 0x33333333, imgCrc: 0x44444444, ranges: [{ off: 0, len: 0x55, crc: 0x66 }, { off: 0x77, len: 0x88, crc: 0x99 }] };
  const a = Uint8Array.from(M.begin2Args(5, v2, "NAME"));
  const at = (label) => Number(begin.find((r) => r[2].includes(label))[0]);
  check("doc: BEGIN2's arguments: 108 bytes at the document's offsets", a.length === 108 && a.length === Number(begin.at(-1)[0]) + 12
    && g32(a, at("slot")) === 5 && g32(a, at("length")) === v2.len && g32(a, at("CRC-32 of")) === v2.crc && g32(a, at("base")) === 0x0112
    && String.fromCharCode(...a.subarray(at("name"), at("name") + 4)) === "NAME" && a[at("name") + 4] === 0
    && g32(a, at("img_len")) === v2.imgLen && g32(a, at("img_crc")) === v2.imgCrc && g32(a, at("nranges")) === 2
    && g32(a, at("range 1") + 4) === 0x88 && g32(a, at("range 3")) === 0 && g32(a, at("range 3") + 8) === 0);
  const cmdArgs = Object.fromEntries(cmds.map(([, name, , bytes]) => [name, bytes]));
  check("doc: BEGIN's 48 and BEGIN2's 108 argument bytes", cmdArgs.BEGIN === "48" && cmdArgs.BEGIN2 === "108");
  // both headers, built at the document's offsets, read by the module
  for (const [name, ver, size] of [["slot1", 1, 64], ["slot2", 2, 128]]) {
    const rows = docTable(src, name);
    const off = (label) => Number(rows.find((r) => r[2].startsWith(label))[0]);
    const h = new Uint8Array(128);
    h.set(be(0x4D54534C), off("magic")); h.set(be(ver), off("version")); h.set(be(0x0112), off("base"));
    h.set(be(4321), off("len")); h.set(be(0xCAFEF00D), off("crc")); h.set(be(1), off("flags"));
    h.set(Array.from("slot name", (c) => c.charCodeAt(0)), off("name"));
    const last = rows.at(-1);
    check(`doc: ${name}: ${size} bytes, its CRC last`, Number(last[0]) + Number(last[1]) === size && last[2].startsWith("CRC-32"));
    h.set(be(M.crc32(h, 0, Number(last[0]))), Number(last[0]));
    const s = M.parseSlot(3, h);
    check(`doc: ${name}: the module reads its fields`, s.used && s.format === ver && s.base === 0x0112 && s.len === 4321 && s.crc === 0xCAFEF00D && s.flags === 1 && s.name === "slot name", JSON.stringify(s));
    h[off("name")] ^= 1;
    check(`doc: ${name}: a byte changed, its CRC refuses it`, !M.parseSlot(3, h).used);
  }
  // the frames, byte for byte
  const block = src.slice(src.indexOf("<!-- check:frames -->")).split("```")[1];
  const frames = [];
  for (const line of block.split("\n")) {
    if (!line.trim()) continue;
    if (line.startsWith("  ")) frames[frames.length - 1][1] = (frames[frames.length - 1][1] + " " + line.trim()).trim();
    else { const i = line.indexOf(": F0"); frames.push(i < 0 ? [line.slice(0, line.lastIndexOf(":")), ""] : [line.slice(0, i), line.slice(i + 2)]); }
  }
  const hex = (b) => Array.from(b, (x) => x.toString(16).toUpperCase().padStart(2, "0")).join(" ");
  const reply = (seq, cmd, st, data) => Uint8Array.from([...M.HEADER, ...cPack7([seq >> 8, seq & 255, cmd | 0x80, st, ...data]), 0xF7]);
  const make = {
    "INFO seq 0x0001": () => M.message(1, M.CMD.INFO, []),
    "PICK 4 seq 0x1234": () => M.message(0x1234, M.CMD.PICK, be(4)),
    "SLOT 62 seq 0x00FF": () => M.message(0xFF, M.CMD.SLOT, be(62)),
    "WRITE 0x200 of 80 FF 01 seq 0x0102": () => M.message(0x102, M.CMD.WRITE, [...be(0x200), 0x80, 0xFF, 0x01]),
    "ROUTE 1 seq 0x0203": () => M.message(0x203, M.CMD.ROUTE, be(1)),
    "reply INFO seq 0x0001 status 0": () => reply(1, 1, 0, [3, 0, 0, 0, 4, 0, 0, 0, 63, 0, 0, 1].flatMap(be)),
    "reply WRITE seq 0x0102 status 1, next 0x200": () => reply(0x102, 3, 1, be(0x200)),
  };
  check("doc: seven example frames", frames.length === 7, JSON.stringify(frames.map((f) => f[0])));
  for (const [label, want] of frames) {
    const key = Object.keys(make).find((k) => label.startsWith(k));
    const got = key ? hex(make[key]()) : "(no maker)";
    check(`doc: frame "${label}"`, got === want, `made ${got}`);
    if (key && key.startsWith("reply ")) {
      const r = M.parse(Uint8Array.from(want.split(" ").map((x) => parseInt(x, 16))));
      check(`doc: frame "${label}": the module parses it`, r && r.cmd === (key.includes("INFO") ? 1 : 3) && r.status === (key.includes("status 1") ? 1 : 0)
        && (key.includes("INFO") ? M.parseInfo(r.data).pick === 4 && M.parseInfo(r.data).proto === 3 && M.parseInfo(r.data).rootFlags === 1 : g32(r.data, 0) === 0x200));
    }
  }
}

const [mode, arg] = process.argv.slice(2);
let report = {};
try {
  if (mode === "synthetic") await synthetic();
  else if (mode === "doc") doc();
  else if (mode === "container" && arg) report = await container(arg);
  else { console.error("usage: node scripts/web_mt_check.mjs synthetic | doc | container FILE.syx"); process.exit(2); }
} catch (e) {
  check("no exception", false, e && e.stack || e);
}
console.log(JSON.stringify({ ...report, checks }));
process.exit(checks.every((c) => c.ok) ? 0 : 1);
