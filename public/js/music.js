// Built-in music for videos. Every track is composed here and synthesized in the browser
// (Web Audio, rendered offline into a loop), so there's nothing to license or download.

export const MUSIC = [
  { id: "sunny", name: "Sunny", icon: "☀️", mood: "Upbeat pop" },
  { id: "lofi", name: "Lo-fi", icon: "🎧", mood: "Laid-back beats" },
  { id: "chill", name: "Chill", icon: "🌊", mood: "Soft and dreamy" },
  { id: "drive", name: "Night drive", icon: "🌃", mood: "Synthwave" },
  { id: "bounce", name: "Bounce", icon: "🔊", mood: "Hip-hop groove" },
  { id: "epic", name: "Epic", icon: "🎬", mood: "Cinematic" },
];

const SR = 32000; // plenty for music on phone and laptop speakers, and quicker to make
const cache = new Map();

/** The track as a seamless loop (AudioBuffer). Rendered once, then cached. */
export function renderTrack(id) {
  if (!cache.has(id)) {
    const p = build(id);
    p.catch(() => cache.delete(id));
    cache.set(id, p);
  }
  return cache.get(id);
}

const hz = (m) => 440 * 2 ** ((m - 69) / 12);

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

function instruments(ctx, out, { reverb = 0.25, delay = 0.5, beat = 0.5 } = {}) {
  const noise = ctx.createBuffer(1, SR * 2, SR);
  const nd = noise.getChannelData(0);
  for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;

  // Reverb: a convolver with a decaying noise impulse.
  const ir = ctx.createBuffer(2, SR * 1.8, SR);
  for (let c = 0; c < 2; c++) {
    const d = ir.getChannelData(c);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / d.length, 3.2);
  }
  const conv = ctx.createConvolver();
  conv.buffer = ir;
  const rev = ctx.createGain();
  rev.gain.value = reverb;
  rev.connect(conv);
  conv.connect(out);

  // Echo: dotted-eighth delay with filtered feedback.
  const dl = ctx.createDelay(2);
  dl.delayTime.value = beat * 0.75;
  const fb = ctx.createGain();
  fb.gain.value = 0.38;
  const tone = ctx.createBiquadFilter();
  tone.type = "lowpass";
  tone.frequency.value = 2600;
  const dly = ctx.createGain();
  dly.gain.value = delay;
  dly.connect(dl);
  dl.connect(tone);
  tone.connect(fb);
  fb.connect(dl);
  tone.connect(out);

  const env = (g, t, v, a, d) => {
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(v, t + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t + a + d);
  };
  const send = (node, r = 0, e = 0) => {
    node.connect(out);
    if (r) {
      const g = ctx.createGain();
      g.gain.value = r;
      node.connect(g);
      g.connect(rev);
    }
    if (e) {
      const g = ctx.createGain();
      g.gain.value = e;
      node.connect(g);
      g.connect(dly);
    }
  };
  const noiseSrc = (t, dur) => {
    const s = ctx.createBufferSource();
    s.buffer = noise;
    s.start(t, Math.random() * 1.5, dur + 0.05);
    return s;
  };

  return {
    kick(t, v = 1) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.setValueAtTime(150, t);
      o.frequency.exponentialRampToValueAtTime(42, t + 0.13);
      env(g, t, v, 0.003, 0.38);
      o.connect(g);
      send(g);
      o.start(t);
      o.stop(t + 0.45);
    },
    snare(t, v = 1, r = 0.25) {
      const s = noiseSrc(t, 0.25);
      const f = ctx.createBiquadFilter();
      f.type = "highpass";
      f.frequency.value = 1300;
      const g = ctx.createGain();
      env(g, t, v * 0.55, 0.002, 0.19);
      s.connect(f);
      f.connect(g);
      send(g, r);
      const o = ctx.createOscillator();
      o.type = "triangle";
      o.frequency.setValueAtTime(200, t);
      o.frequency.exponentialRampToValueAtTime(140, t + 0.08);
      const og = ctx.createGain();
      env(og, t, v * 0.35, 0.002, 0.1);
      o.connect(og);
      send(og);
      o.start(t);
      o.stop(t + 0.15);
    },
    clap(t, v = 1) {
      const s = noiseSrc(t, 0.3);
      const f = ctx.createBiquadFilter();
      f.type = "bandpass";
      f.frequency.value = 1500;
      f.Q.value = 0.9;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      for (const k of [0, 0.011, 0.022]) {
        g.gain.setValueAtTime(v * 0.7, t + k);
        g.gain.exponentialRampToValueAtTime(v * 0.1, t + k + 0.009);
      }
      g.gain.setValueAtTime(v * 0.6, t + 0.033);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      s.connect(f);
      f.connect(g);
      send(g, 0.3);
    },
    rim(t, v = 0.5) {
      const s = noiseSrc(t, 0.06);
      const f = ctx.createBiquadFilter();
      f.type = "bandpass";
      f.frequency.value = 2600;
      f.Q.value = 3;
      const g = ctx.createGain();
      env(g, t, v, 0.001, 0.05);
      s.connect(f);
      f.connect(g);
      send(g, 0.2);
    },
    hat(t, v = 0.25, open = false) {
      const s = noiseSrc(t, open ? 0.3 : 0.06);
      const f = ctx.createBiquadFilter();
      f.type = "highpass";
      f.frequency.value = 7500;
      const g = ctx.createGain();
      env(g, t, v, 0.001, open ? 0.25 : 0.045);
      s.connect(f);
      f.connect(g);
      send(g);
    },
    tom(t, m, v = 0.8) {
      const o = ctx.createOscillator();
      o.frequency.setValueAtTime(hz(m), t);
      o.frequency.exponentialRampToValueAtTime(hz(m) * 0.62, t + 0.4);
      const g = ctx.createGain();
      env(g, t, v, 0.004, 0.6);
      o.connect(g);
      send(g, 0.35);
      o.start(t);
      o.stop(t + 0.7);
    },
    crash(t, v = 0.35, dur = 2.2) {
      const s = noiseSrc(t, dur);
      const f = ctx.createBiquadFilter();
      f.type = "highpass";
      f.frequency.value = 4000;
      const g = ctx.createGain();
      env(g, t, v, 0.003, dur);
      s.connect(f);
      f.connect(g);
      send(g, 0.4);
    },
    swell(t, dur, v = 0.25) {
      const s = noiseSrc(t, dur);
      const f = ctx.createBiquadFilter();
      f.type = "bandpass";
      f.Q.value = 2;
      f.frequency.setValueAtTime(300, t);
      f.frequency.exponentialRampToValueAtTime(6000, t + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(v, t + dur);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.05);
      s.connect(f);
      f.connect(g);
      send(g, 0.4);
    },
    /** A synth note: oscillator(s) -> low-pass -> envelope. */
    note(t, m, dur, o = {}) {
      const { type = "sawtooth", vol = 0.2, attack = 0.01, release = 0.2, cutoff = 2000, sweep = 0, q = 1, detune = 0, voices = 1, r = 0, e = 0, glide = 0 } = o;
      const f = ctx.createBiquadFilter();
      f.type = "lowpass";
      f.Q.value = q;
      f.frequency.setValueAtTime(cutoff + sweep, t);
      if (sweep) f.frequency.exponentialRampToValueAtTime(Math.max(60, cutoff), t + Math.min(dur, 0.3));
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + attack);
      g.gain.setValueAtTime(vol, t + Math.max(attack, dur));
      g.gain.exponentialRampToValueAtTime(0.0001, t + Math.max(attack, dur) + release);
      for (let i = 0; i < voices; i++) {
        const osc = ctx.createOscillator();
        osc.type = type;
        if (glide) {
          osc.frequency.setValueAtTime(hz(m) * glide, t);
          osc.frequency.exponentialRampToValueAtTime(hz(m), t + 0.06);
        } else osc.frequency.value = hz(m);
        osc.detune.value = voices > 1 ? (i / (voices - 1) - 0.5) * 2 * detune : detune;
        osc.connect(f);
        osc.start(t);
        osc.stop(t + Math.max(attack, dur) + release + 0.05);
      }
      f.connect(g);
      send(g, r, e);
    },
    /** Soft electric-piano-ish chord. */
    keys(t, notes, dur, vol = 0.07, r = 0.3) {
      for (const m of notes) {
        for (const [mult, v, type] of [[1, 1, "sine"], [2, 0.25, "triangle"]]) {
          const osc = ctx.createOscillator();
          osc.type = type;
          osc.frequency.value = hz(m) * mult;
          const g = ctx.createGain();
          g.gain.setValueAtTime(0.0001, t);
          g.gain.exponentialRampToValueAtTime(vol * v, t + 0.015);
          g.gain.exponentialRampToValueAtTime(vol * v * 0.35, t + 0.5);
          g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.6);
          osc.connect(g);
          send(g, r);
          osc.start(t);
          osc.stop(t + dur + 0.7);
        }
      }
    },
    /** Record-player crackle under the whole track. */
    crackle(len, v = 0.05) {
      const b = ctx.createBuffer(1, Math.ceil(SR * len), SR);
      const d = b.getChannelData(0);
      for (let i = 0; i < d.length; i++) {
        d[i] = (Math.random() * 2 - 1) * 0.04;
        if (Math.random() < 0.0004) d[i] += (Math.random() * 2 - 1) * 1.2;
      }
      const s = ctx.createBufferSource();
      s.buffer = b;
      const f = ctx.createBiquadFilter();
      f.type = "bandpass";
      f.frequency.value = 3000;
      f.Q.value = 0.5;
      const g = ctx.createGain();
      g.gain.value = v;
      s.connect(f);
      f.connect(g);
      g.connect(out);
      s.start(0);
    },
  };
}

// ---------- The tracks ----------
// Each gets the instruments, the length of a beat and how many bars to fill.

const TRACKS = {
  sunny: {
    bpm: 116, bars: 16,
    play(I, B, bars) {
      const prog = [[60, 64, 67], [55, 59, 62], [57, 60, 64], [53, 57, 60]];
      const roots = [36, 43, 45, 41];
      const scale = [72, 74, 76, 79, 81, 84];
      const r = rng(7);
      const motif = Array.from({ length: 16 }, () => (r() < 0.62 ? scale[Math.floor(r() * scale.length)] : 0));
      for (let bar = 0; bar < bars; bar++) {
        const t0 = bar * 4 * B;
        const c = bar % 4;
        const intro = bar < 2;
        for (let i = 0; i < 8; i++) {
          const t = t0 + (i * B) / 2;
          I.hat(t, i % 2 ? 0.12 : 0.22);
          if (!intro) {
            I.note(t, roots[c] + (i === 7 ? 12 : 0), B * 0.4, { type: "square", vol: 0.13, cutoff: 500, sweep: 700, release: 0.06 });
            if (i % 2) prog[c].forEach((m) => I.note(t, m + 12, B * 0.25, { type: "square", vol: 0.035, cutoff: 1800, e: 0.15 }));
          }
        }
        if (!intro) {
          I.kick(t0, 0.95);
          I.kick(t0 + 2 * B, 0.9);
          if (bar % 2) I.kick(t0 + 3.5 * B, 0.6);
          I.clap(t0 + B, 0.7);
          I.clap(t0 + 3 * B, 0.7);
        }
        prog[c].forEach((m) => I.note(t0, m, 4 * B * 0.95, { vol: 0.03, attack: 0.3, release: 0.6, cutoff: 1400, voices: 2, detune: 9, r: 0.4 }));
        if (bar >= 4) {
          for (let i = 0; i < 8; i++) {
            const m = motif[(i + (bar % 2) * 8) % 16];
            if (m) I.note(t0 + (i * B) / 2, m + (bar >= 12 && i === 0 ? 2 : 0), B * 0.4, { type: "triangle", vol: 0.12, cutoff: 3500, release: 0.15, e: 0.35, r: 0.15 });
          }
        }
      }
    },
  },

  lofi: {
    bpm: 80, bars: 16, tone: 4200, reverb: 0.35,
    play(I, B, bars, len) {
      const chords = [[50, 53, 57, 60, 64], [43, 53, 57, 59, 64], [48, 52, 55, 59, 62], [45, 52, 55, 61, 64]];
      const swing = (i) => (Math.floor(i / 2) + (i % 2 ? 0.62 : 0)) * B;
      I.crackle(len + 3, 0.06);
      for (let bar = 0; bar < bars; bar++) {
        const t0 = bar * 4 * B;
        const ch = chords[bar % 4];
        I.keys(t0, ch.slice(1), 2.6 * B, 0.06);
        I.keys(t0 + swing(5), ch.slice(2), 1.2 * B, 0.035);
        I.note(t0, ch[0] - 12, 1.6 * B, { type: "sine", vol: 0.22, attack: 0.02, release: 0.2, cutoff: 600 });
        I.note(t0 + swing(5), ch[0] - 12 + 7, 0.8 * B, { type: "sine", vol: 0.15, cutoff: 600 });
        if (bar >= 1) {
          I.kick(t0, 0.8);
          I.kick(t0 + swing(5) - B, 0.55);
          I.kick(t0 + 2.5 * B, 0.7);
          I.snare(t0 + B, 0.45, 0.45);
          I.snare(t0 + 3 * B, 0.45, 0.45);
          for (let i = 0; i < 8; i++) I.hat(t0 + swing(i), i % 2 ? 0.07 : 0.12);
        }
        if (bar >= 8 && bar % 2 === 0) {
          const m = [74, 72, 69, 67][(bar / 2) % 4];
          I.note(t0 + swing(1), m, B, { type: "triangle", vol: 0.06, release: 0.6, cutoff: 2200, e: 0.4, r: 0.3 });
          I.note(t0 + swing(3), m - 3, B * 1.5, { type: "triangle", vol: 0.05, release: 0.6, cutoff: 2200, e: 0.4, r: 0.3 });
        }
      }
    },
  },

  chill: {
    bpm: 92, bars: 16, reverb: 0.45, delay: 0.55,
    play(I, B, bars) {
      const prog = [[57, 60, 64], [53, 57, 60], [48, 55, 60, 64], [55, 59, 62]];
      for (let bar = 0; bar < bars; bar++) {
        const t0 = bar * 4 * B;
        const ch = prog[bar % 4];
        ch.forEach((m) => I.note(t0, m, 4 * B, { vol: 0.03, attack: 0.9, release: 1.2, cutoff: 1100, voices: 3, detune: 12, r: 0.6 }));
        I.note(t0, ch[0] - 24, 3.8 * B, { type: "sine", vol: 0.2, attack: 0.05, release: 0.4, cutoff: 400 });
        for (let i = 0; i < 16; i++) {
          const m = ch[i % ch.length] + 12 + (Math.floor(i / ch.length) % 2) * 12;
          I.note(t0 + (i * B) / 4, m, B * 0.2, { type: "triangle", vol: bar < 2 ? 0.025 : 0.04, release: 0.12, cutoff: 3000, e: 0.45 });
        }
        if (bar >= 2) {
          I.kick(t0, 0.6);
          I.kick(t0 + 2 * B, 0.5);
        }
        if (bar >= 4) {
          I.rim(t0 + B, 0.35);
          I.rim(t0 + 3 * B, 0.35);
          for (let i = 0; i < 8; i++) I.hat(t0 + (i * B) / 2, 0.06);
        }
      }
    },
  },

  drive: {
    bpm: 100, bars: 16, reverb: 0.35, delay: 0.5,
    play(I, B, bars) {
      const prog = [[52, 55, 59], [48, 52, 55], [55, 59, 62], [50, 54, 57]];
      for (let bar = 0; bar < bars; bar++) {
        const t0 = bar * 4 * B;
        const ch = prog[bar % 4];
        ch.forEach((m) => I.note(t0, m, 4 * B, { vol: 0.03, attack: 0.25, release: 0.8, cutoff: 1600, voices: 3, detune: 14, r: 0.45 }));
        for (let i = 0; i < 8; i++) I.note(t0 + (i * B) / 2, ch[0] - 24 + (i % 2) * 12, B * 0.4, { vol: 0.12, cutoff: 350, sweep: 900, release: 0.05, q: 3 });
        for (let i = 0; i < 16; i++) {
          const m = [ch[0], ch[1], ch[2], ch[1]][i % 4] + 12 + (i >= 8 ? 12 : 0);
          I.note(t0 + (i * B) / 4, m, B * 0.18, { type: "square", vol: bar < 2 ? 0.018 : 0.03, cutoff: 1500, sweep: 1500, release: 0.08, e: 0.4 });
        }
        if (bar >= 2) {
          for (let b = 0; b < 4; b++) I.kick(t0 + b * B, 0.85);
          I.snare(t0 + B, 0.75, 0.55);
          I.snare(t0 + 3 * B, 0.75, 0.55);
          for (let i = 0; i < 8; i++) I.hat(t0 + (i * B) / 2 + B / 4, 0.1);
        }
        if (bar >= 8) {
          const lead = [[71, 0, 2], [74, 2, 1], [76, 3, 1]];
          for (const [m, at, d] of lead) I.note(t0 + at * B, m - (bar % 4 === 3 ? 2 : 0), d * B * 0.9, { vol: 0.06, cutoff: 2600, voices: 2, detune: 8, release: 0.3, e: 0.3, r: 0.25 });
        }
        if (bar % 4 === 3) I.swell(t0 + 2 * B, 2 * B, 0.12);
        if (bar % 8 === 0 && bar) I.crash(t0, 0.25);
      }
    },
  },

  bounce: {
    bpm: 92, bars: 16, reverb: 0.2,
    play(I, B, bars) {
      const prog = [[53, 56, 60], [49, 53, 56], [56, 60, 63], [51, 55, 58]];
      const roots = [41, 37, 44, 39];
      for (let bar = 0; bar < bars; bar++) {
        const t0 = bar * 4 * B;
        const c = bar % 4;
        for (const at of [0, 2.5]) prog[c].forEach((m) => I.note(t0 + at * B, m + 12, B * 0.6, { type: "square", vol: 0.03, cutoff: 1600, sweep: 1200, release: 0.15, r: 0.2 }));
        if (bar >= 1) {
          for (const at of [0, 0.75, 2.5]) {
            I.kick(t0 + at * B, 0.9);
            I.note(t0 + at * B, roots[c] - 12, B * (at === 0.75 ? 0.6 : 1.3), { type: "sine", vol: 0.28, release: 0.25, cutoff: 500, glide: 1.6 });
          }
          I.clap(t0 + B, 0.8);
          I.snare(t0 + 3 * B, 0.6, 0.2);
          I.clap(t0 + 3 * B, 0.6);
          for (let i = 0; i < 16; i++) I.hat(t0 + (i * B) / 4, i % 4 === 2 ? 0.16 : 0.08);
          if (bar % 2 === 1) for (let i = 0; i < 6; i++) I.hat(t0 + 3.5 * B + (i * B) / 12, 0.07);
        }
        if (bar >= 8) {
          const m = [72, 75, 77, 75][c];
          I.note(t0 + 1.5 * B, m, B * 0.4, { type: "triangle", vol: 0.07, cutoff: 3000, release: 0.2, e: 0.35 });
          I.note(t0 + 2 * B, m - 2, B * 0.9, { type: "triangle", vol: 0.06, cutoff: 3000, release: 0.3, e: 0.35 });
        }
      }
    },
  },

  epic: {
    bpm: 76, bars: 16, reverb: 0.6, delay: 0.2,
    play(I, B, bars) {
      const prog = [[50, 53, 57], [46, 50, 53], [53, 57, 60], [48, 52, 55]];
      for (let bar = 0; bar < bars; bar++) {
        const t0 = bar * 4 * B;
        const ch = prog[bar % 4];
        [...ch, ch[0] + 12].forEach((m) => I.note(t0, m, 4 * B, { vol: 0.03, attack: 1.0, release: 1.5, cutoff: 1500, voices: 3, detune: 10, r: 0.7 }));
        I.note(t0, ch[0] - 24, 4 * B, { vol: 0.09, attack: 0.3, release: 1, cutoff: 300, voices: 2, detune: 6 });
        for (let i = 0; i < 8; i++) {
          const m = ch[0] + (i % 2 ? 7 : 0);
          I.note(t0 + (i * B) / 2, m, B * 0.35, { vol: bar < 2 ? 0.03 : 0.05, cutoff: 900, sweep: 1500, release: 0.1, r: 0.3 });
        }
        if (bar >= 4) {
          for (const [at, m] of [[0, 45], [1.5, 45], [2, 40], [3, 43], [3.5, 40]]) I.tom(t0 + at * B, m, 0.7);
        }
        if (bar % 4 === 0 && bar >= 4) {
          I.kick(t0, 1);
          I.crash(t0, 0.3, 3);
        }
        if (bar % 4 === 3) I.swell(t0 + B, 3 * B, 0.15);
        if (bar >= 8) {
          const mel = [[74, 0, 2], [72, 2, 1], [69, 3, 1]];
          for (const [m, at, d] of mel) I.note(t0 + at * B, m + (bar % 4 === 2 ? 3 : 0), d * B * 0.95, { vol: 0.06, attack: 0.08, cutoff: 1300, sweep: 1200, voices: 2, detune: 7, release: 0.5, r: 0.5 });
        }
      }
    },
  },
};

async function build(id) {
  const def = TRACKS[id];
  if (!def) throw new Error("unknown track");
  const B = 60 / def.bpm;
  const len = def.bars * 4 * B;
  const tail = 3;
  const ctx = new OfflineAudioContext(2, Math.ceil((len + tail) * SR), SR);
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -16;
  comp.ratio.value = 3;
  comp.attack.value = 0.004;
  comp.release.value = 0.2;
  let out = comp;
  if (def.tone) {
    const f = ctx.createBiquadFilter();
    f.type = "lowpass";
    f.frequency.value = def.tone;
    f.connect(comp);
    out = f;
  }
  comp.connect(ctx.destination);
  const I = instruments(ctx, out, { reverb: def.reverb ?? 0.25, delay: def.delay ?? 0.4, beat: B });
  def.play(I, B, def.bars, len);
  const rendered = await ctx.startRendering();
  // Fold the tail (reverb, echoes) back onto the start, so the loop is seamless.
  const n = Math.round(len * SR);
  const loop = new AudioBuffer({ length: n, numberOfChannels: 2, sampleRate: SR });
  let peak = 0;
  for (let c = 0; c < 2; c++) {
    const src = rendered.getChannelData(c);
    const dst = loop.getChannelData(c);
    dst.set(src.subarray(0, n));
    for (let i = 0; i + n < src.length && i < n; i++) dst[i] += src[n + i];
    for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(dst[i]));
  }
  const k = peak > 0 ? 0.89 / peak : 1;
  for (let c = 0; c < 2; c++) {
    const d = loop.getChannelData(c);
    for (let i = 0; i < n; i++) d[i] *= k;
  }
  return loop;
}
