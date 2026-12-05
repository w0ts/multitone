/**
 * The manager's project rename (site/manager/projname.js), run in node against the laid-out site's own DNX modules:
 * the name rules, a .dn2prj file renamed (only the name changes, the file reads back under the new name), and a
 * .wishesprj.zip with its .dn2prj replaced (the samples' entries kept). Nothing here opens a MIDI port.
 *
 *   node scripts/web_projname_check.mjs SITEDIR
 *     SITEDIR  the laid-out site (scripts/make_site.sh OUT)
 *
 * Prints one JSON report and exits 1 if a check fails.
 */
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const site = resolve(process.argv[2] || "");
const checks = [];
const check = (name, ok, detail = "") => checks.push({ name, ok: !!ok, detail: String(detail) });
if (!process.argv[2]) { console.log(JSON.stringify({ checks: [{ name: "usage: SITEDIR", ok: false, detail: "" }] })); process.exit(1); }

// the page's import map ("@noiseandmatter/dnx-core/" -> manager/dnx/packages/core/src/), as a resolve hook
const core = pathToFileURL(`${site}/manager/dnx/packages/core/src/`).href;
const PREFIX = "@noiseandmatter/dnx-core/";
registerHooks({ resolve: (spec, ctx, next) => next(spec.startsWith(PREFIX) ? core + spec.slice(PREFIX.length) : spec, ctx) });

const url = (p) => pathToFileURL(`${site}/manager/${p}`).href;
const P = await import(url("projname.js"));
const Z = await import(url("zipout.js"));
const { buildPayload } = await import(url("dnx/packages/core/src/project/write.js"));
const { projectFile } = await import(url("dnx/web/src/dnxfile.js"));
const { readProjectFile } = await import(url("dnx/web/src/project.js"));
const { projectName, writeProjectName } = await import(url("dnx/packages/core/src/project/dn2image.js"));

// a synthetic project: the container header (its magic), an image with a name at +8 and some body, the payload built as
// DNX builds one, the file as a DN2 saves it (a zip of manifest.json and the payload)
const header = new Uint8Array(64); header.set([0xac, 0x11, 0xd3, 0x03]); header[8] = 15; header.set(new TextEncoder().encode("0059"), 9);
const image = new Uint8Array(3000); for (let i = 0; i < image.length; i++) image[i] = (i * 7 + (i >> 3)) & 255;
writeProjectName(image, "OLD NAME");
const file = await projectFile("OLD NAME", "1.12", buildPayload(header, image));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// the name rules
check("a name is upper-cased", P.normaliseProjectName("my song").name === "MY SONG", JSON.stringify(P.normaliseProjectName("my song")));
const long = P.normaliseProjectName("ABCDEFGHIJKLMNOPQRSTUVWXYZ");
check("a long name is cut to 15 characters and says so", long.name === "ABCDEFGHIJKLMNO" && long.notes.some((t) => t.includes("15")), JSON.stringify(long));
check("a name of exactly 16 characters is cut to 15 (the 16th byte stays a NUL)", P.normaliseProjectName("ABCDEFGHIJKLMNOP").name === "ABCDEFGHIJKLMNO");
check("spaces around are removed and the name stays", P.normaliseProjectName("  X  ").name === "X");
let refused = "";
try { P.normaliseProjectName("   "); } catch (e) { refused = e.message; }
check("an empty name is refused", /needs a name/.test(refused), refused);

// a .dn2prj
const fields = await P.projectFields("a.dn2prj", file);
check("projectFields reads the name inside the file", fields.name === "OLD NAME", fields.name);
const plan = await P.renameProjectFileBytes("a.dn2prj", file, "new name");
check("the rename plan says what changed", plan.changed && plan.from === "OLD NAME" && plan.to === "NEW NAME" && plan.notes.some((t) => t.includes("upper")), JSON.stringify({ ...plan, bytes: plan.bytes.length }));
const back = await readProjectFile("b.dn2prj", plan.bytes);
check("the renamed file reads back under the new name", projectName(back.image) === "NEW NAME", projectName(back.image));
check("its manifest names the new payload", back.manifest.Payload === "NEW NAME" && back.manifest.FirmwareVersion === "1.12", JSON.stringify(back.manifest));
const was = (await readProjectFile("a.dn2prj", file)).image;
check("only the 16-byte name field changed", back.image.length === was.length && back.image.every((b, i) => i >= 8 && i < 24 ? true : b === was[i]) && !same(back.image.subarray(8, 24), was.subarray(8, 24)));
check("the container header is kept", same(back.payload.raw.subarray(0, 28), (await readProjectFile("a.dn2prj", file)).payload.raw.subarray(0, 28)));
const noop = await P.renameProjectFileBytes("a.dn2prj", file, "old name");
check("the same name changes nothing", !noop.changed && noop.bytes === file, JSON.stringify({ ...noop, bytes: noop.bytes.length }));
let bad = "";
try { await P.renameProjectFileBytes("junk.dn2prj", new Uint8Array(100), "X"); } catch (e) { bad = e.message; }
check("a file that is not a project is refused with its name", bad.startsWith("junk.dn2prj:"), bad);

// a .wishesprj.zip: the .dn2prj replaced, the samples kept, in order
const zipped = await Z.zip([{ path: "003 OLD NAME.dn2prj", bytes: file }, { path: "wishes/list.bin", bytes: Uint8Array.of(1, 2, 3) }, { path: "wishes/s1.wav", bytes: Uint8Array.of(9, 9) }]);
const out = await Z.replaceProjectInZip(zipped, ({ bytes }) => ({ name: "003 NEW NAME.dn2prj", bytes: plan.bytes }));
const { readZip } = await import(url("dnx/web/src/zip.js"));
const files = await readZip(out);
check("the zip's project entry is replaced and renamed, the samples stay", [...files.keys()].join(",") === "003 NEW NAME.dn2prj,wishes/list.bin,wishes/s1.wav" && same(files.get("003 NEW NAME.dn2prj"), plan.bytes) && same(files.get("wishes/s1.wav"), Uint8Array.of(9, 9)), [...files.keys()].join(","));
const packed = await Z.unpackProject({ name: "003 NEW NAME.wishesprj.zip", bytes: out });
check("the page's own reader finds the renamed project and both sample entries", packed.project.name === "003 NEW NAME.dn2prj" && packed.samples.length === 2, packed.project.name);

const failed = checks.filter((c) => !c.ok);
console.log(JSON.stringify({ checks }));
process.exit(failed.length ? 1 : 0);
