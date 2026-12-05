// Project files with their samples: a .wishesprj.zip holds the project's .dn2prj (as DNX writes it)
// and a wishes/ folder (samplesback.js: the samples as WAV and the project's pool list).
import { buildZip, readZip } from "./dnx/web/src/zip.js";

/** [{path, bytes}] -> zip bytes (DNX's zip writer, deflated). */
export function zip(files) {
  return buildZip(files.map((f) => ({ name: f.path, data: f.bytes })));
}

/**
 * A picked file -> {project: {name, bytes}, samples: [{path, bytes}]}. A bare .dn2prj has no samples.
 * A .wishesprj.zip must hold exactly one .dn2prj at its top.
 */
export async function unpackProject(file) {
  if (!/\.zip$/i.test(file.name)) return { project: file, samples: [] };
  const files = await readZip(file.bytes);
  const projects = [...files.keys()].filter((k) => /^[^/]+\.dn2prj$/i.test(k));
  if (projects.length !== 1) throw new Error(`${file.name}: expected one .dn2prj at its top, found ${projects.length}`);
  const samples = [...files.entries()].filter(([k]) => k.startsWith("wishes/")).map(([path, bytes]) => ({ path, bytes }));
  return { project: { name: projects[0], bytes: files.get(projects[0]) }, samples };
}

/**
 * a .wishesprj.zip's BYTES with its one .dn2prj replaced: REPLACE({name, bytes}) -> {name, bytes} (the new entry);
 * every other entry (wishes/...) and the order are kept. -> the new zip's bytes
 */
export async function replaceProjectInZip(zipBytes, replace) {
  const files = await readZip(zipBytes);
  const old = [...files.keys()].filter((k) => /^[^/]+\.dn2prj$/i.test(k));
  if (old.length !== 1) throw new Error(`expected one .dn2prj at the top of the zip, found ${old.length}`);
  const entries = [];
  for (const [path, bytes] of files) {
    if (path !== old[0]) { entries.push({ path, bytes }); continue; }
    const made = await replace({ name: path, bytes });
    entries.push({ path: made.name, bytes: made.bytes });
  }
  return await zip(entries);
}
