// GPU face effects: warp lenses (big eyes, bulge, slim, alien) and face swap.
// Takes a video/image/canvas and draws the changed picture into its own canvas.

import { faceTriangles, FACE_OVAL } from "./face.js";
import { warpOps } from "./lenses.js";

const MAX_OPS = 16;

const QUAD_VS = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

const WARP_FS = `#version 300 es
precision highp float;
uniform sampler2D src;
uniform vec2 res;
uniform int n;
uniform vec4 opA[${MAX_OPS}];
uniform vec4 opB[${MAX_OPS}];
out vec4 o;
void main() {
  vec2 q = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);
  for (int i = 0; i < ${MAX_OPS}; i++) {
    if (i >= n) break;
    vec4 a = opA[i];
    vec4 b = opB[i];
    vec2 d = q - a.xy;
    float r = length(d) / a.z;
    if (r < 1.0) {
      float f = 1.0 - r * r;
      f *= f;
      if (b.x < 0.5) q = a.xy + d * (1.0 - a.w * f); // bulge: sample nearer the centre
      else q -= b.yz * f;                            // push: move the picture by (vx, vy)
    }
  }
  o = vec4(texture(src, q / res).rgb, 1.0);
}`;

const MESH_VS = `#version 300 es
in vec2 pos;
in vec2 tc;
in float al;
uniform vec2 res;
out vec2 vtc;
out float va;
void main() {
  vtc = tc / res;
  va = al;
  gl_Position = vec4(pos.x / res.x * 2.0 - 1.0, 1.0 - pos.y / res.y * 2.0, 0.0, 1.0);
}`;

const MESH_FS = `#version 300 es
precision highp float;
uniform sampler2D src;
uniform vec3 gain;
in vec2 vtc;
in float va;
out vec4 o;
void main() { o = vec4(clamp(texture(src, vtc).rgb * gain, 0.0, 1.0), va); }`;

export class FaceGL {
  constructor() {
    this.canvas = document.createElement("canvas");
    const gl = this.canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: true, premultipliedAlpha: false });
    if (!gl) throw new Error("This browser doesn't support WebGL 2");
    this.gl = gl;
    this.warp = this.program(QUAD_VS, WARP_FS, ["src", "res", "n", "opA", "opB"]);
    this.mesh = this.program(MESH_VS, MESH_FS, ["src", "res", "gain"]);
    this.quad = gl.createVertexArray();
    gl.bindVertexArray(this.quad);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const qp = gl.getAttribLocation(this.warp.p, "p");
    gl.enableVertexAttribArray(qp);
    gl.vertexAttribPointer(qp, 2, gl.FLOAT, false, 0, 0);
    this.meshVao = gl.createVertexArray();
    gl.bindVertexArray(this.meshVao);
    this.posBuf = gl.createBuffer();
    this.tcBuf = gl.createBuffer();
    this.alBuf = gl.createBuffer();
    this.idxBuf = gl.createBuffer();
    const attr = (name, buf, size) => {
      const loc = gl.getAttribLocation(this.mesh.p, name);
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
    };
    attr("pos", this.posBuf, 2);
    attr("tc", this.tcBuf, 2);
    attr("al", this.alBuf, 1);
    gl.bindVertexArray(null);
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) {
      gl.texParameteri(gl.TEXTURE_2D, k, v);
    }
    this.alpha = null;
    this.indexCount = 0;
    this.sample = document.createElement("canvas");
    this.sample.width = this.sample.height = 8;
    this.sctx = this.sample.getContext("2d", { willReadFrequently: true });
  }

  program(vs, fs, names) {
    const gl = this.gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (const n of names) u[n] = gl.getUniformLocation(p, n);
    return { p, u };
  }

  /** Per-vertex opacity for face swap: fades out towards the edge of the face. */
  setupMesh() {
    if (this.indexCount) return true;
    const tris = faceTriangles();
    if (!tris) return false;
    const gl = this.gl;
    const alpha = new Float32Array(478).fill(1);
    const edge = new Set(FACE_OVAL);
    for (const i of edge) alpha[i] = 0;
    for (let t = 0; t < tris.length; t += 3) {
      const tri = [tris[t], tris[t + 1], tris[t + 2]];
      if (tri.some((i) => edge.has(i))) for (const i of tri) if (!edge.has(i)) alpha[i] = Math.min(alpha[i], 0.55);
    }
    this.alpha = alpha;
    gl.bindVertexArray(this.meshVao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, tris, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.alBuf);
    gl.bufferData(gl.ARRAY_BUFFER, alpha, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    this.indexCount = tris.length;
    return true;
  }

  /** Average colour of the middle of a face (for matching skin tones in a swap). */
  faceColor(el, f) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const i of [33, 263, 1, 61, 291, 152, 10]) {
      x0 = Math.min(x0, f.pts[i * 2]);
      x1 = Math.max(x1, f.pts[i * 2]);
      y0 = Math.min(y0, f.pts[i * 2 + 1]);
      y1 = Math.max(y1, f.pts[i * 2 + 1]);
    }
    const w = x1 - x0;
    const h = y1 - y0;
    if (w < 4 || h < 4) return [1, 1, 1];
    try {
      this.sctx.drawImage(el, x0 + w * 0.2, y0 + h * 0.25, w * 0.6, h * 0.5, 0, 0, 8, 8);
      const d = this.sctx.getImageData(0, 0, 8, 8).data;
      const c = [0, 0, 0];
      for (let i = 0; i < d.length; i += 4) {
        c[0] += d[i];
        c[1] += d[i + 1];
        c[2] += d[i + 2];
      }
      return c.map((v) => Math.max(8, v / 64));
    } catch {
      return [1, 1, 1];
    }
  }

  /**
   * Draws `el` with lens `id` applied to `faces` (pixels of `el`). Returns the canvas,
   * or `el` itself when there's nothing to change.
   */
  render(el, id, faces) {
    const W = el.videoWidth || el.naturalWidth || el.width;
    const H = el.videoHeight || el.naturalHeight || el.height;
    if (!W || !H) return el;
    const swap = id === "swap" && faces.length >= 2 && this.setupMesh();
    const ops = id === "swap" ? [] : warpOps(id, faces).slice(0, MAX_OPS);
    if (!swap && !ops.length) return el;
    const gl = this.gl;
    if (this.canvas.width !== W || this.canvas.height !== H) {
      this.canvas.width = W;
      this.canvas.height = H;
    }
    gl.viewport(0, 0, W, H);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, el);

    gl.disable(gl.BLEND);
    gl.useProgram(this.warp.p);
    gl.bindVertexArray(this.quad);
    gl.uniform1i(this.warp.u.src, 0);
    gl.uniform2f(this.warp.u.res, W, H);
    gl.uniform1i(this.warp.u.n, ops.length);
    const a = new Float32Array(MAX_OPS * 4);
    const b = new Float32Array(MAX_OPS * 4);
    ops.forEach((op, i) => {
      a.set([op.x, op.y, Math.max(1, op.r), op.s ?? 0], i * 4);
      b.set([op.vx === undefined ? 0 : 1, op.vx ?? 0, op.vy ?? 0, 0], i * 4);
    });
    gl.uniform4fv(this.warp.u.opA, a);
    gl.uniform4fv(this.warp.u.opB, b);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    if (swap) {
      const n = Math.min(4, faces.length);
      const colors = faces.slice(0, n).map((f) => this.faceColor(el, f));
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(this.mesh.p);
      gl.bindVertexArray(this.meshVao);
      gl.uniform1i(this.mesh.u.src, 0);
      gl.uniform2f(this.mesh.u.res, W, H);
      for (let i = 0; i < n; i++) {
        const dst = faces[i];
        const from = faces[(i + 1) % n];
        const pts = 478 * 2;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
        gl.bufferData(gl.ARRAY_BUFFER, dst.pts.subarray(0, pts), gl.DYNAMIC_DRAW);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.tcBuf);
        gl.bufferData(gl.ARRAY_BUFFER, from.pts.subarray(0, pts), gl.DYNAMIC_DRAW);
        const g = colors[i].map((c, k) => Math.min(1.6, Math.max(0.6, c / colors[(i + 1) % n][k])));
        gl.uniform3f(this.mesh.u.gain, g[0], g[1], g[2]);
        gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_SHORT, 0);
      }
      gl.disable(gl.BLEND);
      gl.bindVertexArray(null);
    }
    return this.canvas;
  }
}
