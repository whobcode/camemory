// Studio's live effects: lenses, avatars, auto-framing (zooms in and follows faces),
// portrait/studio light, filter looks and reactions. Draws the camera picture with the
// effects into a canvas that the preview, live stream, photos and recordings all use.

import { FaceTracker, facesBox, mapFaces } from "./face.js";
import { FaceGL } from "./face-gl.js";
import { EditRenderer, newDoc } from "./edit-gl.js";
import { personMask } from "./segment.js";
import { drawLens, drawAvatars, lensInfo, isOverlayLens } from "./lenses.js";
import { drawReaction, REACTION_SECONDS } from "./edit-overlays.js";

export const FX_DEFAULTS = { lens: "none", avatar: "none", backdrop: false, frame: false, portrait: "off", filter: "none" };

export class LiveFX {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.opts = { ...FX_DEFAULTS };
    this.hold = false; // keep drawing even with no effects (while recording)
    this.reactions = [];
    this.tracker = null;
    this.trackerLoad = null;
    this.faceGL = null;
    this.editGL = null;
    this.doc = newDoc();
    this.mask = null;
    this.maskBusy = false;
    this.faces = [];
    this.n = 0;
    this.segN = 0;
    this.view = null; // current framing { cx, cy, w } in source pixels
    this.target = null;
    this.lastFaceAt = 0;
    this.lastT = 0;
    this.drawn = false;
    this.hint = "";
    this.error = "";
    this.onChange = () => {};
  }

  set(opts) {
    Object.assign(this.opts, opts);
    this.doc.filter = { id: this.opts.filter, amount: 100 };
    this.doc.portrait = { mode: this.opts.portrait, amount: 70, color: "#1d6fe0" };
    if (!this.opts.frame) {
      this.view = null;
      this.target = null;
    }
    if (!this.active) this.drawn = false;
  }

  /** Any effect chosen (as opposed to just passing the camera through). */
  get effects() {
    const o = this.opts;
    return o.lens !== "none" || o.avatar !== "none" || o.frame || o.portrait !== "off" || o.filter !== "none";
  }

  /** Should the preview show this canvas? */
  get wanted() {
    return this.effects || this.reactions.length > 0;
  }

  get active() {
    return this.wanted || this.hold;
  }

  /** Ready to be read: drawn at least once since it became active. */
  get ready() {
    return this.active && this.drawn;
  }

  needsFaces() {
    const o = this.opts;
    return o.lens !== "none" || o.avatar !== "none" || o.frame;
  }

  loadTracker() {
    if (this.trackerLoad) return this.trackerLoad;
    this.error = "";
    this.trackerLoad = FaceTracker.create().then(
      (t) => {
        this.tracker = t;
        this.onChange();
      },
      (err) => {
        this.trackerLoad = null;
        this.error = `Face tracking isn't available: ${err.message}`;
        this.onChange();
      },
    );
    return this.trackerLoad;
  }

  react(kind) {
    this.reactions.push({ kind, seed: Math.floor(Math.random() * 2 ** 31), start: performance.now() });
    if (this.reactions.length > 6) this.reactions.shift();
  }

  /** Works out the zoomed-in view that keeps the faces framed, easing towards it. */
  frame(faces, W, H, now, dt) {
    const aspect = W / H;
    const box = facesBox(faces);
    let want = this.target;
    if (box && box.w > 4) {
      this.lastFaceAt = now;
      let h = Math.min(H, Math.max(box.h * 3.1, (box.w * 2.4) / aspect, H * 0.42));
      const w = h * aspect;
      if (w > W) h = W / aspect;
      const next = { cx: box.x + box.w / 2, cy: box.y + box.h / 2 + h * 0.1, w: h * aspect };
      // Ignore small moves so the picture isn't always drifting.
      const t = this.target;
      if (!t || Math.abs(next.cx - t.cx) > W * 0.05 || Math.abs(next.cy - t.cy) > H * 0.05 || Math.abs(next.w - t.w) > t.w * 0.12) want = next;
    } else if (now - this.lastFaceAt > 2500) {
      want = { cx: W / 2, cy: H / 2, w: W };
    }
    this.target = want ?? { cx: W / 2, cy: H / 2, w: W };
    const v = (this.view ??= { cx: W / 2, cy: H / 2, w: W });
    const pan = 1 - Math.exp(-dt / 0.35);
    const zoom = 1 - Math.exp(-dt / 0.7);
    v.cx += (this.target.cx - v.cx) * pan;
    v.cy += (this.target.cy - v.cy) * pan;
    v.w += (this.target.w - v.w) * zoom;
    v.w = Math.min(W, Math.max(W * 0.3, v.w));
    const w = v.w;
    const h = w / aspect;
    const x = Math.min(W - w, Math.max(0, v.cx - w / 2));
    const y = Math.min(H - h, Math.max(0, v.cy - h / 2));
    return { x, y, w, h };
  }

  /** Draws one frame from `src` (camera video, or the night-mode canvas). */
  render(src, now = performance.now()) {
    const W = src.videoWidth || src.width;
    const H = src.videoHeight || src.height;
    if (!W || !H) return false;
    const c = this.canvas;
    if (c.width !== W || c.height !== H) {
      c.width = W;
      c.height = H;
    }
    const dt = Math.min(0.2, Math.max(0.001, (now - (this.lastT || now)) / 1000 || 0.033));
    this.lastT = now;
    const o = this.opts;
    const t = now / 1000;

    // Faces (every frame, or every other one if the computer is slow).
    let faces = this.faces;
    if (this.needsFaces() && !this.tracker && !this.error) this.loadTracker();
    if (this.needsFaces() && this.tracker) {
      this.n++;
      if (this.tracker.ms < 22 || this.n % 2 === 0) faces = this.faces = this.tracker.detect(src);
    } else {
      faces = this.faces = [];
    }

    // GPU stages: warp lenses / face swap, then portrait and filter.
    let pic = src;
    const lens = lensInfo(o.lens);
    if ((lens.warp || lens.swap) && faces.length) {
      try {
        this.faceGL ??= new FaceGL();
        pic = this.faceGL.render(src, o.lens, faces);
      } catch (err) {
        this.error = err.message;
      }
    }
    if (o.filter !== "none" || o.portrait !== "off") {
      try {
        this.editGL ??= new EditRenderer(document.createElement("canvas"));
        // The person outline changes slowly: find it every other frame.
        if (o.portrait !== "off" && !this.maskBusy && (this.segN++ % 2 === 0 || !this.mask)) {
          this.maskBusy = true;
          personMask(pic, this.mask ?? undefined)
            .then((m) => {
              this.mask = m;
              this.editGL.setMask(m);
            })
            .catch((err) => {
              this.error = `Portrait effects aren't available: ${err.message}`;
            })
            .finally(() => (this.maskBusy = false));
        }
        this.editGL.setSource(pic);
        if (this.editGL.render(this.doc, W, H, { fresh: true, seed: t })) pic = this.editGL.canvas;
      } catch (err) {
        this.error = err.message;
      }
    }

    // Framing, then everything drawn on top.
    const view = o.frame ? this.frame(faces, W, H, now, dt) : { x: 0, y: 0, w: W, h: H };
    const ctx = this.ctx;
    ctx.drawImage(pic, view.x, view.y, view.w, view.h, 0, 0, W, H);
    const k = W / view.w;
    const shown = view.w === W ? faces : mapFaces(faces, (x, y) => [(x - view.x) * k, (y - view.y) * k]);
    if (o.avatar !== "none") drawAvatars(ctx, o.avatar, shown, W, H, { t, backdrop: o.backdrop });
    else if (isOverlayLens(o.lens)) drawLens(ctx, o.lens, shown, t);
    this.reactions = this.reactions.filter((r) => (now - r.start) / 1000 < REACTION_SECONDS);
    for (const r of this.reactions) drawReaction(ctx, r.kind, r.seed, (now - r.start) / 1000, W, H);

    this.hint = this.error
      || (this.needsFaces() && !this.tracker ? "Loading face tracking…" : "")
      || (o.lens === "swap" && faces.length < 2 ? "Face swap needs two people in view" : "")
      || ((o.lens !== "none" || o.avatar !== "none") && !faces.length ? "Looking for a face…" : "");
    this.drawn = true;
    return true;
  }
}
