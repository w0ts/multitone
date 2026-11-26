// The manager's one door into DNX (third_party/DNX, github.com/NoiseAndMatter/DNX, AGPL-3.0): stock's
// +Drive file API (0x53..0x5e) for projects, presets (soundbanks) and kits, DNX's write safeguards
// and its .dnx backup. Built by scripts/build_dnx.sh into ./dnx/; "@noiseandmatter/dnx-core/" is
// mapped by the page's import map. Nothing here touches the DOM.
import { connectDevice, listDeviceProjects, openDeviceProject } from "./dnx/web/src/devicesource.js";
import { pageMessageIds, reserveMessageIds } from "./dnx/web/src/messageids.js";
import { setWriteEnabled, isWriteEnabled, requireWriteEnabled } from "./dnx/web/src/writeenable.js";
import { projectFile, packBackup } from "./dnx/web/src/dnxfile.js";
import { openBackup } from "./dnx/web/src/dnxopen.js";
import { readProjectFile } from "./dnx/web/src/project.js";
import { backupDevice as coreBackup } from "@noiseandmatter/dnx-core/device/backup.js";
import { writeProjectToDrive, projectPath } from "@noiseandmatter/dnx-core/device/driveproject.js";
import { listLibraryBank, readLibraryObject, slotPath, BANK_SIZE } from "@noiseandmatter/dnx-core/device/library.js";
import { safeWriteFile, describeFileWrite } from "@noiseandmatter/dnx-core/device/safewrite.js";
import { renamePresetOnDrive } from "@noiseandmatter/dnx-core/device/renamepreset.js";
import { TAG_NAMES, decodeTags } from "@noiseandmatter/dnx-core/project/tags.js";
import { deleteRequest } from "@noiseandmatter/dnx-core/device/storage.js";
import { IDS_FOR } from "@noiseandmatter/dnx-core/device/messageids.js";
import { buildPayload } from "@noiseandmatter/dnx-core/project/write.js";
import { projectName, writeProjectName } from "@noiseandmatter/dnx-core/project/dn2image.js";
import { backupFileName } from "@noiseandmatter/dnx-core/project/dnxfile.js";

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
export function listProjects(device) {
  return listDeviceProjects(device);
}

/** One slot as a .dn2prj file's bytes, and its name. */
export async function downloadProject(device, project, onProgress) {
  const read = await openDeviceProject(device, project, (_c, bytes, total) => onProgress?.(bytes, total));
  const bytes = await projectFile(project.name, device.firmwareVersion ?? "", read.bytes);
  return { name: `${String(project.index).padStart(3, "0")} ${project.name}.dn2prj`, bytes };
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

export async function downloadObject(device, kind, bank, index) {
  const r = await readLibraryObject(device.api, kind, bank, index, { msgId: reserveMessageIds(IDS_FOR.oneObject) });
  return r.body;          // the stored file as the +Drive holds it: what an upload writes back
}

/** `slot` is the bank listing's entry for the target (a LibraryEntry); the write needs it as a storage Entry. */
export function uploadObject(device, kind, bank, index, bytes, name, slot, onStatus) {
  const target = { ...slot, kind: "file" };
  return safeWriteFile({
    gate: requireWriteEnabled, transport: device.api, path: slotPath(kind, bank, index), name, bytes, target,
    confirm: confirmWrite, overwrite: !!target?.occupied,
    onBackup: (b) => backupHook({ name: `before-${kind}-${bank}${index}.bin`, bytes: b.bytes }),
    msgId: reserveMessageIds(IDS_FOR.oneObject), verifyMsgId: reserveMessageIds(IDS_FOR.oneObject), onStatus,
  });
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
