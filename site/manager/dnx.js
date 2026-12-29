// The manager's one door into DNX (third_party/DNX, github.com/NoiseAndMatter/DNX, AGPL-3.0): stock's
// +Drive file API (0x53..0x5e) for projects, presets (soundbanks) and kits, DNX's write safeguards
// and its .dnx backup. Built by scripts/build_dnx.sh into ./dnx/; "@noiseandmatter/dnx-core/" is
// mapped by the page's import map. Nothing here touches the DOM.
import { connectDevice, listDeviceProjects } from "./dnx/web/src/devicesource.js";
import { pageMessageIds, reserveMessageIds } from "./dnx/web/src/messageids.js";
import { setWriteEnabled, isWriteEnabled, requireWriteEnabled } from "./dnx/web/src/writeenable.js";
import { projectFile, packBackup } from "./dnx/web/src/dnxfile.js";
import { openBackup } from "./dnx/web/src/dnxopen.js";
import { readProjectFile } from "./dnx/web/src/project.js";
import { backupDevice as coreBackup } from "@noiseandmatter/dnx-core/device/backup.js";
import { writeProjectToDrive, projectPath } from "@noiseandmatter/dnx-core/device/driveproject.js";
import { listLibraryBank, readLibraryObject, slotPath, bankPath, objectInStoredBody, BANK_SIZE } from "@noiseandmatter/dnx-core/device/library.js";
import { decodeProjectImage } from "@noiseandmatter/dnx-core/project/dn2codec.js";
import { SOUND_NAME_OFFSET, SOUND_NAME_SIZE } from "@noiseandmatter/dnx-core/project/soundmap.js";
import { normaliseName } from "@noiseandmatter/dnx-core/librarian/rename.js";
import { readStoredFile } from "@noiseandmatter/dnx-core/device/storagesession.js";
import { readFormOption } from "@noiseandmatter/dnx-core/device/storagewrite.js";
import { safeWriteFile, describeFileWrite } from "@noiseandmatter/dnx-core/device/safewrite.js";
import { renamePresetOnDrive } from "@noiseandmatter/dnx-core/device/renamepreset.js";
import { TAG_NAMES, decodeTags, encodeTags } from "@noiseandmatter/dnx-core/project/tags.js";
import { deleteRequest, listRequest, wholeListing } from "@noiseandmatter/dnx-core/device/storage.js";
import { IDS_FOR } from "@noiseandmatter/dnx-core/device/messageids.js";
import { buildPayload } from "@noiseandmatter/dnx-core/project/write.js";
import { projectName, writeProjectName } from "@noiseandmatter/dnx-core/project/dn2image.js";
import { backupFileName } from "@noiseandmatter/dnx-core/project/dnxfile.js";
import { normaliseProjectName, renamedImage, projectFields, renameProjectFileBytes } from "./projname.js";

export { setWriteEnabled, isWriteEnabled, BANK_SIZE, describeFileWrite };

/** Banks as the instrument names them: presets A..H (256 each), kits A..H (128 each). */
export const BANKS = ["A", "B", "C", "D", "E", "F", "G", "H"];

let confirmHook = async () => false;     // the page sets it: (lines: string[]) => Promise<boolean>
let backupHook = () => {};               // the page sets it: ({name, bytes}) => void (downloads the copy)
export function setHooks({ confirm, backup }) {
  if (confirm) confirmHook = confirm;
  if (backup) backupHook = backup;
}

const confirmWrite = (review) => confirmHook(describeFileWrite(review));
const host = () => ({ ids: pageMessageIds, gate: requireWriteEnabled, confirm: confirmWrite });

/** Find and identify the instrument on `port` (a MIDI input name). Throws with DNX's own words. */
export function connect(port, onStatus = () => {}) {
  return connectDevice({ port, onStatus });
}

// ---- projects ------------------------------------------------------------------------------

/** The occupied project slots: [{index (1-based), name, allocated}]. */
export async function listProjects(device) {
  const projects = await listDeviceProjects(device);
  // DNX's project list drops the listing's permission mask; one more listing of /projects (one request, DNX's own
  // request and parser) gives each slot's `writable`, for the lock icon (the User, 2026-11-27). A failure here only
  // leaves the locks unknown
  try {
    const id = reserveMessageIds(IDS_FOR.oneMessage);
    const reply = await device.api.request(listRequest(id, "/projects"), id, 5_000);
    const byIndex = new Map(wholeListing(reply, "/projects").entries.filter((e) => e.kind === "file").map((e) => [e.index, e.writable]));
    for (const p of projects) if (byIndex.has(p.index)) p.writable = byIndex.get(p.index);
  } catch (_) { /* locks unknown */ }
  return projects;
}

/** One slot read in its STORED form (2026-12-28, the User: projects by MIDI in their stored form, no fast mode needed): the
 *  +Drive's own compressed payload, about 100 KB, where the expanded image is 12.9 MB (about 37 s at the file API's speed).
 *  The same read and the same file as DNX's backup (readFormOption, projectFile), opened as an upload opens a file: the
 *  decode is the check the expanded read's parse was. -> {name, bytes (the .dn2prj), image, payload} */
async function readProjectStored(device, project, onProgress) {
  const path = projectPath(project.index);
  const read = await readStoredFile(path, {
    transport: device.api, ...readFormOption(path), msgId: reserveMessageIds(IDS_FOR.wholeProject),
    onProgress: (_c, bytes, expected) => onProgress?.(bytes, expected ?? 0),
  });
  const name = `${String(project.index).padStart(3, "0")} ${project.name}.dn2prj`;
  const bytes = await projectFile(project.name, device.firmwareVersion ?? "", read.bytes);
  const { image, payload } = await readProjectFile(name, bytes);   // (throws, naming the file, when it does not decode)
  return { name, bytes, image, payload };
}

/** One slot as a .dn2prj file's bytes, and its name. */
export async function downloadProject(device, project, onProgress) {
  const { name, bytes } = await readProjectStored(device, project, onProgress);
  return { name, bytes };
}

/** A .dn2prj file into a slot; `name` renames it on the way (up to 15, upper case). */
export async function uploadProject(device, file, bytes, slot, name, { overwrite = false, onStatus, onProgress } = {}) {
  const loaded = await readProjectFile(file, bytes);
  let image = loaded.image;
  const wanted = (name || "").toUpperCase().trim();
  if (wanted && wanted !== projectName(image)) {
    image = Uint8Array.from(image);
    writeProjectName(image, wanted);
  }
  return writeProjectToDrive({
    device, host: host(), slot, image,
    payload: buildPayload(loaded.payload.raw, image),
    name: projectName(image),
    ...(overwrite ? { overwrite: true, onBackup: (b) => backupHook({ name: `before-${slot} ${b.name ?? "project"}.bin`, bytes: b.bytes }) } : {}),
    onStatus, onProgress,
  });
}

// ---- renaming a project (the User, 2026-12-05). The name is inside the image, so it is an overwrite of the same slot:
//      read it, write the new name into a copy of the image, send it back through the same path as an upload over a slot
//      (a copy of the slot first, the write confirmed, the read-back decoded and compared) ----
export { projectFields, renameProjectFileBytes };
/** the project in a slot renamed to TYPED; refused when write-protected. ONPROGRESS (done, total, stage: "read" | "write" | "verify" | "backup").
 *  -> {outcome: "written" | "unchanged" | "cancelled", verified, from, to, notes, problem?} */
export async function renameProject(device, project, typed, { onStatus = () => {}, onProgress } = {}) {
  requireWriteEnabled();
  if (project.writable === false) throw new Error(`${project.name} is write-protected on the DN2: it refuses changes`);
  const { name, notes } = normaliseProjectName(typed);
  onStatus(`Reading ${project.name}…`);
  const read = await readProjectStored(device, project, (bytes, total) => onProgress?.(bytes, total, "read"));
  const from = projectName(read.image);
  if (name === from) return { outcome: "unchanged", verified: true, from, to: from, notes };
  const image = renamedImage(read.image, name);
  const r = await writeProjectToDrive({
    device, host: host(), slot: project.index, image,
    payload: buildPayload(read.payload.raw, image),
    name, overwrite: true,
    onBackup: (b) => backupHook({ name: `before-rename ${String(project.index).padStart(3, "0")} ${from}.bin`, bytes: b.bytes }),
    onStatus, onProgress,
  });
  if (r.cancelled) return { outcome: "cancelled", verified: false, from, to: name, notes };
  return { outcome: "written", verified: r.verified, from, to: name, notes, ...(r.problem ? { problem: r.problem } : {}) };
}

/** Delete one path after the switch and the confirm; the copy is the caller's (download first). */
async function deletePath(device, path, what) {
  requireWriteEnabled();
  if (!(await confirmHook([`Delete ${what} (${path}) on the instrument.`, "This cannot be undone on the instrument."]))) return false;
  const id = reserveMessageIds(IDS_FOR.oneMessage);
  await device.api.request(deleteRequest(id, path), id, 20_000);
  return true;
}
/** several presets or kits of one bank: ONE confirmation for all, then one delete request each; -> deleted count */
export async function deleteObjects(device, kind, bank, entries) {
  requireWriteEnabled();
  const list = entries.map((e) => `${bank}${String(e.index).padStart(3, "0")} ${e.name}`);
  if (!(await confirmHook([`Delete ${entries.length} ${kind}s on the instrument:`, ...list, "This cannot be undone on the instrument."]))) return 0;
  let n = 0;
  for (const e of entries) {
    const id = reserveMessageIds(IDS_FOR.oneMessage);
    await device.api.request(deleteRequest(id, slotPath(kind, bank, e.index)), id, 20_000);
    n++;
  }
  return n;
}
/** several projects: ONE confirmation for all, then one delete request each; -> deleted count */
export async function deleteProjects(device, projects) {
  requireWriteEnabled();
  const list = projects.map((p) => `${String(p.index).padStart(3, "0")} ${p.name}`);
  if (!(await confirmHook([`Delete ${projects.length} projects on the instrument:`, ...list, "This cannot be undone on the instrument."]))) return 0;
  let n = 0;
  for (const p of projects) {
    const id = reserveMessageIds(IDS_FOR.oneMessage);
    await device.api.request(deleteRequest(id, projectPath(p.index)), id, 20_000);
    n++;
  }
  return n;
}
export const deleteProject = (device, project) => deletePath(device, projectPath(project.index), `project ${project.index} ${project.name}`);

// ---- presets and kits ------------------------------------------------------------------------

export function listBank(device, kind, bank) {
  return listLibraryBank(device.api, kind, bank, { msgId: reserveMessageIds(IDS_FOR.wholeBank) });
}

/** a preset or kit in the STORED form (the 31-byte header, flag +29 = 1, its LZ4 chain): what the DN2's write takes
 *  back and what Transfer's files carry. (It returned the decoded body before 2026-11-27: those files could not be
 *  sent back; soundfile.js names them.) */
export async function downloadObject(device, kind, bank, index) {
  const path = slotPath(kind, bank, index);
  const f = await readStoredFile(path, { transport: device.api, ...readFormOption(path), msgId: reserveMessageIds(IDS_FOR.oneObject) });
  return f.bytes;
}

/** `slot` is the bank listing's entry for the target (a LibraryEntry); the write needs it as a storage Entry. */
/** CONFIRM (optional): a batch that asked once already passes its own (it writes into empty slots only).
 *  The DN2 packs an item again when it stores it and puts its own OS's format version into the header, so a preset of an earlier OS
 *  or a kit packed elsewhere never reads back byte for byte (stock 1.12 in the emulator, 2026-12-30): then the unpacked contents decide */
export async function uploadObject(device, kind, bank, index, bytes, name, slot, onStatus, confirm = confirmWrite) {
  const target = { ...slot, kind: "file" };
  const r = await safeWriteFile({
    gate: requireWriteEnabled, transport: device.api, path: slotPath(kind, bank, index), name, bytes, target,
    confirm: target?.occupied ? confirmWrite : confirm, overwrite: !!target?.occupied,
    onBackup: (b) => backupHook({ name: `before-${kind}-${bank}${index}.bin`, bytes: b.bytes }),
    msgId: reserveMessageIds(IDS_FOR.oneObject), verifyMsgId: reserveMessageIds(IDS_FOR.oneObject), onStatus,
  });
  if (r.committed && r.verified === false && sameContent(bytes, await downloadObject(device, kind, bank, index)))
    return { ...r, verified: true, mismatches: [] };
  return r;
}
/** two stored items unpack to the same bytes; one that does not unpack is not the same */
export function sameContent(a, b) {
  try {
    const x = decodeProjectImage(a).image, y = decodeProjectImage(b).image;
    return x.length === y.length && x.every((v, i) => v === y[i]);
  } catch (_) { return false; }
}

/** a preset's machine byte (+244) and tag bitfield (+8, big-endian) from its decoded sound object */
export async function presetInfo(device, bank, index) {
  const r = await readLibraryObject(device.api, "preset", bank, index, { msgId: reserveMessageIds(IDS_FOR.oneObject) });
  const o = r.object;
  return { machine: o[244], tags: ((o[8] << 24) | (o[9] << 16) | (o[10] << 8) | o[11]) >>> 0 };
}
/** the tag names of a bitfield, the device's pseudo entries (<SAVE>, <RESET>, <CLEAR>) left out */
export const tagNames = (bits) => decodeTags(bits).filter((t) => !t.startsWith("<"));
export { TAG_NAMES };

export const deleteObject = (device, kind, bank, index, name) =>
  deletePath(device, slotPath(kind, bank, index), `${kind} ${bank}${index} ${name}`);

export function renamePreset(device, bank, index, typed, onStatus) {
  const renameHost = {
    ...host(),
    saveCopy: async (bytes, name) => { backupHook({ name, bytes }); return name; },
  };
  return renamePresetOnDrive({ host: renameHost, device, bank, index, name: typed, onStatus });
}

// ---- editing a preset: its name and its tags (the User, 2026-11-27: "can we edit presets (on both sides)? tags and
//      names"). As DNX's rename (device/presetrename.ts): decode the stored file's chain, write the fields into the
//      sound object, encode it under the same header, and check it decodes back to exactly that. The tags are the
//      object's u32 at +8, big-endian (as presetInfo reads them); the device's pseudo entries (<SAVE>...) are kept ----
const TAGS_AT = 8;
const PSEUDO = encodeTags(TAG_NAMES.filter((t) => t.startsWith("<")));
/** tag names -> their bits */
export const encodeTagNames = (names) => encodeTags(names);
/** the tag names a preset can carry (the pseudo entries left out) */
export const presetTagNames = () => TAG_NAMES.filter((t) => !t.startsWith("<"));
function presetBody(stored) {
  if (!stored || stored.length <= 29 || stored[29] !== 1) throw new Error("not a stored-form preset (flag at +29 is not 1)");
  const body = decodeProjectImage(stored).image;
  if (body[0] === 0x44 && body[1] === 0x4e && body[2] === 0x31 && body[3] === 0x53) throw new Error("a Digitone 1 sound (DN1S): only Digitone II presets can be edited here");
  const at = objectInStoredBody(body).prefix.length;
  if (body[at] !== 0xbe || body[at + 1] !== 0xef || body[at + 2] !== 0xba || body[at + 3] !== 0xce) throw new Error("no sound object in this preset");
  return { body, at };
}
const nameAt = (b, at) => { let s = ""; for (let i = 0; i < SOUND_NAME_SIZE; i++) { const c = b[at + SOUND_NAME_OFFSET + i]; if (!c) break; s += String.fromCharCode(c); } return s; };
const tagsAt = (b, at) => ((b[at + TAGS_AT] << 24) | (b[at + TAGS_AT + 1] << 16) | (b[at + TAGS_AT + 2] << 8) | b[at + TAGS_AT + 3]) >>> 0;
/** a stored preset's {name, tags: [names]} */
export function presetFields(stored) {
  const { body, at } = presetBody(stored);
  return { name: nameAt(body, at), tags: tagNames(tagsAt(body, at)) };
}
/** STORED with EDIT {name?, tags?: [names]} -> {bytes, from, to, notes, changed} (throws rather than guess) */
export function editPresetBytes(stored, edit) {
  const { body, at } = presetBody(stored);
  const from = { name: nameAt(body, at), bits: tagsAt(body, at) };
  const to = { ...from };
  let notes = [];
  const edited = Uint8Array.from(body);
  if (edit.name != null) {
    const n = normaliseName(edit.name);
    if (!n.name) throw new Error("a preset needs a name (an empty name reads as an empty slot)");
    to.name = n.name; notes = n.notes;
    const field = new Uint8Array(SOUND_NAME_SIZE);
    for (let i = 0; i < to.name.length; i++) field[i] = to.name.charCodeAt(i);
    edited.set(field, at + SOUND_NAME_OFFSET);
  }
  if (edit.tags != null) {
    to.bits = ((from.bits & PSEUDO) | encodeTags(edit.tags.filter((t) => !t.startsWith("<")))) >>> 0;
    edited.set([to.bits >>> 24 & 255, to.bits >>> 16 & 255, to.bits >>> 8 & 255, to.bits & 255], at + TAGS_AT);
  }
  const out = (bytes, changed) => ({ bytes, notes, changed, from: { name: from.name, tags: tagNames(from.bits) }, to: { name: to.name, tags: tagNames(to.bits) } });
  if (to.name === from.name && to.bits === from.bits) return out(stored, false);
  const bytes = buildPayload(stored, edited);
  const back = decodeProjectImage(bytes).image;
  if (back.length !== edited.length || back.some((b, i) => b !== edited[i])) throw new Error("the rebuilt preset does not decode to the edited one; nothing was written");
  for (let i = 0; i < 31; i++) if (i !== 29 && bytes[i] !== stored[i]) throw new Error(`the rebuilt preset's header changed at +${i}; nothing was written`);
  return out(bytes, true);
}
/** EDIT {name?, tags?} the preset in BANK/INDEX on the DN2: refused when write-protected; a copy first (the page's
 *  backup hook), the write confirmed, then read back. -> {outcome: "written" | "unchanged" | "cancelled", verified, from, to, notes} */
export async function editPreset(device, bank, index, edit, onStatus = () => {}) {
  requireWriteEnabled();
  const transport = device.api, path = slotPath("preset", bank, index);
  const listId = reserveMessageIds(IDS_FOR.oneMessage);
  const target = wholeListing(await transport.request(listRequest(listId, bankPath("preset", bank)), listId, 10_000), bankPath("preset", bank))
    .entries.find((e) => e.kind === "file" && e.index === index);
  if (!target || !target.occupied) throw new Error(`${path} is empty`);
  if (target.writable === false) throw new Error(`${target.name} is write-protected on the DN2: it refuses changes`);
  onStatus(`Reading ${target.name}…`);
  const stored = await readStoredFile(path, { transport, ...readFormOption(path), msgId: reserveMessageIds(IDS_FOR.oneObject) });
  const plan = editPresetBytes(stored.bytes, edit);
  if (!plan.changed) return { outcome: "unchanged", verified: true, ...plan };
  const result = await safeWriteFile({
    gate: requireWriteEnabled, transport, path, name: plan.to.name, bytes: plan.bytes, target, overwrite: true,
    onBackup: async (backup) => backupHook({ name: `before-edit ${bank}${String(index).padStart(3, "0")} ${target.name}.dn2pst`, bytes: backup.bytes }),
    confirm: confirmWrite, msgId: reserveMessageIds(IDS_FOR.oneObject), verifyMsgId: reserveMessageIds(IDS_FOR.oneObject), skipVerify: true, onStatus,
  });
  if (result.cancelled) return { outcome: "cancelled", verified: false, ...plan };
  onStatus("Reading it back…");
  const back = await readStoredFile(path, { transport, ...readFormOption(path), msgId: reserveMessageIds(IDS_FOR.oneObject) });
  const want = decodeProjectImage(plan.bytes).image, held = decodeProjectImage(back.bytes).image;
  const verified = held.length === want.length && held.every((b, i) => b === want[i]);
  return { outcome: "written", verified, ...plan };
}

// ---- backup ----------------------------------------------------------------------------------

const backupHost = { ids: pageMessageIds, wrapProject: projectFile };

/** Every project, soundbank and kit: {backup: {manifest, files}, failed}. */
export function backupDevice(device, options) {
  return coreBackup(device, backupHost, options);
}

/** A .dnx zip from {manifest, files} plus extra files (ours, under wishes/), and its file name. */
export async function packWithExtras(backup, extras = []) {
  const merged = { ...backup, files: [...backup.files, ...extras] };
  return { name: backupFileName(backup.manifest), bytes: await packBackup(merged) };
}

export { openBackup };
