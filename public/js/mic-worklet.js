// Runs on the audio thread in Studio: mixes the mic to mono, resamples it,
// and encodes ~60 ms packets as IMA ADPCM (4 bits per sample) for the live stream.
//
// Packet layout (little-endian), shared with live.js:
//   0  u8   1 (audio packet; video frames start with 0xFF or "R")
//   1  u8   1 (codec: IMA ADPCM, mono)
//   2  u16  sequence number
//   4  u32  sample rate
//   8  i16  predictor at packet start
//   10 u8   step index at packet start
//   11 u8   reserved
//   12 u32  sample count
//   16 ...  samples, two per byte, low nibble first

const STEPS = new Int16Array([
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107,
  118, 130, 143, 157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894,
  6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794,
  32767,
]);
const INDEX = new Int8Array([-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]);
const HEADER = 16;

// RBJ low-pass biquad (Butterworth Q) used as an anti-aliasing filter before downsampling.
function lowpass(fc, fs) {
  const w = (2 * Math.PI * fc) / fs;
  const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
  const cos = Math.cos(w);
  const a0 = 1 + alpha;
  return { b0: (1 - cos) / 2 / a0, b1: (1 - cos) / a0, b2: (1 - cos) / 2 / a0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0, x1: 0, x2: 0, y1: 0, y2: 0 };
}
function biquad(f, x) {
  const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
  f.x2 = f.x1;
  f.x1 = x;
  f.y2 = f.y1;
  f.y1 = y;
  return y;
}

class MicEncoder extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { rate, packetMs = 60 } = options.processorOptions;
    this.rate = rate;
    this.ratio = sampleRate / rate; // input samples per output sample
    this.filters = this.ratio > 1 ? [lowpass(0.45 * rate, sampleRate), lowpass(0.45 * rate, sampleRate)] : [];
    this.t = 0; // position of the next output sample between prev (0) and the current input (1)
    this.prev = 0;
    this.size = Math.round((rate * packetMs) / 1000);
    this.pcm = new Int16Array(this.size);
    this.n = 0;
    this.peak = 0;
    this.pred = 0;
    this.index = 0;
    this.seq = 0;
    this.running = true;
    this.port.onmessage = (e) => {
      if (e.data === "stop") this.running = false;
    };
  }

  encode() {
    const out = new ArrayBuffer(HEADER + Math.ceil(this.size / 2));
    const dv = new DataView(out);
    dv.setUint8(0, 1);
    dv.setUint8(1, 1);
    dv.setUint16(2, this.seq++ & 0xffff, true);
    dv.setUint32(4, this.rate, true);
    dv.setInt16(8, this.pred, true);
    dv.setUint8(10, this.index);
    dv.setUint32(12, this.size, true);
    const bytes = new Uint8Array(out, HEADER);
    let pred = this.pred;
    let index = this.index;
    for (let i = 0; i < this.size; i++) {
      let diff = this.pcm[i] - pred;
      let nib = 0;
      if (diff < 0) {
        nib = 8;
        diff = -diff;
      }
      let step = STEPS[index];
      let delta = step >> 3;
      if (diff >= step) { nib |= 4; diff -= step; delta += step; }
      step >>= 1;
      if (diff >= step) { nib |= 2; diff -= step; delta += step; }
      step >>= 1;
      if (diff >= step) { nib |= 1; delta += step; }
      pred += nib & 8 ? -delta : delta;
      if (pred > 32767) pred = 32767;
      else if (pred < -32768) pred = -32768;
      index += INDEX[nib];
      if (index < 0) index = 0;
      else if (index > 88) index = 88;
      if (i & 1) bytes[i >> 1] |= nib << 4;
      else bytes[i >> 1] = nib;
    }
    this.pred = pred;
    this.index = index;
    this.port.postMessage({ packet: out, peak: this.peak }, [out]);
    this.peak = 0;
    this.n = 0;
  }

  push(y) {
    const a = y < 0 ? -y : y;
    if (a > this.peak) this.peak = a;
    const s = Math.round(y * 32767);
    this.pcm[this.n++] = s > 32767 ? 32767 : s < -32768 ? -32768 : s;
    if (this.n === this.size) this.encode();
  }

  process(inputs) {
    if (!this.running) return false;
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const left = input[0];
    const right = input[1];
    for (let i = 0; i < left.length; i++) {
      let x = right ? (left[i] + right[i]) * 0.5 : left[i];
      for (const f of this.filters) x = biquad(f, x);
      // Linear interpolation between the previous and current input sample.
      while (this.t <= 1) {
        this.push(this.prev + (x - this.prev) * this.t);
        this.t += this.ratio;
      }
      this.t -= 1;
      this.prev = x;
    }
    return true;
  }
}

registerProcessor("mic-encoder", MicEncoder);
