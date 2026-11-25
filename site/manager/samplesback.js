// Our samples in backups: read back over the sample link (F0 00 20 3C 7D 01; csrc/sampler/link.c,
// lib.c). The read-back commands come with the firmware's link protocol that adds them
// (docs/sampler.md, "Reading back (backup)"). Until the instrument runs such a build, a backup holds
// the stock parts only and says so.

/** The link protocol from which the read-back exists (set with the firmware change). */
export const READBACK_PROTO = Infinity;

function readbackMissing(link) {
  if (!link?.dev) return "the sample link is not connected (press Connect above): samples left out";
  if (link.dev.proto < READBACK_PROTO) return `the instrument's sample link (${link.dev.proto}) cannot read samples back yet: samples left out`;
  return "";
}

/** A project's samples: {files: [{path, bytes}], missing: "" | why they were left out}. */
export async function projectSamples(link, _slot, _say) {
  const missing = readbackMissing(link);
  if (missing) return { files: [], missing };
  throw new Error("sample read-back: not built yet");
}

/** Every library sample, the pool image and the 128 pool lists, for a full backup. */
export async function allSamples(link, _say) {
  const missing = readbackMissing(link);
  if (missing) return { files: [], missing };
  throw new Error("sample read-back: not built yet");
}

export async function restoreProjectSamples(_link, _slot, _samples, _say) {
  throw new Error("restoring a project's samples needs the sample link's read-back firmware: not built yet");
}
