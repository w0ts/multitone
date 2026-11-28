// A fake of site/manager/dnx.js (the manager's one door into DNX), served in its place by the page checks
// (web_manager_panes_check.mjs) through the DevTools Fetch domain: an instrument held in memory, no MIDI, no DNX.
// Presets and kits only (bank listings, reads, writes, deletes), with the page's confirmation asked once per write as
// DNX's safeWriteFile asks it. What it did is in window.fakeDnx: {store, writes, confirms}.
export const BANKS = ["A", "B", "C", "D", "E", "F", "G", "H"];
export const BANK_SIZE = { preset: 256, kit: 128 };
export const TAG_NAMES = [];

let confirmHook = async () => false;
export function setHooks({ confirm }) { if (confirm) confirmHook = confirm; }
let writeOn = false;
export const setWriteEnabled = (on) => { writeOn = !!on; };
export const isWriteEnabled = () => writeOn;
export const describeFileWrite = (r) => [`Write ${r.name} to ${r.path}.`];

// a preset as the DN2's write takes it, the STORED form: a 31-byte header with the stored flag (+29 = 1), then (here)
// the text (the manager's soundfile.js refuses anything else, and wraps presets in Transfer's zip on ←)
const bytes = (text) => { const t = new TextEncoder().encode(text), out = new Uint8Array(31 + t.length); out[29] = 1; out.set(t, 31); return out; };
// slot "kind/bank/index" -> {name, bytes}; bank A of presets holds three
const store = new Map([
  ["preset/A/1", { name: "KICK", bytes: bytes("fake preset KICK") }],
  ["preset/A/2", { name: "BASS", bytes: bytes("fake preset BASS") }],
  ["preset/A/4", { name: "LEAD", bytes: bytes("fake preset LEAD") }],
]);
const writes = [], confirms = [];
window.fakeDnx = { store, writes, confirms };
const key = (kind, bank, index) => `${kind}/${bank}/${index}`;

export async function connect() {
  return { name: "Digitone II (fake)", firmwareVersion: "1.12", close() {} };
}

export async function listBank(_device, kind, bank) {
  const entries = [];
  for (let i = 1; i <= BANK_SIZE[kind]; i++) {
    const o = store.get(key(kind, bank, i));
    entries.push({ index: i, name: o ? o.name : "", occupied: !!o, writable: true, size: 100 });
  }
  return { kind, bank, path: `/${kind}s/${bank}`, entries, used: entries.filter((e) => e.occupied).length };
}

export async function downloadObject(_device, kind, bank, index) {
  const o = store.get(key(kind, bank, index));
  if (!o) throw new Error(`${bank}${index}: empty`);
  return o.bytes;
}

export async function uploadObject(_device, kind, bank, index, data, name, slot, _onStatus, confirm) {
  if (!writeOn) throw new Error("writing is off");
  const lines = [`Write ${name} to /${kind}s/${bank}/${index}${slot?.occupied ? " (replacing it)" : ""}.`];
  // a batch that asked once passes its own CONFIRM (empty slots only); the per-file question is the fake's hook
  if (!confirm) confirms.push(lines);
  if (!(await (confirm || confirmHook)(lines))) return { cancelled: true, written: 0, verified: false };
  store.set(key(kind, bank, index), { name: name.toUpperCase(), bytes: Uint8Array.from(data) });
  writes.push({ kind, bank, index, name, size: data.length });
  return { cancelled: false, written: data.length, verified: true };
}

export async function presetInfo() { return { machine: 1, tags: 0 }; }
export const tagNames = () => [];
export const presetTagNames = () => [];
export const encodeTagNames = () => 0;
export const presetFields = () => ({ name: "", tags: [] });

export async function deleteObjects(_device, kind, bank, entries) {
  if (!(await confirmHook([`Delete ${entries.length} ${kind}s`]))) return 0;
  for (const e of entries) store.delete(key(kind, bank, e.index));
  return entries.length;
}
export async function deleteObject(_device, kind, bank, index) {
  if (!(await confirmHook([`Delete ${bank}${index}`]))) return false;
  store.delete(key(kind, bank, index));
  return true;
}
export async function renamePreset() { throw new Error("not in the fake"); }

export async function listProjects() { return []; }
export async function backupDevice() { throw new Error("not in the fake"); }
