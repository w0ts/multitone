/**
 * A fake DN2's sample link (csrc/sampler/link.c and lib.c's answers), as source for a page or node's vm: shared by
 * web_stereo_check.mjs and web_fast_check.mjs.
 */
/** the fake's sample link: STEREO 0 or 1; the library's writer counts 2 bytes a mono frame, 4 a stereo one */
export const LINK = `(stereo) => {
  const le = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255], be = (v) => le(v).reverse();
  const rd = (p, o) => (p[o] | p[o + 1] << 8 | p[o + 2] << 16 | p[o + 3] << 24) >>> 0, rdb = (p, o) => (p[o] << 24 | p[o + 1] << 16 | p[o + 2] << 8 | p[o + 3]) >>> 0;
  const txt = (s, n) => Array.from({ length: n }, (_, i) => s.charCodeAt(i) || 0);
  const d = { state: 2, entries: [], folders: ["INCOMING", "RECORDED"], w: null, begins: [], told: [], image: new Uint8Array(1 << 20), end: 0, asked: [] };
  const width = (f) => (f === 1 || !stereo && f ? 2 : 4);
  const adler = (b) => { let a = 1, h = 0; for (const x of b) { a = (a + x) % 65521; h = (h + a) % 65521; } return (h << 16 | a) >>> 0; };
  d.answer = (cmd, p) => {                                  // -> [status, payload]
    d.asked.push(cmd);
    if (cmd === 1) return [0, [0, 10, ...be(400 << 20), ...be(0), ...be(0), ...be(0), ...be(1)]];
    if (cmd === 2) { d.image.set(p.slice(4), rdb(p, 0)); return [0, []]; }
    if (cmd === 3) return [0, [...be(0), ...be(4), ...be(d.end)]];
    if (cmd === 8) { d.end = rdb(p, 0); return [0, []]; }
    if (cmd === 9) return [0, be(d.end)];
    if (cmd === 10) {
      const o = [...be(0)], fm = [];
      for (let k = p[0]; k < p[0] + 5; k++) {
        const e = d.image.subarray(8 + 16 * k, 24 + 16 * k), n = d.end && k < 128 ? rd(e, 4) : 0;
        o.push(...be(n ? rd(e, 0) - ${0x84000000} : 0), ...be(n), ...(n ? d.image.subarray(2056 + 8 * k, 2064 + 8 * k) : txt("", 8))); fm.push(n ? e[12] : 0);
      }
      return [0, stereo ? [...o, ...fm] : o];
    }
    if (cmd === 16) return [0, [...le(d.state), ...le(2048), ...le(d.entries.length), ...le(1 << 24), ...le(1 << 20), ...le(d.nf || 64)]];
    if (cmd === 17) return [0, [0]];
    if (cmd === 18 && d.full) return [1, []];
    if (cmd === 18) { d.state = 2; d.w = { frames: rd(p, 0), fmt: p[4], folder: p[5], name: String.fromCharCode(...p.slice(10)), data: [] }; d.begins.push(d.w.name + "/" + d.w.fmt); return [0, [...le(d.entries.length), ...le(0)]]; }
    if (cmd === 19) { if (rd(p, 0) !== d.w.data.length || d.w.data.length + p.length - 4 > d.w.frames * width(d.w.fmt)) return [1, []]; d.w.data.push(...p.slice(4)); return [0, le(d.w.data.length)]; }
    if (cmd === 20) { const w = d.w; d.w = null; if (!w || w.data.length !== w.frames * width(w.fmt) || rd(p, 0) !== adler(w.data)) return [1, []]; d.entries.push(w); return [0, le(d.entries.length - 1)]; }
    if (cmd === 21) {
      const k0 = p[0] | p[1] << 8, o = [...le(d.entries.length)], fm = [];
      for (let k = k0; k < k0 + 4; k++) { const e = d.entries[k]; o.push(k & 255, k >> 8, ...le(e ? e.frames : 0), e ? e.folder : 255, ...txt(e ? e.name : "", 24)); fm.push(e ? e.fmt : 0); }
      return [0, stereo ? [...o, ...fm] : o];
    }
    if (cmd === 23) return [0, [0, 1, 2, 3].flatMap((j) => txt(d.folders[p[0] + j] || "", 24))];
    const parent = (f) => (d.parents || [])[f] ?? 255, find = (at, name) => d.folders.findIndex((n, f) => n && n === name && parent(f) === at);
    if (cmd === 30) {                                        // the folder there, else made; refused past NF
      const name = String.fromCharCode(...p.slice(1)), was = d.parents ? find(p[0], name) : -1;
      if (was >= 0) return [0, [was, 0]];
      if (d.folders.length >= (d.nf || 64)) return [1, []];
      d.folders.push(name); if (d.parents) d.parents[d.folders.length - 1] = p[0];
      return [0, [d.folders.length - 1, 0]];
    }
    if (cmd === 77 && d.parents) { const e = d.entries[p[0] | p[1] << 8]; if (!e || !d.folders[p[2]]) return [1, []]; e.folder = p[2]; return [0, []]; }
    if (cmd === 78 && d.parents) { if (p[0] < 2 || find(p[1], d.folders[p[0]]) >= 0) return [1, []]; d.parents[p[0]] = p[1]; return [0, []]; }
    if (cmd === 103 && d.renames) {                         // RENAME (lib.c smp_lib_name_set)
      const k = p[1] | p[2] << 8, name = String.fromCharCode(...p.slice(3));
      if (!name || (p[0] ? k < 2 || !d.folders[k] || find(parent(k), name) >= 0 : !d.entries[k])) return [1, []];
      if (p[0]) d.folders[k] = name; else d.entries[k].name = name;
      return [0, []];
    }
    if (cmd === 104 && d.uses) {                            // USED IN (usedin.c), two samples an answer; the unknown ones come known when told
      const u = d.uses, set = (l) => { const b = Array(16).fill(0); l.forEach((s) => { b[s >> 3] |= 1 << (s & 7); }); return b; };
      if (p[0] === 1) {
        const k = p[1] | p[2] << 8, e = d.entries[k];
        if (!e || rd(p, 3) !== adler(e.data) || !(p[7] & 1)) return [1, []];
        d.told.push([k, rd(p, 7)]); u.unknown = u.unknown.filter((x) => x !== k);
        return [0, []];
      }
      const all = d.entries.flatMap((_, k) => (u.used[k] ? [[k, u.used[k]]] : u.unknown.includes(k) ? [[k, null]] : [])), at = p[1] | p[2] << 8;
      const rest = all.filter(([k]) => k >= at), now = rest.slice(0, 2), next = rest[2] ? rest[2][0] : 0xFFFF;
      return [0, [0, next & 255, next >> 8, ...set(u.known), ...now.flatMap(([k, l]) => (l ? [k & 255, k >> 8, ...set(l)] : [k & 255, k >> 8 | 0x80]))]];
    }
    if (cmd === 31) return [0, [0, ...Array.from({ length: 64 }, (_, f) => (d.parents || [])[f] ?? 255)]];
    if (cmd === 107 && d.free != null) return d.free < 0 ? [3, []] : [0, [...le(d.free), ...le(d.free)]];
    if (cmd === 15 && d.at) { const k = p[0] | p[1] << 8; return d.entries[k] ? [0, [p[0], p[1], ...le(d.at[k] || 0), ...Array(16).fill(0), ...le(d.sectors?.[k] || 0), ...Array(40).fill(0)]] : [1, []]; }
    if (cmd === 11 && d.at) { const s = rd(p, 0); return s === d.badAt ? [1, []] : [0, [...p.slice(0, 5), ...txt(d.disk?.[s] || "", 128)]]; }
    if (cmd === 102 && d.long) {                            // PAGE, D.long: the bytes a reply may have (lib.c lib_page)
      const op = p[0], of = op ? d.folders : d.entries, o = [];
      let k = p[1] | p[2] << 8;
      for (; k < of.length && 5 + o.length + (op ? 35 : 45) <= d.long; k++) {
        const e = of[k], name = op ? e : e && e.name;
        if (!name) continue;
        o.push(...(op ? [k, (d.parents || [])[k] ?? 255] : [k & 255, k >> 8, ...le(e.frames), e.folder, e.fmt]), name.length, ...txt(name, name.length));
      }
      const next = k < of.length ? k : 0xFFFF, n = d.entries.filter(Boolean).length;
      return [0, [op, next & 255, next >> 8, n & 255, n >> 8, ...o]];
    }
    return [2, []];
  };
  return d;
}`;
