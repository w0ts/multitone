// Preset and kit files on the computer (the User, 2026-11-27: editing presets on both sides showed the files did not
// round-trip). Two forms are read:
//   - Elektron Transfer's .dn2pst: a zip of manifest.json ({FormatVersion "1.0", ProductType [], Payload NAME,
//     FileType "Sound", FirmwareVersion, MetaInfo {Tags [...]}}) and the entry NAME, the preset in the STORED form
//     (the 31-byte container header, flag +29 = 1, an LZ4 chain): measured on the User's own Transfer files;
//   - the bare stored form (what this manager saves for kits: no Transfer kit file was at hand to copy its layout).
// Refused, with the reason: the decoded body an earlier manager saved (it starts with the object's BEEFBACE magic):
// the DN2's write takes only the stored form, so it cannot go back; save it again from the DN2.
// (the zip code is DNX's, loaded when a file is read or written: the manager must start without DNX, main.js)

const isZip = (b) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const isStored = (b) => b.length > 31 && b[29] === 1;
const isDecoded = (b) => b.length > 4 && b[0] === 0xbe && b[1] === 0xef && b[2] === 0xba && b[3] === 0xce;

/** NAME, BYTES of a local file -> {stored, manifest | null} (throws a plain reason when it cannot be sent) */
export async function readSoundFile(name, bytes) {
  if (isZip(bytes)) {
    const { readZip } = await import("./dnx/web/src/zip.js");
    const files = await readZip(bytes);
    let manifest = null;
    try { manifest = JSON.parse(new TextDecoder().decode(files.get("manifest.json"))); } catch (_) { manifest = null; }
    const entry = manifest?.Payload && files.has(manifest.Payload) ? manifest.Payload : [...files.keys()].find((k) => k !== "manifest.json");
    const stored = entry && files.get(entry);
    if (!stored || !isStored(stored)) throw new Error(`${name}: the zip holds no stored preset or kit`);
    return { stored, manifest };
  }
  if (isStored(bytes)) return { stored: bytes, manifest: null };
  if (isDecoded(bytes)) throw new Error(`${name}: saved by an earlier version of this page in a form the DN2 cannot take back; save it again from the DN2 (←)`);
  throw new Error(`${name}: not a preset or kit file this page knows`);
}

/** a preset as Transfer writes it: a zip of manifest.json and NAME (the stored form); TAGS: the tag names */
export async function presetZip(name, stored, tags = [], firmware = "") {
  const manifest = { FormatVersion: "1.0", ProductType: [], Payload: name, FileType: "Sound", FirmwareVersion: firmware, MetaInfo: { Tags: tags } };
  const { zip } = await import("./zipout.js");
  return await zip([
    { path: "manifest.json", bytes: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) },
    { path: name, bytes: stored },
  ]);
}
