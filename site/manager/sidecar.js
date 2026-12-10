// The sample sidecar (format MTSP, spec/sample-sidecar.md 4; the Python reference is conformance/mtkit/sidecar.py):
// which samples a saved project uses, one place per project slot, read with 7D 03 SIDECAR (16, fw.sidecar). This module
// parses and checks one (its header, its entries, its CRC: the host's check, 6.1) and answers "used in": for a sample,
// the projects whose current sidecar lists it, and the projects that cannot tell (none, stale, broken, PENDING).

export const STATE = { CURRENT: 0, NONE: 1, STALE: 2, EMPTY: 3, BAD: 4 };
export const FLAGS = { POOLS: 0x01, ENGINES: 0x02, REFS: 0x04, PENDING: 0x08, MORE: 0x10 };
export const ENTRY = { POOL: 0x01, DIRECT: 0x02, REFERENCED: 0x04, NOHASH: 0x08, NOTPCM16: 0x10, LIBRARY: 0x20 };
const MAGIC = 0x4d545350;              // 'MTSP'
const H = 64, E = 32, NMAX = 768, LMAX = 64 * 512;

const be16 = (b, i) => (b[i] << 8) | b[i + 1];
const be32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const cstr = (b, at, max) => { let s = ""; for (let c = 0; c < max && b[at + c]; c++) s += String.fromCharCode(b[at + c]); return s; };

let table = null;
export function crc32(b, end = b.length) {
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  }
  let c = 0xffffffff;
  for (let i = 0; i < end; i++) c = table[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** a sidecar's bytes (all of them) -> {tie, writer, flags, version, pid, saves, n, place, entries: [{hash, size, flags,
 *  channels, where, name}]}, or {error} when it does not read (layout, lengths, its CRC) */
export function parse(b) {
  if (!b || b.length < H + 4) return { error: "too short" };
  if (be32(b, 0) !== MAGIC) return { error: "no MTSP" };
  const layout = be16(b, 4), h = be16(b, 6), len = be32(b, 8), n = be16(b, 36), e = be16(b, 38);
  if (!layout || h < H || e < E || n > NMAX || len !== h + n * e + 4 || len > LMAX) return { error: "its header does not read" };
  if (b.length < len) return { error: `${b.length} of ${len} bytes` };
  if (be32(b, len - 4) !== crc32(b, len - 4)) return { error: "its CRC fails" };
  const entries = [];
  for (let k = 0, at = h; k < n; k++, at += e)
    entries.push({ hash: be32(b, at), size: be32(b, at + 4), flags: b[at + 8], channels: b[at + 9], where: be16(b, at + 10), name: cstr(b, at + 12, 20) });
  return { tie: be32(b, 12), writer: be16(b, 16), flags: be16(b, 18), version: be32(b, 20), pid: b.slice(24, 32),
    saves: be32(b, 32), n, place: b[40], entries };
}

/** every place through FW (fw.sidecar) -> [{place, state, sidecar | null, error}], PROGRESS(done, total) after each;
 *  null when the receiver has no SIDECAR (an older firmware) */
export async function readAll(fw, progress = () => {}, places = 129) {
  const out = [];
  for (let p = 0; p < places; p++) {
    progress(p, places);
    const r = await fw.sidecar(p);
    if (r.state === null) return null;
    const sc = r.bytes ? parse(r.bytes) : null;
    out.push({ place: p, state: r.state, sidecar: sc && !sc.error ? sc : null, error: sc?.error || null });
  }
  progress(places, places);
  return out;
}

/** the projects (READ: readAll's) that use the sample of identity (HASH, SIZE): {used: [place], unknown: [place]}.
 *  Unknown: a project whose sidecar is none, stale, broken, or PENDING without the sample (it may be one of the missing) */
export function usedIn(read, hash, size) {
  const used = [], unknown = [];
  for (const r of read) {
    if (r.state === STATE.EMPTY) continue;
    const sc = r.state === STATE.CURRENT ? r.sidecar : null;
    if (!sc) { unknown.push(r.place); continue; }
    if (sc.entries.some((x) => x.hash === hash >>> 0 && x.size === size >>> 0)) used.push(r.place);
    else if (sc.flags & FLAGS.PENDING) unknown.push(r.place);
  }
  return { used, unknown };
}

/** as usedIn, for a sample whose identity is not known here (a +Drive library entry: the DN2 keeps it): the entries
 *  from the library (flag LIBRARY) with this NAME and SIZE. A match by name and size, not by identity */
export function usedInByName(read, name, size) {
  const used = [], unknown = [];
  for (const r of read) {
    if (r.state === STATE.EMPTY) continue;
    const sc = r.state === STATE.CURRENT ? r.sidecar : null;
    if (!sc) { unknown.push(r.place); continue; }
    if (sc.entries.some((x) => (x.flags & ENTRY.LIBRARY) && x.name === name.slice(0, 20) && x.size === size >>> 0)) used.push(r.place);
    else if (sc.flags & FLAGS.PENDING) unknown.push(r.place);
  }
  return { used, unknown };
}
