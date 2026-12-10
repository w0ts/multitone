/**
 * The manager's sample identity (site/manager/sampleid.js) against the Digitakt II's own values: the vectors in
 * conformance/tests/sample-identity-vectors.json were computed by DT2 OS 1.17's file-hash routine in the emulator.
 * Plain node, no site layout, no browser, no MIDI.
 *
 *   node scripts/web_sampleid_check.mjs
 *
 * Prints one JSON report and exits 1 if a check fails.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const S = await import(pathToFileURL(`${root}/site/manager/sampleid.js`).href);
const V = JSON.parse(readFileSync(`${root}/conformance/tests/sample-identity-vectors.json`, "utf8"));
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
const hex = (x) => "0x" + (x >>> 0).toString(16).padStart(8, "0");

const pattern = (n, seed) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = ((i * 151 + seed) ^ (i >> 8)) & 255; return b; };
const cat = (...xs) => { const o = new Uint8Array(xs.reduce((s, x) => s + x.length, 0)); let k = 0; for (const x of xs) { o.set(x, k); k += x.length; } return o; };

for (const c of V.cases) {
  const pcm = pattern(c.pcm_bytes, c.seed), want = parseInt(c.hash, 16) >>> 0;
  const msg = c.loop === null ? cat(new Uint8Array(64), pcm, new Uint8Array(16))
    : cat(S.header(c.channels, pcm.length, ...c.loop), pcm, new Uint8Array(16));
  const one = (S.lookup3(msg) | 1) >>> 0;
  check(`${c.name}: one shot`, one === want, `${hex(one)} vs the DT2's ${hex(want)}`);
  for (const piece of [1, 5, 13, 65536]) {
    const s = new S.Lookup3();
    for (let k = 0; k < msg.length; k += piece) s.update(msg.subarray(k, k + piece));
    const got = (s.value() | 1) >>> 0;
    if (got !== want) check(`${c.name}: in pieces of ${piece}`, false, `${hex(got)} vs ${hex(want)}`);
  }
  if (c.loop !== null) {
    const id = S.identity(pcm, c.channels, ...c.loop);
    check(`${c.name}: identity()`, id.hash === want && id.size === c.size, `${hex(id.hash)} ${id.size}`);
  }
}
check("streaming: every vector in pieces of 1, 5, 13, 65536", !checks.some((c) => c.name.includes("in pieces")));
check("0 bytes give c unmixed", S.lookup3(new Uint8Array(0)) === parseInt(V.empty_message, 16));
check("pcmBe and pcmBeFromLe", S.pcmBe(new Int16Array([1, -1, 32767, -32768])).join() === [0, 1, 255, 255, 127, 255, 128, 0].join()
  && S.pcmBeFromLe(new Uint8Array([1, 0, 255, 255, 255, 127, 0, 128])).join() === [0, 1, 255, 255, 127, 255, 128, 0].join());
let threw = 0;
for (const [ch, n] of [[0, 2], [3, 6], [1, 3], [2, 6]]) { try { S.header(ch, n); } catch { threw++; } }
check("header() refuses bad channels and broken frames", threw === 4);

console.log(JSON.stringify({ checks }));
process.exit(checks.every((c) => c.ok) ? 0 : 1);
