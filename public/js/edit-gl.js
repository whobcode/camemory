// WebGL 2 renderer for the editor. One frame goes through:
//   geometry  crop, 90° rotations, flips and straighten (one affine map back to the source)
//   detail    noise reduction, sharpening and clarity
//   blur      (portrait blur only) a soft copy of the picture for the background
//   color     portrait/studio-light compositing, light, color, filter look, vignette, grain
// Text, stickers, drawings and reaction effects are drawn on top with Canvas 2D (edit-overlays.js).

const VERTEX = `#version 300 es
in vec2 p;
out vec2 uv;
void main() { uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;

const HEAD = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
out vec4 o;
const vec3 L = vec3(0.2126, 0.7152, 0.0722);
`;

const GEOMETRY = `${HEAD}
uniform sampler2D src;
uniform mat3 m;
void main() { o = vec4(texture(src, (m * vec3(uv, 1.0)).xy).rgb, 1.0); }`;

const COPY = `${HEAD}
uniform sampler2D src;
void main() { o = texture(src, uv); }`;

const BLUR = `${HEAD}
uniform sampler2D src;
uniform vec2 dir;
void main() {
  vec3 s = texture(src, uv).rgb * 0.227027;
  s += (texture(src, uv + dir * 1.3846).rgb + texture(src, uv - dir * 1.3846).rgb) * 0.3162162;
  s += (texture(src, uv + dir * 3.2308).rgb + texture(src, uv - dir * 3.2308).rgb) * 0.0702703;
  o = vec4(s, 1.0);
}`;

const DETAIL = `${HEAD}
uniform sampler2D src;
uniform vec2 texel;
uniform vec2 wide;
uniform float sharpen, clarity, denoise;
vec3 at(vec2 d) { return texture(src, uv + d).rgb; }
void main() {
  vec3 c = at(vec2(0.0));
  vec3 n[8];
  n[0] = at(vec2(texel.x, 0.0)); n[1] = at(vec2(-texel.x, 0.0));
  n[2] = at(vec2(0.0, texel.y)); n[3] = at(vec2(0.0, -texel.y));
  n[4] = at(texel); n[5] = at(-texel); n[6] = at(vec2(texel.x, -texel.y)); n[7] = at(vec2(-texel.x, texel.y));
  vec3 g = (c * 4.0 + (n[0] + n[1] + n[2] + n[3]) * 2.0 + n[4] + n[5] + n[6] + n[7]) / 16.0;
  vec3 base = c;
  if (denoise > 0.0) {
    float yc = dot(c, L);
    vec3 sum = c * 2.0;
    float ws = 2.0;
    for (int i = 0; i < 8; i++) {
      float w = 1.0 - smoothstep(0.025, 0.1, abs(dot(n[i], L) - yc));
      sum += n[i] * w;
      ws += w;
    }
    c = mix(c, sum / ws, denoise);
  }
  if (sharpen > 0.0) c += (base - g) * sharpen * 2.2;
  if (clarity != 0.0) {
    vec3 w = vec3(0.0);
    for (int i = 0; i < 12; i++) {
      float a = float(i) * 0.5235988;
      float r = i % 2 == 0 ? 1.0 : 0.55;
      w += at(vec2(cos(a), sin(a)) * wide * r);
    }
    w /= 12.0;
    float y = dot(c, L);
    c += dot(c - w, L) * clarity * 1.6 * (1.0 - abs(y * 2.0 - 1.0));
  }
  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

const COLOR = `${HEAD}
uniform sampler2D img;
uniform sampler2D bg;
uniform sampler2D mask;
uniform int portrait;
uniform float pAmount;
uniform vec3 pColor;
uniform vec2 texel;
uniform vec2 res;
uniform float exposure, brightness, contrast, highlights, shadows, whites, blacks;
uniform float saturation, vibrance, warmth, tint, hue, fade, vignette, grain, seed;
uniform float mono, colorizeAmt;
uniform vec3 colorize, splitS, splitH;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float subject(vec2 p) {
  vec2 d = texel * 2.0;
  float m = texture(mask, p).r * 0.4
    + (texture(mask, p + vec2(d.x, 0.0)).r + texture(mask, p - vec2(d.x, 0.0)).r
    + texture(mask, p + vec2(0.0, d.y)).r + texture(mask, p - vec2(0.0, d.y)).r) * 0.15;
  return smoothstep(0.3, 0.7, m);
}

void main() {
  vec3 c = texture(img, uv).rgb;

  if (portrait > 0) {
    float m = subject(uv);
    vec3 b;
    if (portrait == 1) {
      b = texture(bg, uv).rgb;                                  // portrait blur
    } else if (portrait == 2) {
      b = c * (1.0 - 0.7 * pAmount);                            // studio light: dim the background,
      c = pow(c + (1.0 - c) * 0.12 * pAmount, vec3(1.0 - 0.3 * pAmount)); // lift the subject
    } else if (portrait == 3) {
      b = vec3(dot(c, L));                                      // color pop: background black & white
    } else {
      b = mix(c, pColor, pAmount * 0.35 + 0.65);                // background color
    }
    c = mix(b, c, m);
  }

  // White balance and exposure in linear light.
  vec3 lin = pow(max(c, 0.0), vec3(2.2));
  vec3 wb = vec3(1.0 + 0.32 * warmth + 0.12 * tint, 1.0 - 0.22 * tint, 1.0 - 0.32 * warmth + 0.12 * tint);
  lin *= wb / dot(wb, L) * exp2(exposure * 2.0);
  c = pow(lin, vec3(1.0 / 2.2));

  // Tone.
  float y = clamp(dot(c, L), 0.0, 1.0);
  c += shadows * 0.5 * pow(1.0 - y, 3.0) + highlights * 0.45 * pow(y, 3.0);
  float bp = -blacks * 0.12;
  float wp = 1.0 - whites * 0.2;
  c = max((c - bp) / (wp - bp), 0.0);
  c = pow(c, vec3(exp2(-brightness * 0.9)));
  c = (c - 0.5) * (1.0 + contrast * (contrast > 0.0 ? 0.9 : 0.7)) + 0.5;
  c = mix(c, c * 0.76 + 0.11, fade);

  // Color.
  y = dot(c, L);
  if (hue != 0.0) {
    mat3 toYIQ = mat3(0.299, 0.596, 0.211, 0.587, -0.274, -0.523, 0.114, -0.322, 0.312);
    mat3 toRGB = mat3(1.0, 1.0, 1.0, 0.956, -0.272, -1.106, 0.621, -0.647, 1.703);
    vec3 yiq = toYIQ * c;
    float a = hue * 3.14159265;
    yiq.yz = mat2(cos(a), sin(a), -sin(a), cos(a)) * yiq.yz;
    c = toRGB * yiq;
  }
  c = mix(vec3(y), c, 1.0 + saturation);
  float s = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
  c = mix(vec3(y), c, 1.0 + vibrance * (1.0 - clamp(s, 0.0, 1.0)) * 1.3);
  c += (1.0 - y) * splitS + y * splitH;
  y = dot(c, L);
  c = mix(c, vec3(y), mono);
  c = mix(c, y * colorize, colorizeAmt);

  // Vignette (positive darkens the edges, negative lightens them).
  vec2 d = (uv - 0.5) * 2.0 * vec2(res.x, res.y) / max(res.x, res.y);
  float v = smoothstep(0.35, 1.3, length(d));
  c = vignette >= 0.0 ? c * (1.0 - vignette * v * 0.85) : c + (1.0 - c) * (-vignette) * v * 0.75;

  // Film grain, strongest in the midtones.
  if (grain > 0.0) c += (hash(uv * res + seed) - 0.5) * grain * 0.2 * (1.0 - abs(y * 2.0 - 1.0) * 0.6);

  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

// ---------- Edit settings ----------

/** Sliders: [key, label, min] (max is always 100). Grouped for the panel. */
export const ADJUSTMENTS = [
  ["Light", [["exposure", "Exposure", -100], ["brightness", "Brightness", -100], ["contrast", "Contrast", -100], ["highlights", "Highlights", -100], ["shadows", "Shadows", -100], ["whites", "Whites", -100], ["blacks", "Blacks", -100]]],
  ["Color", [["saturation", "Saturation", -100], ["vibrance", "Vibrance", -100], ["warmth", "Warmth", -100], ["tint", "Tint", -100], ["hue", "Hue", -100]]],
  ["Detail", [["sharpness", "Sharpness", 0], ["clarity", "Clarity", -100], ["denoise", "Noise reduction", 0]]],
  ["Finish", [["fade", "Fade", 0], ["vignette", "Vignette", -100], ["grain", "Grain", 0]]],
];

/** Filter looks: extra adjustments (in -1..1 units) and toning, scaled by the filter amount. */
export const FILTERS = [
  { id: "none", name: "Original", p: {} },
  { id: "vivid", name: "Vivid", p: { contrast: 0.12, saturation: 0.3, vibrance: 0.25 } },
  { id: "warm", name: "Warm", p: { warmth: 0.38, saturation: 0.12, contrast: 0.06 } },
  { id: "cool", name: "Cool", p: { warmth: -0.36, tint: -0.06, saturation: 0.06 } },
  { id: "dramatic", name: "Dramatic", p: { contrast: 0.35, highlights: -0.4, shadows: -0.12, saturation: -0.18, clarity: 0.35, vignette: 0.25 } },
  { id: "cinematic", name: "Cinematic", p: { contrast: 0.18, saturation: -0.08, splitS: [-0.05, 0.01, 0.07], splitH: [0.07, 0.025, -0.045] } },
  { id: "pop", name: "Pop", p: { saturation: 0.55, contrast: 0.22, vibrance: 0.3, clarity: 0.2 } },
  { id: "dusk", name: "Dusk", p: { warmth: 0.18, tint: 0.2, highlights: -0.15, splitS: [0.03, -0.02, 0.08], splitH: [0.08, 0.02, 0.04] } },
  { id: "lagoon", name: "Lagoon", p: { warmth: -0.25, tint: -0.14, saturation: 0.15, splitS: [-0.04, 0.03, 0.06], splitH: [0.0, 0.04, 0.02] } },
  { id: "vintage", name: "Vintage", p: { fade: 0.35, warmth: 0.25, saturation: -0.22, vignette: 0.32, grain: 0.3, splitS: [0.02, 0.0, 0.06], splitH: [0.08, 0.05, 0.0] } },
  { id: "faded", name: "Faded", p: { fade: 0.5, contrast: -0.12, saturation: -0.18 } },
  { id: "mono", name: "Mono", p: { mono: 1 } },
  { id: "silver", name: "Silver", p: { mono: 1, contrast: -0.08, fade: 0.25, brightness: 0.08 } },
  { id: "noir", name: "Noir", p: { mono: 1, contrast: 0.5, blacks: -0.18, vignette: 0.4, clarity: 0.25 } },
  { id: "sepia", name: "Sepia", p: { colorize: [1.12, 0.92, 0.66], colorizeAmt: 1, contrast: 0.06, vignette: 0.2 } },
  { id: "nightvision", name: "Night vision", p: { exposure: 0.25, colorize: [0.35, 1.25, 0.45], colorizeAmt: 1, contrast: 0.2, grain: 0.35, vignette: 0.45 } },
];

export const ASPECTS = { free: null, original: "original", square: 1, "4:5": 4 / 5, "3:4": 3 / 4, "9:16": 9 / 16, "16:9": 16 / 9 };

export function newDoc() {
  return {
    adjust: {},
    filter: { id: "none", amount: 100 },
    crop: { x: 0, y: 0, w: 1, h: 1, rotate: 0, flipH: false, flipV: false, straighten: 0, aspect: "free" },
    portrait: { mode: "off", amount: 70, color: "#1d6fe0" },
    layers: [],
    reactions: [],
    video: { start: 0, end: null, speed: 1, volume: 1 },
    face: { lens: "none", avatar: "none", backdrop: false },
    music: { track: "none", name: "", volume: 80, offset: 0, fade: true },
    /** Erase steps applied so far (ids of cached results, in order). */
    erase: [],
  };
}

/** Slider values (-100..100) plus the filter look, as shader units (-1..1). */
export function effectiveParams(doc) {
  const a = (k) => (doc.adjust[k] ?? 0) / 100;
  const f = FILTERS.find((x) => x.id === doc.filter.id)?.p ?? {};
  const amt = (doc.filter.amount ?? 100) / 100;
  const fv = (k) => (f[k] ?? 0) * amt;
  const vec = (k) => (f[k] ?? [0, 0, 0]).map((x) => x * amt);
  const p = {};
  for (const k of ["exposure", "brightness", "contrast", "highlights", "shadows", "whites", "blacks", "saturation", "vibrance", "warmth", "tint", "hue", "fade", "vignette", "grain", "clarity"]) {
    p[k] = a(k) + fv(k);
  }
  p.sharpen = a("sharpness");
  p.denoise = a("denoise");
  p.mono = Math.min(1, fv("mono"));
  p.colorize = f.colorize ?? [1, 1, 1];
  p.colorizeAmt = Math.min(1, fv("colorizeAmt"));
  p.splitS = vec("splitS");
  p.splitH = vec("splitH");
  return p;
}

// ---------- Geometry ----------

const mul = (m, n) => ({
  a: m.a * n.a + m.b * n.d, b: m.a * n.b + m.b * n.e, c: m.a * n.c + m.b * n.f + m.c,
  d: m.d * n.a + m.e * n.d, e: m.d * n.b + m.e * n.e, f: m.d * n.c + m.e * n.f + m.f,
});
const T = (x, y) => ({ a: 1, b: 0, c: x, d: 0, e: 1, f: y });
const S = (x, y) => ({ a: x, b: 0, c: 0, d: 0, e: y, f: 0 });
const R = (t) => ({ a: Math.cos(t), b: -Math.sin(t), c: 0, d: Math.sin(t), e: Math.cos(t), f: 0 });

/** Size of the picture after 90° rotations (before cropping). */
export function frameSize(doc, W, H) {
  return doc.crop.rotate % 2 ? [H, W] : [W, H];
}

/** Zoom needed so a straightened picture still fills the frame. */
export function straightenZoom(deg, FW, FH) {
  const t = (Math.abs(deg) * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  return Math.max((FW * c + FH * s) / FW, (FW * s + FH * c) / FH);
}

/**
 * The map from an output pixel (GL uv, y up) back to the source texture (uploaded with
 * flipY, so also y up), plus the output size in source pixels. `full` ignores the crop
 * (used while cropping).
 */
export function geometry(doc, W, H, full = false) {
  const cr = doc.crop;
  const q = cr.rotate & 3;
  const [FW, FH] = frameSize(doc, W, H);
  const crop = full ? { x: 0, y: 0, w: 1, h: 1 } : cr;
  const OW = crop.w * FW;
  const OH = crop.h * FH;
  const z = straightenZoom(cr.straighten, FW, FH);
  const theta = (cr.straighten * Math.PI) / 180;
  let m = { a: OW, b: 0, c: 0, d: 0, e: -OH, f: OH }; // uv -> output px (top-down)
  m = mul(T(crop.x * FW, crop.y * FH), m); // -> frame px
  m = mul(T(FW / 2, FH / 2), mul(S(1 / z, 1 / z), mul(R(-theta), mul(T(-FW / 2, -FH / 2), m)))); // undo straighten
  m = mul({ a: cr.flipH ? -1 : 1, b: 0, c: cr.flipH ? FW : 0, d: 0, e: cr.flipV ? -1 : 1, f: cr.flipV ? FH : 0 }, m);
  const unrotate = [
    { a: 1, b: 0, c: 0, d: 0, e: 1, f: 0 },
    { a: 0, b: 1, c: 0, d: -1, e: 0, f: H },
    { a: -1, b: 0, c: W, d: 0, e: -1, f: H },
    { a: 0, b: -1, c: W, d: 1, e: 0, f: 0 },
  ][q];
  m = mul(unrotate, m); // -> source px (top-down)
  m = mul({ a: 1 / W, b: 0, c: 0, d: 0, e: -1 / H, f: 1 }, m); // -> texture uv
  return { matrix: new Float32Array([m.a, m.d, 0, m.b, m.e, 0, m.c, m.f, 1]), width: OW, height: OH };
}

// ---------- Renderer ----------

export class EditRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: true, premultipliedAlpha: false });
    if (!gl) throw new Error("This browser doesn't support WebGL 2, which the editor needs");
    this.gl = gl;
    const prog = (fs, names) => this.program(fs, names);
    this.p = {
      geometry: prog(GEOMETRY, ["src", "m"]),
      copy: prog(COPY, ["src"]),
      blur: prog(BLUR, ["src", "dir"]),
      detail: prog(DETAIL, ["src", "texel", "wide", "sharpen", "clarity", "denoise"]),
      color: prog(COLOR, ["img", "bg", "mask", "portrait", "pAmount", "pColor", "texel", "res", "exposure", "brightness", "contrast", "highlights", "shadows", "whites", "blacks", "saturation", "vibrance", "warmth", "tint", "hue", "fade", "vignette", "grain", "seed", "mono", "colorizeAmt", "colorize", "splitS", "splitH"]),
    };
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.srcTex = this.texture(true);
    this.maskTex = this.texture(false);
    this.targets = {};
    this.source = null;
    this.hasMask = false;
  }

  program(fs, names) {
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.bindAttribLocation(p, 0, "p");
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (const n of names) u[n] = gl.getUniformLocation(p, n);
    return { p, u };
  }

  texture(mipmap) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmap ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    return t;
  }

  /** A render target of the given size, reused between frames. */
  target(name, w, h) {
    const gl = this.gl;
    let t = this.targets[name];
    if (t && t.w === w && t.h === h) return t;
    if (t) {
      gl.deleteTexture(t.tex);
      gl.deleteFramebuffer(t.fb);
    }
    const tex = this.texture(false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    t = this.targets[name] = { tex, fb, w, h };
    return t;
  }

  /** The image or video to edit. Video frames are re-uploaded on every render. */
  setSource(el) {
    this.source = el;
    this.uploaded = null;
  }

  get sourceSize() {
    const el = this.source;
    if (!el) return [0, 0];
    return el instanceof HTMLVideoElement ? [el.videoWidth, el.videoHeight] : [el.naturalWidth || el.width, el.naturalHeight || el.height];
  }

  /** Subject mask (white = person) from segmentation, in the source's orientation. */
  setMask(canvas) {
    const gl = this.gl;
    this.hasMask = !!canvas;
    if (!canvas) return;
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
  }

  pass(prog, target, w, h) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fb : null);
    gl.viewport(0, 0, w, h);
    gl.useProgram(prog.p);
    gl.bindVertexArray(this.vao);
  }

  draw() {
    this.gl.drawArrays(this.gl.TRIANGLE_STRIP, 0, 4);
  }

  bind(unit, tex) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  /**
   * Renders `doc` into the canvas at width x height.
   * opts.full: ignore the crop (crop mode). opts.seed: grain seed (changes per video frame).
   * opts.fresh: the source is a canvas that has changed since the last render.
   */
  render(doc, width, height, { full = false, seed = 0, fresh = false } = {}) {
    const gl = this.gl;
    const el = this.source;
    const [W, H] = this.sourceSize;
    if (!el || !W || !H) return false;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }

    if (el instanceof HTMLVideoElement || fresh || this.uploaded !== el) {
      this.bind(0, this.srcTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, el);
      gl.generateMipmap(gl.TEXTURE_2D);
      this.uploaded = el;
    }

    const geo = geometry(doc, W, H, full);
    const p = effectiveParams(doc);
    const portrait = { off: 0, blur: 1, studio: 2, pop: 3, color: 4 }[doc.portrait.mode] ?? 0;
    const usePortrait = portrait > 0 && this.hasMask;

    // 1. Geometry: source (and subject mask) into output space.
    const tGeo = this.target("geo", width, height);
    this.pass(this.p.geometry, tGeo, width, height);
    this.bind(0, this.srcTex);
    gl.uniform1i(this.p.geometry.u.src, 0);
    gl.uniformMatrix3fv(this.p.geometry.u.m, false, geo.matrix);
    this.draw();
    let tMask = null;
    if (usePortrait) {
      tMask = this.target("mask", width, height);
      this.pass(this.p.geometry, tMask, width, height);
      this.bind(0, this.maskTex);
      this.draw();
    }

    // 2. Detail.
    const tDet = this.target("detail", width, height);
    this.pass(this.p.detail, tDet, width, height);
    this.bind(0, tGeo.tex);
    const d = this.p.detail.u;
    gl.uniform1i(d.src, 0);
    gl.uniform2f(d.texel, 1 / width, 1 / height);
    const r = Math.max(width, height) * 0.012;
    gl.uniform2f(d.wide, r / width, r / height);
    gl.uniform1f(d.sharpen, p.sharpen);
    gl.uniform1f(d.clarity, p.clarity);
    gl.uniform1f(d.denoise, p.denoise);
    this.draw();

    // 3. Background blur for portrait mode, at quarter size.
    let tBg = tDet;
    if (usePortrait && portrait === 1) {
      const bw = Math.max(1, Math.round(width / 4));
      const bh = Math.max(1, Math.round(height / 4));
      const a = this.target("blurA", bw, bh);
      const b = this.target("blurB", bw, bh);
      this.pass(this.p.copy, a, bw, bh);
      this.bind(0, tDet.tex);
      gl.uniform1i(this.p.copy.u.src, 0);
      this.draw();
      const spread = 0.6 + 2.6 * (doc.portrait.amount / 100);
      for (let i = 0; i < 3; i++) {
        this.pass(this.p.blur, b, bw, bh);
        this.bind(0, a.tex);
        gl.uniform1i(this.p.blur.u.src, 0);
        gl.uniform2f(this.p.blur.u.dir, spread / bw, 0);
        this.draw();
        this.pass(this.p.blur, a, bw, bh);
        this.bind(0, b.tex);
        gl.uniform2f(this.p.blur.u.dir, 0, spread / bh);
        this.draw();
      }
      tBg = a;
    }

    // 4. Color into the canvas.
    this.pass(this.p.color, null, width, height);
    const u = this.p.color.u;
    this.bind(0, tDet.tex);
    this.bind(1, tBg.tex);
    this.bind(2, tMask ? tMask.tex : this.maskTex);
    gl.uniform1i(u.img, 0);
    gl.uniform1i(u.bg, 1);
    gl.uniform1i(u.mask, 2);
    gl.uniform1i(u.portrait, usePortrait ? portrait : 0);
    gl.uniform1f(u.pAmount, doc.portrait.amount / 100);
    const hex = doc.portrait.color.replace("#", "");
    gl.uniform3f(u.pColor, parseInt(hex.slice(0, 2), 16) / 255, parseInt(hex.slice(2, 4), 16) / 255, parseInt(hex.slice(4, 6), 16) / 255);
    gl.uniform2f(u.texel, 1 / width, 1 / height);
    gl.uniform2f(u.res, width, height);
    for (const k of ["exposure", "brightness", "contrast", "highlights", "shadows", "whites", "blacks", "saturation", "vibrance", "warmth", "tint", "hue", "fade", "vignette", "grain", "mono", "colorizeAmt"]) {
      gl.uniform1f(u[k], p[k]);
    }
    gl.uniform1f(u.seed, seed);
    gl.uniform3fv(u.colorize, p.colorize);
    gl.uniform3fv(u.splitS, p.splitS);
    gl.uniform3fv(u.splitH, p.splitH);
    this.draw();
    return true;
  }
}
