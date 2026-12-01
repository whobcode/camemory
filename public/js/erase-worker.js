// Object eraser: fills the painted area from the rest of the picture (content-aware fill).
//
// Multi-scale patch-based completion: build an image pyramid, roughly fill the hole at the
// smallest size, then at each size repeat (a) PatchMatch, which finds for every 7x7 patch
// touching the hole the most similar patch outside it, and (b) voting, where each hole pixel
// becomes the weighted average of what those matching patches say it should be.
// Message in: { id, width, height, rgba: Uint8ClampedArray, mask: Uint8Array (1 = erase) }.
// Messages out: { id, progress } ... then { id, rgba } or { id, error }.

const R = 3; // patch radius: 7x7 patches
const PATCH = (2 * R + 1) * (2 * R + 1);

self.onmessage = (e) => {
  const { id, width, height, rgba, mask } = e.data;
  try {
    const out = inpaint(width, height, rgba, mask, (p) => self.postMessage({ id, progress: p }));
    self.postMessage({ id, rgba: out }, [out.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message ?? err) });
  }
};

function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/** Grows a 0/1 mask by r pixels in every direction (square). */
function dilate(m, w, h, r) {
  const tmp = new Uint8Array(w * h);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let count = 0;
    const row = y * w;
    for (let x = 0; x < Math.min(r, w); x++) count += m[row + x];
    for (let x = 0; x < w; x++) {
      if (x + r < w) count += m[row + x + r];
      if (x - r - 1 >= 0) count -= m[row + x - r - 1];
      tmp[row + x] = count > 0 ? 1 : 0;
    }
  }
  for (let x = 0; x < w; x++) {
    let count = 0;
    for (let y = 0; y < Math.min(r, h); y++) count += tmp[y * w + x];
    for (let y = 0; y < h; y++) {
      if (y + r < h) count += tmp[(y + r) * w + x];
      if (y - r - 1 >= 0) count -= tmp[(y - r - 1) * w + x];
      out[y * w + x] = count > 0 ? 1 : 0;
    }
  }
  return out;
}

/** Half size. A small pixel is a hole if any of its four big pixels is. */
function down({ w, h, img, mask }) {
  const W = Math.ceil(w / 2);
  const H = Math.ceil(h / 2);
  const o = new Float32Array(W * H * 3);
  const m = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let k = 0, r = 0, g = 0, b = 0, hole = 0;
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const sx = Math.min(w - 1, x * 2 + dx);
          const sy = Math.min(h - 1, y * 2 + dy);
          const i = sy * w + sx;
          if (mask[i]) {
            hole = 1;
            continue;
          }
          r += img[i * 3];
          g += img[i * 3 + 1];
          b += img[i * 3 + 2];
          k++;
        }
      }
      const j = y * W + x;
      m[j] = hole;
      if (k) {
        o[j * 3] = r / k;
        o[j * 3 + 1] = g / k;
        o[j * 3 + 2] = b / k;
      }
    }
  }
  return { w: W, h: H, img: o, mask: m };
}

/** Rough fill from the edges inwards (each pass averages the known neighbours). */
function diffuse({ w, h, img, mask }) {
  const known = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) known[i] = mask[i] ? 0 : 1;
  for (let guard = 0; guard < w + h; guard++) {
    const add = [];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (known[i]) continue;
        let k = 0, r = 0, g = 0, b = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
            const n = ny * w + nx;
            if (!known[n]) continue;
            r += img[n * 3];
            g += img[n * 3 + 1];
            b += img[n * 3 + 2];
            k++;
          }
        }
        if (k) add.push(i, r / k, g / k, b / k);
      }
    }
    if (!add.length) break;
    for (let j = 0; j < add.length; j += 4) {
      const i = add[j];
      img[i * 3] = add[j + 1];
      img[i * 3 + 1] = add[j + 2];
      img[i * 3 + 2] = add[j + 3];
      known[i] = 1;
    }
  }
}

/** Which patch centres can be copied from (entirely outside the hole) and which need filling. */
function setup({ w, h, mask }) {
  const near = dilate(mask, w, h, R);
  const valid = new Uint8Array(w * h);
  const tmap = new Int32Array(w * h).fill(-1);
  const sources = [];
  const targets = [];
  for (let y = R; y < h - R; y++) {
    for (let x = R; x < w - R; x++) {
      const i = y * w + x;
      if (near[i]) {
        tmap[i] = targets.length;
        targets.push(i);
      } else {
        valid[i] = 1;
        sources.push(i);
      }
    }
  }
  return { valid, tmap, sources: Int32Array.from(sources), targets: Int32Array.from(targets), D: null };
}

/** Sum of squared colour differences between the patches at t and s (stops early past `best`). */
function dist(img, w, t, s, best) {
  const tx = t % w, ty = (t / w) | 0, sx = s % w, sy = (s / w) | 0;
  let d = 0;
  const n = (2 * R + 1) * 3;
  for (let dy = -R; dy <= R; dy++) {
    let ti = ((ty + dy) * w + tx - R) * 3;
    let si = ((sy + dy) * w + sx - R) * 3;
    for (let k = 0; k < n; k++, ti++, si++) {
      const e = img[ti] - img[si];
      d += e * e;
    }
    if (d >= best) return d;
  }
  return d;
}

function initField(lv, st, prev, rand) {
  const { w, h } = lv;
  const n = st.targets.length;
  const nnf = new Int32Array(n);
  for (let k = 0; k < n; k++) {
    const t = st.targets[k];
    const tx = t % w, ty = (t / w) | 0;
    let s = -1;
    if (prev) {
      // Start from the match found at the smaller size.
      const cw = prev.lv.w, ch = prev.lv.h;
      const cx = Math.min(cw - 1, tx >> 1), cy = Math.min(ch - 1, ty >> 1);
      const ck = prev.st.tmap[cy * cw + cx];
      if (ck >= 0) {
        const cs = prev.nnf[ck];
        const sx = (cs % cw) * 2 + (tx & 1);
        const sy = ((cs / cw) | 0) * 2 + (ty & 1);
        if (sx >= R && sy >= R && sx < w - R && sy < h - R && st.valid[sy * w + sx]) s = sy * w + sx;
      }
    }
    if (s < 0) s = st.sources[(rand() * st.sources.length) | 0];
    nnf[k] = s;
  }
  return nnf;
}

function search(lv, st, nnf, rand, iter) {
  const { w, h, img } = lv;
  const { targets, tmap, valid } = st;
  const n = targets.length;
  const D = new Float32Array(n);
  for (let k = 0; k < n; k++) D[k] = dist(img, w, targets[k], nnf[k], Infinity);
  for (let pass = 0; pass < 2; pass++) {
    const fwd = (pass + iter) % 2 === 0;
    const dir = fwd ? 1 : -1;
    for (let j = 0; j < n; j++) {
      const k = fwd ? j : n - 1 - j;
      const t = targets[k];
      const tx = t % w, ty = (t / w) | 0;
      let best = nnf[k];
      let bestD = D[k];
      // Propagation: a neighbour's good match, shifted by one, is probably good here too.
      for (let q = 0; q < 2; q++) {
        const nx = q ? tx : tx - dir;
        const ny = q ? ty - dir : ty;
        const kn = tmap[ny * w + nx];
        if (kn < 0) continue;
        const sn = nnf[kn];
        const sx = (sn % w) + (tx - nx);
        const sy = ((sn / w) | 0) + (ty - ny);
        if (sx < R || sy < R || sx >= w - R || sy >= h - R) continue;
        const s = sy * w + sx;
        if (s === best || !valid[s]) continue;
        const d = dist(img, w, t, s, bestD);
        if (d < bestD) {
          bestD = d;
          best = s;
        }
      }
      // Random search around the best match, in shrinking windows.
      let bx = best % w, by = (best / w) | 0;
      for (let rad = Math.max(w, h); rad >= 1; rad >>= 1) {
        const sx = bx + Math.round((rand() * 2 - 1) * rad);
        const sy = by + Math.round((rand() * 2 - 1) * rad);
        if (sx < R || sy < R || sx >= w - R || sy >= h - R) continue;
        const s = sy * w + sx;
        if (!valid[s]) continue;
        const d = dist(img, w, t, s, bestD);
        if (d < bestD) {
          bestD = d;
          best = s;
          bx = sx;
          by = sy;
        }
      }
      nnf[k] = best;
      D[k] = bestD;
    }
  }
  st.D = D;
}

/** Each hole pixel becomes the weighted average of what the overlapping matched patches say. */
function vote(lv, st, nnf, uniform = false) {
  const { w, img, mask } = lv;
  const { targets, D } = st;
  const n = targets.length;
  let sigma = 1;
  if (!uniform && D) {
    const step = Math.max(1, Math.floor(n / 2000));
    const sample = [];
    for (let k = 0; k < n; k += step) sample.push(D[k]);
    sample.sort((a, b) => a - b);
    sigma = (sample[Math.floor(sample.length * 0.75)] ?? PATCH) / PATCH + 1;
  }
  const acc = new Float32Array(w * lv.h * 3);
  const wsum = new Float32Array(w * lv.h);
  for (let k = 0; k < n; k++) {
    const t = targets[k];
    const s = nnf[k];
    const wt = uniform || !D ? 1 : Math.exp(-(D[k] / PATCH) / (2 * sigma)) + 1e-6;
    const tx = t % w, ty = (t / w) | 0, sx = s % w, sy = (s / w) | 0;
    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) {
        const p = (ty + dy) * w + tx + dx;
        if (!mask[p]) continue;
        const q = ((sy + dy) * w + sx + dx) * 3;
        acc[p * 3] += wt * img[q];
        acc[p * 3 + 1] += wt * img[q + 1];
        acc[p * 3 + 2] += wt * img[q + 2];
        wsum[p] += wt;
      }
    }
  }
  for (let i = 0; i < w * lv.h; i++) {
    if (!mask[i] || !wsum[i]) continue;
    img[i * 3] = acc[i * 3] / wsum[i];
    img[i * 3 + 1] = acc[i * 3 + 1] / wsum[i];
    img[i * 3 + 2] = acc[i * 3 + 2] / wsum[i];
  }
}

function inpaint(w, h, rgba, mask0, progress) {
  const img = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    img[i * 3] = rgba[i * 4];
    img[i * 3 + 1] = rgba[i * 4 + 1];
    img[i * 3 + 2] = rgba[i * 4 + 2];
  }
  // A little extra around the painted area, so no edge of the object is left behind.
  const mask = dilate(mask0, w, h, 2);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  const out = new Uint8ClampedArray(rgba);
  if (x1 < 0) return out;

  const levels = [{ w, h, img, mask }];
  let size = Math.max(x1 - x0 + 1, y1 - y0 + 1);
  while (size > 20 && levels[levels.length - 1].w > 60 && levels[levels.length - 1].h > 60) {
    levels.push(down(levels[levels.length - 1]));
    size /= 2;
  }
  const L = levels.length - 1;
  diffuse(levels[L]);
  const rand = rng(0x5eed);
  let prev = null;
  for (let l = L; l >= 0; l--) {
    const lv = levels[l];
    const st = setup(lv);
    if (!st.sources.length || !st.targets.length) {
      diffuse(lv);
      prev = null;
      continue;
    }
    const nnf = initField(lv, st, prev, rand);
    if (prev) vote(lv, st, nnf, true);
    const iters = l === L ? 6 : l === 0 ? 2 : 3;
    for (let it = 0; it < iters; it++) {
      search(lv, st, nnf, rand, it);
      vote(lv, st, nnf);
      progress((L - l + (it + 1) / iters) / (L + 1));
    }
    prev = { lv, st, nnf };
  }
  for (let i = 0; i < w * h; i++) {
    if (!mask[i]) continue;
    out[i * 4] = img[i * 3];
    out[i * 4 + 1] = img[i * 3 + 1];
    out[i * 4 + 2] = img[i * 3 + 2];
    out[i * 4 + 3] = 255;
  }
  return out;
}
