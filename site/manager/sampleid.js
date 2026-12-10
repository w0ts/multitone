// A sample's identity, the Multitone standard: the Digitakt II's own (spec/sample-identity.md; the Python reference
// is conformance/mtkit/sampleid.py, the C one dn2-wishes csrc/mtdata/lookup3_dt2.c).
//
//     hash = lookup3(H64 || PCM || 16 zero bytes) | 1      size = 64 + PCM bytes
//
// H64 is the DT2's 64-byte sample header, PCM the interleaved int16 frames, both big-endian. lookup3 is Bob Jenkins'
// public-domain lookup3.c over big-endian 32-bit words (hashbig), every state word 0x43FA243A at the start, no length
// term; 0 bytes fed return c unmixed. Computed here by the manager itself (DNX is not changed). Nothing here touches
// the DOM.

export const STATE = 0x43fa243a;            // 0xDEADBEEF + 0x654C654B ("eLeK")
export const HEADER = 64;
export const TRAILER = 16;
export const RATE = 48000;
export const LOOP_NONE = 0x7f;              // the header's loop type: 0x7F no loop, 0x00 forward

const rot = (x, k) => ((x << k) | (x >>> (32 - k))) >>> 0;
const be32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;

// The streaming form: update() with pieces of any size, then value(). The last 1..12 bytes always wait for value().
export class Lookup3 {
  constructor(state = STATE) {
    this.a = this.b = this.c = state >>> 0;
    this.hold = new Uint8Array(12);
    this.held = 0;
  }

  block(k, i) {
    let a = (this.a + be32(k, i)) >>> 0, b = (this.b + be32(k, i + 4)) >>> 0, c = (this.c + be32(k, i + 8)) >>> 0;
    a = ((a - c) >>> 0) ^ rot(c, 4);   c = (c + b) >>> 0;
    b = ((b - a) >>> 0) ^ rot(a, 6);   a = (a + c) >>> 0;
    c = ((c - b) >>> 0) ^ rot(b, 8);   b = (b + a) >>> 0;
    a = ((a - c) >>> 0) ^ rot(c, 16);  c = (c + b) >>> 0;
    b = ((b - a) >>> 0) ^ rot(a, 19);  a = (a + c) >>> 0;
    c = ((c - b) >>> 0) ^ rot(b, 4);   b = (b + a) >>> 0;
    this.a = a >>> 0; this.b = b >>> 0; this.c = c >>> 0;
  }

  update(bytes) {
    const p = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let i = 0, n = p.length;
    while (n > 0) {
      if (this.held === 12) { this.block(this.hold, 0); this.held = 0; }
      if (this.held === 0) {
        while (n > 12) { this.block(p, i); i += 12; n -= 12; }
      }
      const take = Math.min(12 - this.held, n);
      this.hold.set(p.subarray(i, i + take), this.held);
      this.held += take; i += take; n -= take;
    }
    return this;
  }

  value() {
    if (this.held === 0) return this.c >>> 0;
    const k = new Uint8Array(12);
    k.set(this.hold.subarray(0, this.held));
    let a = (this.a + be32(k, 0)) >>> 0, b = (this.b + be32(k, 4)) >>> 0, c = (this.c + be32(k, 8)) >>> 0;
    c = ((c ^ b) - rot(b, 14)) >>> 0;
    a = ((a ^ c) - rot(c, 11)) >>> 0;
    b = ((b ^ a) - rot(a, 25)) >>> 0;
    c = ((c ^ b) - rot(b, 16)) >>> 0;
    a = ((a ^ c) - rot(c, 4)) >>> 0;
    b = ((b ^ a) - rot(a, 14)) >>> 0;
    c = ((c ^ b) - rot(b, 24)) >>> 0;
    return c;
  }
}

export function lookup3(bytes, state = STATE) {
  return new Lookup3(state).update(bytes).value();
}

// H64: type 0, stereo = channels - 1, the PCM byte count, 48000, loop start, loop end, loop type; the rest zero. The
// defaults are what the DT2's own recorder writes (loop 0..0, no loop).
export function header(channels, pcmBytes, loopStart = 0, loopEnd = 0, loopType = LOOP_NONE) {
  if (channels !== 1 && channels !== 2) throw new RangeError(`channels ${channels}: 1 or 2`);
  if (!Number.isInteger(pcmBytes) || pcmBytes < 0 || pcmBytes % (2 * channels))
    throw new RangeError(`${pcmBytes} PCM bytes: not whole ${channels}-channel int16 frames`);
  const h = new Uint8Array(HEADER), v = new DataView(h.buffer);
  h[1] = channels - 1;
  v.setUint32(4, pcmBytes);
  v.setUint32(8, RATE);
  v.setUint32(12, loopStart >>> 0);
  v.setUint32(16, loopEnd >>> 0);
  h[20] = loopType & 0xff;
  return h;
}

// {hash, size} of interleaved big-endian int16 frames
export function identity(pcmBe, channels, loopStart = 0, loopEnd = 0, loopType = LOOP_NONE) {
  const s = new Lookup3().update(header(channels, pcmBe.length, loopStart, loopEnd, loopType));
  s.update(pcmBe).update(new Uint8Array(TRAILER));
  return { hash: (s.value() | 1) >>> 0, size: HEADER + pcmBe.length };
}

// interleaved int16 values (an Int16Array, a WAV's samples) -> the big-endian bytes the identity hashes
export function pcmBe(samples) {
  const out = new Uint8Array(samples.length * 2), v = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) v.setInt16(2 * i, samples[i]);
  return out;
}

// a WAV data chunk's little-endian int16 bytes -> big-endian
export function pcmBeFromLe(le) {
  if (le.length % 2) throw new RangeError("odd PCM byte count");
  const out = new Uint8Array(le.length);
  for (let i = 0; i < le.length; i += 2) { out[i] = le[i + 1]; out[i + 1] = le[i]; }
  return out;
}
