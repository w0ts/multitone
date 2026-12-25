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
 * goes to a Wishes whose lamp ABI fits it (same major, at least its minor), whatever its base key, and is refused by
 * another; a lamp in state 10 (needs another lamp ABI) is a dead lamp, asked about by its ABI; verify matches by ABI.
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
  // lamps.c LAMP_FILE_MAX is 128 KiB: RIFT's lamps (104-110 KiB, 2026-12-20) are whole lamp files, one byte more is not
  check("a 110 KiB lamp reads; past 128 KiB is too large", !L.read(new Uint8Array(112928)).bad?.startsWith("too large")
    && L.read(new Uint8Array(0x20001)).bad.startsWith("too large"));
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
  check("fits: the same major, at least its minor", L.fits("1.0", "1.3") && L.fits("1.3", "1.3") && !L.fits("1.4", "1.3")
    && !L.fits("1.0", "2.0") && !L.fits("1.0", null));
  const rel = { abi: "1.0", lamps: release.lamps };
  {
    const { link } = device([rec({ k: 1, id: "wishes", abi: "1.0" })], { key: OLD, abi: "1.2" });
    const { sum, recs } = await M.readStatus(link);
    const p = M.plan(sum, recs, rel);
    check("ABI lamps: a later 1.x Wishes of another base key takes them", !p.error && sum.abi === "1.2" && recs[0].abi === "1.0"
      && p.drop.length === 1, JSON.stringify(p.error ? p : sum));
  }
  {
    const { link } = device([], { abi: "0.22" });
    const { sum, recs } = await M.readStatus(link);
    const p = M.plan(sum, recs, rel);
    check("ABI lamps: a Wishes of another lamp ABI refuses before anything is sent", p.error === "abi" && /0\.22.*1\.0/.test(p.text), p.text);
  }
  {
    const lamps = [rec({ k: 3, id: "terra", state: 10, abi: "1.4" }), rec({ k: 4, id: "old", state: 5, key: OLD }),
      rec({ k: 5, id: "mine", abi: "1.0", order: 1 })];
    const { link, st } = device(lamps, { abi: "1.0" });
    const { sum, recs } = await M.readStatus(link);
    const p = M.plan(sum, recs, rel);
    const asked = [];
    await M.apply(link, p, files, { ask: async (t) => { asked.push(t); return t.includes("TERRA"); } });
    check("state 10 is a dead lamp: asked by its ABI, deleted on a yes; state 5 kept on a no; a live lamp not asked",
      p.dead.map((r) => r.k).join() === "3,4" && asked.length === 2 && /needs lamp ABI 1\.4/.test(asked[0])
      && st.deleted.includes(3) && !st.deleted.includes(4) && !st.deleted.includes(5), asked.join("|"));
    const v = M.verify(sum, [rec({ k: 900, id: "wishes", abi: "1.0" }), rec({ k: 901, id: "md", abi: "1.0" })].map(L.record), rel);
    check("verify an ABI release: each lamp by its ABI", v.every((r) => r.ok), JSON.stringify(v));
  }
}

main().catch((e) => check("ran", false, e.stack)).finally(() => {
  const bad = checks.filter((c) => !c.ok);
  console.log(JSON.stringify({ ok: !bad.length, checks }, null, 1));
  process.exit(bad.length ? 1 : 0);
});
