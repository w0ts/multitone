// Our samples in backups: read back over Wishes' sample link (F0 00 20 3C 7D 01), sample link 8 (dn2-wishes
// docs/sampler.md, "Reading back (backup)"; docs/project-pools.md; the host reference tools/dn2readback.py).
//   11 READ       u32 sector, u8 quarter -> u32 sector, u8 quarter, 128 bytes (sectors 0x600000 .. the device's end)
//                 2026-12-25: quarter 0x81..0x83 -> that many whole sectors in one reply (an older Wishes refuses it: status 1)
//   14 POOL       u8 op first, echoed: 0 LIST u8 project -> 48 bytes; 1 BEGIN, 2 WRITE, 3 END (PUT); 4 REREAD
//   15 LIB ENTRY  u16 k -> u16 k, the entry's 64 bytes
// Every field is little-endian; status 4 is busy (asked again). `link` is the host's sample link:
// {call(cmd, payload, timeout, tries) -> {payload}, dev: {proto, lib}} (Wishes' window.WishesLink).

/** The link protocol from which the read-back exists (HELLO's protocol byte). */
export const READBACK_PROTO = 8;
/** Why "with samples" is off, short (dn2-wishes main 0.72.1: link 8 merged 2026-11-25, in no released build yet). */
export const NEEDS = "needs Wishes with sample link 8 (not in a release yet)";

const READ = 11, POOL = 14, LIB_ENTRY = 15;
const LIST = 0, PUT_BEGIN = 1, PUT_WRITE = 2, PUT_END = 3;
const QUARTER = 128, IMAGE_SECTOR = 0x600000, DSP_RATE = 48000;
const DATA_OFFSET = 0x1000, NAMES_OFFSET = 0x808, NAME_BYTES = 8, SLOTS = 128;
const META_MAGIC = 0x54454D53, META_SLOTS_AT = 12 + 64 * 32, META_SLOT_BYTES = 40, META_NAME_BYTES = 36;
const L_META_AT = 10, META_ROOM = 0x2000, FMT_I16 = 1, FMT_ST = 2;
/** bytes a frame of a sample's format (0 float32, 1 int16, 2 int16 left and right) */
const frameBytes = (fmt) => (fmt === FMT_I16 ? 2 : 4);
/** library entries that are no single sample (spec/sample-library.md 4): a multi-sample in one piece, a firmware's own tables;
 *  their length is in bytes */
const FMT_MULTI = 0x4D, FMT_PRIVATE = 0x50, TABLES = 0x5000;
const LIST_SECTORS = [10, 26, 218];
const POOL_KEYS = ["project", "flags", "listFlags", "copy", "sector", "sectors", "seq", "generation", "owner",
  "bankSector", "bankSectors", "imageSector", "imageSectors", "poolDdr", "dataOffset"];

const le32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const put32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
const f32 = (b, i) => new DataView(b.buffer, b.byteOffset + i, 4).getFloat32(0, true);
// the page's worker timers when MultitoneFw is loaded (a hidden tab keeps pace), else the plain ones
const sleep = (ms) => new Promise((r) => (globalThis.MultitoneFw?.timers ? globalThis.MultitoneFw.timers().setTimeout(r, ms) : setTimeout(r, ms)));

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
/** zlib's CRC-32 */
export function crc32(b) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
/** zlib's adler-32 */
export function adler32(b) {
  let a = 1, s = 0;
  for (let i = 0; i < b.length; i++) { a = (a + b[i]) % 65521; s = (s + a) % 65521; }
  return ((s << 16) | a) >>> 0;
}

/** why the read-back cannot run on this link, or "" */
export function readbackMissing(link) {
  if (!link?.dev) return "the sample link is not connected (Connect above)";
  if (!(link.dev.proto >= READBACK_PROTO)) return NEEDS;
  return "";
}

/** one call, asked again while the DN2 answers busy (status 4) */
async function call(link, cmd, payload, { timeout = 3000, busyTries = 40 } = {}) {
  for (let k = 0; ; k++) {
    try {
      const r = await link.call(cmd, payload, timeout, 3);
      return r.payload instanceof Uint8Array ? r.payload : Uint8Array.from(r.payload || []);
    } catch (e) {
      if (!/: 4$|busy/.test(String(e && e.message)) || k >= busyTries) throw e;
      await sleep(250);
    }
  }
}

export async function readSector(link, sector) {
  const out = new Uint8Array(512);
  for (let q = 0; q < 4; q++) {
    const r = await call(link, READ, [...put32(sector), q]);
    if (r.length !== 5 + QUARTER || le32(r, 0) !== sector || r[4] !== q) throw new Error(`READ ${sector}.${q}: a reply that is not its quarter`);
    out.set(r.subarray(5), QUARTER * q);
  }
  return out;
}
const MANY = 3, quartersOnly = new WeakSet();                 // (the connections whose firmware refused whole sectors)
/** N whole sectors from SECTOR in one reply, or null: this firmware has quarters only */
async function readWhole(link, sector, n) {
  let r;
  try { r = await call(link, READ, [...put32(sector), 0x80 + n]); } catch (e) {
    if (!/: refused$/.test(String(e && e.message))) throw e;
    quartersOnly.add(link.dev);
    return null;
  }
  if (r.length !== 5 + 512 * n || le32(r, 0) !== sector || r[4] !== 0x80 + n) throw new Error(`READ ${sector}+${n}: a reply that is not its sectors`);
  return r.subarray(5);
}
// Fast reads (2026-12-28, the User: fast mode for the big things, samples read back). While withFastReads runs, a read of
// FAST_SECTORS or more goes as USB blocks (fastlink.js read; a send this way is 40 times MIDI's speed; a read has no measured speed on a DN2 yet); a drop (the cable, the computer's
// sleep, the DN2 out of the mode, a stuck pipe) is connected again with REOPEN, the same read first; after three drops in a
// row without a read done, ASK says so: yes tries again, no reads the rest by MIDI. The caller opened FAST outside any job
// that holds the engine (the DN2 refuses the switch then); readfast.js does it all.
export const FAST_SECTORS = 128;
let fastNow = null;
/** FN() with FAST's reads -> {result, note}: NOTE says why the rest went by MIDI, or "". FAST is closed at the end */
export async function withFastReads(fast, fn, { reopen = async () => ({ why: "it cannot be turned on again here" }), say = () => {}, ask = async () => false } = {}) {
  const prev = fastNow, mine = { fast, reopen, say, ask, drops: 0, note: "" };
  fastNow = mine;
  try { return { result: await fn(), note: mine.note }; } finally {
    fastNow = prev;
    await mine.fast?.close?.().catch(() => {});
  }
}

/** COUNT sectors by fast transfer, or null: none now (read them by MIDI) */
async function fastSectors(first, count, progress) {
  const f = fastNow;
  while (f?.fast?.read) {
    try {
      const got = await f.fast.read(first, count, { progress: (b) => progress(Math.floor(b / 512), count) });
      if (!got) { f.note = "this firmware reads back by MIDI only"; f.fast = { close: f.fast.close }; return null; }
      f.drops = 0;
      progress(count, count);
      return got;
    } catch (e) {
      if (!e?.lost) throw e;
      await f.fast.close?.().catch(() => {});
      f.fast = null;
      let why = String(e?.message || e);
      for (let again = ++f.drops < 3; ; again = true) {
        if (again) {
          f.say(`Fast transfer stopped (${why}): connecting to the DN2 again…`);
          const next = await f.reopen();
          if (next?.read) { f.fast = next; break; }
          why = next?.why || why;
        }
        if (!(await f.ask([`Fast transfer stopped: ${why}.`, "Turn it on again and read the rest? Check first that the DN2 is on and connected.",
          "Cancel reads the rest by MIDI, which is much slower."]))) { f.note = `fast transfer stopped (${why}): the rest read by MIDI`; return null; }
        f.drops = 0;
      }
    }
  }
  return null;
}

export async function readSectors(link, first, count, progress = () => {}) {
  if (fastNow?.fast?.read && count >= FAST_SECTORS) {
    const got = await fastSectors(first, count, progress);
    if (got) return got;
  }
  const out = new Uint8Array(512 * count);
  for (let k = 0; k < count;) {
    const n = Math.min(MANY, count - k), whole = quartersOnly.has(link.dev) ? null : await readWhole(link, first + k, n);
    out.set(whole || await readSector(link, first + k), 512 * k);
    k += whole ? n : 1;
    progress(k, count);
  }
  return out;
}

/** POOL LIST: project 0..127, 128 the legacy list, 255 the pool loaded now */
export async function poolInfo(link, project) {
  const r = await call(link, POOL, [LIST, project]);
  if (r.length !== 49 || r[0] !== LIST) throw new Error(`POOL LIST: a reply of ${r.length} bytes`);
  const v = [r[1], r[2], r[3], r[4]];
  for (let i = 0; i < 11; i++) v.push(le32(r, 5 + 4 * i));
  const d = Object.fromEntries(POOL_KEYS.map((k, i) => [k, v[i]]));
  d.owner = d.owner >= 0x80000000 ? d.owner - 0x100000000 : d.owner;
  return d;
}

/** the samples a directory page names (slots with frames); long names from the meta block */
export function slotsOf(dirpage, meta = null) {
  const out = [];
  const useMeta = !!meta && meta.length >= META_SLOTS_AT && le32(meta, 0) === META_MAGIC;
  for (let k = 0; k < SLOTS; k++) {
    const at = 8 + 16 * k, addr = le32(dirpage, at), frames = le32(dirpage, at + 4), fw = le32(dirpage, at + 12);
    if (!frames || !addr) continue;
    const text = (b, o, n) => { let s = ""; for (let i = 0; i < n && b[o + i]; i++) s += String.fromCharCode(b[o + i]); return s; };
    let name = text(dirpage, NAMES_OFFSET + NAME_BYTES * k, NAME_BYTES);
    if (useMeta) name = text(meta, META_SLOTS_AT + META_SLOT_BYTES * k + 4, META_NAME_BYTES) || name;
    out.push({ slot: k, addr, frames, rate: f32(dirpage, at + 8), fmt: fw & 255, slices: (fw >>> 8) & 255, name });
  }
  return out;
}

/** a WAV at the sample's own rate: 16-bit PCM mono (format 1) or stereo (2, left first), or 32-bit float mono (0) */
export function wavBytes(frames, fmt, rateRatio) {
  const rate = Math.max(1, Math.round(rateRatio * DSP_RATE)), pcm = fmt === FMT_I16 || fmt === FMT_ST;
  const width = frameBytes(fmt), tag = pcm ? 1 : 3, ch = fmt === FMT_ST ? 2 : 1;
  const body = frames.length & 1 ? [...frames, 0] : frames;
  const u16 = (v) => [v & 255, (v >>> 8) & 255];
  const fmtChunk = [...u16(tag), ...u16(ch), ...put32(rate), ...put32(rate * width), ...u16(width), ...u16(8 * width / ch)];
  const head = [..."RIFF"].map((c) => c.charCodeAt(0)).concat(put32(4 + 8 + fmtChunk.length + 8 + body.length),
    [..."WAVEfmt "].map((c) => c.charCodeAt(0)), put32(fmtChunk.length), fmtChunk, [..."data"].map((c) => c.charCodeAt(0)), put32(frames.length));
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0); out.set(body, head.length);
  return out;
}

const safeName = (s) => (s.replace(/[^A-Za-z0-9 \-_.]/g, "_").trim() || "SAMPLE");
const pad3 = (n) => String(n).padStart(3, "0");

/** a slot's frames, read from the pool image (its byte 0 is sector IMAGE_SECTOR + 1) */
async function imageFrames(link, slot, ddr) {
  const off = slot.addr - ddr, n = slot.frames * frameBytes(slot.fmt);
  const first = IMAGE_SECTOR + 1 + Math.floor(off / 512), count = Math.ceil((off % 512 + n) / 512);
  return (await readSectors(link, first, count)).slice(off % 512, off % 512 + n);
}

/** one project's list (its sectors exactly) and the samples it names, under PREFIX */
async function listAndSamples(link, info, prefix, say, seen = null) {
  const raw = await readSectors(link, info.sector, info.sectors, (k, n) => say(`project ${info.project}: list sector ${k}/${n}`));
  const dirpage = raw.subarray(1024, 1024 + DATA_OFFSET);
  const meta = info.listFlags & 1 ? raw.subarray(512 * L_META_AT, 512 * L_META_AT + META_ROOM) : null;
  const files = [{ path: `${prefix}list.bin`, bytes: raw }];
  const samples = [];
  for (const s of slotsOf(dirpage, meta)) {
    const file = `${pad3(s.slot + 1)} ${safeName(s.name)}.wav`;
    samples.push({ ...s, file });
    if (seen && seen.has(s.addr)) continue;
    seen?.add(s.addr);
    say(`Samples, project ${info.project}: ${s.name}`);
    files.push({ path: `${prefix}${file}`, bytes: wavBytes(await imageFrames(link, s, info.poolDdr), s.fmt, s.rate) });
  }
  files.push({ path: `${prefix}pool.json`, bytes: new TextEncoder().encode(JSON.stringify({ project: info.project, info, samples }, null, 1)) });
  return files;
}

/** A project's samples: {files: [{path, bytes}], missing: "" | why they were left out}. SLOT is 1-based. */
export async function projectSamples(link, slot, say = () => {}) {
  const missing = readbackMissing(link);
  if (missing) return { files: [], missing };
  const info = await poolInfo(link, slot - 1);
  if (!info.sectors) return { files: [], missing: `project ${slot}: no sample list` };
  return { files: await listAndSamples(link, info, "wishes/", say), missing: "" };
}

const ascii = (b, at) => String.fromCharCode(...b.subarray(at, at + 4));
/** the tables Digiwerk keeps in the library as one entry (its superblock at the first sector, again 8 later); not read: yes */
async function tablesAt(link, start) {
  try { return ascii(await readSector(link, start), 0) === "DWS5" || ascii(await readSector(link, start + 8), 0) === "DWS5"; } catch { return true; }
}

/** Every project's own list and its samples, and the library's samples (as the page read the library), for a full
 *  backup: {files, missing}. A library entry without a sum is read back unchecked and named in MISSING; another firmware's own
 *  tables are left out; a multi-sample goes in as it lies (.dwm1) */
export async function allSamples(link, say = () => {}, progress = () => {}, stopped = () => false) {
  const missing = readbackMissing(link);
  if (missing) return { files: [], missing };
  const files = [], notes = [], seen = new Set(), unsummed = [];
  let theirs = 0;
  // counted (the User, 2026-11-28: the bar stood at 100 % through this phase): the 128 projects, then the library's samples
  const libRows = link.dev?.lib?.rows || [];
  const total = 128 + libRows.length;
  for (let p = 0; p < 128; p++) {
    if (stopped()) { notes.push("stopped: the rest of the samples left out"); return { files, missing: notes.join("; ") }; }
    progress(p, total);
    const info = await poolInfo(link, p);
    if (!(info.flags & 2) || !info.sectors) continue;
    files.push(...await listAndSamples(link, info, `wishes/projects/${pad3(p + 1)}/`, say, seen));
  }
  const rows = link.dev?.lib?.rows;
  if (!rows) notes.push("the library was not read (Connect above): its samples left out");
  for (const [i, e] of (rows || []).entries()) {
    if (stopped()) { notes.push("stopped: the rest of the library's samples left out"); break; }
    progress(128 + i, total);
    const r = await call(link, LIB_ENTRY, [e.k & 255, e.k >> 8]);
    if (r.length !== 66) throw new Error(`ENTRY ${e.k}: a reply of ${r.length} bytes`);
    const x = r.subarray(2), start = le32(x, 0), frames = le32(x, 4), fmt = x[12], sum = le32(x, 16);
    const known = fmt <= FMT_ST, n = known ? frames * frameBytes(fmt) : fmt === FMT_MULTI ? frames : le32(x, 20) * 512;
    if (fmt === FMT_PRIVATE || (le32(x, 20) === TABLES && await tablesAt(link, start))) { theirs++; continue; }
    say(`Samples, +Drive library: ${e.name} (${i + 1} of ${rows.length})`);
    const data = (await readSectors(link, start, Math.ceil(n / 512))).slice(0, n);
    if (!sum) unsummed.push(e.name);                          // 0: not computed yet (Digiwerk enters a sample first)
    else if ((known || fmt === FMT_MULTI) && adler32(data) !== sum) throw new Error(`library sample ${e.k}: the frames read back do not match its check`);
    const multi = fmt === FMT_MULTI || (fmt === FMT_I16 && ascii(data, 0) === "DWM1"), path = `wishes/library/${String(e.k).padStart(5, "0")} ${safeName(e.name)}`;
    files.push(multi || !known ? { path: `${path}.${multi ? "dwm1" : `format${fmt}`}`, bytes: data } : { path: `${path}.wav`, bytes: wavBytes(data, fmt, f32(x, 8)) });
  }
  if (theirs) notes.push("another firmware's own tables are not backed up: only that firmware can");
  if (unsummed.length) notes.push(`${unsummed.length} library sample(s) backed up without a check, their firmware has not computed one yet: ${unsummed.slice(0, 5).join(", ")}${unsummed.length > 5 ? ", ..." : ""}`);
  return { files, missing: notes.join("; ") };
}

/** a list file's length check: 10, 26 or 218 sectors */
export function listProblem(bytes) {
  return LIST_SECTORS.includes(bytes.length / 512) ? "" : `a list of ${bytes.length} B: not 10, 26 or 218 sectors`;
}

/** Puts a project's list (wishes/list.bin from its .wishesprj.zip) back into SLOT (1-based), through POOL PUT: BEGIN
 *  (length, CRC-32), WRITE in order, END; the DN2 writes the header last. The caller has DNX writing on and the
 *  user's yes. -> {seq, copy} */
export async function restoreProjectSamples(link, slot, samples, say = () => {}) {
  const missing = readbackMissing(link);
  if (missing) throw new Error(missing);
  const list = samples.find((s) => s.path === "wishes/list.bin");
  if (!list) throw new Error("no wishes/list.bin in the file");
  const bytes = list.bytes instanceof Uint8Array ? list.bytes : Uint8Array.from(list.bytes);
  const bad = listProblem(bytes);
  if (bad) throw new Error(bad);
  await call(link, POOL, [PUT_BEGIN, slot - 1, ...put32(bytes.length), ...put32(crc32(bytes))]);
  for (let o = 0; o < bytes.length; o += 512) {
    const piece = bytes.subarray(o, o + 512);
    const r = await call(link, POOL, [PUT_WRITE, ...put32(o), ...piece]);
    if (le32(r, 1) !== o + piece.length) throw new Error(`PUT WRITE at ${o}: the DN2 wants ${le32(r, 1)} next`);
    say(`project ${slot}: list ${o + piece.length} of ${bytes.length} B`);
  }
  const r = await call(link, POOL, [PUT_END], { timeout: 10000 });
  return { seq: le32(r, 1), copy: r[5] };
}
