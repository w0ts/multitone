/**
 * The manager's sample read-back (site/manager/samplesback.js) against a fake DN2 that answers Wishes' sample link 8
 * as dn2-wishes' test/test_linkread.py FakeDN2 does (READ, POOL LIST / PUT, LIB ENTRY; little-endian; status 4 busy).
 * Nothing here opens a MIDI port.
 *
 *   node scripts/web_samplesback_check.mjs
 *
 * Prints one JSON report and exits 1 if a check fails.
 */
import * as S from "../site/manager/samplesback.js";

const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
const DDR = 0x84000000, END = 0x3A00000;
const le = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
const rd = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** test_linkread.py's FakeDN2, in JS; link.call rejects as Wishes' page does ("command N: <status>") */
function fakeDN2({ proto = 8 } = {}) {
  const d = { disk: new Map(), lists: new Map(), entries: new Map(), busy: 0, put: null, calls: 0, puts: [] };
  d.sec = (s) => d.disk.get(s) || new Uint8Array(512);
  d.place = (sector, data) => {
    const n = Math.ceil(data.length / 512);
    for (let k = 0; k < n; k++) { const s = new Uint8Array(512); s.set(data.subarray(512 * k, 512 * k + 512)); d.disk.set(sector + k, s); }
  };
  function pool(p) {
    const op = p[0];
    if (op === 0) {
      const proj = p[1], o = new Uint8Array(48);
      o[0] = proj;
      if (d.lists.has(proj)) {
        const [s, n, fl, seq] = d.lists.get(proj);
        o[1] = 3; o[2] = fl;
        o.set([...le(s), ...le(n), ...le(seq)], 4);
      }
      o.set([...le(4), ...le(0), ...le(0), ...le(0x600000)], 20);
      o.set([...le(100), ...le(DDR), ...le(0x1000)], 36);
      return [0, [0, ...o]];
    }
    if (op === 1) { d.put = { proj: p[1], n: rd(p, 2), crc: rd(p, 6), data: [] }; return [0, [1]]; }
    if (op === 2) {
      const at = rd(p, 1);
      if (at !== d.put.data.length) return [1, [2, ...le(d.put.data.length)]];
      d.put.data.push(...p.subarray(5));
      return [0, [2, ...le(d.put.data.length)]];
    }
    if (op === 3) {
      const data = Uint8Array.from(d.put.data);
      if (data.length !== d.put.n || S.crc32(data) !== d.put.crc) return [1, [3, 0, 0, 0, 0, 0]];
      d.puts.push({ proj: d.put.proj, data });
      return [0, [3, ...le(9), 1]];
    }
    return [1, [op]];
  }
  function answer(cmd, p) {
    if (cmd === 11) {
      const s = rd(p, 0), q = p[4], head = [...le(s), q];
      const many = d.long && q > 0x80 && q <= 0x83 ? q - 0x80 : 0;
      if ((q > 3 && !many) || s < 0x600000 || s + (many || 1) > END) return [1, head];
      if (d.busy > 0) { d.busy--; return [4, head]; }
      if (many) return [0, [...head, ...Array.from({ length: many }, (_, j) => [...d.sec(s + j)]).flat()]];
      return [0, [...head, ...d.sec(s).subarray(128 * q, 128 * q + 128)]];
    }
    if (cmd === 14) return pool(p);
    if (cmd === 15) {
      const k = p[0] | (p[1] << 8);
      return d.entries.has(k) ? [0, [p[0], p[1], ...d.entries.get(k)]] : [1, [p[0], p[1]]];
    }
    return [2, []];
  }
  d.link = {
    dev: { proto, lib: null },
    call: async (cmd, payload) => {
      d.calls++;
      const [st, r] = answer(cmd, Uint8Array.from(payload));
      if (st) throw new Error(`command ${cmd}: ${["ok", "refused", "unknown command", "the +Drive refused the write"][st] || st}`);
      return { status: 0, payload: Uint8Array.from(r) };
    },
  };
  return d;
}

/** test_linkread.py's a_pool: an image directory naming samples at 64-byte steps, their frames in the image */
function aPool(d, names, framesList, atOff = 0x1000) {
  const dir = new Uint8Array(0x1000), dv = new DataView(dir.buffer);
  dir.set([...le(0x31504D53), ...le(names.length)], 0);
  let off = atOff;
  names.forEach((nm, k) => {
    const fr = framesList[k];
    dv.setUint32(8 + 16 * k, DDR + off, true); dv.setUint32(12 + 16 * k, fr.length / 2, true);
    dv.setFloat32(16 + 16 * k, 0.5, true); dv.setUint32(20 + 16 * k, 1, true);
    dir.set([...nm].map((c) => c.charCodeAt(0)), 0x808 + 8 * k);
    const sec = 0x600001 + Math.floor(off / 512), count = Math.ceil((off % 512 + fr.length) / 512);
    const old = new Uint8Array(512 * count);
    for (let j = 0; j < count; j++) old.set(d.sec(sec + j), 512 * j);
    old.set(fr, off % 512);
    d.place(sec, old);
    off += fr.length + ((64 - fr.length % 64) % 64) + 64;
  });
  return dir;
}
const rand = (n, seed) => { const b = new Uint8Array(n); let x = seed; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; b[i] = x >>> 16; } return b; };

try {
  let d = fakeDN2();
  const s0 = rand(512, 1);
  d.place(0x600010, s0);
  check("READ: four quarters joined into the sector", same(await S.readSector(d.link, 0x600010), s0));
  check("READ: below 0x600000 refused", await S.readSector(d.link, 0x5FFFFF).then(() => false, () => true));
  d.busy = 2;
  check("READ: busy (status 4) asked again", same(await S.readSector(d.link, 0x600010), s0));

  // whole sectors, and quarters on a firmware without them
  const long = rand(512 * 20, 9), counts = [];
  for (const on of [true, false]) {
    const f = fakeDN2();
    f.long = on; f.place(0x600020, long); f.busy = 1;
    check(`20 sectors ${on ? "three a reply" : "by quarters, whole ones refused once"}: their bytes`, same(await S.readSectors(f.link, 0x600020, 20), long));
    counts.push(f.calls);
  }
  check("a tenth of the questions", counts[0] === 8 && counts[1] === 82, String(counts));

  // project 7's list: header, sums, the directory page (sectors 2..9), as POOL LIST names it
  const frames = [rand(1000, 3), rand(3000, 4)];
  const dir = aPool(d, ["KICK", "SNARE"], frames);
  const list = new Uint8Array(512 * 10);
  list.set([0x44, 0x4E, 0x32, 0x4B], 0);                 // 'DN2K' (the fake does not check it)
  list.set(dir, 1024);
  d.place(0x6D0000, list);
  d.lists.set(7, [0x6D0000, 10, 0, 5]);
  const info = await S.poolInfo(d.link, 7);
  check("POOL LIST: the 48 bytes parsed", info.sector === 0x6D0000 && info.sectors === 10 && info.seq === 5 && info.owner === 4 && info.poolDdr === DDR, JSON.stringify(info));
  const got = await S.projectSamples(d.link, 8, () => {});
  const byPath = Object.fromEntries(got.files.map((f) => [f.path, f.bytes]));
  check("project 8 (list 7): list.bin is its sectors exactly", same(byPath["wishes/list.bin"], list));
  const wav = byPath["wishes/001 KICK.wav"], wav2 = byPath["wishes/002 SNARE.wav"];
  check("its samples: one WAV each, the image's frames", wav && same(wav.subarray(44), frames[0]) && wav2 && same(wav2.subarray(44), frames[1]),
    Object.keys(byPath).join(", "));
  check("the WAV: 16-bit mono at 24 kHz (rate 0.5)", wav && rd(wav, 24) === 24000 && wav[22] === 1 && wav[34] === 16);
  check("pool.json names both", JSON.parse(new TextDecoder().decode(byPath["wishes/pool.json"])).samples.length === 2);
  check("a project with no list: said, nothing read", (await S.projectSamples(d.link, 1)).missing === "project 1: no sample list");

  // the library: entries from the page's own reading (dev.lib.rows), checked against their adler-32
  const lib = rand(2000, 9);
  d.place(0x900000, lib);
  const e = new Uint8Array(64), ev = new DataView(e.buffer);
  ev.setUint32(0, 0x900000, true); ev.setUint32(4, 1000, true); ev.setFloat32(8, 1, true); e[12] = 1; ev.setUint32(16, S.adler32(lib), true);
  d.entries.set(3, e);
  d.lists.set(7, [0x6D0000, 10, 0, 5]);
  d.link.dev.lib = { rows: [{ k: 3, frames: 1000, name: "HAT" }] };
  // project 7's own list: flags & 2 (the fake answers flags 3)
  const all = await S.allSamples(d.link, () => {});
  const allPaths = all.files.map((f) => f.path);
  check("full backup: every project's own list and samples, and the library", allPaths.includes("wishes/projects/008/list.bin") && allPaths.includes("wishes/projects/008/001 KICK.wav")
    && allPaths.includes("wishes/library/00003 HAT.wav") && all.missing === "", allPaths.join(", "));
  d.entries.get(3)[16] ^= 1;
  check("full backup: a library sample whose check differs stops it", await S.allSamples(d.link).then(() => false, (x) => /do not match/.test(x.message)));

  // PUT: in order, CRC, the length rule
  d = fakeDN2();
  const r = await S.restoreProjectSamples(d.link, 3, [{ path: "wishes/list.bin", bytes: list }]);
  check("PUT: the list sent in order into project 3 (list 2), the DN2's sequence and copy back", r.seq === 9 && r.copy === 1 && d.puts.length === 1 && d.puts[0].proj === 2 && same(d.puts[0].data, list));
  const n0 = d.link.calls;
  check("PUT: a list that is not 10, 26 or 218 sectors is refused before any message",
    await S.restoreProjectSamples(d.link, 3, [{ path: "wishes/list.bin", bytes: new Uint8Array(512 * 11) }]).then(() => false, () => d.link.calls === n0));
  // the link's version
  check("link 7: with samples is off, said shortly", S.readbackMissing(fakeDN2({ proto: 7 }).link) === S.NEEDS && /link 8/.test(S.NEEDS));
  check("no link: said", /not connected/.test(S.readbackMissing(null)));
  check("CRC-32 and adler-32 are zlib's", S.crc32(Uint8Array.from("123456789", (c) => c.charCodeAt(0))) === 0xCBF43926 && S.adler32(Uint8Array.from("Wikipedia", (c) => c.charCodeAt(0))) === 0x11E60398);
} catch (e) {
  check("the run", false, e && e.stack || e);
}
console.log(JSON.stringify({ checks }, null, 1));
process.exit(checks.some((c) => !c.ok) ? 1 : 0);
