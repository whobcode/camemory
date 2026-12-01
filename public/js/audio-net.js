// Plays the IMA ADPCM packets made by mic-worklet.js (see there for the layout): the
// camera's sound on Live pages, and viewers' voices in Studio and on other Live pages.

const STEPS = new Int16Array([
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107,
  118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
  6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767,
]);
const INDEX = new Int8Array([-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]);

/** Packet types (first byte of a binary message). */
export const AUDIO_PACKET = 1;
export const FRAME_PACKET = 2;
export const TALK_PACKET = 3;

/** Byte 11 of an audio packet: the camera slot (camera sound) or voice id (talk). */
export const packetTag = (buf) => (buf.byteLength > 11 ? new Uint8Array(buf, 11, 1)[0] : 0);

/** Decodes one packet into an AudioBuffer, or null if it isn't one we understand. */
export function decodePacket(ctx, buf) {
  if (buf.byteLength < 16) return null;
  const dv = new DataView(buf);
  if (dv.getUint8(1) !== 1) return null; // unknown codec
  const rate = dv.getUint32(4, true);
  const n = dv.getUint32(12, true);
  if (!n || rate < 3000 || rate > 96000 || buf.byteLength < 16 + Math.ceil(n / 2)) return null;
  let pred = dv.getInt16(8, true);
  let index = Math.min(88, dv.getUint8(10));
  const data = new Uint8Array(buf, 16);
  const audio = ctx.createBuffer(1, n, rate);
  const out = audio.getChannelData(0);
  for (let i = 0; i < n; i++) {
    const nib = (data[i >> 1] >> ((i & 1) << 2)) & 15;
    const step = STEPS[index];
    let delta = step >> 3;
    if (nib & 4) delta += step;
    if (nib & 2) delta += step >> 1;
    if (nib & 1) delta += step >> 2;
    pred += nib & 8 ? -delta : delta;
    if (pred > 32767) pred = 32767;
    else if (pred < -32768) pred = -32768;
    index += INDEX[nib];
    if (index < 0) index = 0;
    else if (index > 88) index = 88;
    out[i] = pred / 32768;
  }
  return audio;
}

/**
 * Schedules packets back to back with a small jitter buffer that grows when the
 * network stutters, and drops packets when it falls too far behind.
 */
export class PacketPlayer {
  constructor(ctx, dest, { min = 0.2, max = 0.8 } = {}) {
    this.ctx = ctx;
    this.dest = dest;
    this.min = min;
    this.max = max;
    this.next = 0;
    this.lead = min;
    this.lastAt = 0;
  }

  reset() {
    this.next = 0;
    this.lead = this.min;
  }

  /** Plays one packet; returns when it ends (AudioContext time), or 0 if it was dropped. */
  play(buf) {
    const ctx = this.ctx;
    if (ctx.state !== "running") return 0;
    const audio = decodePacket(ctx, buf);
    if (!audio) return 0;
    const now = ctx.currentTime;
    if (this.next < now + 0.01) {
      // First packet, or the buffer ran dry: wait a little longer from now on.
      if (this.next > 0 && now - this.lastAt < 2) this.lead = Math.min(this.max, this.lead + 0.05);
      this.next = now + this.lead;
    } else if (this.next > now + this.lead + 0.5) {
      return 0; // too far behind (e.g. after a stall): drop packets until we catch up
    }
    const src = ctx.createBufferSource();
    src.buffer = audio;
    src.connect(this.dest);
    src.start(this.next);
    this.next += audio.duration;
    this.lastAt = now;
    return this.next;
  }
}
