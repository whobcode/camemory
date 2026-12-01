// Face tracking for lenses, avatars and auto-framing, with MediaPipe's face landmarker
// (478 points per face plus expression scores). Served from this site (/vendor/mediapipe)
// and only loaded the first time something needs it.

let vision = null;
let triangles = null;
let lastTs = 0;

function loadVision() {
  vision ??= (async () => {
    const mod = await import("/vendor/mediapipe/vision_bundle.mjs");
    const files = await mod.FilesetResolver.forVisionTasks("/vendor/mediapipe/wasm");
    return { mod, files };
  })();
  vision.catch(() => (vision = null));
  return vision;
}

/** Triangles of the face mesh (for face swap), from the mesh's edge list. */
export function faceTriangles() {
  return triangles;
}

function buildTriangles(edges) {
  const adj = new Map();
  const link = (a, b) => {
    if (!adj.has(a)) adj.set(a, new Set());
    adj.get(a).add(b);
  };
  for (const { start, end } of edges) {
    link(start, end);
    link(end, start);
  }
  const out = [];
  for (const [a, na] of adj) {
    for (const b of na) {
      if (b <= a) continue;
      for (const c of adj.get(b)) if (c > b && na.has(c)) out.push(a, b, c);
    }
  }
  return new Uint16Array(out);
}

// Landmark numbers used below (MediaPipe face mesh). "Right"/"left" are the person's own.
export const P = {
  forehead: 10, chin: 152, noseTip: 1, noseBottom: 2, noseBridge: 168,
  rightCheek: 234, leftCheek: 454, rightJaw: 172, leftJaw: 397,
  rightEyeOut: 33, rightEyeIn: 133, leftEyeIn: 362, leftEyeOut: 263,
  rightEyeTop: 159, rightEyeBottom: 145, leftEyeTop: 386, leftEyeBottom: 374,
  rightIris: 468, leftIris: 473,
  rightBrow: 105, leftBrow: 334, rightBrowOut: 70, leftBrowOut: 300,
  upperLip: 13, lowerLip: 14, mouthRight: 61, mouthLeft: 291, lipTop: 0, lipBottom: 17,
};
export const FACE_OVAL = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
export const LIPS_OUTER = [61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291, 375, 321, 405, 314, 17, 84, 181, 91, 146];

/**
 * Tracks faces in a video or picture. Each tracker has its own model instance, because
 * the model follows faces from one frame to the next.
 */
export class FaceTracker {
  static async create() {
    const { mod, files } = await loadVision();
    const make = (delegate) => mod.FaceLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetPath: "/vendor/mediapipe/face_landmarker.task", delegate },
      runningMode: "VIDEO",
      numFaces: 4,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: false,
      minFaceDetectionConfidence: 0.5,
      minFacePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
    let model;
    try {
      model = await make("GPU");
    } catch {
      model = await make("CPU");
    }
    triangles ??= buildTriangles(mod.FaceLandmarker.FACE_LANDMARKS_TESSELATION);
    return new FaceTracker(model);
  }

  constructor(model) {
    this.model = model;
    this.prev = [];
    this.ms = 0; // how long the last detection took
  }

  /** Forget the previous frame (after jumping to another picture or point in a video). */
  reset() {
    this.prev = [];
  }

  /**
   * Faces in `el` (video, image or canvas), in its pixels. `smooth` evens out jitter
   * between video frames.
   */
  detect(el, { smooth = true } = {}) {
    const W = el.videoWidth || el.naturalWidth || el.width;
    const H = el.videoHeight || el.naturalHeight || el.height;
    if (!W || !H) return [];
    const ts = Math.max(lastTs + 1, Math.round(performance.now()));
    lastTs = ts;
    const t0 = performance.now();
    let result;
    try {
      result = this.model.detectForVideo(el, ts);
    } catch {
      return [];
    }
    this.ms = performance.now() - t0;
    const faces = (result.faceLandmarks ?? []).map((lms, i) => {
      const pts = new Float32Array(lms.length * 2);
      for (let k = 0; k < lms.length; k++) {
        pts[k * 2] = lms[k].x * W;
        pts[k * 2 + 1] = lms[k].y * H;
      }
      const blend = {};
      for (const c of result.faceBlendshapes?.[i]?.categories ?? []) blend[c.categoryName] = c.score;
      return { pts, blend, W, H };
    });
    if (smooth) this.smooth(faces);
    this.prev = faces;
    return faces;
  }

  /** Blends each face with the same face last frame: steady when still, quick when moving. */
  smooth(faces) {
    const used = new Set();
    for (const f of faces) {
      const c = center(f);
      const size = faceSize(f);
      let best = null;
      let bestD = Infinity;
      for (const p of this.prev) {
        if (used.has(p) || p.pts.length !== f.pts.length) continue;
        const pc = center(p);
        const d = Math.hypot(pc[0] - c[0], pc[1] - c[1]);
        if (d < bestD) {
          bestD = d;
          best = p;
        }
      }
      if (!best || bestD > size * 0.6) continue;
      used.add(best);
      const a = Math.min(1, 0.4 + (6 * bestD) / Math.max(1, size));
      for (let k = 0; k < f.pts.length; k++) f.pts[k] = best.pts[k] + (f.pts[k] - best.pts[k]) * a;
      for (const key in f.blend) {
        const b = best.blend[key];
        if (b !== undefined) f.blend[key] = b + (f.blend[key] - b) * 0.6;
      }
    }
  }
}

const pt = (f, i) => [f.pts[i * 2], f.pts[i * 2 + 1]];
function center(f) {
  const a = pt(f, P.noseBridge);
  return a;
}
function faceSize(f) {
  const a = pt(f, P.rightCheek);
  const b = pt(f, P.leftCheek);
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/** Moves faces through a point mapping (e.g. from source pixels into a cropped output). */
export function mapFaces(faces, fn) {
  return faces.map((f) => {
    const pts = new Float32Array(f.pts.length);
    for (let k = 0; k < f.pts.length; k += 2) {
      const [x, y] = fn(f.pts[k], f.pts[k + 1]);
      pts[k] = x;
      pts[k + 1] = y;
    }
    return { ...f, pts };
  });
}

/**
 * Where things are on a face, for drawing on it. x/y are pixels; `ux`/`uy` point to the
 * picture-right side of the face and down it; `w` is the face width.
 */
export function faceFrame(f) {
  const g = (i) => pt(f, i);
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const len = (v) => Math.hypot(v[0], v[1]);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  // Everything in picture order (A = picture left), whichever way the picture is flipped.
  let eyeA = mid(g(P.rightEyeOut), g(P.rightEyeIn));
  let eyeB = mid(g(P.leftEyeOut), g(P.leftEyeIn));
  let irisA = g(P.rightIris);
  let irisB = g(P.leftIris);
  let cheekA = g(P.rightCheek);
  let cheekB = g(P.leftCheek);
  let blinkA = "eyeBlinkRight";
  let blinkB = "eyeBlinkLeft";
  if (eyeB[0] < eyeA[0]) {
    [eyeA, eyeB, irisA, irisB, cheekA, cheekB, blinkA, blinkB] = [eyeB, eyeA, irisB, irisA, cheekB, cheekA, blinkB, blinkA];
  }
  const across = sub(eyeB, eyeA);
  const ux = [across[0] / (len(across) || 1), across[1] / (len(across) || 1)];
  let uy = [-ux[1], ux[0]];
  const top = g(P.forehead);
  const chin = g(P.chin);
  // Make sure "down" points from forehead to chin (pictures can be upside down).
  if (dot(sub(chin, top), uy) < 0) uy = [-uy[0], -uy[1]];
  const w = len(sub(cheekB, cheekA));
  const h = len(sub(chin, top));
  const nose = g(P.noseTip);
  const cheekMid = mid(cheekA, cheekB);
  const eyeMid = mid(eyeA, eyeB);
  // Head turn: how far the nose sits from the middle of the face, across and down it.
  const yaw = Math.max(-1, Math.min(1, (dot(sub(nose, cheekMid), ux) / (w / 2 || 1)) * 1.5));
  const pitch = Math.max(-1, Math.min(1, (dot(sub(nose, eyeMid), uy) / (h || 1) - 0.32) * 4));
  const mouthTop = g(P.upperLip);
  const mouthBottom = g(P.lowerLip);
  const mouthW = len(sub(g(P.mouthLeft), g(P.mouthRight)));
  const open = len(sub(mouthBottom, mouthTop)) / (mouthW || 1);
  const eyeAw = len(sub(g(P.rightEyeOut), g(P.rightEyeIn)));
  const eyeBw = len(sub(g(P.leftEyeOut), g(P.leftEyeIn)));
  const b = f.blend ?? {};
  return {
    ux, uy, w, h, yaw, pitch,
    roll: Math.atan2(ux[1], ux[0]),
    top, chin, nose, eyeA, eyeB, eyeMid, irisA, irisB,
    eyeW: (eyeAw + eyeBw) / 2,
    blinkA: b[blinkA] ?? 0,
    blinkB: b[blinkB] ?? 0,
    mouth: mid(mouthTop, mouthBottom),
    mouthTop, mouthBottom, mouthW,
    mouthOpen: Math.max(0, Math.min(1, (open - 0.08) * 2.2)),
    cheekA, cheekB,
    center: mid(eyeMid, nose),
    blend: f.blend ?? {},
  };
}

/** Bounding box of every face (pixels), or null. */
export function facesBox(faces) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const f of faces) {
    for (const i of FACE_OVAL) {
      const x = f.pts[i * 2];
      const y = f.pts[i * 2 + 1];
      if (x < x0) x0 = x;
      if (y < y0) y0 = y;
      if (x > x1) x1 = x;
      if (y > y1) y1 = y;
    }
  }
  return faces.length ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}
