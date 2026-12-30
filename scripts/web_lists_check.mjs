/**
 * The long lists: the sample library by PAGE (Wishes' 102) and the presets' machines and tags by PRESET STORE's LIST (93).
 *
 *   node scripts/web_lists_check.mjs            the library, in node, against scripts/web_fake_link.mjs
 *   node scripts/web_lists_check.mjs URL        the Presets tab (URL: manager.html) in a headless Chrome, scripts/fake_dnx.js as DNX
 *
 * Nothing here opens a MIDI port. Prints one JSON report; exits 1 if a check fails, 2 without Chrome.
 */
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import vm from "node:vm";
import { findChrome, openChrome } from "./web_cdp.mjs";
import { readLibrary } from "../site/manager/samples.js";
import { LINK } from "./web_fake_link.mjs";

const url = process.argv[2], checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
const done = () => { console.log(JSON.stringify({ url, checks }, null, 1)); process.exit(checks.some((c) => !c.ok) ? 1 : 0); };

async function library() {
  const html = readFileSync(new URL("../site/parts/samples.html", import.meta.url), "utf8");
  globalThis.DN2 = vm.runInThisContext(`(() => { ${html.match(/<script id="core">([\s\S]*?)<\/script>/)[1]}; return DN2; })()`);
  const fake = (long, holes) => {
    const d = vm.runInThisContext(LINK)(1);
    d.long = long; d.folders.push("DRUMS");
    for (let k = 0; k < 300; k++) d.entries.push(holes && k % 7 === 3 ? undefined : { frames: 100 + k, fmt: k % 3 ? 1 : 2, folder: k % 3, name: `SAMPLE ${k}` });
    return d;
  };
  const read = (d, damage = (c, p) => p) => readLibrary({ dev: { proto: 10 }, call: async (cmd, p) => {
    const [s, r] = d.answer(cmd, [...p]);
    if (s) throw Object.assign(new Error("refused"), { status: s });
    return { payload: Uint8Array.from(damage(cmd, r)) };
  } });
  const old = fake(0), now = fake(1988), a = await read(old), b = await read(now);
  check("the same library as LIST gives: samples, folders, parents, room", isDeepStrictEqual(a, b) && b.rows.length === 300, `${a.rows.length} ${b.rows.length}`);
  check("a tenth of the questions or fewer", now.asked.length * 10 <= old.asked.length, `${old.asked.length} -> ${now.asked.length}`);
  const gaps = await read(fake(1988, true));
  check("empty places left out, the numbers kept", gaps.rows.length === 257 && gaps.rows.every((e) => e.k % 7 !== 3 && e.name === `SAMPLE ${e.k}` && e.frames === 100 + e.k));
  const none = fake(1988); none.entries.length = 0;
  check("an empty library", (await read(none)).rows.length === 0);
  // Digiwerk 0.7.1's own tables: an entry of 0x5000 sectors, its superblock at the first or at +8
  const T = 0x5000 * 256, tab = (more) => Object.assign(fake(1988), { at: { 7: 0x888000, 9: 0x900000 } }, more);
  const rows = async (d) => { d.entries[7] = { frames: T, fmt: 1, folder: 2, name: "SOME NAME" }; d.entries[9] = { frames: T, fmt: 1, folder: 2, name: "A LONG ONE" };
    const l = await read(d); return [l.rows.some((e) => e.k === 7), l.rows.some((e) => e.k === 9), l.rows.length, l.used]; };
  const t1 = await rows(tab({ disk: { 0x888000: "DWS5" } })), t2 = await rows(tab({ disk: { 0x888008: "DWS5" } })), t3 = await rows(tab({ badAt: 0x888000 })), t4 = await rows(tab({ at: null }));
  check("Digiwerk's own tables are no sample, a sample of that very size is one", String(t1.slice(0, 3)) === "false,true,299" && String(t2) === String(t1), t1);
  check("their sectors still count as used", t1[3] > 2 * 0x5000 * 512, t1[3]);
  check("one that cannot be read, or on a firmware that cannot say: not offered", String(t3.slice(0, 2)) === "false,true" && String(t4.slice(0, 2)) === "false,false", `${t3} ${t4}`);
  // what is no single sample: a format not known, or a multi-sample in one piece (where Digiwerk has been)
  const odd = fake(1988); odd.folders.push("DIGIWERK MULTI"); odd.at = { 5: 0x8C0000, 6: 0x8D0000 }; odd.disk = { 0x8C0000: "DWM1" };
  odd.entries[4] = { frames: 9, fmt: 5, folder: 2, name: "NEW KIND" }; odd.entries[5] = { frames: 900, fmt: 1, folder: 3, name: "PIANO" }; odd.entries[6] = { frames: 900, fmt: 1, folder: 3, name: "MOVED HERE" };
  const o = await read(odd), other = (l, k) => l.rows.find((e) => e.k === k)?.other;
  check("no single sample: listed with its size, and said so", o.rows.length === 300 && other(o, 4) === "format 5" && other(o, 5) === "MULTI" && !other(o, 6) && !other(o, 7), `${other(o, 4)} ${other(o, 5)} ${other(o, 6)}`);
  // one moved into another folder and renamed is known by what it holds, not by where it lies; asked once a sample; nothing asked where Digiwerk never was
  const moved = fake(1988); moved.folders.push("DIGIWERK"); moved.at = { 8: 0x8C0000 }; moved.disk = { 0x8C0000: "DWM1" };
  moved.entries[8] = { frames: 901, fmt: 1, folder: 2, name: "MY PIANO" };
  const v = await read(moved), n11 = moved.asked.filter((c) => c === 11).length, v2 = await read(moved), clean = fake(1988);
  await read(clean);
  check("a moved multi-sample is known by its content", other(v, 8) === "MULTI" && other(v2, 8) === "MULTI" && !other(v, 7) && n11 > 0
    && moved.asked.filter((c) => c === 11).length === n11 && !clean.asked.includes(11), `${other(v, 8)} ${n11} ${clean.asked.includes(11)}`);
  // a multi-sample by its number (0x4D, its length in bytes), an unknown kind (its size from the entry), a firmware's own (0x50)
  const num = fake(1988); num.at = { 4: 0x8C0000 }; num.sectors = { 4: 40 };
  num.entries[4] = { frames: 9, fmt: 5, folder: 2, name: "NEW KIND" }; num.entries[5] = { frames: 5000, fmt: 0x4D, folder: 2, name: "PIANO" }; num.entries[6] = { frames: 5000, fmt: 0x50, folder: 2, name: "PRIVATE" };
  const m = await read(num), row = (k) => m.rows.find((e) => e.k === k);
  check("a firmware's own tables are not listed; a multi-sample and an unknown kind are, with their sizes", !row(6) && row(5)?.other === "MULTI" && !row(5).unknown && row(4)?.unknown && row(4).bytes === 40 * 512, JSON.stringify([row(4), row(5), row(6)]));
  const f = fake(1988); f.free = 1000;
  const l = await read(f), g = fake(1988); g.free = -1;
  check("what is free: the DN2's own answer, else the entries' sum", l.room - l.used === 1000 * 512 && (await read(g)).used === b.used && f.asked.includes(107), `${l.room} ${l.used}`);
  const inside = fake(1988); inside.folders.push("KICKS"); inside.parents = [255, 255, 255, 2];
  const t = await read(inside);
  check("a folder inside another", t.folders[3] === "KICKS" && t.parents[3] === 2 && t.parents[2] === -1);
  const loop = await read(fake(1988), (c, p) => (c === 102 && p[0] === 0 ? [p[0], 0, 0, ...p.slice(3)] : p)).then(() => "", (e) => e.message);
  check("a page that does not go on: an error, never an endless read", /out of order/.test(loop), loop);
}

// Wishes' link in the page: KIND "tags" (LIST with tags), "older" (LIST without them), "none" (no such command)
const LINK93 = (kind) => `(() => {
  const asked = window.__asked = [], names = { 1: 7, 2: 9, 4: 11 };
  window.WishesLink = { dev: { proto: 10 }, call: async (cmd, p) => {
    if (cmd !== 93 || "${kind}" === "none") throw Object.assign(new Error("refused"), { status: 2 });
    asked.push(p[1]);
    const first = p[2] << 8 | p[3], ver = "${kind}" === "tags" ? 2 : 1, o = [];
    let n = 0;
    for (let i = first; i <= 256 && n < Math.min(p[4], 82); i++, n++) {
      const m = p[1] === 0 && names[i] || 0;
      o.push(i >> 8, i & 255, m ? 1 : 0, m, ...Array(16).fill(65)); if (ver === 2) o.push(...(m ? [0x80, 0, 0, m] : [0, 0, 0, 0]));
    }
    return { payload: Uint8Array.from([ver, 1, p[1], first >> 8, first & 255, n, ...o]) };
  } };
})()`;

async function presets(b) {
  await b.serve("manager/dnx.js", readFileSync(new URL("./fake_dnx.js", import.meta.url)));
  for (const kind of ["tags", "older", "none"]) {
    await b.navigate(url);
    await b.evaluate(LINK93(kind));
    await b.click(".mtab[data-panel=presets]");
    const cells = "[...document.querySelectorAll('#p-presets .pane.device tbody tr')].filter((r) => r.querySelector('.mach')?.textContent).map((r) => r.querySelector('.tags').textContent)";
    const filled = await b.waitFor(`${cells}.length === 3 && !document.getElementById('mgrState').textContent.endsWith('…')`, 10000);
    const s = await b.evaluate(`({ cells: ${cells}, reads: window.fakeDnx.reads, asked: window.__asked })`), detail = JSON.stringify(s);
    if (kind === "tags") {
      check("machines and tags from the directory: no preset's file read", filled && s.reads.length === 0 && String(s.cells) === "tags 80000007,tags 80000009,tags 8000000b", detail);
      check("four questions for a bank", s.asked.length === 4, detail);
    } else check(`${kind === "older" ? "a Wishes without tags in the list" : "a firmware without the list"}: each file read once, as before`, filled && String([...s.reads].sort()) === "A1,A2,A4", detail);
  }
  check("no uncaught error", b.errors.length === 0, b.errors.join(" | "));
}

if (!url) { await library(); done(); }
const chrome = findChrome();
if (!chrome) { console.log(JSON.stringify({ skip: "no Chrome", checks })); process.exit(2); }
const b = await openChrome(chrome);
try { await presets(b); } catch (e) { check("the run", false, e instanceof Error ? e.stack : String(e)); } finally { await b.close(); }
done();
