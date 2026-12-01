// Face lenses and avatars, drawn with Canvas 2D on faces found by face.js.
// Sticker lenses (ears, hats, glasses...) are drawn here; warp lenses (big eyes, slim...)
// and face swap are done on the GPU by face-gl.js, using warpOps() from here.
// Everything is in picture pixels, so the same code draws at preview and export size.

import { faceFrame, P } from "./face.js";

export const LENSES = [
  { id: "none", name: "None", icon: "⊘" },
  { id: "puppy", name: "Puppy", icon: "🐶" },
  { id: "kitty", name: "Kitty", icon: "🐱" },
  { id: "bunny", name: "Bunny", icon: "🐰" },
  { id: "crown", name: "Crown", icon: "👑" },
  { id: "flowers", name: "Flowers", icon: "🌸" },
  { id: "shades", name: "Shades", icon: "😎" },
  { id: "hearteyes", name: "Heart eyes", icon: "😍" },
  { id: "devil", name: "Devil", icon: "😈" },
  { id: "halo", name: "Halo", icon: "😇" },
  { id: "tophat", name: "Top hat", icon: "🎩" },
  { id: "clown", name: "Clown", icon: "🤡" },
  { id: "bigeyes", name: "Big eyes", icon: "👀", warp: true },
  { id: "bulge", name: "Bulge", icon: "🔮", warp: true },
  { id: "slim", name: "Slim", icon: "✨", warp: true },
  { id: "alien", name: "Alien", icon: "👽", warp: true },
  { id: "swap", name: "Face swap", icon: "🔄", swap: true },
];

export const AVATARS = [
  { id: "none", name: "None", icon: "⊘" },
  { id: "fox", name: "Fox", icon: "🦊", bg: ["#ffcf8a", "#e8743b"] },
  { id: "panda", name: "Panda", icon: "🐼", bg: ["#bfe6c7", "#5a9e6f"] },
  { id: "robot", name: "Robot", icon: "🤖", bg: ["#9fd3ff", "#3a5f9e"] },
  { id: "alien", name: "Alien", icon: "👽", bg: ["#3b2a6b", "#120b2a"] },
  { id: "cat", name: "Cat", icon: "🐱", bg: ["#ffd3e6", "#d46a9f"] },
  { id: "monster", name: "Monster", icon: "👾", bg: ["#ffe58a", "#f08a4b"] },
];

export const lensInfo = (id) => LENSES.find((l) => l.id === id) ?? LENSES[0];
export const avatarInfo = (id) => AVATARS.find((a) => a.id === id) ?? AVATARS[0];
/** True if a lens is drawn on top (as opposed to warping the picture). */
export const isOverlayLens = (id) => id !== "none" && !lensInfo(id).warp && !lensInfo(id).swap;

const TAU = Math.PI * 2;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** Face-space drawing: origin at `o`, x across the face, y down it, 1 unit = `unit` pixels. */
function onFace(ctx, ff, o, unit, fn) {
  ctx.save();
  ctx.transform(ff.ux[0] * unit, ff.ux[1] * unit, ff.uy[0] * unit, ff.uy[1] * unit, o[0], o[1]);
  fn(ctx);
  ctx.restore();
}

/** A point on the face moved by (dx, dy) face widths. */
const along = (ff, p, dx, dy) => [p[0] + (ff.ux[0] * dx + ff.uy[0] * dy) * ff.w, p[1] + (ff.ux[1] * dx + ff.uy[1] * dy) * ff.w];

function heartPath(ctx, x, y, s) {
  ctx.beginPath();
  ctx.moveTo(x, y + s * 0.3);
  ctx.bezierCurveTo(x, y, x - s * 0.5, y - s * 0.1, x - s * 0.5, y + s * 0.25);
  ctx.bezierCurveTo(x - s * 0.5, y + s * 0.55, x - s * 0.1, y + s * 0.7, x, y + s * 0.95);
  ctx.bezierCurveTo(x + s * 0.1, y + s * 0.7, x + s * 0.5, y + s * 0.55, x + s * 0.5, y + s * 0.25);
  ctx.bezierCurveTo(x + s * 0.5, y - s * 0.1, x, y, x, y + s * 0.3);
  ctx.closePath();
}

function star(ctx, x, y, r) {
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * TAU;
    const rr = i % 2 ? r * 0.28 : r;
    ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
  }
  ctx.closePath();
  ctx.fill();
}

// ---------- Sticker lenses ----------

function puppy(ctx, ff, t) {
  const ears = (s) => {
    ctx.save();
    ctx.translate(s * (0.44 - ff.yaw * s * 0.06), -0.2);
    ctx.rotate(s * (0.12 + Math.sin(t * 2.2 + s) * 0.05));
    ctx.fillStyle = "#7a4a2c";
    ctx.beginPath();
    ctx.moveTo(-s * 0.1, -0.1);
    ctx.bezierCurveTo(s * 0.12, -0.22, s * 0.32, -0.12, s * 0.3, 0.12);
    ctx.bezierCurveTo(s * 0.29, 0.38, s * 0.2, 0.5, s * 0.08, 0.48);
    ctx.bezierCurveTo(-s * 0.04, 0.46, -s * 0.06, 0.2, -s * 0.12, 0.02);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#4e2c18";
    ctx.beginPath();
    ctx.ellipse(s * 0.11, 0.17, 0.09, 0.22, s * -0.1, 0, TAU);
    ctx.fill();
    ctx.restore();
  };
  onFace(ctx, ff, ff.top, ff.w, () => {
    ears(-1);
    ears(1);
  });
  onFace(ctx, ff, ff.nose, ff.w, () => {
    ctx.fillStyle = "#18161a";
    ctx.beginPath();
    ctx.moveTo(-0.11, -0.04);
    ctx.quadraticCurveTo(0, -0.1, 0.11, -0.04);
    ctx.quadraticCurveTo(0.1, 0.06, 0, 0.08);
    ctx.quadraticCurveTo(-0.1, 0.06, -0.11, -0.04);
    ctx.fill();
    ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
    ctx.beginPath();
    ctx.ellipse(-0.04, -0.035, 0.03, 0.014, -0.3, 0, TAU);
    ctx.fill();
  });
  if (ff.mouthOpen > 0.25) {
    const k = clamp((ff.mouthOpen - 0.25) / 0.5, 0, 1);
    onFace(ctx, ff, ff.mouthBottom, ff.w, () => {
      const len = 0.1 + 0.2 * k;
      ctx.fillStyle = "#ff6f91";
      ctx.beginPath();
      ctx.moveTo(-0.075, -0.04);
      ctx.lineTo(-0.075, len - 0.07);
      ctx.quadraticCurveTo(-0.075, len, 0, len);
      ctx.quadraticCurveTo(0.075, len, 0.075, len - 0.07);
      ctx.lineTo(0.075, -0.04);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "#d94b70";
      ctx.lineWidth = 0.012;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, len - 0.05);
      ctx.stroke();
    });
  }
}

function whiskers(ctx, color, width) {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  for (const s of [-1, 1]) {
    for (const a of [-0.18, 0, 0.18]) {
      ctx.beginPath();
      ctx.moveTo(s * 0.1, 0.04 + a * 0.15);
      ctx.quadraticCurveTo(s * 0.3, 0.02 + a * 0.6, s * 0.46, 0.0 + a * 1.1);
      ctx.stroke();
    }
  }
}

function kitty(ctx, ff) {
  onFace(ctx, ff, ff.top, ff.w, () => {
    for (const s of [-1, 1]) {
      const x = s * 0.33 - ff.yaw * 0.05;
      ctx.fillStyle = "#6f6a75";
      ctx.beginPath();
      ctx.moveTo(x - s * 0.17, 0.02);
      ctx.quadraticCurveTo(x + s * 0.02, -0.46, x + s * 0.1, -0.4);
      ctx.quadraticCurveTo(x + s * 0.2, -0.2, x + s * 0.17, 0.06);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#ffb3c7";
      ctx.beginPath();
      ctx.moveTo(x - s * 0.09, 0.0);
      ctx.quadraticCurveTo(x + s * 0.03, -0.32, x + s * 0.07, -0.3);
      ctx.quadraticCurveTo(x + s * 0.12, -0.14, x + s * 0.1, 0.03);
      ctx.closePath();
      ctx.fill();
    }
  });
  for (const c of [ff.cheekA, ff.cheekB]) {
    const p = [c[0] + (ff.nose[0] - c[0]) * 0.32, c[1] + (ff.nose[1] - c[1]) * 0.32];
    const g = ctx.createRadialGradient(p[0], p[1], 0, p[0], p[1], ff.w * 0.13);
    g.addColorStop(0, "rgba(255, 120, 150, 0.45)");
    g.addColorStop(1, "rgba(255, 120, 150, 0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(p[0], p[1], ff.w * 0.13, 0, TAU);
    ctx.fill();
  }
  onFace(ctx, ff, ff.nose, ff.w, () => {
    whiskers(ctx, "rgba(255, 255, 255, 0.9)", 0.009);
    ctx.fillStyle = "#ff8fb0";
    ctx.beginPath();
    ctx.moveTo(-0.06, -0.03);
    ctx.lineTo(0.06, -0.03);
    ctx.quadraticCurveTo(0.03, 0.04, 0, 0.045);
    ctx.quadraticCurveTo(-0.03, 0.04, -0.06, -0.03);
    ctx.fill();
  });
}

function bunny(ctx, ff, t) {
  onFace(ctx, ff, ff.top, ff.w, () => {
    for (const s of [-1, 1]) {
      ctx.save();
      ctx.translate(s * 0.17 - ff.yaw * 0.06, -0.08);
      ctx.rotate(s * 0.16 + Math.sin(t * 1.7 + s * 2) * 0.05);
      ctx.fillStyle = "#f6f4f2";
      ctx.beginPath();
      ctx.ellipse(0, -0.42, 0.11, 0.42, 0, 0, TAU);
      ctx.fill();
      ctx.fillStyle = "#ffc1d4";
      ctx.beginPath();
      ctx.ellipse(0, -0.42, 0.055, 0.32, 0, 0, TAU);
      ctx.fill();
      ctx.restore();
    }
  });
  onFace(ctx, ff, ff.nose, ff.w, () => {
    whiskers(ctx, "rgba(90, 80, 80, 0.75)", 0.007);
    ctx.fillStyle = "#ff9fbf";
    ctx.beginPath();
    ctx.ellipse(0, 0, 0.055, 0.035, 0, 0, TAU);
    ctx.fill();
  });
  if (ff.mouthOpen > 0.15) {
    onFace(ctx, ff, ff.mouthTop, ff.w, () => {
      ctx.fillStyle = "#fffdf6";
      ctx.strokeStyle = "rgba(0, 0, 0, 0.25)";
      ctx.lineWidth = 0.006;
      for (const s of [-1, 1]) {
        ctx.beginPath();
        ctx.roundRect(s > 0 ? 0.004 : -0.064, -0.01, 0.06, 0.085, 0.015);
        ctx.fill();
        ctx.stroke();
      }
    });
  }
}

function crown(ctx, ff, t) {
  onFace(ctx, ff, along(ff, ff.top, -ff.yaw * 0.04, -0.06), ff.w, () => {
    const g = ctx.createLinearGradient(0, -0.4, 0, 0.05);
    g.addColorStop(0, "#fff1a6");
    g.addColorStop(0.5, "#ffcf33");
    g.addColorStop(1, "#d99a00");
    ctx.fillStyle = g;
    ctx.strokeStyle = "#a87400";
    ctx.lineWidth = 0.012;
    ctx.beginPath();
    ctx.moveTo(-0.36, 0.04);
    ctx.lineTo(-0.4, -0.26);
    ctx.lineTo(-0.2, -0.1);
    ctx.lineTo(0, -0.36);
    ctx.lineTo(0.2, -0.1);
    ctx.lineTo(0.4, -0.26);
    ctx.lineTo(0.36, 0.04);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillRect(-0.37, -0.03, 0.74, 0.08);
    ctx.strokeRect(-0.37, -0.03, 0.74, 0.08);
    for (const [x, y] of [[-0.4, -0.26], [0, -0.36], [0.4, -0.26]]) {
      ctx.fillStyle = "#fff4c0";
      ctx.beginPath();
      ctx.arc(x, y, 0.035, 0, TAU);
      ctx.fill();
    }
    [["#ff3b5c", -0.2], ["#3b8bff", 0], ["#2fd47a", 0.2]].forEach(([c, x]) => {
      ctx.fillStyle = c;
      ctx.beginPath();
      ctx.ellipse(x, 0.01, 0.035, 0.028, 0, 0, TAU);
      ctx.fill();
    });
    ctx.fillStyle = "#fffbe0";
    for (let i = 0; i < 5; i++) {
      const tw = Math.sin(t * 3 + i * 1.9);
      if (tw < 0.2) continue;
      star(ctx, -0.45 + i * 0.22, -0.3 - (i % 2) * 0.12, 0.035 * tw);
    }
  });
}

function flowers(ctx, ff, t) {
  const colors = ["#ff8fb8", "#ffd166", "#c3a6ff", "#ff9f7a", "#8fd3ff", "#ffb3d1", "#b8f0a0"];
  onFace(ctx, ff, along(ff, ff.top, -ff.yaw * 0.04, 0.02), ff.w, () => {
    const n = 9;
    const pts = Array.from({ length: n }, (_, i) => {
      const u = i / (n - 1) - 0.5;
      return [u * 1.05, -0.1 + u * u * 0.5];
    });
    ctx.fillStyle = "#5fae5a";
    for (let i = 0; i < n - 1; i++) {
      const [x, y] = pts[i];
      const [x2, y2] = pts[i + 1];
      ctx.save();
      ctx.translate((x + x2) / 2, (y + y2) / 2 - 0.02);
      ctx.rotate(Math.atan2(y2 - y, x2 - x) + 0.5);
      ctx.beginPath();
      ctx.ellipse(0, 0, 0.05, 0.022, 0, 0, TAU);
      ctx.fill();
      ctx.restore();
    }
    pts.forEach(([x, y], i) => {
      const r = i % 2 ? 0.055 : 0.075;
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(i + Math.sin(t + i) * 0.1);
      ctx.fillStyle = colors[i % colors.length];
      for (let k = 0; k < 5; k++) {
        ctx.rotate(TAU / 5);
        ctx.beginPath();
        ctx.ellipse(0, -r * 0.55, r * 0.38, r * 0.55, 0, 0, TAU);
        ctx.fill();
      }
      ctx.fillStyle = "#ffe066";
      ctx.beginPath();
      ctx.arc(0, 0, r * 0.3, 0, TAU);
      ctx.fill();
      ctx.restore();
    });
  });
}

function shades(ctx, ff) {
  const half = Math.hypot(ff.eyeB[0] - ff.eyeA[0], ff.eyeB[1] - ff.eyeA[1]) / 2 / ff.w;
  onFace(ctx, ff, ff.eyeMid, ff.w, () => {
    const rx = half * 0.9;
    const ry = half * 0.62;
    ctx.lineWidth = 0.03;
    ctx.strokeStyle = "#111";
    ctx.beginPath();
    ctx.moveTo(-half * 0.2, -ry * 0.25);
    ctx.quadraticCurveTo(0, -ry * 0.55, half * 0.2, -ry * 0.25);
    ctx.stroke();
    for (const s of [-1, 1]) {
      const cx = s * half;
      ctx.beginPath();
      ctx.moveTo(cx - rx, -ry * 0.55);
      ctx.lineTo(cx + rx, -ry * 0.55);
      ctx.quadraticCurveTo(cx + rx * 1.02, ry * 0.9, cx, ry);
      ctx.quadraticCurveTo(cx - rx * 1.02, ry * 0.9, cx - rx, -ry * 0.55);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, -ry, 0, ry);
      g.addColorStop(0, "rgba(20, 22, 38, 0.96)");
      g.addColorStop(1, "rgba(60, 40, 90, 0.9)");
      ctx.fillStyle = g;
      ctx.fill();
      ctx.stroke();
      ctx.save();
      ctx.clip();
      ctx.fillStyle = "rgba(255, 255, 255, 0.3)";
      ctx.beginPath();
      ctx.moveTo(cx - rx * 0.6, ry);
      ctx.lineTo(cx - rx * 0.2, -ry);
      ctx.lineTo(cx + rx * 0.05, -ry);
      ctx.lineTo(cx - rx * 0.35, ry);
      ctx.fill();
      ctx.restore();
      ctx.beginPath();
      ctx.moveTo(cx + s * rx, -ry * 0.5);
      ctx.lineTo(cx + s * (rx + half * 0.55), -ry * 0.35);
      ctx.stroke();
    }
  });
}

function heartEyes(ctx, ff, t) {
  const pulse = 1 + Math.sin(t * 7) * 0.08;
  for (const e of [ff.eyeA, ff.eyeB]) {
    onFace(ctx, ff, e, ff.w, () => {
      const s = 0.3 * pulse;
      const g = ctx.createLinearGradient(0, -s / 2, 0, s / 2);
      g.addColorStop(0, "#ff6b8b");
      g.addColorStop(1, "#e8113a");
      ctx.fillStyle = g;
      ctx.shadowColor = "rgba(255, 40, 80, 0.6)";
      ctx.shadowBlur = ff.w * 0.06;
      heartPath(ctx, 0, -s * 0.48, s);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = "rgba(255, 255, 255, 0.55)";
      ctx.beginPath();
      ctx.ellipse(-s * 0.2, -s * 0.15, s * 0.07, s * 0.04, -0.6, 0, TAU);
      ctx.fill();
    });
  }
  onFace(ctx, ff, ff.center, ff.w, () => {
    for (let i = 0; i < 6; i++) {
      const ph = (t * 0.35 + i / 6) % 1;
      const x = (i % 2 ? 1 : -1) * (0.55 + (i % 3) * 0.08) + Math.sin(t * 2 + i) * 0.04;
      const y = 0.2 - ph * 1.1;
      ctx.globalAlpha = Math.sin(ph * Math.PI);
      ctx.fillStyle = i % 3 ? "#ff4d6d" : "#ff8fab";
      heartPath(ctx, x, y, 0.12);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  });
}

function devil(ctx, ff) {
  onFace(ctx, ff, ff.top, ff.w, () => {
    for (const s of [-1, 1]) {
      const g = ctx.createLinearGradient(0, 0, 0, -0.4);
      g.addColorStop(0, "#9b0d14");
      g.addColorStop(1, "#ff3b30");
      ctx.fillStyle = g;
      ctx.beginPath();
      const x = s * 0.27 - ff.yaw * 0.05;
      ctx.moveTo(x - s * 0.1, 0.02);
      ctx.bezierCurveTo(x - s * 0.08, -0.18, x + s * 0.05, -0.3, x + s * 0.18, -0.42);
      ctx.bezierCurveTo(x + s * 0.12, -0.26, x + s * 0.12, -0.1, x + s * 0.09, 0.04);
      ctx.closePath();
      ctx.fill();
    }
  });
}

function halo(ctx, ff, t) {
  onFace(ctx, ff, along(ff, ff.top, -ff.yaw * 0.06, -0.42 + Math.sin(t * 2) * 0.02), ff.w, () => {
    ctx.shadowColor = "rgba(255, 220, 90, 0.9)";
    ctx.shadowBlur = ff.w * 0.08;
    ctx.strokeStyle = "#ffe36e";
    ctx.lineWidth = 0.05;
    ctx.beginPath();
    ctx.ellipse(0, 0, 0.36, 0.085, 0, 0, TAU);
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = "rgba(255, 255, 230, 0.9)";
    ctx.lineWidth = 0.015;
    ctx.stroke();
  });
}

function tophat(ctx, ff) {
  onFace(ctx, ff, along(ff, ff.top, -ff.yaw * 0.05, -0.04), ff.w, () => {
    ctx.rotate(-0.08);
    ctx.fillStyle = "#17171b";
    ctx.beginPath();
    ctx.ellipse(0, 0, 0.5, 0.09, 0, 0, TAU);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(-0.29, -0.02);
    ctx.lineTo(-0.27, -0.62);
    ctx.quadraticCurveTo(0, -0.68, 0.27, -0.62);
    ctx.lineTo(0.29, -0.02);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#b3122a";
    ctx.fillRect(-0.285, -0.16, 0.57, 0.1);
    ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
    ctx.fillRect(-0.2, -0.6, 0.08, 0.44);
  });
  onFace(ctx, ff, along(ff, ff.mouthTop, 0, -0.035), ff.w, () => {
    ctx.fillStyle = "#2b1a10";
    for (const s of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(0, -0.02);
      ctx.bezierCurveTo(s * 0.08, -0.07, s * 0.2, -0.05, s * 0.24, 0.0);
      ctx.bezierCurveTo(s * 0.28, 0.04, s * 0.3, -0.06, s * 0.25, -0.08);
      ctx.bezierCurveTo(s * 0.3, -0.04, s * 0.27, 0.06, s * 0.2, 0.04);
      ctx.bezierCurveTo(s * 0.12, 0.03, s * 0.06, 0.03, 0, 0.02);
      ctx.closePath();
      ctx.fill();
    }
  });
}

function clown(ctx, ff) {
  onFace(ctx, ff, ff.top, ff.w, () => {
    const colors = ["#ff3b30", "#ff9500", "#ffcc00", "#34c759", "#0a84ff", "#af52de"];
    for (const s of [-1, 1]) {
      for (let i = 0; i < 6; i++) {
        ctx.fillStyle = colors[i];
        ctx.beginPath();
        ctx.arc(s * (0.42 + (i % 2) * 0.1), 0.05 - i * 0.07 + (i % 3) * 0.02, 0.1, 0, TAU);
        ctx.fill();
      }
    }
  });
  for (const c of [ff.cheekA, ff.cheekB]) {
    const p = [c[0] + (ff.mouth[0] - c[0]) * 0.35, c[1] + (ff.mouth[1] - c[1]) * 0.2];
    ctx.fillStyle = "rgba(255, 50, 70, 0.5)";
    ctx.beginPath();
    ctx.arc(p[0], p[1], ff.w * 0.07, 0, TAU);
    ctx.fill();
  }
  onFace(ctx, ff, ff.nose, ff.w, () => {
    const g = ctx.createRadialGradient(-0.03, -0.04, 0.01, 0, 0, 0.11);
    g.addColorStop(0, "#ff8a8a");
    g.addColorStop(0.5, "#ff1f2e");
    g.addColorStop(1, "#b0000c");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, 0.11, 0, TAU);
    ctx.fill();
  });
}

const DRAW = { puppy, kitty, bunny, crown, flowers, shades, hearteyes: heartEyes, devil, halo, tophat, clown };

/** Draws a sticker lens on every face. `t` is seconds, for gentle movement. */
export function drawLens(ctx, id, faces, t = 0) {
  const fn = DRAW[id];
  if (!fn) return;
  for (const f of faces) {
    const ff = faceFrame(f);
    if (ff.w < 8) continue;
    ctx.save();
    fn(ctx, ff, t);
    ctx.restore();
  }
}

// ---------- Warp lenses (for face-gl.js) ----------

/** Warp operations in pixels: { x, y, r, s } bulges (s > 0 enlarges) and { x, y, r, vx, vy } pushes. */
export function warpOps(id, faces) {
  const ops = [];
  for (const f of faces) {
    const ff = faceFrame(f);
    if (ff.w < 8) continue;
    const pt = (i) => [f.pts[i * 2], f.pts[i * 2 + 1]];
    const toward = (p, q, k) => ({ vx: (q[0] - p[0]) * k, vy: (q[1] - p[1]) * k });
    if (id === "bigeyes" || id === "alien") {
      const big = id === "alien" ? 0.62 : 0.45;
      for (const e of [ff.eyeA, ff.eyeB]) ops.push({ x: e[0], y: e[1], r: ff.eyeW * (id === "alien" ? 2.3 : 1.9), s: big });
    }
    if (id === "bulge") ops.push({ x: ff.nose[0], y: ff.nose[1], r: ff.w * 0.72, s: 0.55 });
    if (id === "slim" || id === "alien") {
      const k = id === "alien" ? 0.16 : 0.1;
      for (const i of [P.rightCheek, P.leftCheek, P.rightJaw, P.leftJaw]) {
        const p = pt(i);
        ops.push({ x: p[0], y: p[1], r: ff.w * 0.42, ...toward(p, ff.center, k) });
      }
      ops.push({ x: ff.chin[0], y: ff.chin[1], r: ff.w * 0.45, ...toward(ff.chin, ff.center, id === "alien" ? 0.14 : 0.05) });
    }
    if (id === "alien") ops.push({ x: ff.top[0], y: ff.top[1], r: ff.w * 0.6, s: 0.28 });
  }
  return ops;
}

// ---------- Avatars ----------

function eye(ctx, x, y, r, open, gaze, opt = {}) {
  const ry = r * (0.1 + 0.9 * open) * (opt.squash ?? 1);
  ctx.save();
  ctx.translate(x, y);
  if (opt.tilt) ctx.rotate(opt.tilt);
  ctx.fillStyle = opt.white ?? "#ffffff";
  ctx.beginPath();
  ctx.ellipse(0, 0, r, ry, 0, 0, TAU);
  ctx.fill();
  if (open > 0.12) {
    ctx.save();
    ctx.clip();
    const ir = r * (opt.iris ?? 0.62);
    const gx = gaze[0] * r * 0.38;
    const gy = gaze[1] * r * 0.3;
    ctx.fillStyle = opt.irisColor ?? "#3a2a1e";
    ctx.beginPath();
    ctx.arc(gx, gy, ir, 0, TAU);
    ctx.fill();
    ctx.fillStyle = "#08080a";
    ctx.beginPath();
    if (opt.slit) ctx.ellipse(gx, gy, ir * 0.22, ir * 0.85, 0, 0, TAU);
    else ctx.arc(gx, gy, ir * 0.5, 0, TAU);
    ctx.fill();
    ctx.fillStyle = "rgba(255, 255, 255, 0.9)";
    ctx.beginPath();
    ctx.arc(gx - ir * 0.35, gy - ir * 0.35, ir * 0.22, 0, TAU);
    ctx.fill();
    ctx.restore();
  } else {
    ctx.strokeStyle = opt.lash ?? "#1b1410";
    ctx.lineWidth = r * 0.16;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(-r, 0);
    ctx.quadraticCurveTo(0, r * 0.35, r, 0);
    ctx.stroke();
  }
  ctx.restore();
}

function mouth(ctx, x, y, w, ex, colors = {}) {
  const open = clamp(ex.jaw * 1.3, 0, 1);
  const smile = ex.smile - ex.frown * 0.8;
  ctx.save();
  ctx.translate(x, y);
  if (ex.pucker > 0.45 && open < 0.4) {
    ctx.fillStyle = colors.inside ?? "#4a1418";
    ctx.beginPath();
    ctx.ellipse(0, 0, w * 0.13, w * 0.16, 0, 0, TAU);
    ctx.fill();
  } else if (open < 0.08) {
    ctx.strokeStyle = colors.line ?? "#3b1a14";
    ctx.lineWidth = w * 0.07;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(-w / 2, -smile * w * 0.08);
    ctx.quadraticCurveTo(0, smile * w * 0.4, w / 2, -smile * w * 0.08);
    ctx.stroke();
  } else {
    const h = w * 0.75 * open;
    ctx.beginPath();
    ctx.moveTo(-w / 2, -smile * w * 0.1);
    ctx.quadraticCurveTo(0, smile * w * 0.18 - h * 0.15, w / 2, -smile * w * 0.1);
    ctx.quadraticCurveTo(w * 0.42, h * 0.9, 0, h);
    ctx.quadraticCurveTo(-w * 0.42, h * 0.9, -w / 2, -smile * w * 0.1);
    ctx.closePath();
    ctx.fillStyle = colors.inside ?? "#4a1418";
    ctx.fill();
    ctx.save();
    ctx.clip();
    if (colors.teeth) {
      ctx.fillStyle = colors.teeth;
      for (let i = -2; i <= 2; i++) {
        ctx.beginPath();
        ctx.moveTo(i * w * 0.16 - w * 0.07, -h * 0.2);
        ctx.lineTo(i * w * 0.16 + w * 0.07, -h * 0.2);
        ctx.lineTo(i * w * 0.16, h * 0.25);
        ctx.fill();
      }
    }
    ctx.fillStyle = colors.tongue ?? "#ff6f8a";
    ctx.beginPath();
    ctx.ellipse(0, h * (0.95 - ex.tongue * 0.1), w * 0.28, h * (0.4 + ex.tongue * 0.3), 0, 0, TAU);
    ctx.fill();
    ctx.restore();
  }
  ctx.restore();
}

function brows(ctx, ex, y, spread, w, color, thick) {
  ctx.strokeStyle = color;
  ctx.lineWidth = thick;
  ctx.lineCap = "round";
  const up = ex.browUp * 0.12 - ex.browDown * 0.08;
  for (const s of [-1, 1]) {
    ctx.beginPath();
    ctx.moveTo(s * (spread - w / 2) + ex.yawShift, y - up - ex.browUp * 0.03);
    ctx.quadraticCurveTo(s * spread + ex.yawShift, y - up - 0.06, s * (spread + w / 2) + ex.yawShift, y - up * 0.6);
    ctx.stroke();
  }
}

function expression(ff) {
  const b = ff.blend;
  const gazeOf = (iris, e) => [
    clamp((((iris[0] - e[0]) * ff.ux[0] + (iris[1] - e[1]) * ff.ux[1]) / (ff.eyeW / 2 || 1)) * 2.2, -1, 1),
    clamp((((iris[0] - e[0]) * ff.uy[0] + (iris[1] - e[1]) * ff.uy[1]) / (ff.eyeW / 2 || 1)) * 3, -1, 1),
  ];
  const ga = gazeOf(ff.irisA, ff.eyeA);
  const gb = gazeOf(ff.irisB, ff.eyeB);
  return {
    jaw: Math.max(b.jawOpen ?? 0, ff.mouthOpen * 0.8),
    smile: ((b.mouthSmileLeft ?? 0) + (b.mouthSmileRight ?? 0)) / 2,
    frown: ((b.mouthFrownLeft ?? 0) + (b.mouthFrownRight ?? 0)) / 2,
    pucker: b.mouthPucker ?? 0,
    tongue: b.tongueOut ?? 0,
    browUp: Math.max(b.browInnerUp ?? 0, ((b.browOuterUpLeft ?? 0) + (b.browOuterUpRight ?? 0)) / 2),
    browDown: ((b.browDownLeft ?? 0) + (b.browDownRight ?? 0)) / 2,
    puff: b.cheekPuff ?? 0,
    wide: ((b.eyeWideLeft ?? 0) + (b.eyeWideRight ?? 0)) / 2,
    openA: clamp(1 - ff.blinkA * 1.25, 0, 1),
    openB: clamp(1 - ff.blinkB * 1.25, 0, 1),
    gaze: [(ga[0] + gb[0]) / 2, (ga[1] + gb[1]) / 2],
    yaw: ff.yaw,
    pitch: ff.pitch,
    yawShift: ff.yaw * 0.28,
  };
}

function headFill(ctx, a, b) {
  const g = ctx.createRadialGradient(-0.3, -0.4, 0.1, 0, 0, 1.25);
  g.addColorStop(0, a);
  g.addColorStop(1, b);
  return g;
}

const AVATAR_DRAW = {
  fox(ctx, ex) {
    const s = ex.yawShift;
    for (const k of [-1, 1]) {
      ctx.fillStyle = "#ea7a1f";
      ctx.beginPath();
      ctx.moveTo(k * 0.25 - s * 0.4, -0.75);
      ctx.lineTo(k * 0.9 - s * 0.4, -1.42);
      ctx.lineTo(k * 0.95 - s * 0.4, -0.35);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#3a2418";
      ctx.beginPath();
      ctx.moveTo(k * 0.78 - s * 0.4, -1.12);
      ctx.lineTo(k * 0.9 - s * 0.4, -1.42);
      ctx.lineTo(k * 0.94 - s * 0.4, -1.06);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#fff1e0";
      ctx.beginPath();
      ctx.moveTo(k * 0.4 - s * 0.4, -0.72);
      ctx.lineTo(k * 0.82 - s * 0.4, -1.15);
      ctx.lineTo(k * 0.84 - s * 0.4, -0.5);
      ctx.closePath();
      ctx.fill();
    }
    ctx.fillStyle = headFill(ctx, "#ffa64d", "#d9620b");
    ctx.beginPath();
    ctx.moveTo(-1.02 * (1 + ex.puff * 0.1), -0.1);
    ctx.quadraticCurveTo(-1.0, -0.95, 0, -0.98);
    ctx.quadraticCurveTo(1.0, -0.95, 1.02 * (1 + ex.puff * 0.1), -0.1);
    ctx.lineTo(1.18, 0.38);
    ctx.lineTo(0.8, 0.42);
    ctx.quadraticCurveTo(0.4, 0.98, 0, 0.98);
    ctx.quadraticCurveTo(-0.4, 0.98, -0.8, 0.42);
    ctx.lineTo(-1.18, 0.38);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#fff7ec";
    ctx.beginPath();
    ctx.moveTo(-0.85 + s, 0.2);
    ctx.quadraticCurveTo(-0.3 + s, 0.05, 0 + s, 0.25);
    ctx.quadraticCurveTo(0.3 + s, 0.05, 0.85 + s, 0.2);
    ctx.quadraticCurveTo(0.5 + s, 0.98, 0 + s, 0.97);
    ctx.quadraticCurveTo(-0.5 + s, 0.98, -0.85 + s, 0.2);
    ctx.fill();
    brows(ctx, ex, -0.38, 0.38, 0.26, "#a8480a", 0.07);
    eye(ctx, -0.38 + s, -0.12 + ex.pitch * 0.1, 0.17 * (1 + ex.wide * 0.2), ex.openA, ex.gaze, { irisColor: "#6b3b12", tilt: -0.12 });
    eye(ctx, 0.38 + s, -0.12 + ex.pitch * 0.1, 0.17 * (1 + ex.wide * 0.2), ex.openB, ex.gaze, { irisColor: "#6b3b12", tilt: 0.12 });
    ctx.fillStyle = "#1d1412";
    ctx.beginPath();
    ctx.ellipse(s * 1.2, 0.26 + ex.pitch * 0.12, 0.13, 0.09, 0, 0, TAU);
    ctx.fill();
    mouth(ctx, s * 1.1, 0.5 + ex.pitch * 0.1, 0.42, ex);
  },

  panda(ctx, ex) {
    const s = ex.yawShift;
    ctx.fillStyle = "#141416";
    for (const k of [-1, 1]) {
      ctx.beginPath();
      ctx.arc(k * 0.72 - s * 0.4, -0.74, 0.32, 0, TAU);
      ctx.fill();
    }
    ctx.fillStyle = headFill(ctx, "#ffffff", "#d9dde2");
    ctx.beginPath();
    ctx.ellipse(0, 0, 1.05 * (1 + ex.puff * 0.08), 0.96, 0, 0, TAU);
    ctx.fill();
    ctx.fillStyle = "#141416";
    for (const k of [-1, 1]) {
      ctx.beginPath();
      ctx.ellipse(k * 0.38 + s, -0.08 + ex.pitch * 0.1, 0.22, 0.3, k * 0.55, 0, TAU);
      ctx.fill();
    }
    brows(ctx, ex, -0.45, 0.38, 0.2, "#141416", 0.06);
    eye(ctx, -0.38 + s, -0.1 + ex.pitch * 0.1, 0.12, ex.openA, ex.gaze, { irisColor: "#2a1d14", white: "#f4f4f4", lash: "#f4f4f4" });
    eye(ctx, 0.38 + s, -0.1 + ex.pitch * 0.1, 0.12, ex.openB, ex.gaze, { irisColor: "#2a1d14", white: "#f4f4f4", lash: "#f4f4f4" });
    ctx.fillStyle = "#141416";
    ctx.beginPath();
    ctx.moveTo(-0.12 + s * 1.2, 0.22 + ex.pitch * 0.12);
    ctx.lineTo(0.12 + s * 1.2, 0.22 + ex.pitch * 0.12);
    ctx.quadraticCurveTo(0.06 + s * 1.2, 0.36 + ex.pitch * 0.12, s * 1.2, 0.36 + ex.pitch * 0.12);
    ctx.quadraticCurveTo(-0.06 + s * 1.2, 0.36 + ex.pitch * 0.12, -0.12 + s * 1.2, 0.22 + ex.pitch * 0.12);
    ctx.fill();
    mouth(ctx, s * 1.1, 0.52 + ex.pitch * 0.1, 0.4, ex);
  },

  robot(ctx, ex, t) {
    const s = ex.yawShift;
    ctx.strokeStyle = "#8a94a3";
    ctx.lineWidth = 0.06;
    ctx.beginPath();
    ctx.moveTo(-s * 0.2, -0.9);
    ctx.lineTo(-s * 0.3, -1.3);
    ctx.stroke();
    ctx.fillStyle = `rgba(255, 70, 70, ${0.55 + 0.45 * Math.sin(t * 5)})`;
    ctx.beginPath();
    ctx.arc(-s * 0.3, -1.36, 0.1, 0, TAU);
    ctx.fill();
    ctx.fillStyle = "#6e7887";
    for (const k of [-1, 1]) {
      ctx.beginPath();
      ctx.roundRect(k * 1.0 - 0.1 - s * 0.3, -0.25, 0.2, 0.5, 0.06);
      ctx.fill();
    }
    const g = ctx.createLinearGradient(-1, -1, 1, 1);
    g.addColorStop(0, "#e3e8ef");
    g.addColorStop(1, "#8994a3");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.roundRect(-0.95, -0.92, 1.9, 1.86, 0.34);
    ctx.fill();
    ctx.fillStyle = "#1c2430";
    ctx.beginPath();
    ctx.roundRect(-0.78 + s * 0.5, -0.58, 1.56, 1.2, 0.24);
    ctx.fill();
    ctx.shadowColor = "#5ef2ff";
    ctx.shadowBlur = 0;
    for (const [k, open] of [[-1, ex.openA], [1, ex.openB]]) {
      const h = Math.max(0.03, 0.26 * open * (1 + ex.wide * 0.3));
      ctx.fillStyle = "#5ef2ff";
      ctx.beginPath();
      ctx.roundRect(k * 0.36 - 0.17 + s, -0.18 - h / 2 + ex.pitch * 0.08 - ex.browUp * 0.05, 0.34, h, 0.06);
      ctx.fill();
      if (open > 0.3) {
        ctx.fillStyle = "#0f5f73";
        ctx.fillRect(k * 0.36 - 0.05 + s + ex.gaze[0] * 0.08, -0.22 + ex.pitch * 0.08 + ex.gaze[1] * 0.04, 0.1, 0.08);
      }
    }
    const bars = 9;
    const open = clamp(ex.jaw * 1.6, 0, 1);
    for (let i = 0; i < bars; i++) {
      const u = i / (bars - 1) - 0.5;
      const h = 0.04 + open * 0.3 * (1 - Math.abs(u) * 1.2) * (0.75 + 0.25 * Math.sin(t * 18 + i * 1.7));
      const lift = -ex.smile * 0.12 * (u * u * 4) + ex.smile * 0.03;
      ctx.fillStyle = open > 0.05 ? "#7dffb0" : "#3fbf78";
      ctx.fillRect(u * 0.9 - 0.04 + s, 0.3 - h / 2 + lift, 0.07, h);
    }
  },

  alien(ctx, ex) {
    const s = ex.yawShift;
    ctx.fillStyle = headFill(ctx, "#a6f5a0", "#3cb371");
    ctx.beginPath();
    ctx.moveTo(0, -1.05);
    ctx.bezierCurveTo(1.15 * (1 + ex.puff * 0.08), -1.05, 1.1, 0.05, 0.45, 0.72);
    ctx.quadraticCurveTo(0, 1.08, -0.45, 0.72);
    ctx.bezierCurveTo(-1.1, 0.05, -1.15 * (1 + ex.puff * 0.08), -1.05, 0, -1.05);
    ctx.fill();
    for (const [k, open] of [[-1, ex.openA], [1, ex.openB]]) {
      ctx.save();
      ctx.translate(k * 0.42 + s, -0.05 + ex.pitch * 0.1);
      ctx.rotate(k * -0.4);
      ctx.fillStyle = "#08100c";
      ctx.beginPath();
      ctx.ellipse(0, 0, 0.32 * (1 + ex.wide * 0.15), Math.max(0.025, 0.19 * open), 0, 0, TAU);
      ctx.fill();
      if (open > 0.3) {
        ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
        ctx.beginPath();
        ctx.ellipse(-0.12 + ex.gaze[0] * 0.08, -0.05, 0.06, 0.035, -0.3, 0, TAU);
        ctx.fill();
      }
      ctx.restore();
    }
    ctx.fillStyle = "#24603a";
    for (const k of [-1, 1]) {
      ctx.beginPath();
      ctx.arc(k * 0.05 + s * 1.2, 0.3 + ex.pitch * 0.12, 0.025, 0, TAU);
      ctx.fill();
    }
    mouth(ctx, s * 1.1, 0.55 + ex.pitch * 0.1, 0.3, ex, { inside: "#1b3d22", line: "#1b3d22", tongue: "#6fd08a" });
  },

  cat(ctx, ex) {
    const s = ex.yawShift;
    for (const k of [-1, 1]) {
      ctx.fillStyle = "#f0a254";
      ctx.beginPath();
      ctx.moveTo(k * 0.3 - s * 0.4, -0.82);
      ctx.lineTo(k * 0.82 - s * 0.4, -1.3);
      ctx.lineTo(k * 0.95 - s * 0.4, -0.45);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = "#ffb8c9";
      ctx.beginPath();
      ctx.moveTo(k * 0.45 - s * 0.4, -0.78);
      ctx.lineTo(k * 0.8 - s * 0.4, -1.1);
      ctx.lineTo(k * 0.86 - s * 0.4, -0.58);
      ctx.closePath();
      ctx.fill();
    }
    ctx.fillStyle = headFill(ctx, "#ffc27a", "#e08a35");
    ctx.beginPath();
    ctx.ellipse(0, 0.02, 1.05 * (1 + ex.puff * 0.1), 0.94, 0, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = "rgba(170, 85, 20, 0.6)";
    ctx.lineWidth = 0.07;
    ctx.lineCap = "round";
    for (const x of [-0.18, 0, 0.18]) {
      ctx.beginPath();
      ctx.moveTo(x + s * 0.6, -0.88);
      ctx.lineTo(x * 0.8 + s * 0.6, -0.62);
      ctx.stroke();
    }
    ctx.fillStyle = "#fff2e0";
    ctx.beginPath();
    ctx.ellipse(s * 1.1, 0.42, 0.42, 0.3, 0, 0, TAU);
    ctx.fill();
    eye(ctx, -0.38 + s, -0.12 + ex.pitch * 0.1, 0.18 * (1 + ex.wide * 0.2), ex.openA, ex.gaze, { irisColor: "#6fcf4a", slit: true, iris: 0.8 });
    eye(ctx, 0.38 + s, -0.12 + ex.pitch * 0.1, 0.18 * (1 + ex.wide * 0.2), ex.openB, ex.gaze, { irisColor: "#6fcf4a", slit: true, iris: 0.8 });
    ctx.save();
    ctx.translate(s * 1.2, 0.27 + ex.pitch * 0.12);
    ctx.scale(1, 1);
    whiskers(ctx, "rgba(90, 50, 20, 0.7)", 0.018);
    ctx.restore();
    ctx.fillStyle = "#ff7fa0";
    ctx.beginPath();
    ctx.moveTo(-0.08 + s * 1.2, 0.24 + ex.pitch * 0.12);
    ctx.lineTo(0.08 + s * 1.2, 0.24 + ex.pitch * 0.12);
    ctx.lineTo(s * 1.2, 0.32 + ex.pitch * 0.12);
    ctx.fill();
    mouth(ctx, s * 1.1, 0.48 + ex.pitch * 0.1, 0.34, ex, { line: "#7a3a1a" });
  },

  monster(ctx, ex, t) {
    const s = ex.yawShift;
    ctx.fillStyle = "#f3e3b5";
    for (const k of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(k * 0.35 - s * 0.4, -0.8);
      ctx.quadraticCurveTo(k * 0.55 - s * 0.4, -1.25, k * 0.7 - s * 0.4, -1.3);
      ctx.quadraticCurveTo(k * 0.62 - s * 0.4, -1.0, k * 0.6 - s * 0.4, -0.72);
      ctx.fill();
    }
    ctx.fillStyle = headFill(ctx, "#b28bff", "#6a3fd1");
    ctx.beginPath();
    for (let i = 0; i <= 64; i++) {
      const a = (i / 64) * TAU;
      const r = 1 + 0.045 * Math.sin(a * 14 + t * 2) + ex.puff * 0.08;
      ctx.lineTo(Math.cos(a) * r * 1.04, Math.sin(a) * r * 0.97);
    }
    ctx.fill();
    const open = Math.min(ex.openA, ex.openB);
    eye(ctx, s, -0.25 + ex.pitch * 0.1 - ex.browUp * 0.05, 0.34 * (1 + ex.wide * 0.2), open, ex.gaze, { irisColor: "#2bd1a0", iris: 0.55 });
    ctx.strokeStyle = "#3b1f80";
    ctx.lineWidth = 0.08;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(-0.3 + s, -0.68 - ex.browUp * 0.12 + ex.browDown * 0.06);
    ctx.quadraticCurveTo(s, -0.78 - ex.browUp * 0.15, 0.3 + s, -0.68 - ex.browUp * 0.12 + ex.browDown * 0.06);
    ctx.stroke();
    mouth(ctx, s * 1.1, 0.4 + ex.pitch * 0.1, 0.75, ex, { inside: "#2a0d3d", line: "#2a0d3d", teeth: "#fffbe8", tongue: "#ff6fb0" });
  },
};

/**
 * Draws an avatar over every face. `backdrop` fills the whole picture first, so only the
 * avatar shows (no room, no person).
 */
export function drawAvatars(ctx, id, faces, W, H, { t = 0, backdrop = false } = {}) {
  const info = avatarInfo(id);
  const fn = AVATAR_DRAW[id];
  if (!fn) return;
  if (backdrop) {
    const g = ctx.createRadialGradient(W / 2, H * 0.45, 0, W / 2, H * 0.45, Math.max(W, H) * 0.75);
    g.addColorStop(0, info.bg[0]);
    g.addColorStop(1, info.bg[1]);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }
  for (const f of faces) {
    const ff = faceFrame(f);
    if (ff.w < 8) continue;
    const ex = expression(ff);
    const size = Math.max(ff.h * 0.82, ff.w * 0.95);
    const c = along(ff, ff.center, 0, -0.08);
    ctx.save();
    ctx.transform(ff.ux[0] * size, ff.ux[1] * size, ff.uy[0] * size, ff.uy[1] * size, c[0], c[1]);
    // Squash a little as the head turns, so it reads as 3D.
    ctx.scale(1 - Math.abs(ex.yaw) * 0.12, 1 - Math.abs(ex.pitch) * 0.06);
    if (backdrop) {
      ctx.fillStyle = "rgba(0, 0, 0, 0.18)";
      ctx.beginPath();
      ctx.ellipse(0, 1.5, 0.95, 0.22, 0, 0, TAU);
      ctx.fill();
    }
    fn(ctx, ex, t);
    ctx.restore();
  }
}
