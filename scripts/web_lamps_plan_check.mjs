/**
 * The shared lamp installer (site/multitone-lamps.js) in node, no browser, no port: its sample-link client against a model
 * of Wishes' firmware (LAMPS STATUS 84, LAMP ORDER 85, the library's BEGIN / WRITE / END 18 / 19 / 20 and DELETE 22, as
 * dn2-wishes' csrc/sampler/lamps.c and lib.c answer them, framed as 7D 01 SysEx), and its pure plan / orders / verify.
 *
 *   node scripts/web_lamps_plan_check.mjs
 *
 * Checks: a key that is not the release's refuses before anything is sent; entries changed since the power-on refuse
 * (restart first); ours are always deleted and sent again, every one; dead lamps not ours are asked one by one and
 * only a yes deletes; a library short of room asks for the user's live lamps and sends nothing when they say no; the
 * bytes the device gets are the files'; LAMP ORDER puts ours first, the user's after them in their own order; an
 * unfinished send leaves no entry (END last) and the next BEGIN starts again; verify names every lamp's state.
 * (Wishes 2.0, lamp ABI 1.0) an ABI lamp file (format 2, key 0, the ABI at +40) reads with its ABI; a release of ABI lamps
 * goes to a Wishes of the same lamp ABI (exactly: the User, 2026-12-25, "refuse. wrong abi"), whatever its base key, and
 * is refused by another unless it is for another slot's Wishes (plan's other); (2026-12-25, several Wishes versions) a
 * lamp of another ABI (state 10) is kept and never asked about, the same id of another ABI is not replaced, a full
 * library may ask about it; verify matches by ABI; byAbi / groups / releaseFor: which Wishes version needs which ABI.
 * Prints one JSON report and exits 1 if a check fails.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const M = require(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "site", "multitone-lamps.js"));
const L = M.DN2Lamps;
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });

const KEY = 0x89e6be3e, OLD = 0x8a423132;
const le16 = (p, o) => p[o] | p[o + 1] << 8;
const le32 = (p, o) => (p[o] | p[o + 1] << 8 | p[o + 2] << 16 | p[o + 3] << 24) >>> 0;

const abiWord = (a) => { const [x, y] = a.split(".").map(Number); return (x << 16 | y) >>> 0; };

/** a status record (lamps.c's 48 bytes; ABI: 52, the lamp ABI it needs at +48) */
function rec({ k, state = 0, genies = 1, gin = 1, order = 0, id, name = id.toUpperCase(), key = KEY, bytes = 100, abi = null }) {
  const p = new Uint8Array(abi ? 52 : 48), dv = new DataView(p.buffer);
  if (abi) dv.setUint32(48, abiWord(abi), true);
  dv.setUint16(0, k, true); p[2] = state; p[3] = genies; p[4] = gin; dv.setUint16(8, 1, true); dv.setUint32(12, order, true);
  [...id].forEach((c, i) => { p[16 + i] = c.charCodeAt(0); }); [...name].slice(0, 12).forEach((c, i) => { p[24 + i] = c.charCodeAt(0); });
  dv.setUint32(36, key, true); dv.setUint32(40, bytes, true);
  return p;
}

/** the firmware's side of the link: LIB_LAMPS_MAX 32; entries written at END; DROP: drop the reply to the Nth WRITE */
function device(lamps, { key = KEY, now = null, abi = "0.22" } = {}) {
  const st = { lamps, now: now ?? lamps.length, entries: lamps.length, open: null, next: 900, written: {}, orders: {},
    deleted: [], drop: -1, writes: 0 };
  let link;
  const reply = (seq, cmd, status, payload = []) => {
    const body = [(seq >> 8) & 255, seq & 255, cmd | 0x80, status, ...payload], out = [];
    for (let i = 0; i < body.length; i += 7) {
      const g = body.slice(i, i + 7); let h = 0;
      g.forEach((b, j) => { if (b & 0x80) h |= 1 << (6 - j); });
      out.push(h, ...g.map((b) => b & 0x7F));
    }
    const sx = [0xF0, 0x00, 0x20, 0x3C, 0x7D, 0x01, ...out, 0xF7];
    queueMicrotask(() => link.receive(sx));
  };
  const u32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
  function send(bytes) {
    const r = M.parseReply(bytes);            // a request has the reply's frame: seq, cmd, then its payload from byte 3
    const seq = r.seq, cmd = r.cmd, p = [r.status, ...r.payload];
    if (cmd === 84) {
      if (p[0] === 0) return reply(seq, cmd, 0, [...u32(key), 0, 0, 0, 0, st.lamps.length, 0, ...u32(1000), 2, st.now, ...u32(abiWord(abi))]);
      return reply(seq, cmd, 0, [...st.lamps[p[1]]]);
    }
    if (cmd === 22) {
      const k = le16(p, 0); st.deleted.push(k); st.entries--; st.now--;
      return reply(seq, cmd, 0);
    }
    if (cmd === 18) {
      if (st.entries >= 32) return reply(seq, cmd, 2);
      st.open = { k: st.next++, n: le32(p, 0), data: [] };
      return reply(seq, cmd, 0, [...u32(st.open.k), ...u32(0)]);
    }
    if (cmd === 19) {
      st.writes++;
      const o = le32(p, 0);
      if (!st.open || o !== st.open.data.length) return reply(seq, cmd, 1, u32(st.open ? st.open.data.length : 0));
      st.open.data.push(...p.slice(4));
      if (st.writes === st.drop) return;                       // the USB drop: no answer
      return reply(seq, cmd, 0, u32(st.open.data.length));
    }
    if (cmd === 20) {
      const o = st.open; st.open = null;
      if (!o || o.data.length !== o.n || le32(p, 0) !== L.adler(Uint8Array.from(o.data))) return reply(seq, cmd, 1);
      st.written[o.k] = Uint8Array.from(o.data); st.entries++; st.now++;
      return reply(seq, cmd, 0, u32(o.k));
    }
    if (cmd === 85) { st.orders[le16(p, 0)] = le32(p, 2); return reply(seq, cmd, 0); }
    return reply(seq, cmd, 2);
  }
  link = M.createLink({ send });
  return { st, link };
}

const file = (n, seed) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 255);
const release = { key: KEY, lamps: [{ id: "wishes", name: "WISHES", bytes: 1300 }, { id: "md", name: "MACHINEDRUM", bytes: 700 }] };
const files = { wishes: file(1300, 1), md: file(700, 2) };

async function main() {
  // a key that is not the release's: nothing to do
  {
    const { link } = device([rec({ k: 1, id: "wishes" })], { key: OLD });
    const { sum, recs } = await M.readStatus(link);
    const p = M.plan(sum, recs, release);
    check("another base: refused before sending", p.error === "key" && /does not run this Wishes build/.test(p.text), p.text);
  }
  // entries changed since the power-on: restart first
  {
    const { link } = device([rec({ k: 1, id: "wishes" })], { now: 2 });
    const { sum, recs } = await M.readStatus(link);
    check("entries since the power-on: restart first", M.plan(sum, recs, release).error === "unlisted");
  }
  // the usual case: ours (stale and current) dropped, a dead one asked (no), a live one kept; sent; ours first
  {
    const lamps = [rec({ k: 3, id: "wishes", key: OLD, state: 5 }), rec({ k: 4, id: "md" }), rec({ k: 5, id: "terra", key: OLD, state: 5 }),
      rec({ k: 6, id: "mine", order: 0 }), rec({ k: 7, id: "mine2", order: 1 })];
    const { st, link } = device(lamps);
    const { sum, recs } = await M.readStatus(link);
    const p = M.plan(sum, recs, release);
    check("plan: ours dropped, dead and live lamps not ours apart", p.drop.map((r) => r.k).join() === "3,4"
      && p.dead.map((r) => r.k).join() === "5" && p.others.map((r) => r.k).join() === "6,7" && p.need === 0, JSON.stringify(p));
    const asked = [];
    const out = await M.apply(link, p, files, { ask: async (t) => { asked.push(t); return false; } });
    check("a dead lamp not ours: asked, kept on no", asked.length === 1 && /TERRA/.test(asked[0]) && !st.deleted.includes(5), asked.join(" | "));
    check("ours deleted, every one", st.deleted.join() === "3,4", st.deleted.join());
    const got = out.sent.map((s) => [s.id, [...st.written[s.k]].join()]);
    check("the bytes the DN2 got are the files'", got.length === 2 && got[0][1] === [...files.wishes].join() && got[1][1] === [...files.md].join());
    const o = st.orders;
    check("LAMP ORDER: ours first, the user's after in their order",
      o[out.sent[0].k] === 0 && o[out.sent[1].k] === 1 && o[5] === 2 && o[6] === 3 && o[7] === 4, JSON.stringify(o));
  }
  // a dead lamp: yes deletes it
  {
    const { st, link } = device([rec({ k: 5, id: "terra", key: OLD, state: 5 })]);
    const { sum, recs } = await M.readStatus(link);
    await M.apply(link, M.plan(sum, recs, release), files, { ask: async () => true });
    check("a dead lamp not ours: deleted on yes", st.deleted.includes(5));
  }
  // a full library: the user's live lamps asked; no -> nothing sent
  {
    const lamps = Array.from({ length: 32 }, (_, i) => rec({ k: 10 + i, id: `u${i}`, order: 50 + i }));
    const { st, link } = device(lamps);
    const { sum, recs } = await M.readStatus(link);
    const p = M.plan(sum, recs, release);
    let asked = 0, err = null;
    try { await M.apply(link, p, files, { ask: async () => { asked++; return false; } }); } catch (e) { err = e; }
    check("full library: asks, sends nothing on no", p.need === 2 && asked === 32 && err && err.code === "room"
      && Object.keys(st.written).length === 0, err && err.message);
    const d2 = device(lamps.map((x) => x.slice()));
    const s2 = await M.readStatus(d2.link);
    let n2 = 0;
    await M.apply(d2.link, M.plan(s2.sum, s2.recs, release), files, { ask: async () => (n2++ < 2) });
    check("full library: two yes free two entries, both lamps sent", d2.st.deleted.length === 2 && Object.keys(d2.st.written).length === 2);
    check("the user's lamps with orders above ours keep them", Object.keys(d2.st.orders).length === 2, JSON.stringify(d2.st.orders));
  }
  // a USB drop mid-send: no entry; the next BEGIN starts again
  {
    const { st, link } = device([]);
    st.drop = 2;
    let err = null;
    try { await M.apply(link, M.plan((await M.readStatus(link)).sum, [], release), files, {}); } catch (e) { err = e; }
    check("a drop mid-send: stops, no entry written", err && err.code === "timeout" && Object.keys(st.written).length === 0, err && err.message);
    st.drop = -1;
    const k = (await M.apply(link, { drop: [], dead: [], others: [], send: release.lamps, need: 0 }, files, {})).sent;
    check("... and a new BEGIN sends it whole", k.length === 2 && [...st.written[k[0].k]].join() === [...files.wishes].join());
  }
  // verify
  {
    const sum = { key: KEY };
    const rows = M.verify(sum, [L.record(rec({ k: 1, id: "wishes", genies: 7, gin: 7 })), L.record(rec({ k: 2, id: "md", state: 4 }))], release);
    check("verify: a row a lamp, its state", rows[0].ok && /7 of 7/.test(rows[0].text) && !rows[1].ok && rows[1].text === "a CRC failed", JSON.stringify(rows));
    const none = M.verify(sum, [], release);
    check("verify: a lamp missing says so", none.every((r) => !r.ok && r.text === "not in the library"));
  }
  check("orders: nothing sent when the user's are already after ours",
    M.orders([{ k: 1 }], [{ k: 2, order: 5 }]).map((o) => `${o.k}:${o.order}`).join() === "1:0");
  // lamps.c LAMP_BIG_MAX (Wishes 2.2: LIB_STORE, 2 MiB): past LAMP_FILE_MAX (128 KiB) a big lamp is read in pieces
  // (Voyce, 0.85 MB); RIFT's lamps (104-110 KiB) stay whole lamp files; one byte past 2 MiB is too large
  const big = (n) => !L.read(new Uint8Array(n)).bad?.startsWith("too large");
  check("a 110 KiB and a 128 KiB + 1 lamp read; past 2 MiB is too large", big(112928) && big(0x20001) && big(0x200000)
    && L.read(new Uint8Array(0x200001)).bad.startsWith("too large"));
  await abiChecks();
}

/** a lamp file's bytes as dn2-wishes' lamp.pack writes the header: NEED "X.Y" an ABI lamp (format 2, key 0), else keyed */
function lampFile(id, need, key = KEY) {
  const body = file(200, id.length), h = new Uint8Array(64), dv = new DataView(h.buffer);
  dv.setUint32(0, 0x504D4C57, true); dv.setUint16(4, need ? 2 : 1, true); dv.setUint16(6, 64, true);
  [...id].forEach((c, i) => { h[8 + i] = c.charCodeAt(0); }); dv.setUint16(18, 3, true);
  dv.setUint32(36, need ? 0 : key, true); dv.setUint32(40, need ? abiWord(need) : 0, true); dv.setUint32(44, 264, true);
  dv.setUint32(48, L.crc32(body), true); dv.setUint32(52, L.crc32(h.subarray(0, 52)), true);
  const b = new Uint8Array(264); b.set(h); b.set(body, 64);
  return b;
}

async function abiChecks() {
  const a = L.read(lampFile("wishes", "1.0")), k = L.read(lampFile("wishes", null));
  check("an ABI lamp file reads with its ABI; a keyed one with none", a.abi === "1.0" && a.key === 0 && !a.bad && k.abi === null && k.key === KEY,
    JSON.stringify([a, k]));
  const bad = lampFile("wishes", "1.0");
  new DataView(bad.buffer).setUint32(36, KEY, true);
  new DataView(bad.buffer).setUint32(52, L.crc32(bad.subarray(0, 52)), true);
  check("a format 2 file with a base key is not a lamp file", /not a lamp file/.test(L.read(bad).bad || ""));
  const v = (need, bytes) => { const f = lampFile("wishes", need); f.set(bytes, 16); new DataView(f.buffer).setUint32(52, L.crc32(f.subarray(0, 52)), true); return L.read(f).version; };
  check("a lamp's version: from 2.1 an ABI lamp's is its ABI and a build (u16, u8, u8: 1.1.2); 2.0.0's 0.1 and a keyed lamp's u16.u16",
    v("1.1", [1, 0, 1, 2]) === "1.1.2" && v("1.0", [0, 0, 1, 0]) === "0.1" && v(null, [1, 0, 3, 0]) === "1.3", [v("1.1", [1, 0, 1, 2]), v("1.0", [0, 0, 1, 0]), v(null, [1, 0, 3, 0])].join());
  const r11 = rec({ k: 1, id: "wishes", abi: "1.1" }); r11.set([1, 0, 1, 0], 6);
  check("... and in a LAMPS STATUS record (+6): 1.1.0", L.record(r11).version === "1.1.0", L.record(r11).version);
  check("fits: the same lamp ABI exactly", L.fits("1.0", "1.0") && L.fits("1.3", "1.3") && !L.fits("1.0", "1.3")
    && !L.fits("1.4", "1.3") && !L.fits("1.0", "2.0") && !L.fits("1.0", null));
  const rel = { abi: "1.0", lamps: release.lamps };
  {
    const { link } = device([rec({ k: 1, id: "wishes", abi: "1.0" })], { key: OLD, abi: "1.0" });
    const { sum, recs } = await M.readStatus(link);
    const p = M.plan(sum, recs, rel);
    check("ABI lamps: a Wishes of the same lamp ABI and another base key takes them", !p.error && recs[0].abi === "1.0"
      && p.drop.length === 1, JSON.stringify(p.error ? p : sum));
  }
  {
    const { link } = device([], { abi: "1.2" });
    const { sum, recs } = await M.readStatus(link);
    const p = M.plan(sum, recs, rel);
    check("ABI lamps: a later 1.x Wishes refuses them (exact ABI)", p.error === "abi" && /1\.2.*1\.0/.test(p.text), p.text);
    const q = M.plan(sum, recs, rel, { other: true });
    check("... unless they are for another slot's Wishes (other): planned, nothing refused", !q.error && q.send.length === 2, JSON.stringify(q));
  }
  {
    const { link } = device([], { abi: "0.22" });
    const { sum, recs } = await M.readStatus(link);
    const p = M.plan(sum, recs, rel);
    check("ABI lamps: a Wishes of another lamp ABI refuses before anything is sent", p.error === "abi" && /0\.22.*1\.0/.test(p.text), p.text);
  }
  {
    // 2.1 (lamp ABI 1.1) running, 2.0's lamps (1.0) in the library: installing 2.1's replaces only 2.1's own
    const lamps = [rec({ k: 3, id: "wishes", state: 10, abi: "1.0", order: 0 }), rec({ k: 4, id: "md", state: 11, abi: "1.0", order: 1 }),
      rec({ k: 5, id: "wishes", abi: "1.1", order: 2 }), rec({ k: 6, id: "old", state: 5, key: OLD, order: 3 }),
      rec({ k: 7, id: "terra", state: 10, abi: "1.4", order: 4 }), rec({ k: 8, id: "md", state: 5, key: OLD, order: 5 })];
    const { link, st } = device(lamps, { abi: "1.1" });
    const { sum, recs } = await M.readStatus(link);
    const rel11 = { abi: "1.1", lamps: release.lamps };
    const p = M.plan(sum, recs, rel11);
    check("plan: the same id of another lamp ABI is another Wishes' lamp: kept, not replaced; the same id keyed (before 2.0) replaced",
      p.drop.map((r) => r.k).join() === "5,8"
      && p.others.map((r) => r.k).join() === "3,4,7" && p.dead.map((r) => r.k).join() === "6", JSON.stringify(p));
    const asked = [];
    const out = await M.apply(link, p, files, { ask: async (t) => { asked.push(t); return false; } });
    check("apply: lamps of another lamp ABI never asked about; a keyed lamp of another base asked; only ours deleted",
      asked.length === 1 && /OLD/.test(asked[0]) && st.deleted.join() === "5,8", asked.join("|") + " / " + st.deleted.join());
    const o = st.orders;
    check("LAMP ORDER: ours first, the other Wishes' and the user's after in their order",
      o[out.sent[0].k] === 0 && o[out.sent[1].k] === 1 && o[3] === 2 && o[4] === 3 && o[6] === 4 && o[7] === 5, JSON.stringify(o));
    check("states 10 (2.0.0) and 11 (2.1, LS_OTHER) read as another Wishes' lamp, not an error",
      L.stateText(10) === "for another Wishes" && L.stateText(11) === "for another Wishes" && L.other(10) && L.other(11) && !L.other(5) && !L.other(9));
  }
  {
    const lamps = Array.from({ length: 32 }, (_, i) => rec({ k: 10 + i, id: `w${i}`, state: 10, abi: "1.0", order: i }));
    const { link } = device(lamps, { abi: "1.1" });
    const { sum, recs } = await M.readStatus(link);
    const asked = [];
    let err = null;
    try { await M.apply(link, M.plan(sum, recs, { abi: "1.1", lamps: release.lamps }), files, { ask: async (t) => { asked.push(t); return false; } }); } catch (e) { err = e; }
    check("a full library: lamps of another lamp ABI may be asked about, by their ABI", err && err.code === "room" && asked.length === 32
      && /W0 \(entry 10, lamp ABI 1\.0\)/.test(asked[0]), asked[0]);
  }
  {
    const lamps = [rec({ k: 3, id: "terra", state: 10, abi: "1.4" }), rec({ k: 4, id: "old", state: 5, key: OLD }),
      rec({ k: 5, id: "mine", abi: "1.0", order: 1 })];
    const { link, st } = device(lamps, { abi: "1.0" });
    const { sum, recs } = await M.readStatus(link);
    const p = M.plan(sum, recs, rel);
    const asked = [];
    await M.apply(link, p, files, { ask: async (t) => { asked.push(t); return true; } });
    check("state 5 is a dead lamp: asked, deleted on a yes; state 10 and a live lamp kept, not asked",
      p.dead.map((r) => r.k).join() === "4" && asked.length === 1 && st.deleted.includes(4) && !st.deleted.includes(3) && !st.deleted.includes(5), asked.join("|"));
    const v = M.verify(sum, [rec({ k: 900, id: "wishes", abi: "1.0" }), rec({ k: 901, id: "md", abi: "1.0" })].map(L.record), rel);
    check("verify an ABI release: each lamp by its ABI", v.every((r) => r.ok), JSON.stringify(v));
    const v2 = M.verify(sum, [rec({ k: 902, id: "wishes", abi: "1.1", state: 10 }), rec({ k: 903, id: "wishes", abi: "1.0" })].map(L.record), rel);
    check("verify: the lamp of its own ABI, not another Wishes' of the same id", v2[0].ok && v2[0].k === 903, JSON.stringify(v2));
  }
  releaseChecks();
}

/** the host's releases (Wishes' wishes.json rows, newest first): which Wishes version needs which lamp ABI */
function releaseChecks() {
  const lampsOf = (n) => Array.from({ length: n }, (_, i) => ({ id: `l${i}`, name: `L${i}`, bytes: 10 }));
  const rows = [{ release: "2.1.0", mod_version: "2.1.0", lamp_abi: "1.1", lamps: lampsOf(9) },
    { release: "2.0.1", mod_version: "2.0.1", lamp_abi: "1.0", lamps: lampsOf(9) },
    { release: "2.0.0", mod_version: "2.0.0", lamp_abi: "1.0", lamps: lampsOf(9) },
    { release: "1.1.1", mod_version: "1.1.1" }, { release: "1.0", mod_version: "1.0.0" }];
  const m = M.byAbi(rows);
  check("byAbi: each lamp ABI and its Wishes versions, oldest first; releases without lamps left out",
    JSON.stringify([...m]) === JSON.stringify([["1.1", ["2.1.0"]], ["1.0", ["2.0.0", "2.0.1"]]]), JSON.stringify([...m]));
  check("wishesOf: the versions in words, or nothing", M.wishesOf(m, "1.0") === "Wishes 2.0.0, 2.0.1" && M.wishesOf(m, "1.7") === "" && M.wishesOf(m, null) === "");
  const recs = [{ k: 1, abi: "1.0" }, { k: 2, abi: "1.1" }, { k: 3, abi: null }, { k: 4, abi: "1.4" }, { k: 5, abi: "1.0" }];
  const g = M.groups(recs, m, "1.1");
  check("groups: HERE's ABI first and marked, then newest ABI first, keyed lamps last; each named by its Wishes",
    JSON.stringify(g.map((x) => [x.abi, x.here, x.recs.map((r) => r.k)])) === JSON.stringify([["1.1", true, [2]], ["1.4", false, [4]], ["1.0", false, [1, 5]], [null, false, [3]]])
      && g[0].title === "For Wishes 2.1.0 · lamp ABI 1.1" && g[1].title === "Lamp ABI 1.4 (no Wishes release listed)"
      && g[2].title === "For Wishes 2.0.0, 2.0.1 · lamp ABI 1.0" && g[3].title === "Keyed lamps (before Wishes 2.0)", JSON.stringify(g.map((x) => x.title)));
  check("groups: no HERE, none marked", M.groups(recs, m, null).every((x) => !x.here));
  const r1 = M.releaseFor(rows, { version: "2.0.0" }), r2 = M.releaseFor(rows, { version: "1.0.0" });
  check("releaseFor: a slot's version picks its own row (by release or mod_version)", r1.row === rows[2] && !!r2.error && /has no lamps/.test(r2.error), JSON.stringify([r1, r2]));
  check("releaseFor: a slot's identity without trailing zeros (2.1, 2.0) names 2.1.0, 2.0.0", M.releaseFor(rows, { version: "2.1" }).row === rows[0]
    && M.releaseFor(rows, { version: "2.0" }).row === rows[2] && M.releaseFor(rows, { version: "2.0.1.0" }).row === rows[1]);
  check("releaseFor: a version not listed is refused in plain words", /Wishes 2\.1\.0-t3 is not a release listed here/.test(M.releaseFor(rows, { version: "2.1.0-t3" }).error || ""));
  check("releaseFor: no version, the newest row of the running lamp ABI", M.releaseFor(rows, { abi: "1.0" }).row === rows[1]
    && /no Wishes release listed here has lamp ABI 1\.9/.test(M.releaseFor(rows, { abi: "1.9" }).error) && /no lamp ABI/.test(M.releaseFor(rows, { abi: null }).error));
}

main().catch((e) => check("ran", false, e.stack)).finally(() => {
  const bad = checks.filter((c) => !c.ok);
  console.log(JSON.stringify({ ok: !bad.length, checks }, null, 1));
  process.exit(bad.length ? 1 : 0);
});
