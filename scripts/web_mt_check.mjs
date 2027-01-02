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
 *       firmware without the receiver, no +Drive. ERASE (protocol 6, Wishes docs/design/multitone/erase-split2.md): the
 *       plans and their ids against spans worked out by hand, each op's bytes, the page's and the receiver's refusals,
 *       nothing sent below protocol 6, the slots' identities, ERASE STATUS.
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
import zlib from "node:zlib";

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

// -- ERASE in the receiver (Wishes docs/design/multitone/erase-split2.md 2.1, 2.3, 2.6.1 at 6580a277), written from the
//    design, not from the page: the argument rules (OP; CANCEL's plan id 0), DATA of 0 or 1 (TARGET); CANCEL zeroes a
//    pending request, else answers 0 and writes nothing (allowed while an install is open); then an open install
//    (OPEN), a pending request (PENDING), SLOT n with a valid header (IN_USE). The request's serial: the last result's
//    serial + 1 (1 when there is none) --
const WORDS = ["STOP", "SMPL", "DATA", "SLOT", "EVRY"].map((w) => g32(Array.from(w, (c) => c.charCodeAt(0)), 0));
function eraseReason(q, d, valid) {
  if (q.length < 19) return 1;
  const op = g32(q, 3), t = g32(q, 7), id = g32(q, 11), conf = g32(q, 15);
  if (op > 4 || conf !== WORDS[op] || (op === 3 ? t < 1 || t > 62 : op === 2 ? t > 0x3FFF : t !== 0) || (op === 0 && id !== 0)) return 1;
  if (op === 2 && t < 2) return 2;
  if (op === 0) { if (d.mter) { d.mter = null; d.erWrites++; } return 0; }
  if (d.on) return 3;
  if (d.mter) return 4;
  if (op === 3 && valid(t)) return 5;
  d.mter = { op, target: t, planId: id, serial: (d.result ? d.result.serial : 0) + 1, confirm: conf };
  d.erWrites++;
  return 0;
}
// ERASE STATUS's 96 bytes, offset by offset from the design's table 2.6.4
function statusBytes(d) {
  const b = new Uint8Array(96);
  const put = (at, v) => b.set(be(v >>> 0), at);
  const put16 = (at, v) => { b[at] = (v >> 8) & 255; b[at + 1] = v & 255; };
  if (d.mter) { b[0] = 1; b[1] = d.mter.op; put(4, d.mter.target); put(8, d.mter.planId); put(12, d.mter.serial); put(16, d.mter.confirm || 0); }
  if (d.ckpt) { b[20] = 1; b[21] = d.ckpt.phase; b[22] = d.ckpt.tries; put(24, d.ckpt.serial); put(28, d.ckpt.done); put(32, d.ckpt.planned); put(36, d.ckpt.sequence); }
  if (d.result) {
    const r = d.result;
    b[40] = 1; b[41] = r.outcome; b[42] = r.reason; b[43] = r.op; put(44, r.target); put(48, r.planId); put(52, r.serial);
    put(56, r.erased); put(60, r.planned); put16(64, r.checks); put16(66, r.checksPlanned); put(68, r.failing); put(72, r.value);
    put(76, r.cellsErased); put(80, r.cellsKept); put(84, r.formats);
    let hi = 0, lo = 0;
    for (const k of r.slots) { if (k <= 32) lo |= 1 << (k - 1); else hi |= 1 << (k - 33); }
    put(88, hi); put(92, lo);
  }
  return Array.from(b);
}

// -- LOCK in the receiver (dn2-wishes guestrx.c lock_take / lock_run at claude/lock-erase 56e1373b): busy (6) while an
//    earlier one runs; refused (1, no data) for an install open, a short request, a kind above 2, a state above 1, a
//    bank past the kind's (8, projects 1), a count of 0 or above 32, a short list, an n past the bank (256 sounds, 128
//    kits and projects); then stock's SET per item (id = bank x per + n): bit 0 the bit after, bit 1 stock's query,
//    bit 7 SET refused (d.lockEmpty: an empty slot or a nameless item); status 3 when the bitmap's write failed, 5
//    when an item is not in the asked state, else 0 --
function lockReply(q, d) {
  if (d.lockBusy) { d.lockBusy--; return [6, []]; }
  const n = q.length;
  if (d.on || n < 19) return [1, []];
  const kind = g32(q, 3), on = g32(q, 7), bank = g32(q, 11), cnt = g32(q, 15);
  const per = kind === 0 ? 256 : 128, banks = kind === 2 ? 1 : 8;
  if (kind > 2 || on > 1 || bank >= banks || cnt === 0 || cnt > 32 || n < 19 + 4 * cnt) return [1, []];
  const ids = [];
  for (let i = 0; i < cnt; i++) { const v = g32(q, 19 + 4 * i); if (v >= per) return [1, []]; ids.push(bank * per + v); }
  d.lockSets = (d.lockSets || 0) + 1;
  const bits = d.locks[kind];
  let off = false;
  const items = ids.map((id) => {
    const refused = d.lockEmpty.has(`${kind}:${id}`);
    if (!refused) { if (on) bits.add(id); else bits.delete(id); }
    const bit = bits.has(id) ? 1 : 0, query = d.readOnly.has(`${kind}:${id}`) ? 1 : bit;
    if (bit !== on) off = true;
    return bit | query << 1 | (refused ? 0x80 : 0);
  });
  return [d.bitmapFail ? 3 : off ? 5 : 0, [...be(cnt), ...items]];
}

// -- protocol 4's install checks, from the kit itself (conformance/mtkit/guest.py and bases.py): its sites and anchors
//    (address, stock bytes) of both bases (1.12, 1.11; MT111) and reason codes are read from the files; kitReason is its
//    receiver_reason, line for line --
const GUEST = readFileSync(new URL("../conformance/mtkit/guest.py", import.meta.url), "utf8");
const BASES_PY = readFileSync(new URL("../conformance/mtkit/bases.py", import.meta.url), "utf8");
const baseBlock = (name, next) => BASES_PY.slice(BASES_PY.indexOf(`${name} = Base(`), BASES_PY.indexOf(next));
const spots = (block) => [...block.matchAll(/(0x[0-9A-Fa-f]{8}),\s*bytes\.fromhex\("([0-9A-Fa-f]+)"\)/g)]
  .map((m) => ({ va: Number(m[1]), stock: Uint8Array.from(Buffer.from(m[2], "hex")) }));
const KIT_SPOTS = spots(baseBlock("B112", "B111 = Base(")), KIT_SPOTS111 = spots(baseBlock("B111", "BASES = ("));
const KIT_SITES = KIT_SPOTS.slice(0, 3), KIT_ANCHORS = KIT_SPOTS.slice(3);
const R = Object.fromEntries(/^(R_V1[^=]*)= range\(1, (\d+)\)/m.exec(GUEST)[1].split(",").map((s, i) => [s.trim().slice(2), i + 1]));
const KIT_FN = /(0x[0-9A-Fa-f]+), (0x[0-9A-Fa-f]+), _HERE \/ "stock112/.exec(BASES_PY).slice(1).map(Number);
const KIT_FN111 = /(0x[0-9A-Fa-f]+), (0x[0-9A-Fa-f]+), _HERE \/ "stock111/.exec(BASES_PY).slice(1).map(Number);
const KIT_CALLS = /STOCK_CALLS = \{FORMAT_FN: (\d+), FACTORY_FN: (\d+)\}/.exec(GUEST).slice(1).map(Number);
const IMAGE = 0x40000400, STOCK_MAIN_LEN = 3196288, MAIN_LEN = { 0x0112: 3196288, 0x0111: 3192192 };
function kitReason(payload, imgLen, r0Len, base = 0x0112) {
  if (!MAIN_LEN[base]) return R.BASE << 8 | 1;
  const img = payload.subarray(0, imgLen), p0 = (imgLen + 511) & ~511, all = base === 0x0111 ? KIT_SPOTS111 : KIT_SPOTS;
  const table = [...all.slice(0, 3).map((s, k) => [s.va, s.stock, R.SITE << 8 | (k + 1)]), ...all.slice(3).map((s, k) => [s.va, s.stock, R.ANCHOR << 8 | (k + 1)])];
  for (const [va, stock, why] of table) if (va - IMAGE + stock.length > imgLen) return why;
  const e = g32(img, 0);
  if (e & 1 || e < IMAGE + 4 || e - IMAGE >= imgLen) return R.ENTRY << 8 | 1;
  for (const [va, stock, why] of table) if (!same(img.subarray(va - IMAGE, va - IMAGE + stock.length), stock)) return why;
  const h = payload.subarray(p0, p0 + 0x20), count = g32(h, 0x1C);
  if (String.fromCharCode(...h.subarray(0, 4)) !== "ELE3" || count < 1 || count > 16 || 0x20 + 16 * count > r0Len) return R.HEADER << 8 | 1;
  if (g32(h, 4) !== 52) return R.PRODUCT << 8 | 1;
  if (imgLen > MAIN_LEN[base]) {
    const a = img.subarray(MAIN_LEN[base]);
    if (a.length < 12) return R.RAM << 8 | 0x81;
    if (String.fromCharCode(...a.subarray(0, 4)) === "DNFW") {
      const total = g32(a, 4), n = g32(a, 8);
      if (n > 64 || 12 + 12 * n > a.length || total > a.length) return R.RAM << 8 | 0x82;
      const codes = [];
      for (let i = 0; i < n; i++) {
        const cid = String.fromCharCode(...a.subarray(12 + 12 * i, 16 + 12 * i)), off = g32(a, 16 + 12 * i), ln = g32(a, 20 + 12 * i);
        if (cid === "CODE") { if (codes.length >= 16 || off > a.length || 12 > a.length - off || ln < 12) return R.RAM << 8 | 0x83; codes.push(off); }
      }
      for (let j = 0; j < codes.length; j++) {
        const load = g32(a, codes[j]), n2 = g32(a, codes[j] + 4), bss = g32(a, codes[j] + 8);
        if (load < 0x47F10000 && (load >= 0x47800000 || n2 + bss > 0x47800000 - load)) return R.RAM << 8 | (j + 1);
      }
    }
  }
  return 0;
}
/** a synthetic v2 slot a protocol-4 receiver takes: an image with an entry inside it and stock 1.12's (BASE 0x0111:
 *  1.11's) bytes at every site and anchor (the kit's), range 0 a container header (ELE3, product 52, " 1.12", one
 *  section); EDIT(img, r0) breaks it; its base is the page's baseOf, as slotV2 sets it */
function goodFw({ imgLen = 0x140000, edit = () => {}, base = 0x0112 } = {}) {
  const img = new Uint8Array(imgLen);
  img.set(be(IMAGE + 0x400), 0);
  for (const s of base === 0x0111 ? KIT_SPOTS111 : KIT_SPOTS) if (s.va - IMAGE + s.stock.length <= imgLen) img.set(s.stock, s.va - IMAGE);
  const r0 = new Uint8Array(0x40);
  r0.set([0x45, 0x4C, 0x45, 0x33, ...be(52)], 0); r0.set([0x20, 0x31, 0x2E, 0x31, 0x32], 0x13); r0.set(be(1), 0x1C); r0.set(be(3), 0x20);
  edit(img, r0);
  const at = (imgLen + 511) & ~511, payload = new Uint8Array(at + ((r0.length + 3) & ~3));
  payload.set(img, 0); payload.set(r0, at);
  const v2 = { imgLen, imgCrc: M.crc32(img), ranges: [{ off: 0, len: r0.length, crc: M.crc32(r0) }], payload, len: payload.length, crc: M.crc32(payload),
    base: M.baseOf(img).version };
  return { ok: true, bytes: r0, crc: M.crc32(r0), v2 };
}
/** a DNFW area after stock's MAIN OS: one CODE chunk loading at LOAD (len 16, bss 0) */
function areaImage(load, edit = () => {}) {
  return goodFw({ imgLen: STOCK_MAIN_LEN + 64, edit: (img, r0) => {
    const a = new Uint8Array(64);
    a.set([0x44, 0x4E, 0x46, 0x57, ...be(64), ...be(1), 0x43, 0x4F, 0x44, 0x45, ...be(24), ...be(28), ...be(load), ...be(16), ...be(0)], 0);
    img.set(a, STOCK_MAIN_LEN); edit(img, r0);
  } });
}

// -- a model of guestrx.c: the same refusals, the same order, the header last --
function model({ drop = () => false, lose = () => false, corrupt = -1, channel = true, drive = true, proto = 1, oldResend = false,
  sectors = 48340992, fwNumber = 3, caps = 7, beginReason = 0, endReason = 0, ignorePart = false, sidecars = null } = {}) {
  const d = { guest: 0, health: 0, infos: 0, reportAt: 0, slots: new Map(), root: { pick: 0, pending: 0, tries: 0, flags: 0 }, on: 0, slot: 0, next: 0, len: 0, crc: 0, base: 0,
    sidecars,
    name: new Uint8Array(32), sent: 0, writes: 0, headerWrites: [], fmt: 1, v2: null,
    // protocol 6 (erase-split2.md): the slots' MTID records, the MTER request, the checkpoint and the result stage 1 left
    mtid: new Map(), mter: null, ckpt: null, result: null, erWrites: 0, cmds: [],
    // protocol 7: each slot's note record (MTNT, the header sector's 192..255), the note BEGIN2 carried, NOTE's writes
    notes: new Map(), rxNote: null, noteWrites: 0,
    // protocol 5 (LOCK): each kind's protection bits, items stock refuses, items stock reads as protected anyway
    locks: [new Set(), new Set(), new Set()], lockEmpty: new Set(), readOnly: new Set(), lockBusy: 0, bitmapFail: false };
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
    if (!valid) { d.mtid.delete(n); d.notes.delete(n); }   // (the whole header sector is zeroed: its MTID and note too)
  };
  const valid = (n) => { const h = sl(n).hdr; return g32(h, 0) === 0x4D54534C && (g32(h, 4) === 1 ? M.crc32(h, 0, 60) === g32(h, 60) : g32(h, 4) === 2 && M.crc32(h, 0, 124) === g32(h, 124)); };
  // s1.h mt1_slot2_room over BEGIN2's fields (q: the request)
  const room2 = (q) => {
    const img = g32(q, 51), nr = g32(q, 59), len = g32(q, 7);
    if (img < 0x100000 || img > 0x500000 || nr < 1 || nr > 4 || g32(q, 63) !== 0) return 0;
    let total = 0, next = 0;
    for (let k = 0; k < nr; k++) {
      const off = g32(q, 63 + 12 * k), ln = g32(q, 67 + 12 * k);
      if (ln === 0 || off < next || ln > 0x380000 || off > 0x380000 - ln) return 0;
      next = off + ln;
      const pad = (ln + 3) & ~3;
      if (pad > 0x1F0000 - 512 - total) return 0;
      total += pad;
    }
    return len === ((img + 511) & ~511) + total ? total : 0;
  };
  // the healthy report of a guest just started: made by the time of INFO number d.reportAt (its state 5, the root's pending 0)
  const report = () => {
    d.infos++;
    if (d.guest && d.reportAt && d.infos >= d.reportAt) { d.health = 5; d.root.pending = 0; d.root.tries = 0; }
    return d.health;
  };
  d.handle = (bytes, reply) => {
    d.sent++;
    if (!channel) return;
    const q = M.unpack7(bytes.subarray(6, bytes.length - 1));
    if (lose(q[2], d)) return;
    const cmd = q[2], a = q.length >= 7 ? g32(q, 3) : 0xFFFFFFFF;
    d.cmds.push(cmd);
    (d.seqs || (d.seqs = [])).push((q[0] << 8) | q[1]);   // (PAUSE: bit 15; replies echo all 16 bits)
    let st = 0, data = [];
    if (!drive) { d.on = 0; st = 4; }
    else if (cmd === 1) data = [proto, d.on, d.slot, d.next, d.root.pick, d.root.pending, d.root.tries, d.guest, 63, ...(proto >= 2 ? [report(), 0] : []), ...(proto >= 3 ? [d.root.flags] : []),
      ...(proto >= 6 ? [caps, fwNumber, sectors, d.mter ? d.mter.op : 0] : [])].flatMap(be);
    else if (cmd === 2 || (cmd === 8 && proto >= 2)) {
      d.on = 0; d.next = 0;
      const len = g32(q, 7), base = g32(q, 15), v2 = cmd === 8;
      // protocol 4 (2.8; the kit's fake_dn2 _begin): format v1 refused V1, then the reasons in the receiver's order
      const why = beginReason || (proto >= 4 && !v2 ? R.V1 << 8 | 1 : q.length < (v2 ? 111 : 51) ? R.ROOM << 8 | 1 : a === 0 || a >= 63 ? R.SLOT << 8 | 1
        : base !== 0x0112 && !(v2 && base === 0x0111) ? R.BASE << 8 | 1 : v2 ? (room2(q) ? 0 : R.ROOM << 8 | 2) : len < 0x20 || len > 0x1F0000 - 512 ? R.ROOM << 8 | 3 : 0);
      if (why) st = 1;
      else {
        d.slot = a; d.len = len; d.crc = g32(q, 11); d.base = base; d.name = q.slice(19, 51); d.fmt = v2 ? 2 : 1;
        d.v2 = v2 ? q.slice(51, 111) : null; header(a, false); d.on = 1;
        // protocol 6 with identity records: BEGIN2's optional trailing desc_off (args 108); none, or 0xFFFFFFFF: no identity
        d.descOff = v2 && proto >= 6 && (caps & 4) && q.length >= 115 ? g32(q, 111) : 0xFFFFFFFF;
        // protocol 7 (caps bit 3): the note's 32 bytes after desc_off (guestrx.c: up to the first NUL)
        d.rxNote = v2 && proto >= 7 && (caps & 8) && q.length > 115 ? noteRecord(q.slice(115, 147)) : null;
        d.begins = [...(d.begins || []), q.slice(3)];
      }
      if (proto >= 4) data = be(why);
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
      let c = 0, why = 0;
      if (!d.on || d.next !== d.len) st = 1;
      else if ((c = M.crc32(sl(d.slot).data, 0, d.len)) !== d.crc) st = 3;
      // protocol 4: the install checks in the read-back (the kit's receiver_reason), after the CRC; a failure: no header
      else if (proto >= 4 && d.fmt === 2 && (why = endReason || kitReason(sl(d.slot).data.subarray(0, d.len), g32(d.v2, 0), g32(d.v2, 16), d.base))) st = 1;
      // protocol 6: the descriptor at desc_off checked (IDENT, 12 << 8 | k), then the header with the MTID record
      else if (d.fmt === 2 && d.descOff !== 0xFFFFFFFF && (why = modelIdent(sl(d.slot).data, g32(d.v2, 0), d.descOff))) { why = 12 << 8 | why; st = 1; }
      else {
        header(d.slot, true);
        if (d.fmt === 2 && d.descOff !== 0xFFFFFFFF) d.mtid.set(d.slot, mtidFromDescriptor(sl(d.slot).data, d.descOff));
        if (d.rxNote) d.notes.set(d.slot, d.rxNote);
      }
      d.on = 0; data = [...be(c), ...(proto >= 4 ? be(why) : [])];
    } else if (cmd === 5 || cmd === 6) {
      if (a >= 63) st = 1;
      else if (cmd === 6) { if (a === 0) st = 1; else { header(a, false); if (d.root.pick === a) d.root = { pick: 0, pending: 0, tries: 0, flags: d.root.flags }; } }   // (the flags kept)
      else if (a && !valid(a)) st = 1;
      else d.root = { pick: a, pending: 0, tries: 0, flags: d.root.flags };
    } else if (cmd === 9 && proto >= 3) {           // ROUTE: bit 0 into the root's flags, the rest kept
      if (q.length < 7) st = 1; else d.root = { ...d.root, flags: (d.root.flags & ~1) | (a & 1) };
    } else if (cmd === 7) {
      if (a === 0 || a >= 63) st = 1;
      else if (proto >= 6 && q.length >= 11 && g32(q, 7) === 1 && (d.parts = (d.parts || 0) + 1) && !ignorePart) data = [...(d.mtid.get(a) || new Uint8Array(64)), ...(d.notes.get(a) || new Uint8Array(64))];   // part 1: bytes 128..255
      else if (proto >= 6 && q.length >= 11 && g32(q, 7) === 1) data = Array.from(sl(a).hdr);   // (claude/lock-erase: the part word ignored)
      else data = Array.from(sl(a).hdr);
    } else if (cmd === 12 && proto >= 6) {          // ERASE: the receiver's checks in the design's order (2.1), one write
      const reason = eraseReason(q, d, valid);
      st = reason ? 1 : 0; data = be(reason);
    } else if (cmd === 13 && proto >= 6) data = statusBytes(d);
    else if (cmd === 14 && proto >= 7 && (caps & 8)) {   // NOTE: refused for an empty slot, 0, 63, an open install
      if (q.length < 7 || d.on || a === 0 || a >= 63 || !valid(a)) st = 1;
      else { const r = noteRecord(q.slice(7)); if (r.every((b) => b === 0)) d.notes.delete(a); else d.notes.set(a, r); d.noteWrites++; }
    }
    else if (cmd === 11 && proto >= 5) [st, data] = lockReply(q, d);
    else if (cmd === 16 && d.sidecars) {           // SIDECAR (2026-12-10): u8 place, u16 offset -> state, L, 128 bytes
      const p = q[3], off = (q[4] << 8) | q[5], sc = d.sidecars.get(p) || { state: 1, bytes: null };
      if (q.length < 6 || p > 128) st = 1;
      else {
        const L = sc.bytes && (sc.state === 0 || sc.state === 2) ? sc.bytes.length : 0;
        data = [sc.state, ...be(L), ...(L ? Array.from(sc.bytes.subarray(off, Math.min(L, off + 128))) : [])];
        if (d.changeAt === off) sc.state = 2;     // (a save between two requests)
      }
    }
    else st = 2;
    if (drop(cmd, d, a)) return;
    reply(Uint8Array.from([...M.HEADER, ...M.pack7([q[0], q[1], cmd | 0x80, st, ...data]), 0xF7]));
  };
  return d;
}
/** guestrx.c note_make: the MTNT record of TEXT (to its first NUL, 32 bytes at most), zeros when empty */
function noteRecord(text) {
  const t = []; for (const b of text) { if (!b || t.length >= 32) break; t.push(b); }
  const r = new Uint8Array(64);
  if (!t.length) return r;
  r.set([...be(0x4D544E54), 0, 1, 0, t.length, ...t], 0);
  r.set(be(M.crc32(r, 0, 60)), 60);
  return r;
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
  {   // MT111: the header's version text is not checked (the base is read from the code: Digiwerk says "DW07")
    const x = M.checkFirmware(syxOf(ele3({ version: "1.11" })).syx), y = M.checkFirmware(syxOf(ele3({ version: "DW07" })).syx);
    check("a header saying 1.11 or DW07: not refused by the file check (the base is read from the code)",
      x.ok && x.version === "1.11" && y.ok && y.version === "DW07", JSON.stringify([x.errors, y.errors]));
  }
  refuse("no MAIN OS", syxOf(ele3({ ids: [5, 2] })).syx, "section 3");
  refuse("bigger than the OS container's span", syxOf(ele3({ size: 0x390000 })).syx, "more than the OS container's span");
  {   // stage 1 1.3.0: a container over a v1 slot's room is not refused (v2 stages only its ranges); only v1 is
    const x = M.checkFirmware(syxOf(ele3({ size: 0x1F0000 })).syx);
    check("over a v1 slot's room (2 MiB - 64 KiB - 512 B): no error, v1 marked as not possible",
      !x.errors.length && /more than a v1 slot takes \(2031104 B\)/.test(x.v1error || ""), JSON.stringify([x.errors, x.v1error]));
  }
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
  check("clean: SLOT parses it; the name argument is never sent (its 32 bytes zero: a slot is named by its identity)", s.used && s.name === "" && s.len === 5000 && s.crc === M.crc32(img) && s.base === 0x0112);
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

  // END unanswered (29 Nov 2026 on the DN2): INFO decides. END lost on the way in -> sent again; END's answer lost
  // after it wrote the header -> taken as done, never resent; INFO silent too -> "unknown", nothing resent
  let ends = 0;
  d = model({ lose: (cmd) => cmd === 4 && ++ends === 1 });
  m = manager(d);
  res = await m.install(fwOf(img), 10, "END lost");
  check("END lost on the way in: sent again, the header written", ends === 2 && (await m.slot(10)).used && m.logs.some((t) => /sent again/.test(t)), m.logs.join(" | "));
  ends = 0;
  d = model({ drop: (cmd) => cmd === 4 && ++ends === 1 });
  m = manager(d);
  res = await m.install(fwOf(img), 11, "END answer lost");
  check("END's answer lost: the header read, taken as done, END not resent",
    ends === 1 && res.slot === 11 && res.crc === M.crc32(img) && (await m.slot(11)).used && m.logs.some((t) => /answer was lost/.test(t)), m.logs.join(" | "));
  ends = 0;
  d = model({ lose: (cmd) => cmd === 4 && ++ends >= 1 });
  m = manager(d, { END_SENDS: 3 });
  const lost3 = await m.install(fwOf(img), 12, "END never").catch((e) => e);
  check("END never arrives: sent 3 times, then 'install again'", ends === 3 && lost3.code === "unknown" && /3 times/.test(lost3.message), lost3.message);
  let silent = false;
  d = model({ lose: (cmd) => (cmd === 4 && (silent = true)) || (silent && cmd === 1) });
  m = manager(d);
  const stuck = await m.install(fwOf(img), 13, "stuck").catch((e) => e);
  check("END and INFO both unanswered: 'the receiver is stuck', END not resent", stuck.code === "unknown" && /stuck/.test(stuck.message), stuck.message);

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
  {                                  // the route without the reset wipes the +Drive (2026-11-27): never sent
    const before = d.sent, e = await m.route(true).catch((x) => x);
    check("ROUTE 1 (the route without the reset): refused, nothing sent", e.code === "refused" && d.sent === before && d.root.flags === 0, `${e.code} ${d.sent - before}`);
  }
  d.root.flags = 1;                  // (a DN2 that has the bit already: PICK and FORGET must keep it, ROUTE 0 clears it)
  await m.install(fwOf(img), 4, "four");
  await m.pick(4);
  i = await m.forget(4);
  check("PICK and FORGET keep the root's flags", i.pick === 0 && i.rootFlags === 1);
  i = await m.route(false);
  check("ROUTE 0: the reset route", i.rootFlags === 0 && d.root.flags === 0);
  for (const p of [1, 2]) {
    d = model({ proto: p }); m = manager(d);
    const e = await m.route(false).catch((x) => x);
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
  {   // stage 1 1.3.0: a v1 slot over the v1 room reads, marked v1Big (stage 1 boots stock instead; PICK refused)
    const v1 = (len) => { const h = new Uint8Array(64); h.set([...be(0x4D54534C), ...be(1), ...be(0x0112), ...be(len)], 0);
      h.set(be(M.crc32(h, 0, 60)), 60); return M.parseSlot(4, h); };
    const a = v1(0x1F0000 - 512), b = v1(0x1F0000 - 511), w = v1(2135334);
    check("parseSlot: a v1 slot at the v1 room is not v1Big, one byte over and Wishes 2.1.0's container are",
      a.used && !a.v1Big && b.used && b.v1Big && w.used && w.v1Big, JSON.stringify([a.v1Big, b.v1Big, w.v1Big]));
  }
  await checksProto4();
  await lockChecks();
  await noRecordChecks();
  await identChecks();
  await eraseChecks();
  await noteChecks();
  await sidecarChecks();
}

// -- the slot's note (protocol 7, capabilities bit 3; dn2-wishes claude/slotnote, guestrx.c NOTE 14 and BEGIN2's note):
//    the MTNT record at the header sector's 192..255 (SLOT part 1's second half), never part of what stage 1 checks --
/** a sidecar's bytes as spec/sample-sidecar.md 4 writes them (the C's mt_sp_head_put, mt_sp_entry_put, mt_sp_store) */
function sidecarBytes(tie, place, entries, flags = 3) {
  const n = entries.length, L = 64 + 32 * n + 4, b = new Uint8Array(L), w = (at, v) => b.set(be(v), at);
  w(0, 0x4D545350); b[5] = 1; b[7] = 64; w(8, L); w(12, tie); b[17] = 3; b[19] = flags; w(20, 0x01000000); w(32, 1);
  b[37] = n; b[39] = 32; b[40] = place;
  entries.forEach((e, k) => { const at = 64 + 32 * k; w(at, e.hash); w(at + 4, e.size); b[at + 8] = e.flags; b[at + 9] = 1; b[at + 11] = k;
    for (let c = 0; c < e.name.length && c < 20; c++) b[at + 12 + c] = e.name.charCodeAt(c); });
  w(L - 4, M.crc32(b, 0, L - 4));
  return b;
}
async function sidecarChecks() {
  const SC = await import(new URL("../site/manager/sidecar.js", import.meta.url).href);
  const es = Array.from({ length: 20 }, (_, k) => ({ hash: (0x1000 + 2 * k) | 1, size: 66 + 2 * k, flags: 0x21, name: `S${k}` }));
  const five = sidecarBytes(0xCAFEF00D, 5, es), seven = sidecarBytes(7, 7, es.slice(0, 2), 3 | 8);
  const sidecars = new Map([[5, { state: 0, bytes: five }], [6, { state: 2, bytes: sidecarBytes(1, 6, es.slice(3, 4)) }],
    [7, { state: 0, bytes: seven }], [8, { state: 3, bytes: null }], [9, { state: 4, bytes: null }]]);
  const d = model({ proto: 7, caps: 63, sidecars }), m = manager(d);
  const r5 = await m.sidecar(5);
  check("SIDECAR: a current sidecar read whole in 128-byte requests (708 B, 6 requests), its bytes as written",
    r5.state === 0 && r5.length === 708 && same(r5.bytes, five) && d.cmds.filter((c) => c === 16).length === 6, `${r5.state} ${r5.length}`);
  const p = SC.parse(r5.bytes);
  check("sidecar.js parse: the header and 20 entries, the CRC checked", !p.error && p.n === 20 && p.place === 5 && p.tie === 0xCAFEF00D
    && p.entries[19].hash === es[19].hash && p.entries[19].name === "S19" && p.entries[0].flags === 0x21, JSON.stringify(p.error || p.n));
  const bad = five.slice(); bad[100] ^= 1;
  check("sidecar.js parse: a bit off, a short read, another magic: does not read", SC.parse(bad).error === "its CRC fails"
    && !!SC.parse(five.subarray(0, 600)).error && SC.parse(new Uint8Array(68)).error === "no MTSP");
  check("SIDECAR: none, stale (its bytes), empty, does not read; place 129 refused before it is sent",
    (await m.sidecar(4)).state === 1 && (await m.sidecar(6)).state === 2 && (await m.sidecar(6)).bytes.length === 100
    && (await m.sidecar(8)).state === 3 && (await m.sidecar(9)).state === 4 && (await code(m.sidecar(129))) === "input");
  const all = await SC.readAll(m, () => {}, 10);
  const u = SC.usedIn(all, es[3].hash, es[3].size), u0 = SC.usedIn(all, es[0].hash, es[0].size), un = SC.usedIn(all, 3, 66);
  check("usedIn: listed by a current sidecar; a stale one and a PENDING one without it are unknown; empty slots skipped",
    same(u0.used, [5, 7]) && same(u.used, [5]) && u.unknown.includes(6) && u.unknown.includes(7) && !u.unknown.includes(8)
    && same(un.used, []) && u.unknown.includes(9) && u.unknown.includes(0), JSON.stringify({ u, u0 }));
  check("usedInByName: a library entry by name and size", same(SC.usedInByName(all, "S1", 68).used, [5, 7]) && same(SC.usedInByName(all, "S1", 70).used, []));
  const old = model({ proto: 7, caps: 31 }), mo = manager(old);
  check("SIDECAR on a receiver without it (status 2): state null; readAll null", (await mo.sidecar(3)).state === null && (await SC.readAll(mo)) === null);
  const ch = model({ proto: 7, caps: 63, sidecars: new Map([[5, { state: 0, bytes: five }]]) }); ch.changeAt = 256;
  check("SIDECAR: a sidecar that changes while it is read is refused (changed)", (await code(manager(ch).sidecar(5))) === "changed");
}
async function noteChecks() {
  const ascii = (t) => Array.from(t, (c) => c.charCodeAt(0));
  check("autoNote: version, tag, 6 hex from a test build's name; the version alone; the stem when nothing is known",
    M.autoNote("DN2wishes_v0.76.1_11-29_usbfs2_5932e578_TEST.syx") === "0.76.1 usbfs2 5932e5"
    && M.autoNote("DN2wishes_v0.76.1.syx") === "0.76.1" && M.autoNote("thing.syx") === "thing"
    && M.autoNote("x_" + "y".repeat(40) + ".syx").length === 32);
  const rec = noteRecord(ascii("hello note"));
  check("parseNote: the model's record (guestrx.c note_make) read back; a CRC off by one bit, layout 2, length 0 or 33: none",
    M.parseNote(rec) === "hello note" && M.parseNote(Uint8Array.from([...new Uint8Array(64), ...rec]), 64) === "hello note"
    && M.parseNote((() => { const r = rec.slice(); r[63] ^= 1; return r; })()) === ""
    && M.parseNote((() => { const r = rec.slice(); r[5] = 2; r.set(be(M.crc32(r, 0, 60)), 60); return r; })()) === ""
    && M.parseNote(new Uint8Array(64)) === "");
  const fw = goodFw();
  const args = M.begin2Args(4, fw.v2, "", null, "a note");
  check("begin2Args with a note: 144 bytes, desc_off 0xFFFFFFFF when none, the note NUL-padded to 32",
    args.length === 144 && g32(args, 108) === 0xFFFFFFFF && String.fromCharCode(...args.slice(112, 118)) === "a note" && args[118] === 0
    && M.begin2Args(4, fw.v2, "", 0x3000, "x")[111] === 0x00 && g32(M.begin2Args(4, fw.v2, "", 0x3000, "x"), 108) === 0x3000
    && M.begin2Args(4, fw.v2, "", null).length === 108);

  // protocol 7 with notes: the install's note written by END; NOTE rewrites it; the slot list shows it
  let d = model({ proto: 7, caps: 15 }), m = manager(d);
  const r = await m.install(fw, 4, "x", "0.76.1 usbfs2 5932e5");
  let ids = await m.identities();
  check("protocol 7: the install's note goes with BEGIN2 and END writes it; identities() read it (SLOT part 1, bytes 64..127)",
    r.note === "0.76.1 usbfs2 5932e5" && ids[3].note === "0.76.1 usbfs2 5932e5" && ids[3].notes === true, JSON.stringify([r.note, ids[3].note]));
  const got = await m.note(4, "edited later");
  ids = await m.identities();
  check("NOTE 4: rewritten, read back; the header untouched (one header write: the install's)",
    got === "edited later" && ids[3].note === "edited later" && d.noteWrites === 1
    && d.headerWrites.filter(([n, v]) => n === 4 && v).length === 1, JSON.stringify([got, d.headerWrites]));
  await m.pick(4);
  const pk = await m.picked();
  await m.pick(0);
  const pk0 = await m.picked();
  check("picked(): the selected slot with its identity, as identities() gives it (the Lamps tab's which Wishes); slot 0: none",
    pk.info.pick === 4 && pk.slot && pk.slot.slot === 4 && pk.slot.note === "edited later"
      && JSON.stringify(pk.slot) === JSON.stringify(ids[3]) && pk0.info.pick === 0 && pk0.slot === null, JSON.stringify([pk, pk0]));
  check("NOTE \"\": the note removed", (await m.note(4, "")) === "" && !d.notes.has(4));
  const refused = await code(m.note(5, "x"));
  check("NOTE of an empty slot: refused (\"refused\"), nothing written", refused === "refused" && d.noteWrites === 2, `${refused} ${d.noteWrites}`);
  check("NOTE with slot 0 or 63: refused here, nothing sent", (await code(m.note(0, "x"))) === "input" && (await code(m.note(63, "x"))) === "input");
  check("a long or non-ASCII note: 32 characters, '?' for the rest", String.fromCharCode(...M.noteBytes("é" + "x".repeat(40))) === "?" + "x".repeat(31));
  await m.forget(4);
  check("FORGET: the note goes with the header", !d.notes.has(4));

  // older receivers: protocol 6 (no notes) gets no note bytes and no NOTE; protocol 7 without bit 3 the same
  for (const [p, caps] of [[6, 7], [7, 7]]) {
    d = model({ proto: p, caps }); m = manager(d);
    const r6 = await m.install(fw, 4, "x", "a note");
    const before = d.cmds.length;
    const c6 = await code(m.note(4, "x"));
    check(`protocol ${p}, capabilities ${caps}: BEGIN2 without the note (108 B, or 112 with desc_off), no note stored; NOTE not sent ("proto")`,
      d.begins.every((b) => b.length === 112) && r6.note === null && c6 === "proto" && d.cmds.slice(before).every((c) => c === 1), `${d.begins.map((b) => b.length)} ${c6}`);
  }
}

// -- LOCK (11, protocol 5; dn2-wishes docs/design/multitone/lock.md 4, guestrx.c at claude/lock-erase 56e1373b) --
async function lockChecks() {
  const lockCmds = (d) => d.cmds.filter((c) => c === 11).length;
  // never sent below protocol 5, nor where INFO word 12 says no LOCK
  for (const [p, caps, name] of [[3, 7, "protocol 3"], [4, 7, "protocol 4"], [6, 2, "protocol 6 with capability bit 0 off"]]) {
    const d = model({ proto: p, caps }), m = manager(d);
    const e = await m.lock("kit", 0, [1], true).catch((x) => x);
    check(`LOCK, ${name}: "proto", INFO alone sent`, e.code === "proto" && same(d.cmds, [1]), `${e.code} ${d.cmds}`);
  }
  // the page's own refusals: nothing sent
  let d = model({ proto: 6 }), m = manager(d);
  const bad = [["drum", 0, [1]], [3, 0, [1]], ["kit", 8, [1]], ["sound", -1, [1]], ["project", 1, [1]], ["sound", 0, [256]], ["kit", 0, [128]],
    ["project", 0, [128]], ["kit", 0, []], ["kit", 0, [1.5]], ["kit", 0, "1"]];
  const codes = [];
  for (const [k, b, items] of bad) codes.push(await code(m.lock(k, b, items, true)));
  check("LOCK refused before sending: an unknown kind, bank 8 (kits), project bank 1, sound 256, kit 128, project 128 (stock's 128 never), no items, not integers",
    codes.every((c) => c === "input") && d.sent === 0, `${codes} ${d.sent}`);

  // protocol 5 (no INFO word 12) and 6: locked and unlocked; the bytes; the ids bank x per + n
  d = model({ proto: 5 }); m = manager(d);
  let r = await m.lock("sound", 2, [0, 5, 255], true);
  check("LOCK at protocol 5: sounds C:1, C:6, C:256 locked (ids 512, 517, 767), every item ok, plain words",
    r.ok && r.kind === "sound" && r.bank === 2 && r.locked && [...d.locks[0]].sort((a, b) => a - b).join() === "512,517,767"
    && r.items.map((x) => x.n).join() === "0,5,255" && r.items.every((x) => x.ok && x.locked && x.text === "locked"), JSON.stringify(r));
  r = await m.lock("preset", 2, [5], false);
  check("LOCK at protocol 5: a SET back to unlocked (\"preset\" = sound)", r.ok && !d.locks[0].has(517) && d.locks[0].has(512) && r.items[0].text === "unlocked");
  check("LOCK's bytes: u32 kind, state, bank, count, then each n", same(M.lockArgs(1, 3, [7, 127], true), [...be(1), ...be(1), ...be(3), ...be(2), ...be(7), ...be(127)])
    && same(M.message(0x11, 11, M.lockArgs(2, 0, [0], false)), [0xF0, 0, 0x20, 0x3C, 0x7D, 3, ...cPack7([0, 0x11, 11, ...be(2), ...be(0), ...be(0), ...be(1), ...be(0)]), 0xF7]));
  d = model({ proto: 6 }); m = manager(d);
  r = await m.lock(1, 7, Array.from({ length: 40 }, (_, i) => i + 80), true);
  check("LOCK at protocol 6, 40 kits of bank H: two messages (32 + 8), 40 items locked", r.ok && r.items.length === 40 && lockCmds(d) === 2 && d.locks[1].size === 40 && d.locks[1].has(7 * 128 + 119));

  // per item: an empty slot or a nameless item (stock refuses it, status 5), a project opened read-only
  d = model({ proto: 6 }); m = manager(d);
  d.lockEmpty.add("1:3"); d.readOnly.add("2:9");
  r = await m.lock("kit", 0, [2, 3, 4], true);
  const k3 = r.items[1];
  check("LOCK status 5: kit 3 refused by stock (an empty slot or no name), the others locked; said per item",
    !r.ok && r.items[0].ok && r.items[2].ok && !k3.ok && k3.refused && !k3.locked && /stock refused it/.test(k3.text) && /kit with no name/.test(k3.text), JSON.stringify(r.items));
  r = await m.lock("project", 0, [9], false);
  check("LOCK: a project opened read-only: unlocked, stock's query still protected, said", r.ok && r.items[0].query && /read-only/.test(r.items[0].text), r.items[0].text);

  // busy (6), a lost reply, an install open (1), the bitmap's write failed (3), held (4)
  d = model({ proto: 6 }); m = manager(d, { LOCK_BUSY_MS: 1 });
  d.lockBusy = 2;
  r = await m.lock("kit", 1, [0], true);
  check("LOCK busy twice (6): asked again, then done", r.ok && lockCmds(d) === 3 && d.locks[1].has(128));
  d = model({ proto: 6, drop: (cmd, dd) => cmd === 11 && !dd.dropped && (dd.dropped = 1) }); m = manager(d, { LOCK_TIMEOUT_MS: 30 });
  r = await m.lock("kit", 0, [5], true);
  check("LOCK's reply lost: the same SET sent again, the same state", r.ok && d.lockSets === 2 && d.locks[1].has(5) && d.locks[1].size === 1);
  d = model({ proto: 6 }); m = manager(d);
  d.on = 1;
  let e = await m.lock("kit", 0, [5], true).catch((x) => x);
  check("LOCK while an install is open: refused (1), nothing changed", e.code === "refused" && !d.locks[1].size, e.message);
  d.on = 0; d.bitmapFail = true;
  e = await m.lock("kit", 0, [5, 6], true).catch((x) => x);
  check("LOCK status 3: \"bitmap\", stock shows everything protected said, the items read", e.code === "bitmap" && /EVERYTHING/.test(e.message) && e.results.length === 2, e.message);
  d = model({ proto: 6, drive: false }); m = manager(d);
  e = await m.lock("kit", 0, [5], true).catch((x) => x);
  check("LOCK with no +Drive: status 4 at INFO already, nothing more sent", e.code === "device" && same(d.cmds, [1]), `${e.code} ${d.cmds}`);
  check("LOCK's reply parsed: a count that is not the request's, or short: null",
    M.parseLock(Uint8Array.from([...be(2), 1]), M.lockKind("kit"), [1, 2], true) === null && M.parseLock(Uint8Array.from([...be(1), 1, 1]), M.lockKind("kit"), [1, 2], true) === null);
}

// -- the slot identity (the spec owner's final layout, 2026-11-28): the page finds the MTFW descriptor, sends desc_off
//    after BEGIN2's 108 bytes (protocol 6 with identity records), refuses what the receiver would (IDENT 12 << 8 | k),
//    sends no name; END writes the MTID; the panel names a slot by it --
const withDesc = (desc, at = 0x3000, opts = {}) => goodFw({ ...opts, edit: (img) => { img.set(desc, at); } });
async function identChecks() {
  // found: layout 2 (a date) and layout 1 (none); the kit's rule (counts fill the size) and two descriptors
  const fw2 = withDesc(mtfwDesc()), fw1 = withDesc(mtfwDesc({ layout: 1 }));
  const f2 = M.findDescriptor(fw2.v2.payload, fw2.v2.imgLen), f1 = M.findDescriptor(fw1.v2.payload, fw1.v2.imgLen);
  check("MTFW found: layout 2 at 0x3000 (Wishes 0.72.1, number 3, built 2026-11-28); layout 1 has no date",
    f2.off === 0x3000 && !f2.reason && f2.desc.number === 3 && f2.desc.name === "Wishes" && M.versionText(f2.desc.version) === "0.72.1" && f2.desc.date === "2026-11-28"
    && f1.off === 0x3000 && f1.desc.date === "" && f1.desc.size === 136 - 12, JSON.stringify([f2, f1]));
  const none = M.findDescriptor(goodFw().v2.payload, 0x140000);
  const stray = withDesc(Uint8Array.from([0x4D, 0x54, 0x46, 0x57, 0, 1, 0, 0x88]));
  const two = goodFw({ edit: (img) => { img.set(mtfwDesc(), 0x3000); img.set(mtfwDesc(), 0x5000); } });
  const ft = M.findDescriptor(two.v2.payload, two.v2.imgLen), fs = M.findDescriptor(stray.v2.payload, stray.v2.imgLen);
  check("MTFW: none -> desc_off 0xFFFFFFFF; stray 'MTFW' bytes are not one; two descriptors said (one expected)",
    none.off === 0xFFFFFFFF && !none.text && fs.off === 0xFFFFFFFF && fs.stray === 1 && ft.off === 0xFFFFFFFF && /2 identities/.test(ft.text));

  // each rule k of IDENT, the page's identReason against the model's (written from the rules), at a given desc_off
  const at = 0x3000, L = 0x140000;
  const fix = (desc, f) => { f(desc); desc.set(be(zlib.crc32(desc.subarray(0, desc.length - 4))), desc.length - 4); return desc; };
  const cases = [
    ["1 MAGIC (desc_off not at the descriptor)", 1, withDesc(mtfwDesc()), at - 4],
    ["2 LAYOUT 3", 2, withDesc(fix(mtfwDesc(), (b) => { b[5] = 3; })), at],
    ["3 SIZE 72 (below 76, the smallest: 72 fixed bytes and the CRC)", 3, withDesc(mtfwDesc({ layout: 1, opens: 0, size: 72 })), at],
    ["3 SIZE 2144 (above 2140)", 3, withDesc(mtfwDesc({ size: 2144 })), at],
    ["4 OUTSIDE (runs past the image)", 4, withDesc(mtfwDesc().subarray(0, 100), L - 100), L - 100],
    ["4 OUTSIDE (desc_off past the image)", 4, withDesc(mtfwDesc()), L + 8],
    ["5 CRC", 5, withDesc((() => { const b = mtfwDesc(); b[20] ^= 1; return b; })()), at],
    ["6 NUMBER 0x4000", 6, withDesc(mtfwDesc({ number: 0x4000 })), at],
    ["7 REGISTRY (number 3, name Wishez)", 7, withDesc(mtfwDesc({ name: "Wishez" })), at],
    ["7 REGISTRY (number 0, brand w0ts)", 7, withDesc(mtfwDesc({ number: 0, name: "DN2" })), at],
    ["8 STAGE1 (number 0, Elektron . DN2: a Multitone stage-1 image)", 8, withDesc(mtfwDesc({ number: 0, brand: "Elektron", name: "DN2", version: 0x010C0000 })), at],
  ];
  for (const [name, k, fw, off] of cases) {
    const got = M.identReason(fw.v2.payload, fw.v2.imgLen, off), model = modelIdent(fw.v2.payload, fw.v2.imgLen, off);
    check(`IDENT ${name}: page ${got} = model ${model} = ${k}; its own sentence`, got === k && model === k && /identity/.test(M.reasonText(12 << 8 | k)), `${got} ${model}`);
  }
  check("IDENT passes: dn2mk2 (2, De-Pattern), a member past the registered lines (number 50, any brand)",
    M.identReason(withDesc(mtfwDesc({ number: 2, brand: "De-Pattern", name: "dn2mk2" })).v2.payload, L, at) === 0
    && M.identReason(withDesc(mtfwDesc({ number: 50, brand: "someone", name: "thing" })).v2.payload, L, at) === 0);
  check("IDENT's eight sentences differ", new Set([1, 2, 3, 4, 5, 6, 7, 8].map((k) => M.reasonText(12 << 8 | k))).size === 8);

  // the install at protocol 6 with identity records: desc_off after the 108 bytes, the name zeros, END's MTID, the panel's name
  let d = model({ proto: 6 }), m = manager(d);
  let r = await m.install(fw2, 5, "a name never sent");
  const q = d.begins[0];
  check("BEGIN2 at protocol 6 (identity records): 112 bytes, desc_off 0x3000 at args 108, the name's 32 bytes zero",
    q.length === 112 && g32(q, 108) === 0x3000 && q.subarray(16, 48).every((x) => x === 0) && r.descOff === 0x3000, `${q.length} ${g32(q, 108)}`);
  let ids = await m.identities();
  const s5 = ids[4];
  check("END wrote the MTID: SLOT part 1 read, identity number 3, Wishes 0.72.1, 2026-11-28; shown as \"Wishes 0.72.1\"",
    s5.number === 3 && s5.by === "MTID" && s5.identity.date === "2026-11-28" && M.slotText(s5) === "Wishes 0.72.1" && M.slotText(s5, { date: true }) === "Wishes 0.72.1, 2026-11-28", JSON.stringify(s5.identity));
  const held = await m.erasePlan(2, 3);
  check("\"the same firmware\" = the MTID number: ERASE DATA(3) held by slot 5", held.held.join() === "5");
  r = await m.install(goodFw(), 6, "x");
  ids = await m.identities();
  check("no descriptor: desc_off 0xFFFFFFFF sent, the slot not identified, shown as \"Slot 6\"",
    g32(d.begins[1], 108) === 0xFFFFFFFF && ids[5].used && ids[5].number === null && M.slotText(ids[5]) === "Slot 6");
  d.slots.set(7, { hdr: v2Header(0x16E8F3F1), data: new Uint8Array(0) });
  ids = await m.identities();
  check("a stock 1.12 slot (image CRC 16e8f3f1, no MTID): \"Slot 7 (stock 1.12)\"; an empty one is not used", M.slotText(ids[6]) === "Slot 7 (stock 1.12)" && !ids[7].used);
  // no identity but a note: the note is the name (the User, 2026-12-06: "if there is no identity we display the
  // note/comment"); an identity always wins over the note
  check("no MTID, a note: the note is shown as the name; with an MTID the identity is",
    M.slotText({ slot: 10, used: true, identity: null, note: "Overtone 1.15" }) === "Overtone 1.15"
    && M.slotText({ slot: 7, used: true, identity: null, by: "stock 1.12", note: "plain stock" }) === "plain stock"
    && M.slotText({ ...s5, note: "a note" }) === "Wishes 0.72.1");
  // refused before sending (IDENT 7, two descriptors); a wrong desc_off sent raw: END refuses IDENT 1, no header
  const bad7 = withDesc(mtfwDesc({ name: "Wishez" }));
  d = model({ proto: 6 }); m = manager(d);
  let e = await m.install(bad7, 5, "x").catch((x) => x);
  check("a descriptor naming number 3 with another name: not sent (IDENT 7), INFO alone", e.code === "checks" && e.reason === (12 << 8 | 7) && e.untouched && same(d.cmds, [1]), e.message);
  // a stage-1 image (line 0, Elektron . DN2; the User, 2026-11-28): never sent, nothing at all asked, at any protocol
  const s1fw = withDesc(mtfwDesc({ number: 0, brand: "Elektron", name: "DN2", version: 0x010C0000 }));
  const s1id = M.findDescriptor(s1fw.v2.payload, s1fw.v2.imgLen);
  check("a stage-1 image: found (number 0), its reason IDENT 8, stage1Image says so; Wishes (3) and no descriptor are not",
    s1id.off === at && s1id.desc.number === 0 && s1id.reason === (12 << 8 | 8) && M.stage1Image(s1fw) && !M.stage1Image(fw2) && !M.stage1Image(goodFw())
    && /stage 1 image/.test(s1id.text), JSON.stringify(s1id));
  for (const [p, caps] of [[6, 7], [4, 7], [2, 0]]) {
    const ds = model({ proto: p, caps }), ms = manager(ds);
    const es = await ms.install(s1fw, 5, "x").catch((x) => x);
    check(`protocol ${p}: a stage-1 image not sent (IDENT 8), no command at all, the slot untouched`,
      es.code === "checks" && es.reason === (12 << 8 | 8) && es.untouched && ds.cmds.length === 0 && /stage 1 image/.test(es.message), `${es.code} ${ds.cmds} ${es.message}`);
  }
  e = await m.install(two, 5, "x").catch((x) => x);
  check("two descriptors: not sent, said", e.code === "checks" && /2 identities/.test(e.message));
  const rawAsk = (dd, cmd, args) => new Promise((res) => dd.handle(M.message(9, cmd, args), (b) => res(M.parse(b))));
  d = model({ proto: 6 });
  await rawAsk(d, 8, M.begin2Args(9, fw2.v2, "", 0x2FFC));
  for (let off = 0; off < fw2.v2.len; off += 512) await rawAsk(d, 3, [...be(off), ...fw2.v2.payload.subarray(off, Math.min(fw2.v2.len, off + 512))]);
  const end = await rawAsk(d, 4, []);
  check("the model: a wrong desc_off sent raw: END status 1, IDENT 1 after the CRC, no header, no MTID",
    end.status === 1 && g32(end.data, 4) === (12 << 8 | 1) && !d.headerWrites.some(([, v]) => v) && !d.mtid.has(9), `${end.status} ${g32(end.data, 4).toString(16)}`);
  const er = M.reasonText(12 << 8 | 1);
  check("IDENT said in plain words by the page", /identity \(its MTFW descriptor\) is not where/.test(er), er);

  // receivers without identity records: no trailing word (protocol 4, 5, and 6 with capability bit 2 off)
  for (const [p, caps] of [[4, 7], [5, 7], [6, 3]]) {
    d = model({ proto: p, caps }); m = manager(d);
    await m.install(fw2, 5, "x");
    check(`protocol ${p}${p === 6 ? " without identity records" : ""}: BEGIN2 of 108 bytes as before (no desc_off), no MTID`, d.begins[0].length === 108 && !d.mtid.has(5));
  }
  // the MTID record parsed: the date, none, a bad CRC
  const rec = M.parseIdentity(mtidRecord(3, "w0ts", "Wishes", { version: 0x00480100, date: "2026-11-28" }));
  const bad = mtidRecord(3, "w0ts", "Wishes"); bad[50] ^= 1;
  check("MTID parsed: number, brand, name, version 0.72.1, date; no date: \"\"; a bad CRC: null",
    rec.number === 3 && rec.brand === "w0ts" && rec.name === "Wishes" && M.versionText(rec.version) === "0.72.1" && rec.date === "2026-11-28"
    && M.parseIdentity(mtidRecord(2, "De-Pattern", "dn2mk2")).date === "" && M.parseIdentity(bad) === null && M.versionText(0x010C0000) === "1.12");
}

// -- the build of claude/lock-erase writes no MTID record (INFO 12 bit 2 off; SLOT ignores the part word): identities and
//    DATA plans with no record at all: no throw, every slot not identified, the plan "no other slot identified" --
async function noRecordChecks() {
  for (const [caps, ignorePart, name] of [[3, true, "capabilities 3 (no identity records), SLOT ignoring the part word"], [7, true, "capability bit 2 on but SLOT answering the header for part 1"]]) {
    const d = model({ proto: 6, caps, ignorePart }), m = manager(d);
    const good = goodFw();
    await m.install(good, 4, "dn2mk2"); d.mtid.set(4, mtidRecord(2, "De-Pattern", "dn2mk2"));
    await m.install(good, 9, "Wishes"); d.mtid.set(9, mtidRecord(3, "w0ts", "Wishes"));
    d.parts = 0;
    const ids = await m.identities();
    const parts = d.parts;
    const plan = await m.erasePlan(2, 3);
    check(`no MTID, ${name}: identities read (no throw), every slot not identified; part 1 asked ${caps & 4 ? "for the 2 used slots and answered with the header" : "never"}`,
      ids.length === 62 && ids.every((x) => x.number === null) && ids[3].used && ids[8].used && (caps & 4 ? parts === 2 : parts === 0), `${parts}`);
    check(`no MTID, ${name}: DATA(3) planned as "no other slot identified" (02326120), nothing held, nothing kept`,
      plan.id === 0x02326120 && !plan.held.length && !plan.kept.length && plan.total === 1076227, plan.id.toString(16));
    const r = await m.erase(2, 3, { confirm: "DATA", plan });
    check(`no MTID, ${name}: DATA(3) scheduled with that id`, d.mter && d.mter.planId === 0x02326120 && r.planId === 0x02326120);
  }
}

// -- protocol 4 (docs/protocol-7d03.md 2.8, the kit's guest.py at fb31664): format v2 only, the reason words, the install
//    checks run by the page before it sends a byte; protocol 3 as before --
async function checksProto4() {
  const sitesSame = (a, b) => a.length === b.length && a.every((x, i) => x.va === b[i].va && same(x.stock, b[i].stock));
  const b111 = M.BASES.find((b) => b.version === 0x0111);
  check("protocol 4: the page's sites and anchors are the kit's (bases.py), 1.12's and 1.11's; store writers the kit's",
    sitesSame(M.SITES, KIT_SITES) && sitesSame(M.ANCHORS, KIT_ANCHORS) && KIT_ANCHORS.length === 6 && KIT_SITES.length === 3
    && sitesSame(b111.sites, KIT_SPOTS111.slice(0, 3)) && sitesSame(b111.anchors, KIT_SPOTS111.slice(3)) && KIT_SPOTS111.length === 9
    && b111.writers.map((w) => w.fn).join() === KIT_FN111.join() && KIT_FN111.join() === [0x4012F332, 0x4012F608].join()
    && JSON.stringify(Object.entries(M.REASON).filter(([k]) => k !== "IDENT")) === JSON.stringify(Object.entries(R)) && M.REASON.IDENT === 12 && KIT_FN.join() === [0x4012F612, 0x4012F8E8].join() && KIT_CALLS.join() === "2,1");

  // a firmware the checks pass: installed as format v2, BEGIN2 and END answer reason 0
  let d = model({ proto: 4 }), m = manager(d);
  const good = goodFw();
  check("protocol 4: a good firmware passes the page's checks and the kit's", M.installChecks(good.v2).ok && kitReason(good.v2.payload, good.v2.imgLen, 0x40) === 0);
  let r = await m.install(good, 3, "good");
  let s = await m.slot(3);
  check("protocol 4: a good firmware installed in format v2 (BEGIN2, never BEGIN)", r.format === 2 && s.used && s.format === 2 && d.cmds.includes(8) && !d.cmds.includes(2), `${d.cmds.slice(0, 4)}`);
  {   // an install waits for the healthy report of a guest just started (older ones share its buffer: the root was wiped, 2026-12-31)
    const started = (o) => { const x = model({ proto: 7, caps: 15 }); Object.assign(x, { guest: 1 }, o); x.root.pick = 3; x.root.pending = 1; x.root.tries = 1; return x; };
    const quick = { REPORT_WAIT_MS: 60, REPORT_POLL_MS: 3 };
    const before = (x) => x.cmds.slice(0, x.cmds.findIndex((c) => c === 8 || c === 2)).filter((c) => c === 1).length;
    const said = [];
    let x = started({ reportAt: 4 }), mm = manager(x, { ...quick, waiting: (on) => said.push(on) });
    await mm.install(good, 4, "good");
    check("an install right after a guest's start: nothing sent before its healthy report (INFO 4 times), then installed; said and taken back",
      before(x) === 4 && x.root.pending === 0 && (await mm.slot(4)).used && said.join() === "true,false", `${before(x)}, ${said}`);
    x = started({ reportAt: 0 }); mm = manager(x, quick);
    await mm.install(good, 4, "good");
    check("a guest that never reports: waited for REPORT_WAIT_MS, then installed", before(x) === 21 && (await mm.slot(4)).used, `${before(x)}`);
    const none = [];
    for (const o of [{ guest: 0 }, { health: 5 }, { health: 4 }]) { x = started(o); mm = manager(x, quick); await mm.install(good, 4, "good"); none.push(before(x)); }
    x = started({}); x.root.pending = 0; mm = manager(x, quick); await mm.install(good, 4, "good"); none.push(before(x));
    x = model({ proto: 1 }); Object.assign(x, { guest: 1 }); x.root.pending = 1; mm = manager(x, quick); await code(mm.install(good, 4, "good")); none.push(x.cmds.filter((c) => c === 1).length);
    check("no wait: stage 1 itself, a report made (5, 4), no start pending, a receiver that does not say", none.join() === "1,1,1,1,1", `${none}`);
    x = started({}); mm = manager(x, { ...quick, REPORT_WAIT_MS: 10000 });
    const p = mm.install(good, 4, "good").catch((e) => e); setTimeout(() => mm.abort(), 20);
    const e = await p;
    check("Abort while waiting: stopped, the slot untouched", e.code === "aborted" && e.untouched === true && !x.cmds.includes(8), `${e.code} ${e.untouched}`);
  }
  {   // RESTART right after a start: answered 0 and dropped while the OS has jobs (DN2, 2026-12-31); asked again until the DN2 leaves
    const fast = { RESTART_WAIT_MS: 400, RESTART_AGAIN_MS: 40, RESTART_POLL_MS: 4, INFO_TIMEOUT_MS: 10 };
    const run = async (drops, over = {}, status = 0) => {      // the DN2 leaves at RESTART number drops + 1
      let asked = 0, up = true, mm;
      const said = [];
      const rep = (q, st) => setImmediate(() => mm.receive(Uint8Array.from([0xF0, 0, 0x20, 0x3C, 0x7D, 3, ...M.pack7([q[0], q[1], q[2] | 0x80, st, ...(q[2] === 1 ? [7, 0, 0, 0, 4, 0, 0, 1, 63].flatMap(be) : [])]), 0xF7])));
      mm = M.createManager({ ...fast, ...over, log: () => {}, send: (b) => {
        const q = M.unpack7(b.subarray(6, b.length - 1));
        if (!up) return;
        if (q[2] === 10) { rep(q, status); if (status === 0 && ++asked > drops) up = false; } else rep(q, 0);
      } });
      const p = mm.restart(() => said.push(asked));
      if (over.abort) setTimeout(() => mm.abort(), 20);
      return { r: await p, asked, said };
    };
    let x = await run(0);
    check("RESTART: the DN2 leaves at once: asked once, nothing said", x.r.ok && x.asked === 1 && x.said.length === 0, JSON.stringify(x));
    x = await run(3);
    check("RESTART taken and dropped three times: asked again until the DN2 leaves, said once", x.r.ok && x.asked === 4 && x.said.length === 1, JSON.stringify(x));
    x = await run(1e9);
    check("RESTART never made: given up after RESTART_WAIT_MS, not ok, the reason", !x.r.ok && x.r.status === 0 && /did not restart/.test(x.r.why) && x.asked > 2, JSON.stringify(x));
    x = await run(0, {}, 1);
    check("RESTART refused (status 1): not asked again", !x.r.ok && x.r.status === 1 && x.said.length === 0, JSON.stringify(x));
    x = await run(1e9, { abort: true });
    check("Abort while waiting for the restart: not ok", !x.r.ok && x.asked === 1, JSON.stringify(x));
  }
  {   // Digiwerk (number 7): the receiver behind its permission, after elekloader 88a5433: examples/multitone-dn2/allow.c (mt_ask,
      // is_guarded, mt_install_drop) and examples/remote-dn2/remote.c (arm, no_yes). USER: what the user does, "yes", "no" or nothing;
      // OFF: USB REMOTE not on KEYS; MENU: not the main screen; MUTE: no answer on 7D 01
    const GUARD = { INFO_TIMEOUT_MS: 30, WRITE_TIMEOUT_MS: 30, END_TIMEOUT_MS: 60, YES_POLL_MS: 4, YES_WAIT_MS: 80, RESTART_AGAIN_MS: 40, RESTART_POLL_MS: 4 };
    const digiwerk = ({ user = "yes", off = false, menu = false, mute = false, number = 7, held = false, at = () => {} } = {}) => {
      const d = model({ proto: 7, fwNumber: number, caps: 15 });
      const t = { d, sent: [], said: [], bytes: [], keys: false, fw: held ? 1 : 0, yes: held ? 1 : 0, begun: 0, asking: 0, polls: 0, quiet: false, nonce: 0, up: true };
      const inner = d.handle;
      const arm = (q) => {                                       // remote.c arm(): a = q.subarray(3)
        const sub = q[3], n = q.length - 3, out = [];
        if (off && sub < 2) return [7, []];
        let st = 0;
        if (sub === 0) out.push(...be(t.nonce = 0x1020304 + d.sent++));
        else if (sub === 1) {
          const ok = n >= 10 && String.fromCharCode(...q.subarray(4, 8)) === "ARM!" && t.nonce && g32(q, 8) === t.nonce, what = n >= 10 && q[12] & 2 ? 2 : 1;
          t.nonce = 0;
          if (t.asking && ++t.polls === 3 && user) { if (user === "yes") { if (t.asking === 2) t.fw = ++t.yes; else t.keys = true; } else t.quiet = true; t.asking = 0; }
          if (!ok) st = 4;
          else if (t.asking) st = t.asking === what ? 0 : 5;
          else if (!(what === 1 ? t.keys : t.fw)) { if (t.quiet) st = 4; else if (menu) st = 5; else { t.asking = what; t.polls = 0; t.asked = [...(t.asked || []), what]; } }
        }
        return [st, [...out, t.keys ? 1 : 0, t.fw ? 2 : 0, ...be(120), 0, 0, 0, 0]];
      };
      const guarded = (q) => {                                   // allow.c is_guarded()
        const c = q[2];
        if (c > 12 || !(0b1111101011100 >> c & 1)) return false;
        return c === 12 ? q.length < 7 || g32(q, 3) !== 0 : c === 11 ? q.length < 11 || g32(q, 7) !== 1 : true;
      };
      d.handle = (b, reply) => {
        if (!t.up) return;
        const q = M.unpack7(b.subarray(6, b.length - 1)), ch = b[5], cmd = q[2];
        const rep = (st, data = []) => reply(Uint8Array.from([0xF0, 0, 0x20, 0x3C, 0x7D, ch, ...M.pack7([q[0], q[1], cmd | 0x80, st, ...data]), 0xF7]));
        t.sent.push(ch === 1 ? `arm${q[3]}` : cmd);
        if (ch === 1) { if (!mute) rep(...arm(q)); return; }
        at(t, cmd);
        if (number === 7) {
          const g = guarded(q);
          if (t.begun && t.begun !== t.fw) { t.begun = 0; d.on = 0; }
          if (g && !t.fw) { rep(1); return; }
          if (cmd === 8) t.begun = t.fw;
        } else if (cmd === 10) { rep(1); return; }               // (another firmware, its REMOTE CONTROL off)
        if (cmd === 10) { rep(0); t.up = false; return; }
        inner(b, reply);
      };
      t.m = manager(d, { ...GUARD, allow: (x) => t.said.push(x) });
      t.n = (c) => t.sent.filter((x) => x === c).length;
      return t;
    };
    let t = digiwerk(), r = await t.m.restart();
    check("YES: RESTART refused, FIRMWARE CONTROL? put on the Digitone II, sent again after the YES", r.ok && t.n(10) === 2 && `${t.asked}` === "2" && !t.keys
      && t.said.length === 2 && /Press YES.*FIRMWARE CONTROL\?/.test(t.said[0]) && t.said[1] === "", JSON.stringify([r, t.sent, t.said, t.asked]));
    for (const [over, need, text] of [[{ off: true }, "setting", /USB REMOTE to KEYS/], [{ menu: true }, "home", /main screen/], [{ user: "no" }, "no", /press YES/],
      [{ user: "" }, "no", /press YES/], [{ mute: true }, "silent", /wants a YES/]]) {
      t = digiwerk(over); r = await t.m.restart();
      check(`YES: RESTART without it (${JSON.stringify(over)}): says what to press, not sent again`, !r.ok && r.status === 1 && r.need === need && text.test(r.why)
        && t.n(10) === 1, JSON.stringify([r, t.sent]));
    }
    t = digiwerk({ held: true }); r = await t.m.restart();
    check("YES: held already: RESTART sent once, nothing asked", r.ok && t.n(10) === 1 && !t.sent.includes("arm1") && !t.said.length, JSON.stringify([r, t.sent]));
    t = digiwerk(); await t.m.forget(4);
    check("YES: FORGET goes through after it", t.n(6) === 2, `${t.sent}`);
    t = digiwerk(); await t.m.route(false);
    check("YES: ROUTE goes through after it", t.n(9) === 2, `${t.sent}`);
    t = digiwerk(); let l = await t.m.lock("sound", 0, [1, 2], false);
    check("YES: LOCK with 0 (unlock) goes through after it", l.ok && t.n(11) === 2 && t.said.length === 2, JSON.stringify([l, t.sent]));
    t = digiwerk({ off: true }); l = await t.m.lock("sound", 0, [1, 2], true);
    check("YES: LOCK with 1 needs none", l.ok && t.n(11) === 1 && !t.sent.includes("arm0"), JSON.stringify([l, t.sent]));
    const u = await t.m.lock("sound", 0, [1], false).catch((x) => x);
    check("YES: an unlock without it is no device error", u.code === "permission" && Array.isArray(u.results), `${u.code} ${u.message}`);
    t = digiwerk(); r = await t.m.erase(M.ERASE_OP.SAMPLES, 0, { confirm: "SMPL" });
    check("YES: ERASE goes through after it", r.op === M.ERASE_OP.SAMPLES && t.n(12) === 2 && !!t.d.mter, `${t.sent.slice(-20)}`);
    t.fw = 0; const asked = t.asked.length; await t.m.erase(M.ERASE_OP.CANCEL, 0, { confirm: "STOP" });
    check("YES: ERASE's CANCEL needs none", t.n(12) === 3 && t.asked.length === asked && !t.d.mter, `${t.sent.slice(-5)}`);
    t = digiwerk(); const inst = await t.m.install(good, 4, "good");
    check("YES: an install asks once, at BEGIN2, and is whole", inst.readBack === good.v2.crc && t.n(8) === 2 && `${t.asked}` === "2" && (await t.m.slot(4)).used, `${t.n(8)} ${t.asked}`);
    t = digiwerk({ off: true });
    const e = await t.m.forget(4).catch((x) => x), i = await t.m.install(good, 4, "good").catch((x) => x);
    check("YES: FORGET and an install without it are no device error, the slot untouched", e.code === "permission" && e.untouched && i.code === "permission" && i.untouched
      && !t.sent.includes(3), `${e.code} ${i.code}: ${i.message} ${t.sent}`);
    // the YES ends at the 5th WRITE, or at END (the user's SETTINGS key); "again": another YES was given before the next message
    for (const [name, cmd, count, again] of [["WRITE", 3, 5, false], ["END", 4, 1, false], ["WRITE, a new YES given since", 3, 5, true], ["END, a new YES given since", 4, 1, true]]) {
      let seen = 0;
      t = digiwerk({ at: (x, c) => { if (c === cmd && ++seen === count) x.fw = again ? ++x.yes : 0; } });
      const x = await t.m.install(good, 4, "good").catch((y) => y), s = await t.m.slot(4);
      check(`YES: ended at ${name}: the install is over, said so, nothing sent again`, x.code === "permission" && x.need === "ended" && !x.untouched && /slot is empty.*Start the install again/.test(x.message)
        && seen === count && t.n(8) === 2 && t.asked.length === 1 && !s.used, `${x.code} ${x.message} ${seen} ${t.n(8)}`);
    }
    t = digiwerk({ number: 3 }); r = await t.m.restart();
    check("another firmware's refused RESTART: nobody is asked", !r.ok && !r.need && /REMOTE CONTROL is OFF/.test(r.why) && !t.sent.some((x) => `${x}`.startsWith("arm")), JSON.stringify([r, t.sent]));
  }
  {   // MT111: a firmware built on 1.11 (1.11's bytes at every site and anchor): base 0x0111, the same checks pass, it installs
    const g11 = goodFw({ base: 0x0111 }), dd = model({ proto: 4 }), mm = manager(dd);
    const k = M.installChecks(g11.v2), r11 = await mm.install(g11, 4, "good 1.11"), s11 = await mm.slot(4);
    const as112 = kitReason(g11.v2.payload, g11.v2.imgLen, 0x40, 0x0112);
    check("protocol 4, a 1.11 guest: base 0x0111 (from its code), the page's and the kit's checks pass, BEGIN2 sends 0x0111, installed; "
      + "checked as 1.12 it fails SITE 1",
      g11.v2.base === 0x0111 && good.v2.base === 0x0112 && k.ok && kitReason(g11.v2.payload, g11.v2.imgLen, 0x40, 0x0111) === 0
      && g32(dd.begins[0], 12) === 0x0111 && r11.format === 2 && s11.used && s11.base === 0x0111 && as112 === (R.SITE << 8 | 1),
      `${hex4(k.reason)} ${hex4(as112)} ${s11.base}`);
  }

  // each failing case: the page and the kit give the same reason; nothing but INFO is sent
  const bad = [
    ["HEADER (range 0 not ELE3)", R.HEADER << 8 | 1, goodFw({ edit: (img, r0) => { r0[0] = 0x58; } })],
    ["PRODUCT 43", R.PRODUCT << 8 | 1, goodFw({ edit: (img, r0) => { r0.set(be(43), 4); } })],
    ["ENTRY odd", R.ENTRY << 8 | 1, goodFw({ edit: (img) => { img.set(be(IMAGE + 0x401), 0); } })],
    ["ENTRY outside the image", R.ENTRY << 8 | 1, goodFw({ edit: (img) => { img.set(be(0x47000000), 0); } })],
    ...KIT_SITES.map((x, k) => [`SITE ${k + 1}`, R.SITE << 8 | (k + 1), goodFw({ edit: (img) => { img[x.va - IMAGE + x.stock.length - 1] ^= 1; } })]),
    ...KIT_ANCHORS.map((x, k) => [`ANCHOR ${k + 1}`, R.ANCHOR << 8 | (k + 1), goodFw({ edit: (img) => { img[x.va - IMAGE] ^= 0x80; } })]),
    ["a site past a short image", R.SITE << 8 | 1, goodFw({ imgLen: 0x100000 })],
    ["RAM: a CODE chunk loading in Multitone's RAM", R.RAM << 8 | 1, areaImage(0x47900000)],
    ["RAM: a CODE chunk running into it from below", R.RAM << 8 | 1, areaImage(0x477FFFF8)],
    ["RAM: an area too short", R.RAM << 8 | 0x81, goodFw({ imgLen: STOCK_MAIN_LEN + 8 })],
    ["RAM: a DNFW area past its end", R.RAM << 8 | 0x82, areaImage(0x41000000, (img) => { img.set(be(65), STOCK_MAIN_LEN + 8); })],
  ];
  for (const [name, why, fw] of bad) {
    const k = M.installChecks(fw.v2), kit = kitReason(fw.v2.payload, fw.v2.imgLen, 0x40);
    d = model({ proto: 4 }); m = manager(d);
    const e = await m.install(fw, 5, "bad").catch((x) => x);
    check(`protocol 4, ${name}: page reason ${hex4(k.reason)} = kit's ${hex4(kit)} = ${hex4(why)}; refused before sending (INFO alone), slot untouched`,
      k.reason === why && kit === why && e.code === "checks" && e.untouched && e.reason === why && same(d.cmds, [1]) && e.message.includes(M.reasonText(why)), `${hex4(k.reason)} ${hex4(kit)} ${e.code} ${d.cmds} ${e.message}`);
  }
  const okArea = areaImage(0x41000000);
  check("protocol 4: a CODE chunk outside Multitone's RAM passes", M.installChecks(okArea.v2).ok && kitReason(okArea.v2.payload, okArea.v2.imgLen, 0x40) === 0);
  // store-writers: a WARNING only (the spec owner, 2026-11-28: a byte-pattern heuristic; the format guard's own table
  // held call patterns as data): shown, and the install goes on (anchor 5 is itself one FORMAT call: two more make 3)
  const writers = goodFw({ edit: (img) => { for (let i = 0; i < 2; i++) img.set([0x4E, 0xB9, ...be(0x4012F612)], 0x2000 + 8 * i); } });
  const wk = M.installChecks(writers.v2);
  d = model({ proto: 4 }); m = manager(d);
  let e = await m.install(writers, 5, "writers").catch((x) => x);
  check("protocol 4, store-writers: 3 calls of FORMAT (stock 2): a warning, not a refusal; the install goes through",
    kitReason(writers.v2.payload, writers.v2.imgLen, 0x40) === 0 && !M.storeWriters(writers.v2.payload.subarray(0, writers.v2.imgLen)).ok
      && wk.ok && /1 more FORMAT call pattern than stock/.test(wk.warning) && !(e instanceof Error), e && e.message || wk.warning);
  // stock-base with a table (the kit's file is the table's form: 6,242 big-endian CRC-32s)
  const kitTable = new Uint8Array(readFileSync(new URL("../conformance/mtkit/stock112_sectors.crc", import.meta.url)));
  const base = goodFw({ imgLen: STOCK_MAIN_LEN });
  const own = new Uint8Array(6242 * 4);
  for (let i = 0; i < 6242; i++) own.set(be(M.crc32(base.v2.payload, 512 * i, 512 * i + 512)), 4 * i);
  check("stock-base: the kit's table is 6,242 CRCs; a synthetic image shares under half of stock 1.12's sectors and is refused, the image's own table passes, no table: not run",
    kitTable.length === 24968 && !M.stockBase(base.v2.payload.subarray(0, STOCK_MAIN_LEN), kitTable).ok && M.stockBase(base.v2.payload.subarray(0, STOCK_MAIN_LEN), own).same === 6242
    && !M.installChecks(base.v2, { stockTable: kitTable }).ok && M.installChecks(base.v2).base === null && M.installChecks(base.v2).ok);
  // a firmware with no v2 (format v1 only): never sent to protocol 4
  d = model({ proto: 4 }); m = manager(d);
  e = await m.install(fwOf(random(5000, 9)), 5, "v1").catch((x) => x);
  check("protocol 4: a firmware with no format v2: not sent (V1), INFO alone", e.code === "checks" && e.untouched && same(d.cmds, [1]) && e.message.includes("format v2 only"), e.message);

  // the receiver's reason words, read by the page
  d = model({ proto: 4, endReason: R.ANCHOR << 8 | 4 }); m = manager(d);
  e = await m.install(good, 6, "end refused").catch((x) => x);
  s = await m.slot(6);
  check("protocol 4: END refused with its reason (after the CRC): said in plain words, no header, slot empty",
    e.code === "refused" && e.reason === (R.ANCHOR << 8 | 4) && e.message.includes("MmcFs's state routine") && !e.untouched && !s.used && s.empty, e.message);
  d = model({ proto: 4, beginReason: R.ROOM << 8 | 2 }); m = manager(d);
  e = await m.install(good, 6, "begin refused").catch((x) => x);
  check("protocol 4: BEGIN2 refused with its reason: said, nothing written, the slot untouched", e.code === "refused" && e.reason === (R.ROOM << 8 | 2) && e.untouched && d.writes === 0, e.message);
  // the model's own refusals, raw (a host without the page's checks)
  const rawAsk = (dd, cmd, args) => new Promise((res) => dd.handle(M.message(7, cmd, args), (b) => res(M.parse(b))));
  d = model({ proto: 4 });
  const v1 = await rawAsk(d, 2, [...be(5), ...be(5000), ...be(0), ...be(0x0112), ...new Array(32).fill(0)]);
  const slot0 = await rawAsk(d, 8, M.begin2Args(0, good.v2, "x")), base11 = await rawAsk(d, 8, [...M.begin2Args(5, good.v2, "x")].map((x, i) => i === 15 ? 0x13 : x));
  const short = await rawAsk(d, 8, M.begin2Args(5, good.v2, "x").slice(0, 100));
  check("the model at 4: BEGIN V1, BEGIN2 slot 0 SLOT, base 0x0113 BASE, a short BEGIN2 ROOM 1",
    [v1, slot0, base11, short].every((x) => x.status === 1) && [v1, slot0, base11, short].map((x) => g32(x.data, 0)).join() === [R.V1 << 8 | 1, R.SLOT << 8 | 1, R.BASE << 8 | 1, R.ROOM << 8 | 1].join());
  // a bad firmware sent raw (past the page): END reads it back, refuses SITE 3, writes no header
  const site3 = bad.find(([n]) => n === "SITE 3")[2].v2;
  d = model({ proto: 4 });
  await rawAsk(d, 8, M.begin2Args(9, site3, "raw"));
  for (let off = 0; off < site3.len; off += 512) await rawAsk(d, 3, [...be(off), ...site3.payload.subarray(off, Math.min(site3.len, off + 512))]);
  const end = await rawAsk(d, 4, []);
  check("the model at 4: a SITE 3 firmware sent raw: END status 1, the CRC then reason SITE 3, no header",
    end.status === 1 && g32(end.data, 0) === site3.crc && g32(end.data, 4) === (R.SITE << 8 | 3) && !d.headerWrites.some(([, v]) => v), `${end.status} ${hex4(g32(end.data, 4))}`);

  // protocol 3 (today's DN2): as before: no checks here, the same bad firmware is sent and stored; no reason words
  d = model({ proto: 3 }); m = manager(d);
  const bad3 = bad.find(([n]) => n === "SITE 3")[2];
  r = await m.install(bad3, 4, "proto 3");
  check("protocol 3: unchanged: no page checks, the firmware sent as format v2 and stored", r.format === 2 && (await m.slot(4)).used);
  r = await m.install(fwOf(random(5000, 9)), 7, "v1 to 3");
  check("protocol 3: a firmware with no v2 still goes as format v1", r.format === 1 && (await m.slot(7)).used);
  d = model({ proto: 5 }); m = manager(d);
  r = await m.install(good, 3, "proto 5");
  check("protocol 5 (LOCK) accepted: a good firmware installed, the install checks on", r.format === 2 && (await m.slot(3)).used);
  d = model({ proto: 5 }); m = manager(d);
  check("protocol 5: a firmware failing the checks is not sent", (await code(m.install(bad3, 3, "x"))) === "checks" && same(d.cmds, [1]));
  d = model({ proto: 6 }); m = manager(d);
  r = await m.install(good, 3, "proto 6");
  check("protocol 6 accepted: a good firmware installed, the install checks on", r.format === 2 && (await m.slot(3)).used);
  check("reason texts: every code has its own plain sentence", Object.values(R).every((c) => M.reasonText(c << 8 | 1) && !/^reason/.test(M.reasonText(c << 8 | 1)))
    && new Set(Object.values(R).map((c) => M.reasonText(c << 8 | 1))).size === Object.values(R).length);
}
const hex4 = (v) => "0x" + (v >>> 0).toString(16).padStart(4, "0");

// -- ERASE (protocol 6, Wishes docs/design/multitone/erase-split2.md at 6580a277): the plan, its id, the bytes, the
//    refusals, nothing sent below protocol 6, ERASE STATUS. The spans below are worked out by hand from the registry
//    files and the design's rules (4.2-4.4, 2.6.2), not by the module; the sector counts are the design's 2.6.2 and
//    3.4, and its worked ids (2.6.2) are checked one by one --
const U = 48340992, U2 = 61120512;                 // the unit's +Drive, and the part before Elektron's reconfigure
const sum = (spans) => spans.reduce((t, [a, b]) => t + b - a + 1, 0);
const handId = (op, target, spans, cells) => zlib.crc32(Buffer.from([...be(op), ...be(target), ...spans.flatMap(([a, b]) => [...be(a), ...be(b)]), ...be(cells)]));
// the MTID record, the spec owner's final layout (2026-11-28): 'MTID', u16 layout 1, u16 size 64, u16 number, u16 flags,
// u32 version, 16 B brand, 16 B name, 48..57 "YYYY-MM-DD" (zeros: none), 58..59 zero, 60 CRC-32 of 0..59
function mtidRecord(number, brand, name, { layout = 1, version = 0x00450600, date = "" } = {}) {
  const r = new Uint8Array(64);
  r.set(be(0x4D544944), 0); r[4] = layout >> 8; r[5] = layout & 255; r[7] = 64; r[8] = number >> 8; r[9] = number & 255;
  r.set(be(version), 12); r.set(Array.from(brand, (c) => c.charCodeAt(0)), 16); r.set(Array.from(name, (c) => c.charCodeAt(0)), 32);
  r.set(Array.from(date, (c) => c.charCodeAt(0)), 48);
  r.set(be(zlib.crc32(r.subarray(0, 60))), 60);
  return r;
}
// an MTFW descriptor (spec/identity.md 3.4): 'MTFW', u16 layout, u16 size, the identity body (u16 number, u16 flags, u32
// version, 16 B brand, 16 B name), own types lo/hi, u16 ranges, 16 B types run, u16 opens, u16 0, opens x 48 B, ranges x
// 20 B, layout 2: "YYYY-MM-DD" and two zero bytes, then the CRC-32 of everything before it
function mtfwDesc({ number = 3, brand = "w0ts", name = "Wishes", version = 0x00480100, layout = 2, date = "2026-11-28", opens = 1, ranges = 0, size = null } = {}) {
  const n = size || 72 + 48 * opens + 20 * ranges + (layout === 2 ? 12 : 0) + 4;
  const b = new Uint8Array(n);
  b.set(be(0x4D544657), 0); b[4] = layout >> 8; b[5] = layout & 255; b[6] = n >> 8; b[7] = n & 255; b[8] = number >> 8; b[9] = number & 255;
  b.set(be(version), 12); b.set(Array.from(brand, (c) => c.charCodeAt(0)), 16); b.set(Array.from(name, (c) => c.charCodeAt(0)), 32);
  b[48] = 50; b[49] = 62; b[51] = ranges; b[69] = opens;
  for (let i = 0; i < opens; i++) { b.set(Array.from(brand, (c) => c.charCodeAt(0)), 72 + 48 * i); b.set(Array.from(name, (c) => c.charCodeAt(0)), 88 + 48 * i); b.set(be(version), 108 + 48 * i); }
  if (layout === 2) b.set(Array.from(date, (c) => c.charCodeAt(0)), n - 16);
  b.set(be(zlib.crc32(b.subarray(0, n - 4))), n - 4);
  return b;
}
// the receiver's END checks on desc_off (the spec owner's rules, 2026-11-28, written here from them, not from the page):
// 1 magic, 2 layout 1 or 2, 3 size 76..2140, 4 inside the image, 5 the CRC, 6 number <= 0x3FFF, 7 numbers 0..3: brand
// and name the registry's (firmwares.txt, read from the file)
const REG_LINES = readFileSync(new URL("../registry/firmwares.txt", import.meta.url), "utf8").split("\n").filter((l) => /^\d/.test(l))
  .map((l) => l.split("|").map((x) => x.trim())).map((f) => ({ number: Number(f[0]), brand: f[2], name: f[3] }));
const textAt = (b, a, n) => { let s = ""; for (let i = a; i < a + n && b[i]; i++) s += String.fromCharCode(b[i]); return s; };
function modelIdent(img, imgLen, off) {
  if (off >= imgLen || imgLen - off < 8) return 4;
  if (g32(img, off) !== 0x4D544657) return 1;
  const layout = img[off + 4] << 8 | img[off + 5], size = img[off + 6] << 8 | img[off + 7];
  if (layout !== 1 && layout !== 2) return 2;
  if (size < 76 || size > 2140) return 3;
  if (off + size > imgLen) return 4;
  if (zlib.crc32(img.subarray(off, off + size - 4)) !== g32(img, off + size - 4)) return 5;
  const number = img[off + 8] << 8 | img[off + 9];
  if (number > 0x3FFF) return 6;
  const line = REG_LINES.find((l) => l.number === number);
  if (number <= 3 && (!line || textAt(img, off + 16, 16) !== line.brand || textAt(img, off + 32, 16) !== line.name)) return 7;
  if (number === 0) return 8;
  return 0;
}
// END's MTID record from the descriptor: its bytes 8..47, its date (layout 2) at 48..57
function mtidFromDescriptor(img, off) {
  const size = img[off + 6] << 8 | img[off + 7], layout = img[off + 5];
  const r = new Uint8Array(64);
  r.set(be(0x4D544944), 0); r[5] = 1; r[7] = 64; r.set(img.subarray(off + 8, off + 48), 8);
  if (layout === 2) r.set(img.subarray(off + size - 16, off + size - 6), 48);
  r.set(be(zlib.crc32(r.subarray(0, 60))), 60);
  return r;
}
function v2Header(imgCrc) {                        // a valid format v2 header (docs/protocol-7d03.md 5.2) with this image CRC
  const h = new Uint8Array(128);
  h.set([...be(0x4D54534C), ...be(2), ...be(0x0112), ...be(4096), ...be(1), ...be(0)], 0);
  h.set(Array.from("stock", (c) => c.charCodeAt(0)), 24); h.set([...be(0x100000), ...be(imgCrc), ...be(1)], 56);
  h.set(be(zlib.crc32(h.subarray(0, 124))), 124);
  return h;
}
async function eraseChecks() {
  // the registry the module carries = the registry's files
  const files = M.parseRegistry(readFileSync(new URL("../registry/firmwares.txt", import.meta.url), "utf8"),
    readFileSync(new URL("../registry/formats.txt", import.meta.url), "utf8"));
  check("erase: the module's registry lines are registry/firmwares.txt and formats.txt", JSON.stringify(files) === JSON.stringify(M.REGISTRY));
  check("erase: CEIL 0x2C1A000 on the unit (design 1), 0x384A000 on the other size", M.ceiling(U) === 0x2C1A000 && M.ceiling(U2) === 0x384A000);

  // the plans, by hand
  const WISH_OWN = [[0x5EE800, 0x5FFBFF], [0x5FFC01, 0x5FFFFF]];                     // Wishes' line less DN2V
  const DPAT_GAPS = [[0x6C8001, 0x6CFFFF], [0x6D0002, 0x6D00FF], [0x6E0300, 0x6E03FF], [0x6EEE00, 0x6EFFFF], [0x6F0701, 0x6F07FF], [0x6FF001, 0x6FF7FF], [0x6FF80F, 0x6FFFFF]];
  const cases = [
    ["SAMPLES on the unit: DN2X, DN2F, DN2L to CEIL-1", 1, 0, U, [], [[0x6F0000, 0x6F0700], [0x6FF800, 0x6FF80E], [0x700000, 0x2C19FFF]], 0, 38903808 + 1808],
    ["SAMPLES on the other size", 1, 0, U2, [], [[0x6F0000, 0x6F0700], [0x6FF800, 0x6FF80E], [0x700000, 0x3849FFF]], 0, null],
    ["EVERYTHING on the unit: 0x4D8000..END less DN2V", 4, 0, U, [], [[0x4D8000, 0x5FFBFF], [0x5FFC01, U - 1]], 0, 43261951],
    ["EVERYTHING on the other size", 4, 0, U2, [], [[0x4D8000, 0x5FFBFF], [0x5FFC01, U2 - 1]], 0, null],
    ["SLOT 1", 3, 1, U, [], [[0x4DC000, 0x4DFFFF]], 0, 16384],
    ["SLOT 5", 3, 5, U, [], [[0x4EC000, 0x4EFFFF]], 0, 16384],
    ["SLOT 62 (part 63, 0x5D4000.., is never a slot)", 3, 62, U, [], [[0x5D0000, 0x5D3FFF]], 0, 16384],
    ["DATA(3), a dn2mk2 slot identified: Wishes' own range, DPAT's formats kept", 2, 3, U, [{ slot: 4, number: 2 }], WISH_OWN, 1, 71679],
    ["DATA(2), a Wishes slot identified: DPAT's gaps only", 2, 2, U, [{ slot: 7, number: 3 }], DPAT_GAPS, 1, 42220],
    ["DATA(2), no slot identified: 0x600000..0x6FFFFF less DN2X, DN2F", 2, 2, U, [], [[0x600000, 0x6EFFFF], [0x6F0701, 0x6FF7FF], [0x6FF80F, 0x6FFFFF]], 1, 1046768],
    // 4.2 rule 4: Wishes' line + the ranges of the formats its line implements (not DPAT's gaps, which are DPAT's alone)
    ["DATA(3), no slot identified: Wishes' range + the DPAT formats it implements (4.2 rule 4)", 2, 3, U, [],
      [[0x5EE800, 0x5FFBFF], [0x5FFC01, 0x6C8000], [0x6D0000, 0x6D0001], [0x6D0100, 0x6E02FF], [0x6E0400, 0x6EEDFF], [0x6F0800, 0x6FF000]], 1, 1076227],
    ["DATA(3), unidentified slots and a stock slot share nothing", 2, 3, U, [{ slot: 1, number: null }, { slot: 2, number: 0 }, { slot: 3 }],
      [[0x5EE800, 0x5FFBFF], [0x5FFC01, 0x6C8000], [0x6D0000, 0x6D0001], [0x6D0100, 0x6E02FF], [0x6E0400, 0x6EEDFF], [0x6F0800, 0x6FF000]], 1, 1076227],
  ];
  for (const [name, op, target, sectors, slots, want, cells, count] of cases) {
    const p = M.planErase(op, target, { sectors, slots });
    check(`erase plan ${name}: the spans by hand`, JSON.stringify(p.spans) === JSON.stringify(want) && p.cells === cells, JSON.stringify(p.spans.map(([a, b]) => [a.toString(16), b.toString(16)])));
    check(`erase plan ${name}: ${sum(want)} sectors${count !== null ? " (the design's)" : ""}`, p.total === sum(want) && (count === null || p.total === count), `${p.total}`);
    check(`erase plan ${name}: plan id = CRC-32 of the bytes by hand`, p.id === handId(op, target, want, cells), `${p.id.toString(16)} vs ${handId(op, target, want, cells).toString(16)}`);
    check(`erase plan ${name}: inside the guard (>= 0x4D8000, <= END, never DN2V; SAMPLES/DATA never the kernel's)`,
      p.spans.every(([a, b]) => a >= 0x4D8000 && b <= sectors - 1 && !(a <= 0x5FFC00 && b >= 0x5FFC00) && (op === 3 || op === 4 || a > 0x5EE7FF)));
  }
  // the design's worked examples (2.6.2: 48,340,992 sectors, the registry of 2026-11-28), each id and sector count
  const worked = [
    ["SAMPLES", 1, 0, [], 38905616, 0x58C20536],
    ["DATA(3), no other slot identified", 2, 3, [], 1076227, 0x02326120],
    ["DATA(3), a dn2mk2 slot identified", 2, 3, [{ slot: 4, number: 2 }], 71679, 0x4462CA43],
    ["DATA(2), a Wishes slot identified", 2, 2, [{ slot: 7, number: 3 }], 42220, 0xA9C71FC3],
    ["DATA(2), no other slot identified", 2, 2, [], 1046768, 0x49350240],
    ["SLOT 5", 3, 5, [], 16384, 0x87752D36],
    ["EVERYTHING", 4, 0, [], 43261951, 0x59B5F3B5],
  ];
  for (const [name, op, target, slots, count, wantId] of worked) {
    const p = M.planErase(op, target, { sectors: U, slots });
    check(`erase worked id (2.6.2) ${name}: ${wantId.toString(16).padStart(8, "0")}, ${count} sectors`, p.id === wantId && p.total === count, `${p.id.toString(16)} ${p.total}`);
  }
  check("erase: an identified slot with a number the registry does not know keeps nothing (2.6.2)",
    M.planErase(2, 3, { sectors: U, slots: [{ slot: 8, number: 77 }] }).id === 0x02326120);
  const kp = M.planErase(2, 3, { sectors: U, slots: [{ slot: 4, number: 2 }, { slot: 9, number: 2 }] });
  check("erase plan DATA(3): what is kept and by which slot", kp.kept.map((k) => k.format).join() === "DN2Q,DN2J,DN2K,DN2T,DN2P,DN2B,DN2S" && kp.kept.every((k) => k.owner === 2 && k.slots.join() === "4,9"), JSON.stringify(kp.kept));
  const held = M.planErase(2, 3, { sectors: U, slots: [{ slot: 4, number: 2 }, { slot: 9, number: 3 }] });
  check("erase plan DATA(3) with a Wishes slot: held by it, no spans, no id", held.held.join() === "9" && !held.spans.length && held.id === null);
  const err = (f) => { try { f(); return "none"; } catch (e) { return e.code || e.message; } };
  check("erase plan refusals: DATA 0, DATA 1, an unknown number, SLOT 0 and 63, a target for SAMPLES, op 5, CANCEL, a tiny device",
    ["input"].every((c) => [() => M.planErase(2, 0, { sectors: U }), () => M.planErase(2, 1, { sectors: U }), () => M.planErase(2, 99, { sectors: U }),
      () => M.planErase(3, 0, { sectors: U }), () => M.planErase(3, 63, { sectors: U }), () => M.planErase(1, 1, { sectors: U }), () => M.planErase(5, 0, { sectors: U }),
      () => M.planErase(0, 0, { sectors: U }), () => M.planErase(1, 0, { sectors: 0x800000 })].every((f) => err(f) === c)));

  // ERASE's 16 bytes per op, and one frame
  const hx = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  check("erase args: op, target, plan id, confirm, big-endian, 16 B each",
    hx(M.eraseArgs(0, 0, 0)) === "000000000000000000000000" + "53544f50"
    && hx(M.eraseArgs(1, 0, 0x58C20536)) === "000000010000000058c20536534d504c"
    && hx(M.eraseArgs(2, 3, 0x02326120)) === "000000020000000302326120" + "44415441"
    && hx(M.eraseArgs(3, 5, 0x87752D36)) === "000000030000000587752d36534c4f54"
    && hx(M.eraseArgs(4, 0, 0x59B5F3B5)) === "000000040000000059b5f3b5" + "45565259");
  check("erase frame: ERASE SAMPLES seq 0x0001 is 7D 03 of the 8-in-7 body", same(M.message(1, 12, M.eraseArgs(1, 0, 0x58C20536)),
    [0xF0, 0, 0x20, 0x3C, 0x7D, 3, ...cPack7([0, 1, 12, ...M.eraseArgs(1, 0, 0x58C20536)]), 0xF7]) && M.CMD.ERASE === 12 && M.CMD.ERASE_STATUS === 13);

  // the identity record, the slot's identity
  const rec = mtidRecord(3, "w0ts", "Wishes");
  const id = M.parseIdentity(rec);
  check("identity: an MTID record read (number, brand, name, version)", id && id.number === 3 && id.brand === "w0ts" && id.name === "Wishes" && id.version === 0x00450600, JSON.stringify(id));
  const badCrc = rec.slice(); badCrc[20] ^= 1;
  check("identity: a bad CRC, layout 2, another magic: no record", !M.parseIdentity(badCrc) && !M.parseIdentity(mtidRecord(3, "w0ts", "Wishes", { layout: 2 })) && !M.parseIdentity(new Uint8Array(64)));
  const stock = M.parseSlot(2, v2Header(0x16E8F3F1)), other = M.parseSlot(2, v2Header(0x12345678));
  check("identity: MTID first; else stock 1.12 by its image CRC (0); else not identified; an empty slot none",
    M.slotIdentity(stock, id).number === 3 && M.slotIdentity(stock, null).number === 0 && M.slotIdentity(other, null).number === null
    && M.slotIdentity({ used: false }, id).number === null);

  // INFO words 12..15 (protocol 6)
  const w16 = (p) => Uint8Array.from([p, 0, 0, 0, 0, 0, 0, 0, 63, 0, 0, 0, 7, 3, U, 1].flatMap(be));
  const i6 = M.parseInfo(w16(6)), i5 = M.parseInfo(w16(5)), i6s = M.parseInfo(w16(6).subarray(0, 48));
  check("INFO protocol 6: capabilities, firmware number, sectors, pending op; null below 6 or when short",
    i6.caps === 7 && i6.fwNumber === 3 && i6.sectors === U && i6.eraseOp === 1 && i5.caps === null && i5.sectors === null && i6s.caps === null, JSON.stringify(i6));

  // ERASE STATUS parsed (the design's 2.6.4, packed by the model's own code; every field a different value)
  const raw96 = Uint8Array.from(statusBytes({ mter: { op: 2, target: 3, planId: 0xDEADBEEF, serial: 7, confirm: WORDS[2] },
    ckpt: { phase: 2, tries: 1, serial: 7, done: 123456, planned: 1076227, sequence: 9 },
    result: { outcome: 5, reason: 2, op: 2, target: 3, planId: 0xCAFEF00D, serial: 6, erased: 1000, planned: 2048, checks: 300, checksPlanned: 450,
      failing: 0x700800, value: 0x12345678, cellsErased: 92000, cellsKept: 160, formats: 0x7800, slots: [1, 32, 33, 62] } }));
  const st = M.parseEraseStatus(raw96);
  check("ERASE STATUS's bytes at 2.6.4's offsets: present bytes 0, 20, 40; outcome 41; the slot u64 at 88",
    raw96[0] === 1 && raw96[1] === 2 && raw96[20] === 1 && raw96[21] === 2 && raw96[40] === 1 && raw96[41] === 5 && raw96[43] === 2
    && g32(raw96, 88) === 0x20000001 && g32(raw96, 92) === 0x80000001);
  check("ERASE STATUS parsed: request, checkpoint, result, the slot mask both words",
    st.request.present && st.request.op === 2 && st.request.target === 3 && st.request.planId === 0xDEADBEEF && st.request.serial === 7 && st.request.confirm === WORDS[2]
    && st.checkpoint.present && st.checkpoint.phaseName === "bulk" && st.checkpoint.tries === 1 && st.checkpoint.serial === 7 && st.checkpoint.done === 123456
    && st.checkpoint.planned === 1076227 && st.checkpoint.sequence === 9
    && st.result.present && st.result.outcomeName === "FAILED" && st.result.reasonName === "TRIM" && st.result.op === 2 && st.result.target === 3
    && st.result.planId === 0xCAFEF00D && st.result.serial === 6 && st.result.sectorsErased === 1000 && st.result.sectorsPlanned === 2048
    && st.result.checksDone === 300 && st.result.checksPlanned === 450 && st.result.failingSector === 0x700800 && st.result.failValue === 0x12345678
    && st.result.cellsErased === 92000 && st.result.cellsKept === 160 && st.result.slots.join() === "1,32,33,62"
    && M.keptFormats(st.result.formatsKept).join() === "DN2Q,DN2J,DN2K,DN2T", JSON.stringify(st));
  const kept = (op, formats) => M.parseEraseStatus(Uint8Array.from(statusBytes({ result: { outcome: 1, reason: 0, op, target: 0, planId: 1, serial: 1, erased: 1,
    planned: 1, checks: 1, checksPlanned: 1, failing: 0, value: 0, cellsErased: 0, cellsKept: 0, formats, slots: [] } }))).result;
  check("ERASE STATUS after SAMPLES: bit 31 = the library of a firmware that has not joined was left, no format; after DATA a format's bit",
    kept(1, 0x80000000).libraryKept && kept(1, 0x80000000).formatsKept === 0 && !kept(1, 0).libraryKept
    && !kept(2, 0x80000000).libraryKept && kept(2, 0x80000000).formatsKept === 0x80000000);
  check("ERASE STATUS: nothing pending, no result; 95 bytes: null; outcome 7 REFUSED, reason 5 IN_USE named",
    (() => { const e = M.parseEraseStatus(Uint8Array.from(statusBytes({}))); return !e.request.present && !e.checkpoint.present && !e.result.present && e.result.outcomeName === "none"; })()
    && M.parseEraseStatus(new Uint8Array(95)) === null && M.ERASE_OUTCOME[7] === "REFUSED" && M.ERASE_REASON[5] === "IN_USE");

  // sessions against the model: the page as it is (C.PROTO 7) speaks to a protocol-6 receiver; one above 7 is refused at INFO
  const P6 = {};
  let d = model({ proto: 6 }), m = manager(d);
  let e = await m.erase(1, 0, { confirm: "SMPL" });
  check("the page as it is (PROTO 7) and a protocol-6 receiver: ERASE SAMPLES scheduled", M.C.PROTO === 7 && d.mter && d.mter.op === 1);
  await m.erase(0, 0, { confirm: "STOP" });
  d = model({ proto: 8 }); m = manager(d);
  e = await m.erase(1, 0, { confirm: "SMPL" }).catch((x) => x);
  // PAUSE (protocol-7d03.md section 1): bit 15 on every message of a transfer, counter in bits 0..14
  {
    let dp = model({ proto: 4 }), mp = manager(dp);
    await mp.info();
    const plain = dp.seqs.slice();
    const got = await mp.install(goodFw(), 4, "p").catch((x) => x);
    const flagged = dp.seqs.slice(plain.length);
    check("PAUSE: INFO alone is not flagged; every message of an install is (bit 15), and the install succeeds",
      plain.every((q) => !(q & 0x8000)) && flagged.length > 3 && flagged.every((q) => q & 0x8000) && !(got instanceof Error), `${plain.map(hex4)} | ${flagged.slice(0, 4).map(hex4)} ${got && got.message || ""}`);
    check("PAUSE: the counter runs in bits 0..14, one step a message", flagged.every((q, i) => i === 0 || ((q & 0x7FFF) === (((flagged[i - 1] & 0x7FFF) + 1) & 0x7FFF))), flagged.slice(0, 6).map(hex4));
    dp = model({ proto: 4 }); mp = manager(dp, { pause: false });
    await mp.install(goodFw(), 4, "p").catch((x) => x);
    check("PAUSE: with pause off (o.pause false) an install carries no flag", dp.seqs.length > 3 && dp.seqs.every((q) => !(q & 0x8000)), dp.seqs.slice(0, 4).map(hex4));
    dp = model({ proto: 4 }); mp = manager(dp);
    await mp.slots();
    check("PAUSE: the slot list is a short read: not flagged (the manager decides, the User 2026-11-28)", dp.seqs.length > 3 && dp.seqs.every((q) => !(q & 0x8000)), dp.seqs.slice(0, 4).map(hex4));
  }
  check("a protocol-8 receiver (above the page's 7): refused at INFO, only INFO sent", e.code === "device" && same(d.cmds, [1]), `${e.code} ${d.cmds}`);
  for (const p of [3, 4, 5]) {
    d = model({ proto: p }); m = manager(d, P6);
    const codes = [await code(m.erase(1, 0, { confirm: "SMPL" })), await code(m.erase(0, 0, { confirm: "STOP" })), await code(m.eraseStatus()), await code(m.erasePlan(4, 0))];
    check(`protocol ${p}: no ERASE, no ERASE STATUS sent (INFO alone), "proto"`, codes.every((c) => c === "proto") && d.cmds.every((c) => c === 1), `${codes} ${d.cmds}`);
  }
  d = model({ proto: 6, caps: 1 }); m = manager(d, P6);
  check("protocol 6 without the ERASE capability bit: nothing sent", (await code(m.erase(4, 0, { confirm: "EVRY" }))) === "proto" && d.cmds.every((c) => c === 1));

  d = model({ proto: 6 }); m = manager(d, P6);
  const refusedHere = [[1, 0, "STOP"], [1, 0, undefined], [2, 0, "DATA"], [2, 1, "DATA"], [3, 63, "SLOT"], [3, 0, "SLOT"], [1, 1, "SMPL"], [5, 0, "STOP"], [0, 2, "STOP"]];
  const rc = [];
  for (const [op, t, c] of refusedHere) rc.push(await code(m.erase(op, t, { confirm: c })));
  check("refused by the page before sending: a wrong or no confirm word, DATA 0 and 1, SLOT 0 and 63, a target for SAMPLES or CANCEL, op 5",
    rc.every((c) => c === "input") && d.sent === 0, `${rc} sent ${d.sent}`);

  // SAMPLES scheduled, then PENDING, CANCEL, CANCEL again
  let r = await m.erase(1, 0, { confirm: "SMPL" });
  check("ERASE SAMPLES: scheduled, the request holds the plan's id (CEIL from INFO's sectors), INFO's pending op 1",
    d.mter && d.mter.op === 1 && d.mter.planId === M.planErase(1, 0, { sectors: U }).id && r.planId === d.mter.planId && r.info.eraseOp === 1 && d.erWrites === 1, JSON.stringify(d.mter));
  e = await m.erase(4, 0, { confirm: "EVRY" }).catch((x) => x);
  check("a second request while one is pending: refused PENDING (4), the first kept", e.code === "refused" && e.reason === 4 && d.mter.op === 1 && d.erWrites === 1, e.message);
  let s = await m.eraseStatus();
  check("ERASE STATUS: the pending request read back", s.request.present && s.request.op === 1 && s.request.planId === d.mter.planId && s.request.serial === 1);
  r = await m.erase(0, 0, { confirm: "STOP" });
  check("CANCEL: the request withdrawn, plan id 0 sent, INFO's pending op 0", d.mter === null && r.info.eraseOp === 0 && r.planId === 0 && d.erWrites === 2);
  r = await m.erase(0, 0, { confirm: "STOP" });
  check("CANCEL with nothing pending: 0, nothing written", d.erWrites === 2 && r.info.eraseOp === 0);

  // the receiver's own refusals (a raw request, as a host without the page's checks would send it)
  const raw = async (args) => { const x = await new Promise((res) => d.handle(M.message(0x42, 12, args), (b) => res(M.parse(b)))); return [x.status, g32(x.data, 0)]; };
  const rr = [await raw(M.eraseArgs(1, 0, 0).slice(0, 12)), await raw([...be(1), ...be(0), ...be(0), ...be(0x53544F50)]), await raw([...be(2), ...be(1), ...be(0), ...be(0x44415441)]),
    await raw([...be(9), ...be(0), ...be(0), ...be(0)]), await raw(M.eraseArgs(0, 0, 5)), await raw(M.eraseArgs(3, 63, 0)), await raw(M.eraseArgs(1, 1, 0))];
  check("the model's refusals: a short request OP, a wrong confirm OP, DATA 1 TARGET, op 9 OP, CANCEL with a plan id OP, SLOT 63 OP, SAMPLES target 1 OP",
    JSON.stringify(rr) === "[[1,1],[1,1],[1,2],[1,1],[1,1],[1,1],[1,1]]" && !d.mter, JSON.stringify(rr));
  d.on = 1;                                       // an install open (BEGIN/BEGIN2 to END)
  e = await m.erase(4, 0, { confirm: "EVRY" }).catch((x) => x);
  check("an install open: refused OPEN (3), nothing written", e.code === "refused" && e.reason === 3 && !d.mter && d.erWrites === 2, e.message);
  d.on = 0;

  // DATA: the slots' identities, HELD, the plan shown and sent, a +Drive that changed meanwhile
  const img = goodFw();                           // (protocol 6 runs the install checks: a v2 firmware that passes them)
  await m.install(img, 4, "dn2mk2"); d.mtid.set(4, mtidRecord(2, "De-Pattern", "dn2mk2"));
  await m.install(img, 5, "Wishes"); d.mtid.set(5, mtidRecord(3, "w0ts", "Wishes"));
  await m.install(img, 6, "no record");
  sl6(d, 7, v2Header(0x16E8F3F1));
  const ids = await m.identities();
  check("identities: MTID records, a slot without one, stock 1.12 by its image CRC, the empty ones",
    ids.length === 62 && ids[3].number === 2 && ids[4].number === 3 && ids[4].by === "MTID" && ids[5].number === null && ids[6].number === 0 && ids[6].by === "stock 1.12"
    && ids[7].number === null && !ids[7].used, JSON.stringify(ids.slice(3, 8).map((x) => [x.slot, x.number, x.by])));
  let before = d.cmds.filter((c) => c === 12).length;
  e = await m.erase(2, 3, { confirm: "DATA" }).catch((x) => x);
  check("DATA(3) with a Wishes slot identified: HELD, no ERASE sent", e.code === "held" && /slot 5/.test(e.message) && d.cmds.filter((c) => c === 12).length === before, e.message);
  await m.forget(5);
  const plan = await m.erasePlan(2, 3);
  check("DATA(3) after FORGET of the Wishes slot: the plan keeps DPAT's formats for slot 4", JSON.stringify(plan.spans) === JSON.stringify(WISH_OWN) && plan.kept.length === 7 && plan.kept.every((k) => k.slots.join() === "4"));
  r = await m.erase(2, 3, { confirm: "DATA", plan });
  check("DATA(3) scheduled with the plan shown: the request holds its id", d.mter && d.mter.op === 2 && d.mter.target === 3 && d.mter.planId === plan.id && r.planId === plan.id);
  await m.erase(0, 0, { confirm: "STOP" });
  await m.forget(4);                               // the dn2mk2 slot goes: DATA(3) would now erase DPAT's formats too
  before = d.cmds.filter((c) => c === 12).length;
  e = await m.erase(2, 3, { confirm: "DATA", plan }).catch((x) => x);
  check("the +Drive changed since the plan was shown: \"changed\", no ERASE sent", e.code === "changed" && d.cmds.filter((c) => c === 12).length === before && !d.mter, e.message);

  // SLOT: FORGET first
  e = await m.erase(3, 6, { confirm: "SLOT" }).catch((x) => x);
  check("ERASE SLOT 6 while it holds a firmware: refused here (FORGET first)", e.code === "input" && /FORGET/.test(e.message) && !d.mter);
  const inUse = await raw(M.eraseArgs(3, 6, M.planErase(3, 6, { sectors: U }).id));
  check("the receiver: SLOT 6 while it holds a valid header, refused IN_USE (5)", JSON.stringify(inUse) === "[1,5]" && !d.mter, JSON.stringify(inUse));
  await m.forget(6);
  r = await m.erase(3, 6, { confirm: "SLOT" });
  check("ERASE SLOT 6 after FORGET: scheduled, its 16,384 sectors", d.mter.op === 3 && d.mter.target === 6 && r.plan.total === 16384 && r.plan.spans[0][0] === 0x4F0000 && d.mter.planId === handId(3, 6, [[0x4F0000, 0x4F3FFF]], 0));
  await m.erase(0, 0, { confirm: "STOP" });

  // EVERYTHING on the other device size: END and the plan from INFO word 14
  d = model({ proto: 6, sectors: U2 }); m = manager(d, P6);
  r = await m.erase(4, 0, { confirm: "EVRY" });
  check("EVERYTHING on a 61,120,512-sector device: the plan to its END", d.mter.planId === handId(4, 0, [[0x4D8000, 0x5FFBFF], [0x5FFC01, U2 - 1]], 0) && r.plan.total === U2 - 0x4D8000 - 1);

  // a lost reply: ERASE is not sent again; ERASE STATUS shows the request, so it is scheduled. A lost request: "unknown"
  d = model({ proto: 6, drop: (cmd, dd) => cmd === 12 && !dd.dropped && (dd.dropped = 1) }); m = manager(d, P6);
  r = await m.erase(1, 0, { confirm: "SMPL" }).catch((x) => x);
  check("ERASE's reply lost: sent once, ERASE STATUS shows it pending, taken as scheduled", r.planId === d.mter.planId && d.cmds.filter((c) => c === 12).length === 1 && m.logs.some((t) => /reply was lost/.test(t)), m.logs.join(" | "));
  d = model({ proto: 6, lose: (cmd, dd) => cmd === 12 && !dd.lost && (dd.lost = 1) }); m = manager(d, P6);
  e = await m.erase(1, 0, { confirm: "SMPL" }).catch((x) => x);
  check("ERASE's request lost: not sent again, \"unknown\", nothing pending", e.code === "unknown" && !d.mter && d.cmds.filter((c) => c === 12).length === 0, e.message);

  // ERASE STATUS after a power-on (the result stage 1 left)
  d = model({ proto: 6 }); m = manager(d, P6);
  d.result = { outcome: 1, reason: 0, op: 1, target: 0, planId: 0x58C20536, serial: 1, checks: 450, checksPlanned: 450, erased: 38905616, planned: 38905616,
    failing: 0, value: 0, cellsErased: 0, cellsKept: 0, formats: 0, slots: [] };
  s = await m.eraseStatus();
  check("ERASE STATUS after the power-on: DONE, erased = planned, nothing pending", !s.request.present && s.result.present && s.result.outcomeName === "DONE"
    && s.result.sectorsErased === 38905616 && s.result.checksDone === 450 && s.result.planId === 0x58C20536);
  r = await m.erase(4, 0, { confirm: "EVRY" });
  s = await m.eraseStatus();
  check("the next request's serial = the last result's + 1 (how the manager tells its own result)", s.request.serial === 2 && d.mter.serial === 2);
}
function sl6(d, n, hdr) { d.slots.set(n, { hdr, data: new Uint8Array(0) }); }   // a slot written by another tool (its header only)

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
  check("doc: commands 1..14, the module's numbers", cmds.length === 14 && cmds.every(([n, name]) => M.CMD[name] === Number(n)), JSON.stringify(cmds.map((r) => r.slice(0, 2))));
  // the install checks' reasons (2.8): each code's name, the module's
  const reasons = docTable(src, "reasons");
  // (IDENT, 12, protocol 6's identity check: given by the spec owner on 2026-11-28; the doc's table does not list it yet,
  // so it is the one code the module may have beyond the doc's. Once the doc lists it, it is checked as every other row.)
  const extra = Object.keys(M.REASON).filter((k) => !reasons.some(([, name]) => name === k));
  check("doc: the reason codes (2.8), the module's; beyond the doc's rows only IDENT (12, not in the doc yet)", reasons.length >= 11
    && reasons.every(([n, name]) => M.REASON[name] === Number(n)) && extra.every((k) => k === "IDENT"), JSON.stringify({ doc: reasons.map((r) => r.slice(0, 2)), extra }));
  const sts = docTable(src, "status");
  check("doc: statuses 0..5, the module's", sts.length === 6 && sts.every(([n]) => n in M.STATUS) && Object.keys(M.STATUS).length === 6);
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
