/**
 * The installer's input (site/multitone-install.js readInput, classify): a .syx, or a .zip holding exactly one .syx
 * (stored or deflated, its CRC checked; __MACOSX copies ignored), and what it is: stock 1.12 (by sha256), a cleared
 * Multitone stage 1 (structure and sha256 on the list), or not the right file.
 *
 *   node scripts/web_install_check.mjs [STOCK.syx STOCK_dist.zip STAGE1.syx WISHES.syx]
 *
 * Without files: the zip rules on synthetic zips. With them: each real file, as a .syx and inside a zip, right and
 * wrong. Prints one JSON report and exits 1 if a check fails.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { deflateRawSync, crc32 } from "node:zlib";

const require = createRequire(import.meta.url);
const I = require("../site/multitone-install.js");
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
const sha = (b) => createHash("sha256").update(b).digest("hex");
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/** a zip of [{name, data, store}], as zip tools write it (local headers, central directory, end record) */
function zip(files, { badCrc = false } = {}) {
  const le16 = (v) => [v & 255, (v >> 8) & 255], le32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
  const local = [], central = [];
  let off = 0;
  for (const f of files) {
    const name = Buffer.from(f.name), packed = f.store ? Buffer.from(f.data) : deflateRawSync(Buffer.from(f.data));
    const c = (crc32(Buffer.from(f.data)) ^ (badCrc ? 1 : 0)) >>> 0, m = f.store ? 0 : 8;
    const head = [...le32(0x04034B50), ...le16(20), ...le16(0), ...le16(m), ...le16(0), ...le16(0), ...le32(c), ...le32(packed.length), ...le32(f.data.length), ...le16(name.length), ...le16(0)];
    local.push(Buffer.from(head), name, packed);
    central.push(Buffer.from([...le32(0x02014B50), ...le16(20), ...le16(20), ...le16(0), ...le16(m), ...le16(0), ...le16(0), ...le32(c), ...le32(packed.length),
      ...le32(f.data.length), ...le16(name.length), ...le16(0), ...le16(0), ...le16(0), ...le16(0), ...le32(0), ...le32(off)]), name);
    off += head.length + name.length + packed.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.from([...le32(0x06054B50), ...le16(0), ...le16(0), ...le16(files.length), ...le16(files.length), ...le32(cd.length), ...le32(off), ...le16(0)]);
  return new Uint8Array(Buffer.concat([...local, cd, end]));
}
async function read(name, bytes) { try { return await I.readInput(name, bytes); } catch (e) { return { error: e.message }; } }

const syx = Uint8Array.from({ length: 5000 }, (_, i) => (i * 31) & 0x7F);
let r = await read("x.zip", zip([{ name: "Digitone_II_OS1.12.syx", data: syx }, { name: "readme.html", data: Buffer.from("<p>") }]));
check("zip: the one .syx, deflated, read back exactly", r.syx && same(r.syx, syx) && r.name === "Digitone_II_OS1.12.syx", r.error);
r = await read("x.zip", zip([{ name: "a/b.syx", data: syx, store: true }]));
check("zip: a stored .syx in a folder", r.syx && same(r.syx, syx) && r.name === "b.syx", r.error);
r = await read("x.zip", zip([{ name: "b.syx", data: syx }, { name: "__MACOSX/._b.syx", data: [1, 2] }]));
check("zip: macOS's __MACOSX copy is not a second .syx", r.syx && same(r.syx, syx), r.error);
r = await read("x.zip", zip([{ name: "a.syx", data: syx }, { name: "b.syx", data: syx }]));
check("zip: two .syx: refused", r.error === "more than one .syx in the zip", r.error);
r = await read("x.zip", zip([{ name: "readme.txt", data: [1] }]));
check("zip: no .syx: refused", r.error === "no .syx in the zip", r.error);
r = await read("x.zip", zip([{ name: "a.syx", data: syx }], { badCrc: true }));
check("zip: a CRC that differs: refused", r.error === "a damaged zip", r.error);
r = await read("x.zip", new Uint8Array([1, 2, 3, 4, 5]));
check("zip: not a zip: refused", r.error === "not a zip", r.error);
r = await read("x.syx", syx);
check("a .syx: taken as it is", r.syx === syx);
check("an unknown .syx: not the right file", I.classify(syx, sha(syx), []).kind === "wrong");

const [stockP, distP, stage1P, wishesP] = process.argv.slice(2);
const report = {};
if (stockP) {
  const stock = new Uint8Array(readFileSync(stockP)), dist = new Uint8Array(readFileSync(distP)), s1 = new Uint8Array(readFileSync(stage1P)), w = new Uint8Array(readFileSync(wishesP));
  const listed = [{ sha256: sha(s1), version: "s1" }];
  const kind = async (name, bytes, list) => { const g = await read(name, bytes); return g.syx ? I.classify(g.syx, sha(g.syx), list) : { kind: "wrong", label: "not the right file" }; };
  let c = await kind("Digitone_II_OS1.12.syx", stock, []);
  check("stock 1.12 .syx: stock 1.12 ✓", c.kind === "stock" && c.label === "stock 1.12 ✓", c.label);
  c = await kind("Digitone_II_OS1.12_dist.zip", dist, []);
  check("Elektron's own zip: stock 1.12 ✓", c.kind === "stock", c.label);
  c = await kind("s1.syx", s1, listed);
  check("a listed stage 1 .syx: Multitone stage 1 s1 ✓", c.kind === "stage1" && c.label === "Multitone stage 1 s1 ✓", c.label);
  c = await kind("s1.zip", zip([{ name: "s1.syx", data: s1 }]), listed);
  check("the same stage 1 in a zip: ✓", c.kind === "stage1", c.label);
  c = await kind("s1.syx", s1, []);
  check("a stage 1 not on the list: not the right file", c.kind === "wrong", c.label);
  c = await kind("wishes.syx", w, [{ sha256: sha(w), version: "x" }]);
  check("a Wishes build, even listed by sha: not the right file (no Multitone kernel)", c.kind === "wrong", c.label);
  report.files = true;
}
console.log(JSON.stringify({ ...report, checks }, null, 1));
process.exit(checks.some((x) => !x.ok) ? 1 : 0);
