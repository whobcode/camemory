// Things drawn on top of the edited picture with Canvas 2D: text, stickers, drawings
// (pen, marker, neon, and a pixelating "blur" brush for hiding things) and animated
// reaction effects. Positions are fractions of the output frame and sizes are fractions of
// its height, so the same layers render at preview size and at full export size.

export const TEXT_STYLES = {
  caption: { name: "Caption" },
  bold: { name: "Bold" },
  outline: { name: "Outline" },
  neon: { name: "Neon" },
  label: { name: "Label" },
  typewriter: { name: "Typewriter" },
};

export const COLORS = ["#ffffff", "#000000", "#ff3b30", "#ff9500", "#ffcc00", "#34c759", "#00c7be", "#0a84ff", "#5e5ce6", "#ff2d92"];

export const EMOJI = [
  "😀", "😂", "🥹", "😍", "🥰", "😎", "🤩", "🥳", "😴", "🤔", "😱", "😭", "😡", "🤯", "🙈", "👻",
  "❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "💯", "✨", "🔥", "⭐", "🌈", "☀️", "🌙", "⚡", "❄️",
  "👍", "👏", "🙌", "✌️", "🤘", "👋", "💪", "🙏", "🎉", "🎂", "🎈", "🎁", "📸", "🎵", "🍕", "☕",
  "🐶", "🐱", "🐻", "🦊", "🐼", "🦄", "🌸", "🌻", "🍀", "🌊", "🏖️", "🏠", "🚗", "✈️", "⚽", "🏆",
];

export const STROKE_TOOLS = { pen: "Pen", marker: "Marker", neon: "Neon", blur: "Blur" };

export const REACTIONS = {
  hearts: { name: "Hearts", icon: "❤️" },
  balloons: { name: "Balloons", icon: "🎈" },
  confetti: { name: "Confetti", icon: "🎉" },
  fireworks: { name: "Fireworks", icon: "🎆" },
  lasers: { name: "Lasers", icon: "🔦" },
  rain: { name: "Rain", icon: "🌧️" },
  snow: { name: "Snow", icon: "❄️" },
  thumbs: { name: "Thumbs up", icon: "👍" },
};
export const REACTION_SECONDS = 3.5;
/** The moment of the animation used for photos. */
export const PHOTO_MOMENT = 1.5;

const EMOJI_FONT = '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const scratch = {};
function scratchCanvas(name, w, h) {
  let c = scratch[name];
  if (!c) c = scratch[name] = document.createElement("canvas");
  if (c.width !== w || c.height !== h) {
    c.width = w;
    c.height = h;
  }
  const ctx = c.getContext("2d");
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return [c, ctx];
}

// ---------- Text ----------

function textFont(style, size) {
  if (style === "typewriter") return `600 ${size}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
  if (style === "caption") return `600 ${size}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
  return `800 ${size}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Draws a text layer; returns its half-size (in canvas px) for hit testing. */
function drawText(ctx, L, W, H) {
  const size = Math.max(6, L.size * H);
  const lines = (L.text || " ").split("\n");
  ctx.save();
  ctx.font = textFont(L.style, size);
  const lh = size * 1.18;
  const tw = Math.max(...lines.map((s) => ctx.measureText(s).width));
  const th = lh * lines.length;
  const caption = L.style === "caption";
  ctx.translate(caption ? W / 2 : L.x * W, L.y * H);
  if (!caption) ctx.rotate(L.rotation || 0);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  let hw = tw / 2 + size * 0.3;
  const hh = th / 2 + size * 0.2;
  if (caption) {
    hw = W / 2;
    ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
    ctx.fillRect(-W / 2, -hh, W, hh * 2);
  } else if (L.style === "label") {
    ctx.fillStyle = L.color;
    roundRect(ctx, -hw, -hh, hw * 2, hh * 2, size * 0.3);
    ctx.fill();
  } else if (L.style === "typewriter") {
    ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
    ctx.fillRect(-hw, -hh, hw * 2, hh * 2);
  }
  lines.forEach((line, i) => {
    const y = -th / 2 + lh * (i + 0.5);
    if (L.style === "outline") {
      ctx.lineJoin = "round";
      ctx.lineWidth = size * 0.14;
      ctx.strokeStyle = L.color === "#000000" ? "#ffffff" : "#000000";
      ctx.strokeText(line, 0, y);
    }
    if (L.style === "neon") {
      ctx.shadowColor = L.color;
      ctx.shadowBlur = size * 0.5;
      ctx.fillStyle = L.color;
      ctx.fillText(line, 0, y);
      ctx.shadowBlur = size * 0.15;
      ctx.fillStyle = "#ffffff";
      ctx.fillText(line, 0, y);
      return;
    }
    if (L.style === "bold") {
      ctx.shadowColor = "rgba(0, 0, 0, 0.55)";
      ctx.shadowBlur = size * 0.18;
      ctx.shadowOffsetY = size * 0.05;
    }
    ctx.fillStyle = L.style === "label" ? (isLight(L.color) ? "#000000" : "#ffffff") : L.style === "typewriter" ? "#111111" : L.color;
    ctx.fillText(line, 0, y);
  });
  ctx.restore();
  return { hw, hh, fixedRotation: caption };
}

function isLight(hex) {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * (n >> 16) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255) > 150;
}

// ---------- Stickers ----------

function drawSticker(ctx, L, W, H, info) {
  const size = Math.max(8, L.size * H);
  ctx.save();
  ctx.translate(L.x * W, L.y * H);
  ctx.rotate(L.rotation || 0);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  let hw = size * 0.6;
  let hh = size * 0.6;
  if (L.kind === "time" || L.kind === "date") {
    const d = new Date(info.createdAt ?? Date.now());
    const text = L.kind === "time"
      ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : d.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
    const fs = size * 0.42;
    ctx.font = `800 ${fs}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    hw = ctx.measureText(text).width / 2 + fs * 0.6;
    hh = fs * 0.85;
    ctx.fillStyle = "rgba(255, 255, 255, 0.95)";
    roundRect(ctx, -hw, -hh, hw * 2, hh * 2, hh * 0.6);
    ctx.fill();
    ctx.fillStyle = "#111111";
    ctx.fillText(text, 0, fs * 0.05);
  } else {
    ctx.font = `${size}px ${EMOJI_FONT}`;
    ctx.fillText(L.emoji, 0, size * 0.06);
  }
  ctx.restore();
  return { hw, hh };
}

// ---------- Drawing ----------

function strokePath(ctx, L, W, H) {
  const pts = L.points;
  ctx.beginPath();
  if (pts.length === 1) {
    ctx.moveTo(pts[0][0] * W, pts[0][1] * H);
    ctx.lineTo(pts[0][0] * W + 0.01, pts[0][1] * H);
  } else {
    ctx.moveTo(pts[0][0] * W, pts[0][1] * H);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = ((pts[i][0] + pts[i + 1][0]) / 2) * W;
      const my = ((pts[i][1] + pts[i + 1][1]) / 2) * H;
      ctx.quadraticCurveTo(pts[i][0] * W, pts[i][1] * H, mx, my);
    }
    const last = pts[pts.length - 1];
    ctx.lineTo(last[0] * W, last[1] * H);
  }
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
}

function drawStroke(ctx, L, W, H, base) {
  const width = Math.max(1, L.width * H);
  if (L.tool === "blur") {
    if (!base) return;
    // Pixelate the picture under the stroke.
    const block = Math.max(6, Math.round(H * 0.022));
    const [small, sctx] = scratchCanvas("pixSmall", Math.ceil(W / block), Math.ceil(H / block));
    sctx.drawImage(base, 0, 0, small.width, small.height);
    const [layer, lctx] = scratchCanvas("pixLayer", W, H);
    lctx.imageSmoothingEnabled = false;
    lctx.drawImage(small, 0, 0, W, H);
    lctx.globalCompositeOperation = "destination-in";
    strokePath(lctx, L, W, H);
    lctx.lineWidth = width * 2.5;
    lctx.strokeStyle = "#000";
    lctx.stroke();
    lctx.globalCompositeOperation = "source-over";
    ctx.drawImage(layer, 0, 0);
    return;
  }
  ctx.save();
  strokePath(ctx, L, W, H);
  if (L.tool === "marker") {
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = width * 2.6;
    ctx.lineCap = "square";
    ctx.strokeStyle = L.color;
    ctx.stroke();
  } else if (L.tool === "neon") {
    ctx.shadowColor = L.color;
    ctx.shadowBlur = width * 2.5;
    ctx.lineWidth = width * 1.4;
    ctx.strokeStyle = L.color;
    ctx.stroke();
    ctx.shadowBlur = width;
    ctx.lineWidth = width * 0.5;
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();
  } else {
    ctx.lineWidth = width;
    ctx.strokeStyle = L.color;
    ctx.stroke();
  }
  ctx.restore();
}

// ---------- Reaction effects ----------

function heart(ctx, x, y, s) {
  ctx.beginPath();
  ctx.moveTo(x, y + s * 0.3);
  ctx.bezierCurveTo(x, y, x - s * 0.5, y - s * 0.1, x - s * 0.5, y + s * 0.25);
  ctx.bezierCurveTo(x - s * 0.5, y + s * 0.55, x - s * 0.1, y + s * 0.7, x, y + s * 0.95);
  ctx.bezierCurveTo(x + s * 0.1, y + s * 0.7, x + s * 0.5, y + s * 0.55, x + s * 0.5, y + s * 0.25);
  ctx.bezierCurveTo(x + s * 0.5, y - s * 0.1, x, y, x, y + s * 0.3);
  ctx.fill();
}

const PALETTE = ["#ff3b30", "#ff9500", "#ffcc00", "#34c759", "#0a84ff", "#5e5ce6", "#ff2d92", "#00c7be"];

export function drawReaction(ctx, kind, seed, tau, W, H) {
  if (tau < 0 || tau > REACTION_SECONDS) return;
  const r = rng(seed);
  const env = smooth(0, 0.25, tau) * (1 - smooth(REACTION_SECONDS - 0.7, REACTION_SECONDS, tau));
  const S = Math.min(W, H);
  ctx.save();
  if (kind === "hearts") {
    for (let i = 0; i < 30; i++) {
      const delay = r() * 1.4;
      const t = tau - delay;
      const x0 = r() * W;
      const s = S * (0.05 + r() * 0.07);
      const speed = H * (0.28 + r() * 0.25);
      const hue = r();
      if (t < 0) continue;
      const y = H + s - t * speed;
      const x = x0 + Math.sin(t * 2.4 + i) * S * 0.04;
      ctx.globalAlpha = env * Math.min(1, t * 3);
      ctx.fillStyle = hue < 0.6 ? "#ff2d55" : hue < 0.85 ? "#ff6fa8" : "#ff3b30";
      heart(ctx, x, y, s);
    }
  } else if (kind === "balloons") {
    for (let i = 0; i < 16; i++) {
      const delay = r() * 1.2;
      const t = tau - delay;
      const x0 = r() * W;
      const s = S * (0.07 + r() * 0.05);
      const speed = H * (0.3 + r() * 0.2);
      const color = PALETTE[Math.floor(r() * PALETTE.length)];
      if (t < 0) continue;
      const y = H + s * 2 - t * speed;
      const x = x0 + Math.sin(t * 1.6 + i) * S * 0.03;
      ctx.globalAlpha = env;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.7)";
      ctx.lineWidth = Math.max(1, S * 0.003);
      ctx.beginPath();
      ctx.moveTo(x, y + s * 1.2);
      ctx.quadraticCurveTo(x + s * 0.3, y + s * 1.8, x, y + s * 2.4);
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.ellipse(x, y, s * 0.85, s * 1.1, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(x - s * 0.15, y + s * 1.25);
      ctx.lineTo(x + s * 0.15, y + s * 1.25);
      ctx.lineTo(x, y + s * 1.05);
      ctx.fill();
      ctx.fillStyle = "rgba(255, 255, 255, 0.45)";
      ctx.beginPath();
      ctx.ellipse(x - s * 0.3, y - s * 0.4, s * 0.18, s * 0.32, -0.5, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (kind === "confetti") {
    for (let i = 0; i < 160; i++) {
      const x0 = r() * W;
      const delay = r() * 0.8;
      const fall = H * (0.25 + r() * 0.35);
      const spin = 2 + r() * 6;
      const w = S * (0.008 + r() * 0.012);
      const color = PALETTE[Math.floor(r() * PALETTE.length)];
      const t = tau - delay;
      if (t < 0) continue;
      const y = -S * 0.05 + t * fall;
      const x = x0 + Math.sin(t * spin * 0.5 + i) * S * 0.03;
      ctx.globalAlpha = env;
      ctx.fillStyle = color;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(t * spin);
      ctx.scale(Math.cos(t * spin * 1.3), 1);
      ctx.fillRect(-w, -w * 0.5, w * 2, w);
      ctx.restore();
    }
  } else if (kind === "fireworks") {
    ctx.globalCompositeOperation = "lighter";
    for (let b = 0; b < 5; b++) {
      const t0 = r() * 1.8;
      const cx = W * (0.15 + r() * 0.7);
      const cy = H * (0.15 + r() * 0.4);
      const color = PALETTE[Math.floor(r() * PALETTE.length)];
      const radius = S * (0.18 + r() * 0.15);
      const t = tau - t0;
      const n = 60;
      const seeds = Array.from({ length: n }, () => 0.7 + r() * 0.3);
      if (t < 0 || t > 1.6) continue;
      const k = 1 - Math.pow(1 - Math.min(1, t / 0.9), 3);
      ctx.globalAlpha = env * (1 - smooth(0.8, 1.6, t));
      ctx.fillStyle = color;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const d = radius * k * seeds[i];
        const x = cx + Math.cos(a) * d;
        const y = cy + Math.sin(a) * d + t * t * S * 0.08;
        ctx.beginPath();
        ctx.arc(x, y, Math.max(1, S * 0.006), 0, Math.PI * 2);
        ctx.fill();
      }
      if (t < 0.35) {
        ctx.globalAlpha = env * (1 - t / 0.35) * 0.6;
        ctx.beginPath();
        ctx.arc(cx, cy, radius * 0.4 * (t / 0.35), 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (kind === "lasers") {
    ctx.globalCompositeOperation = "lighter";
    const colors = ["#ff2d55", "#34c759", "#0a84ff", "#ff2d92", "#00c7be", "#ffcc00"];
    for (let i = 0; i < 6; i++) {
      const left = i % 2 === 0;
      const ox = left ? W * 0.05 : W * 0.95;
      const oy = H * 1.02;
      const phase = r() * Math.PI * 2;
      const a = -Math.PI / 2 + (left ? 0.45 : -0.45) + Math.sin(tau * (1.4 + i * 0.2) + phase) * 0.55;
      const len = Math.hypot(W, H);
      const ex = ox + Math.cos(a) * len;
      const ey = oy + Math.sin(a) * len;
      ctx.globalAlpha = env * 0.35;
      ctx.strokeStyle = colors[i];
      ctx.lineWidth = S * 0.03;
      ctx.beginPath();
      ctx.moveTo(ox, oy);
      ctx.lineTo(ex, ey);
      ctx.stroke();
      ctx.globalAlpha = env * 0.9;
      ctx.lineWidth = S * 0.006;
      ctx.stroke();
    }
  } else if (kind === "rain") {
    ctx.globalAlpha = env * 0.28;
    ctx.fillStyle = "#06121f";
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = "rgba(190, 215, 255, 0.75)";
    ctx.lineWidth = Math.max(1, S * 0.0025);
    ctx.globalAlpha = env;
    ctx.beginPath();
    for (let i = 0; i < 260; i++) {
      const x0 = r() * W * 1.2;
      const phase = r();
      const speed = H * (1.6 + r() * 0.8);
      const len = S * (0.03 + r() * 0.04);
      const y = ((phase * H * 1.3 + tau * speed) % (H * 1.3)) - H * 0.15;
      const x = x0 - (y / H) * W * 0.12;
      ctx.moveTo(x, y);
      ctx.lineTo(x - len * 0.2, y + len);
    }
    ctx.stroke();
  } else if (kind === "snow") {
    ctx.fillStyle = "#ffffff";
    for (let i = 0; i < 180; i++) {
      const x0 = r() * W;
      const phase = r();
      const speed = H * (0.12 + r() * 0.15);
      const s = S * (0.003 + r() * 0.008);
      const y = ((phase * H * 1.2 + tau * speed) % (H * 1.2)) - H * 0.1;
      const x = x0 + Math.sin(tau * 1.2 + i) * S * 0.02;
      ctx.globalAlpha = env * (0.6 + 0.4 * (s / (S * 0.011)));
      ctx.beginPath();
      ctx.arc(x, y, s, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (kind === "thumbs") {
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const pop = tau < 0.5 ? 1.25 * Math.sin((tau / 0.5) * Math.PI * 0.75) / Math.sin(Math.PI * 0.75) : 1 + 0.05 * Math.sin(tau * 6);
    const big = S * 0.35 * Math.min(pop, 1.25);
    ctx.globalAlpha = env;
    ctx.font = `${big}px ${EMOJI_FONT}`;
    ctx.fillText("👍", W / 2, H / 2);
    for (let i = 0; i < 14; i++) {
      const delay = 0.3 + r() * 1.2;
      const t = tau - delay;
      const x = r() * W;
      const s = S * (0.05 + r() * 0.05);
      if (t < 0) continue;
      ctx.font = `${s}px ${EMOJI_FONT}`;
      ctx.globalAlpha = env * Math.min(1, t * 3);
      ctx.fillText("👍", x, H + s - t * H * 0.4);
    }
  }
  ctx.restore();
}

// ---------- All overlays ----------

/**
 * Draws every layer and active reaction. Returns layer bounds (by id) for hit testing.
 * opts.time: seconds into the source video (for reactions); opts.photo: true for photos.
 * opts.base: the rendered picture (needed by the blur brush).
 */
export function drawOverlays(ctx, doc, W, H, { time = 0, photo = false, base = null, info = {} } = {}) {
  const bounds = new Map();
  for (const L of doc.layers) {
    if (L.type === "stroke") drawStroke(ctx, L, W, H, base);
    else if (L.type === "text") bounds.set(L.id, drawText(ctx, L, W, H));
    else if (L.type === "sticker") bounds.set(L.id, drawSticker(ctx, L, W, H, info));
  }
  for (const R of doc.reactions) {
    const tau = photo ? PHOTO_MOMENT : time - R.t;
    drawReaction(ctx, R.kind, R.seed, tau, W, H);
  }
  return bounds;
}

/** Draws the selection box and the scale/rotate handle for a selected text or sticker. */
export function drawSelection(ctx, L, b, W, H, dpr) {
  if (!L || !b) return null;
  const caption = b.fixedRotation;
  const cx = caption ? W / 2 : L.x * W;
  const cy = L.y * H;
  const rot = caption ? 0 : L.rotation || 0;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(rot);
  ctx.setLineDash([6 * dpr, 4 * dpr]);
  ctx.lineWidth = 1.5 * dpr;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
  ctx.shadowColor = "rgba(0, 0, 0, 0.6)";
  ctx.shadowBlur = 3 * dpr;
  ctx.strokeRect(-b.hw, -b.hh, b.hw * 2, b.hh * 2);
  ctx.setLineDash([]);
  let handle = null;
  if (!caption) {
    ctx.fillStyle = "#6ea8ff";
    ctx.beginPath();
    ctx.arc(b.hw, b.hh, 9 * dpr, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.stroke();
    handle = { x: cx + Math.cos(rot) * b.hw - Math.sin(rot) * b.hh, y: cy + Math.sin(rot) * b.hw + Math.cos(rot) * b.hh, r: 16 * dpr };
  }
  ctx.restore();
  return handle;
}

/** Topmost text/sticker under (x, y) canvas px. */
export function hitLayer(doc, bounds, x, y, W, H) {
  for (let i = doc.layers.length - 1; i >= 0; i--) {
    const L = doc.layers[i];
    const b = bounds.get(L.id);
    if (!b) continue;
    const cx = b.fixedRotation ? W / 2 : L.x * W;
    const rot = b.fixedRotation ? 0 : L.rotation || 0;
    const dx = x - cx;
    const dy = y - L.y * H;
    const lx = Math.cos(-rot) * dx - Math.sin(-rot) * dy;
    const ly = Math.sin(-rot) * dx + Math.cos(-rot) * dy;
    if (Math.abs(lx) <= b.hw && Math.abs(ly) <= b.hh) return L;
  }
  return null;
}
