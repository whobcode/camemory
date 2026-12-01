// Software night mode (WebGL 2). Each camera frame is:
//   1. averaged with the previous ones (temporal noise reduction), except where the picture
//      is clearly changing, so moving things don't smear;
//   2. brightened in linear light with automatic exposure, rolling highlights off smoothly;
//   3. optionally rendered black and white or night-vision green.
// The result is drawn into a canvas that Studio uses for the preview, live stream, photos
// and recordings. It helps in a dim room; it can't see in total darkness.

const VERTEX = `#version 300 es
in vec2 p;
out vec2 uv;
void main() { uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0.0, 1.0); }`;

const COMMON = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
out vec4 o;
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
uniform float gain;
// Brighten in linear light; the curve lifts shadows and never clips hard. gain 1 ~ unchanged.
vec3 tone(vec3 c) {
  vec3 l = pow(max(c, 0.0), vec3(2.2));
  return pow((1.0 - exp(-l * gain)) / (1.0 - exp(-gain)), vec3(1.0 / 2.2));
}
`;

const ACCUMULATE = `${COMMON}
uniform sampler2D frame;
uniform sampler2D prev;
uniform float alpha;
uniform vec2 texel;
vec3 soft(sampler2D t) {
  return (texture(t, uv).rgb * 2.0
    + texture(t, uv + vec2(texel.x, 0.0)).rgb + texture(t, uv - vec2(texel.x, 0.0)).rgb
    + texture(t, uv + vec2(0.0, texel.y)).rgb + texture(t, uv - vec2(0.0, texel.y)).rgb) / 6.0;
}
void main() {
  vec3 f = texture(frame, uv).rgb;
  vec3 a = texture(prev, uv).rgb;
  // Judge movement on the brightened, slightly blurred picture so noise doesn't count as motion.
  float d = abs(dot(tone(soft(frame)) - tone(soft(prev)), LUMA));
  float k = mix(alpha, 1.0, smoothstep(0.09, 0.26, d));
  o = vec4(mix(a, f, k), 1.0);
}`;

const OUTPUT = `${COMMON}
uniform sampler2D accum;
uniform float saturation;
uniform float spatial;
uniform vec2 texel;
uniform int look;
// Edge-aware smoothing: averages neighbours that look like the centre pixel, so grain in flat
// areas is softened while edges stay sharp. Used more as the gain (and so the grain) rises.
vec3 smoothed(vec3 c0) {
  vec3 sum = c0 * 4.0;
  float wsum = 4.0;
  for (int i = 0; i < 8; i++) {
    vec2 d = vec2(float(i % 3) - 1.0, float(i / 3) - 1.0);
    if (i >= 4) d = vec2(float((i + 1) % 3) - 1.0, float((i + 1) / 3) - 1.0);
    vec3 s = tone(texture(accum, uv + d * texel).rgb);
    float w = (abs(d.x) + abs(d.y) > 1.5 ? 1.0 : 2.0) * (1.0 - smoothstep(0.035, 0.11, abs(dot(s - c0, LUMA))));
    sum += s * w;
    wsum += w;
  }
  return sum / wsum;
}
void main() {
  vec3 c = tone(texture(accum, uv).rgb);
  if (spatial > 0.0) c = mix(c, smoothed(c), spatial);
  float y = dot(c, LUMA);
  if (look == 1) c = vec3(y);
  else if (look == 2) c = vec3(0.24, 1.0, 0.38) * pow(y, 0.85);
  else c = mix(vec3(y), c, saturation);
  o = vec4(c, 1.0);
}`;

const METER = `${COMMON}
uniform sampler2D accum;
void main() { o = vec4(vec3(dot(tone(texture(accum, uv).rgb), LUMA)), 1.0); }`;

/** How long (seconds) the picture is averaged over, per noise-reduction setting. */
const SMOOTHING = { low: 0.07, medium: 0.18, high: 0.45 };
/** How strongly grain in flat areas is smoothed at high gain, per noise-reduction setting. */
const SPATIAL = { low: 0.5, medium: 0.85, high: 1 };
/** Target average brightness of the output (0..1, gamma encoded), per brightness level 1..5. */
const TARGET = [0.3, 0.37, 0.44, 0.51, 0.58];
const LOOKS = { color: 0, mono: 1, green: 2 };
const MAX_GAIN = 24;
const METER_W = 32;
const METER_H = 18;

export class NightVision {
  static supported() {
    try {
      return !!document.createElement("canvas").getContext("webgl2");
    } catch {
      return false;
    }
  }

  /**
   * @param {HTMLVideoElement} video camera source
   * @param {HTMLCanvasElement} canvas where the processed picture is drawn
   */
  constructor(video, canvas) {
    this.video = video;
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: true, powerPreference: "low-power" });
    if (!gl) throw new Error("WebGL 2 isn't available");
    this.gl = gl;
    this.lost = false;
    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      this.lost = true;
    });
    canvas.addEventListener("webglcontextrestored", () => {
      this.init();
      this.lost = false;
    });
    this.options = { brightness: 3, noise: "medium", look: "color" };
    this.gain = 1;
    this.init();
  }

  init() {
    const gl = this.gl;
    this.float = !!gl.getExtension("EXT_color_buffer_float");
    this.programs = {
      accumulate: this.program(ACCUMULATE, ["frame", "prev", "alpha", "texel", "gain"]),
      output: this.program(OUTPUT, ["accum", "saturation", "spatial", "texel", "look", "gain"]),
      meter: this.program(METER, ["accum", "gain"]),
    };
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.frameTex = this.texture(gl.RGBA8, 1, 1);
    this.meter = this.target(METER_W, METER_H, false);
    this.meterPixels = new Uint8Array(METER_W * METER_H * 4);
    this.acc = null;
    this.w = 0;
    this.h = 0;
    this.lastAt = 0;
    this.meterAt = 0;
  }

  program(fragment, names) {
    const gl = this.gl;
    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fragment));
    gl.bindAttribLocation(p, 0, "p");
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (const n of names) u[n] = gl.getUniformLocation(p, n);
    return { p, u };
  }

  texture(format, w, h) {
    const gl = this.gl;
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (format === gl.RGBA16F) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    return t;
  }

  /** A texture we can render into. Half-float when possible, so averaging doesn't band. */
  target(w, h, precise) {
    const gl = this.gl;
    const make = (format) => {
      const tex = this.texture(format, w, h);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (ok) return { tex, fb };
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(fb);
      return null;
    };
    return (precise && this.float && make(gl.RGBA16F)) || make(gl.RGBA8);
  }

  resize(w, h) {
    const gl = this.gl;
    for (const t of this.acc ?? []) {
      gl.deleteTexture(t.tex);
      gl.deleteFramebuffer(t.fb);
    }
    this.acc = [this.target(w, h, true), this.target(w, h, true)];
    this.i = 0;
    this.w = this.canvas.width = w;
    this.h = this.canvas.height = h;
    this.reset();
  }

  /** Forget the averaged history (e.g. after switching camera). */
  reset() {
    this.fresh = true;
  }

  set(options) {
    Object.assign(this.options, options);
  }

  get ready() {
    return !this.lost && !!this.acc && this.lastAt > 0;
  }

  draw(prog) {
    const gl = this.gl;
    gl.useProgram(prog.p);
    gl.uniform1f(prog.u.gain, this.gain);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** Processes the current camera frame. Returns false if there was nothing to process. */
  render(now = performance.now()) {
    const v = this.video;
    if (this.lost || v.readyState < 2 || !v.videoWidth) return false;
    const gl = this.gl;
    if (v.videoWidth !== this.w || v.videoHeight !== this.h) this.resize(v.videoWidth, v.videoHeight);

    const dt = this.lastAt ? (now - this.lastAt) / 1000 : Infinity;
    this.lastAt = now;
    const tau = SMOOTHING[this.options.noise] ?? SMOOTHING.medium;
    const alpha = this.fresh || dt > 1 ? 1 : 1 - Math.exp(-dt / tau);
    this.fresh = false;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, v);

    // 1. Blend the new frame into the running average (ping-pong between two targets).
    const src = this.acc[this.i];
    const dst = this.acc[1 - this.i];
    this.i = 1 - this.i;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, src.tex);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb);
    gl.viewport(0, 0, this.w, this.h);
    const a = this.programs.accumulate;
    gl.useProgram(a.p);
    gl.uniform1i(a.u.frame, 0);
    gl.uniform1i(a.u.prev, 1);
    gl.uniform1f(a.u.alpha, alpha);
    gl.uniform2f(a.u.texel, 1.5 / this.w, 1.5 / this.h);
    this.draw(a);

    // 2. Brighten and colour the average into the visible canvas.
    gl.bindTexture(gl.TEXTURE_2D, dst.tex);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.w, this.h);
    const out = this.programs.output;
    gl.useProgram(out.p);
    gl.uniform1i(out.u.accum, 1);
    gl.uniform1i(out.u.look, LOOKS[this.options.look] ?? 0);
    // Colour gets noisy as gain rises, so fade it down a little.
    const t = Math.min(1, Math.max(0, (this.gain - 2) / 10));
    gl.uniform1f(out.u.saturation, 1 - 0.6 * t * t * (3 - 2 * t));
    const g = Math.min(1, Math.max(0, (this.gain - 1.5) / 6));
    gl.uniform1f(out.u.spatial, (SPATIAL[this.options.noise] ?? SPATIAL.medium) * g * g * (3 - 2 * g));
    gl.uniform2f(out.u.texel, 1.25 / this.w, 1.25 / this.h);
    this.draw(out);

    // 3. A few times a second, measure the output and steer the gain toward the target level.
    if (now - this.meterAt > 250) {
      const elapsed = Math.min(1, (now - this.meterAt) / 1000);
      this.meterAt = now;
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.meter.fb);
      gl.viewport(0, 0, METER_W, METER_H);
      const m = this.programs.meter;
      gl.useProgram(m.p);
      gl.uniform1i(m.u.accum, 1);
      this.draw(m);
      gl.readPixels(0, 0, METER_W, METER_H, gl.RGBA, gl.UNSIGNED_BYTE, this.meterPixels);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      let sum = 0;
      for (let i = 0; i < this.meterPixels.length; i += 4) sum += this.meterPixels[i];
      const level = Math.max(0.01, sum / (METER_W * METER_H * 255));
      const target = TARGET[(this.options.brightness | 0) - 1] ?? TARGET[2];
      const step = Math.min(1.6, Math.max(0.6, (target / level) ** (1.8 * elapsed + 0.4)));
      this.gain = Math.min(MAX_GAIN, Math.max(1, this.gain * step));
      this.level = level;
    }
    return true;
  }
}
