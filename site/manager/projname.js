// A project's name (the User, 2026-12-05: "in manager, can we rename projects please?"). The name lives INSIDE the
// project image (the 16-byte field at +8), not in its path (/projects/NN), so the +Drive's Move cannot rename it:
// a rename is an overwrite of the slot with the same image under a new name (dnx.js renameProject) or, for a file in
// the folder, a rewrite of the .dn2prj (here). DNX's own words and checks throughout: normaliseName (the DN2's
// alphabet, upper case), writeProjectName (15 characters: the 16th byte stays a NUL), buildPayload, and a
// decode-back of what was built.
import { normaliseName } from "@noiseandmatter/dnx-core/librarian/rename.js";
import { buildPayload } from "@noiseandmatter/dnx-core/project/write.js";
import { decodeProjectImage } from "@noiseandmatter/dnx-core/project/dn2codec.js";
import { projectName, writeProjectName } from "@noiseandmatter/dnx-core/project/dn2image.js";
import { readProjectFile } from "./dnx/web/src/project.js";
import { projectFile } from "./dnx/web/src/dnxfile.js";

/** The longest project name: 15 characters (the field is 16 bytes, NUL-terminated). */
export const PROJECT_NAME_MAX = 15;

/** TYPED -> {name, notes}: the DN2's rules (printable Latin-1, upper case, trimmed), cut to 15 characters. Throws on an empty name. */
export function normaliseProjectName(typed) {
  const n = normaliseName(String(typed ?? ""));
  const notes = n.notes.filter((t) => !t.startsWith("truncated to"));
  let name = n.name;
  if ([...name].length > PROJECT_NAME_MAX) {
    name = [...name].slice(0, PROJECT_NAME_MAX).join("").trimEnd();
    notes.push(`truncated to ${PROJECT_NAME_MAX} characters, the width of a project name`);
  }
  if (!name) throw new Error("a project needs a name (an empty name reads as an empty slot)");
  return { name, notes };
}

/** IMAGE (a decoded project image) under NAME (already normalised) -> a new image; IMAGE is not changed. */
export function renamedImage(image, name) {
  const out = Uint8Array.from(image);
  writeProjectName(out, name);
  return out;
}

/** a .dn2prj file's bytes -> {name} (throws DNX's own reason when it is not a project file) */
export async function projectFields(file, bytes) {
  const loaded = await readProjectFile(file, bytes);
  return { name: projectName(loaded.image) };
}

/**
 * a .dn2prj file's BYTES renamed to TYPED -> {bytes, from, to, notes, changed}. Nothing but the name changes: the
 * payload header is kept, the image is rebuilt and must decode back to exactly the renamed one, or nothing is returned.
 */
export async function renameProjectFileBytes(file, bytes, typed) {
  const loaded = await readProjectFile(file, bytes);
  const from = projectName(loaded.image);
  const { name, notes } = normaliseProjectName(typed);
  if (name === from) return { bytes, from, to: from, notes, changed: false };
  const image = renamedImage(loaded.image, name);
  const payload = buildPayload(loaded.payload.raw, image);
  const back = decodeProjectImage(payload).image;
  if (back.length !== image.length || back.some((b, i) => b !== image[i])) throw new Error("the rebuilt project does not decode to the renamed one; nothing was written");
  return { bytes: await projectFile(name, loaded.manifest.FirmwareVersion ?? "", payload), from, to: name, notes, changed: true };
}
