// SPDX-License-Identifier: AGPL-3.0-or-later
// Samples read back with fast transfer when the DN2 offers it (2026-12-28, the User: fast mode for the big things, samples
// read back; Wishes' USB TRANSFER mode, 101 READ). The Backup tab and the Projects tab's "with samples" run their samples
// phase through here: fast transfer turned on in a job of its own with the engine free (the DN2 refuses the switch while it
// is held), the reads (samplesback.js readSectors) as USB blocks, a drop connected again (fastlink.js reopenFast), fast
// transfer off at the end. Without it (another firmware, no WebUSB, the DN2 busy): the reads by MIDI exactly as before, in a
// job that holds the engine.
import { openFast, reopenFast } from "./fastlink.js";
import { withFastReads } from "./samplesback.js";
import { ask, linkTransfer } from "./ui.js";

/** FN() as a job of LABEL -> {result, note} (NOTE: why it went by MIDI, or ""), or undefined: a job failed (said on the page) */
export async function readbackJob(ctx, label, fn, say = () => {}) {
  const fast = await ctx.job("Turning on fast transfer", () => openFast(ctx), { pause: false });
  if (!fast?.read) {
    const note = fast?.why ? `samples read by MIDI: ${fast.why}` : "";
    const result = await ctx.job(label, () => linkTransfer(ctx.link(), fn), { pause: true });
    return result === undefined ? undefined : { result, note };
  }
  const r = await ctx.job(label, () => withFastReads(fast, fn, { say, ask, reopen: () => reopenFast(ctx) }), { pause: false });
  if (r === undefined) await fast.close().catch(() => {});      // (withFastReads closes it; a job refused before it ran did not)
  return r;
}
