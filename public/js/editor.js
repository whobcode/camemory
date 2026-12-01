import { $, $$, api, toast, fmtDateTime, fixVideoDuration } from "./util.js";
import { EditRenderer, ADJUSTMENTS, FILTERS, ASPECTS, newDoc, geometry, frameSize } from "./edit-gl.js";
import { drawOverlays, drawSelection, hitLayer, TEXT_STYLES, COLORS, EMOJI, STROKE_TOOLS, REACTIONS } from "./edit-overlays.js";
import { personMask } from "./segment.js";
import { PartUploader } from "./upload.js";
import { FaceTracker, mapFaces } from "./face.js";
import { FaceGL } from "./face-gl.js";
import { LENSES, AVATARS, lensInfo, isOverlayLens, drawLens, drawAvatars } from "./lenses.js";
import { MUSIC, renderTrack } from "./music.js";

// Photo and video editor. Edits are kept as a small document (see newDoc) and rendered
// live; "Save copy" renders them at full size into a new library item, so the original
// is never changed.

const view = $("#view-edit");
const stage = $("#ed-stage");
const box = $("#ed-canvas");
const glCanvas = $("#ed-gl");
const ov = $("#ed-ov");
const octx = ov.getContext("2d");

const PORTRAIT_MODES = [["off", "Off"], ["blur", "Portrait blur"], ["studio", "Studio light"], ["pop", "Color pop"], ["color", "Background color"]];
const SPEEDS = [0.25, 0.5, 1, 2, 4];

let renderer = null;
let thumbRenderer = null;

const st = {
  item: null,
  media: null,
  video: false,
  doc: newDoc(),
  undo: [],
  redo: [],
  saved: "",
  tab: "adjust",
  selected: null,
  bounds: new Map(),
  handle: null,
  drag: null,
  comparing: false,
  mask: null,
  maskKey: null,
  maskBusy: false,
  maskAgain: false,
  exporting: null,
  audio: null,
  raf: 0,
  pw: 0,
  ph: 0,
  dpr: 1,
  path: "/library",
  token: 0,
  pen: { tool: "pen", color: "#ffffff", width: 0.012 },
  textDefaults: { style: "bold", color: "#ffffff" },
  // Face lenses and avatars
  tracker: null,
  trackerLoad: null,
  faceCache: null,
  faceCount: null,
  // Object eraser: results by id (the doc lists which are applied), strokes being painted
  eraseResults: new Map(),
  eraseStrokes: [],
  eraseBrush: 0.05,
  eraser: null,
  // Music: decoded tracks by id ("file" = the user's own), and the one playing
  musicBuffers: new Map(),
  musicNode: null,
};
let faceGL = null;

// ---------- Small DOM helpers ----------

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : v);
  }
  e.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return e;
}

function slider({ label, value, min = -100, max = 100, step = 1, reset = 0, fmt, onInput, onCommit }) {
  fmt ??= (v) => (v > 0 && min < 0 ? `+${v}` : `${v}`);
  const out = el("output", {}, fmt(value));
  const input = el("input", { type: "range", min, max, step, value });
  const row = el("label", { class: `ed-slider${value !== reset ? " changed" : ""}`, title: "Double-click to reset" }, el("span", {}, label), out, input);
  const set = (v) => {
    out.textContent = fmt(v);
    row.classList.toggle("changed", v !== reset);
    onInput(v);
  };
  input.addEventListener("input", () => set(Number(input.value)));
  input.addEventListener("change", () => onCommit?.());
  row.addEventListener("dblclick", () => {
    input.value = reset;
    set(reset);
    onCommit?.();
  });
  return row;
}

function chips(options, current, onPick) {
  return el("div", { class: "ed-chips" }, options.map(([value, text]) =>
    el("button", { type: "button", class: value === current ? "on" : "", onclick: () => onPick(value) }, text)));
}

function swatches(current, onPick) {
  const custom = el("input", { type: "color", value: current, title: "Pick any color" });
  custom.addEventListener("input", () => onPick(custom.value, false));
  custom.addEventListener("change", () => onPick(custom.value, true));
  return el("div", { class: "ed-swatches" }, COLORS.map((c) => {
    const b = el("button", { type: "button", class: c === current ? "on" : "", title: c, "aria-label": c, onclick: () => onPick(c, true) });
    b.style.background = c;
    return b;
  }), custom);
}

const uid = () => Math.random().toString(36).slice(2, 10);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const fmtSec = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, "0")}`;
const toBlob = (c, type, q) => new Promise((r) => c.toBlob(r, type, q));

// ---------- History ----------

const snapshot = () => JSON.stringify(st.doc);
const dirty = () => !!st.item && snapshot() !== st.saved;

function commit() {
  const s = snapshot();
  if (s === st.undo[st.undo.length - 1]) return;
  st.undo.push(s);
  if (st.undo.length > 150) st.undo.shift();
  st.redo = [];
  updateBar();
}

function restore(s) {
  st.doc = JSON.parse(s);
  if (!selectedLayer()) st.selected = null;
  if (st.musicNode) restartMusic();
  if (faceOn(st.doc)) ensureFaces();
  applyVideoSettings();
  layout();
  renderPanel();
  updateTimeline();
  if (st.doc.portrait.mode !== "off") updateMask(true);
  requestRender();
  updateBar();
}

function undo() {
  if (st.undo.length < 2) return;
  st.redo.push(st.undo.pop());
  restore(st.undo[st.undo.length - 1]);
}

function redo() {
  const s = st.redo.pop();
  if (!s) return;
  st.undo.push(s);
  restore(s);
}

function updateBar() {
  $("#ed-undo").disabled = st.undo.length < 2 || !!st.exporting;
  $("#ed-redo").disabled = st.redo.length === 0 || !!st.exporting;
  $("#ed-save").disabled = !dirty() || !!st.exporting;
  $("#ed-reset").disabled = st.undo.length < 2 && !dirty();
}

// ---------- Loading ----------

function busy(text, { progress = null, cancel = false } = {}) {
  $("#ed-busy").hidden = !text;
  if (!text) return;
  $("#ed-busy-text").textContent = text;
  $("#ed-progress-wrap").hidden = progress === null;
  if (progress !== null) $("#ed-progress").style.width = `${Math.round(progress * 100)}%`;
  $("#ed-cancel").hidden = !cancel;
}

function waitFor(target, event, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out waiting for ${event}`)), timeout);
    target.addEventListener(event, () => {
      clearTimeout(t);
      resolve();
    }, { once: true });
  });
}

async function loadVideo(src, fallbackSeconds) {
  const v = document.createElement("video");
  v.preload = "auto";
  v.playsInline = true;
  fixVideoDuration(v);
  v.src = src;
  await waitFor(v, "loadeddata", 30000);
  // MediaRecorder files sometimes report no duration until the browser scans them.
  for (let i = 0; i < 40 && !(isFinite(v.duration) && v.duration > 0); i++) await new Promise((r) => setTimeout(r, 100));
  if (!(isFinite(v.duration) && v.duration > 0)) Object.defineProperty(v, "duration", { value: fallbackSeconds });
  if (v.currentTime !== 0) {
    v.currentTime = 0;
    await waitFor(v, "seeked").catch(() => {});
  }
  v.addEventListener("seeked", () => {
    if (!st.exporting) {
      requestRender();
      updateTimeline();
      if (st.doc.portrait.mode !== "off") updateMask();
    }
  });
  v.addEventListener("pause", () => {
    updatePlayButton();
    if (!st.exporting) stopMusic();
  });
  v.addEventListener("play", () => updatePlayButton());
  return v;
}

async function load(id) {
  const token = ++st.token;
  cleanup();
  st.doc = newDoc();
  st.selected = null;
  st.mask = null;
  st.maskKey = null;
  st.faceCache = null;
  st.faceCount = null;
  st.eraseResults.clear();
  st.eraseStrokes = [];
  st.tracker?.reset();
  busy("Loading…");
  try {
    renderer ??= new EditRenderer(glCanvas);
  } catch (err) {
    busy(null);
    toast(err.message, "error", 8000);
    return;
  }
  try {
    const item = await api(`/api/media/${id}`);
    if (token !== st.token) return;
    const src = `/api/media/${id}/file${item.kind === "video" ? "?v=2" : ""}`;
    let media;
    if (item.kind === "video") {
      media = await loadVideo(src, (item.durationMs ?? 0) / 1000 || 1);
    } else {
      media = new Image();
      media.decoding = "async";
      media.src = src;
      await media.decode();
    }
    if (token !== st.token) return;
    st.item = item;
    st.media = media;
    st.video = item.kind === "video";
    if (st.video) st.doc.video.end = media.duration;
    renderer.setSource(media);
    st.undo = [snapshot()];
    st.redo = [];
    st.saved = snapshot();
    view.classList.toggle("has-video", st.video);
    $("#ed-timeline").hidden = !st.video;
    $("#ed-title").textContent = fmtDateTime(item.createdAt);
    const [W, H] = renderer.sourceSize;
    $("#ed-sub").textContent = `${st.video ? "Video" : "Photo"} · ${W}×${H}${st.video ? ` · ${fmtSec(media.duration)}` : ""} · edits save as a new copy`;
    if (!tabFits(st.tab)) st.tab = "adjust";
    busy(null);
    setTab(st.tab);
    layout();
    renderNow();
    updateTimeline();
    updateBar();
  } catch (err) {
    if (token !== st.token) return;
    busy(null);
    toast(`Couldn't open this: ${err.message}`, "error", 6000);
  }
}

function cleanup() {
  cancelAnimationFrame(st.raf);
  st.raf = 0;
  stopMusic();
  if (st.media instanceof HTMLVideoElement) {
    st.media.pause();
    st.media.removeAttribute("src");
    st.media.load();
  }
  st.audio?.ctx.close().catch(() => {});
  st.audio = null;
  st.media = null;
  st.item = null;
  st.drag = null;
  octx.clearRect(0, 0, ov.width, ov.height);
}

// ---------- Layout and rendering ----------

const cropMode = () => st.tab === "crop";
const selectedLayer = () => st.doc.layers.find((l) => l.id === st.selected) ?? null;

function layout() {
  if (!st.media || !renderer) return;
  const [W, H] = renderer.sourceSize;
  if (!W || !H) return;
  const g = geometry(st.doc, W, H, cropMode());
  const r = stage.getBoundingClientRect();
  const scale = Math.min((r.width - 24) / g.width, (r.height - 24) / g.height);
  const cw = Math.max(40, Math.floor(g.width * scale));
  const ch = Math.max(40, Math.floor(g.height * scale));
  box.style.width = `${cw}px`;
  box.style.height = `${ch}px`;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  let pw = Math.min(Math.round(cw * dpr), Math.round(g.width), 1800);
  pw = Math.max(2, pw);
  st.pw = pw;
  st.ph = Math.max(2, Math.round((pw * g.height) / g.width));
  st.dpr = st.pw / cw;
  ov.width = st.pw;
  ov.height = st.ph;
  requestRender();
}

function requestRender() {
  if (!st.raf) st.raf = requestAnimationFrame(() => {
    st.raf = 0;
    renderNow();
  });
}

function compareDoc() {
  return { ...newDoc(), crop: st.doc.crop };
}

function renderNow() {
  if (!st.media || !renderer || st.exporting) return;
  const t = st.video ? st.media.currentTime : 0;
  const doc = st.comparing ? compareDoc() : st.doc;
  const { faces, fresh } = prepare(doc);
  renderer.render(doc, st.pw, st.ph, { full: cropMode(), seed: t, fresh });
  octx.clearRect(0, 0, ov.width, ov.height);
  st.handle = null;
  if (cropMode()) return drawCropUI();
  if (st.comparing) return;
  drawFaces(octx, st.doc, faces, ov.width, ov.height, st.video ? t : 1);
  st.bounds = drawOverlays(octx, st.doc, ov.width, ov.height, { time: t, photo: !st.video, base: glCanvas, info: st.item });
  if (st.tab === "erase") drawEraseStrokes();
  const L = selectedLayer();
  if (L && L.type !== "stroke" && st.tab !== "draw") st.handle = drawSelection(octx, L, st.bounds.get(L.id), ov.width, ov.height, st.dpr);
}

// ---------- Source picture (erased areas, face warps) and faces ----------

const faceOn = (doc) => doc.face.lens !== "none" || doc.face.avatar !== "none";

/** The picture before the edit renderer: the original, or the latest erased version. */
function baseSource(doc) {
  for (let i = doc.erase.length - 1; i >= 0; i--) {
    const c = st.eraseResults.get(doc.erase[i]);
    if (c) return c;
  }
  return st.media;
}

/** Points the renderer at the right picture for `doc`; returns the faces in it (source pixels). */
function prepare(doc) {
  const base = baseSource(doc);
  let pic = base;
  let faces = [];
  if (faceOn(doc) && st.tracker) {
    faces = facesIn(base);
    const lens = lensInfo(doc.face.lens);
    if ((lens.warp || lens.swap) && faces.length) {
      try {
        faceGL ??= new FaceGL();
        pic = faceGL.render(base, doc.face.lens, faces);
      } catch (err) {
        console.warn("face effect failed", err);
      }
    }
  }
  if (renderer.source !== pic) renderer.setSource(pic);
  return { faces, fresh: pic !== base };
}

function facesIn(base) {
  let faces;
  if (st.video) {
    faces = st.tracker.detect(base);
  } else {
    if (st.faceCache?.key !== base) st.faceCache = { key: base, faces: st.tracker.detect(base, { smooth: false }) };
    faces = st.faceCache.faces;
  }
  if (st.faceCount !== faces.length) {
    st.faceCount = faces.length;
    const note = $("#ed-face-note");
    if (note) note.textContent = faceNote();
  }
  return faces;
}

function faceNote() {
  if (!faceOn(st.doc)) return "";
  if (!st.tracker) return "Loading face tracking…";
  if (st.doc.face.lens === "swap" && (st.faceCount ?? 0) < 2) return "Face swap needs two faces in the picture.";
  if (st.faceCount === 0) return st.video ? "No face at this point in the video." : "No face found in this photo.";
  return st.faceCount === 1 ? "1 face found." : `${st.faceCount} faces found.`;
}

async function ensureFaces() {
  if (st.tracker) return st.tracker;
  if (!st.trackerLoad) {
    busy("Loading face tracking… (first time can take a few seconds)");
    st.trackerLoad = FaceTracker.create().finally(() => busy(null));
  }
  try {
    st.tracker = await st.trackerLoad;
    st.faceCache = null;
    requestRender();
    return st.tracker;
  } catch (err) {
    st.trackerLoad = null;
    st.doc.face = { lens: "none", avatar: "none", backdrop: false };
    toast(`Lenses aren't available: ${err.message}`, "error", 6000);
    renderPanel();
    return null;
  }
}

/** Maps source pixels to output pixels (after crop, rotation and flips). */
function sourceToOutput(doc, outW, outH) {
  const [W, H] = renderer.sourceSize;
  const m = geometry(doc, W, H).matrix;
  const [a, d, b, e, c, f] = [m[0], m[1], m[3], m[4], m[6], m[7]];
  const det = a * e - b * d || 1;
  return (x, y) => {
    const su = x / W - c;
    const sv = 1 - y / H - f;
    const u = (e * su - b * sv) / det;
    const v = (-d * su + a * sv) / det;
    return [u * outW, (1 - v) * outH];
  };
}

/** Lenses and avatars on top of the rendered picture. */
function drawFaces(ctx, doc, faces, W, H, t) {
  if (!faceOn(doc)) return;
  const shown = mapFaces(faces, sourceToOutput(doc, W, H));
  if (doc.face.avatar !== "none") {
    if (shown.length || doc.face.backdrop) drawAvatars(ctx, doc.face.avatar, shown, W, H, { t, backdrop: doc.face.backdrop });
  } else if (isOverlayLens(doc.face.lens)) {
    drawLens(ctx, doc.face.lens, shown, t);
  }
}

// ---------- Subject mask (portrait effects) ----------

async function updateMask(force = false) {
  if (st.doc.portrait.mode === "off" || !st.media) return;
  if (st.maskBusy) {
    st.maskAgain = true;
    return;
  }
  const key = st.video ? st.media.currentTime : "photo";
  if (!force && st.maskKey === key) return;
  st.maskBusy = true;
  const first = !st.mask;
  if (first) busy("Finding the person… (first time can take a few seconds)");
  try {
    st.mask = await personMask(st.media, st.mask ?? undefined);
    renderer.setMask(st.mask);
    st.maskKey = key;
    requestRender();
  } catch (err) {
    toast(`Portrait effects aren't available: ${err.message}`, "error", 6000);
    st.doc.portrait.mode = "off";
    renderPanel();
  } finally {
    st.maskBusy = false;
    if (first) busy(null);
    if (st.maskAgain) {
      st.maskAgain = false;
      updateMask();
    }
  }
}

// ---------- Video playback ----------

function trim() {
  const D = st.media?.duration || 0;
  const start = clamp(st.doc.video.start, 0, D);
  const end = clamp(st.doc.video.end ?? D, start, D);
  return { start, end, D };
}

function ensureAudio() {
  if (st.audio || !st.video) return st.audio;
  try {
    const ctx = new AudioContext();
    const src = ctx.createMediaElementSource(st.media);
    const gain = ctx.createGain();
    const speakers = ctx.createGain();
    const dest = ctx.createMediaStreamDestination();
    src.connect(gain);
    gain.connect(speakers);
    speakers.connect(ctx.destination);
    gain.connect(dest);
    st.audio = { ctx, gain, speakers, dest };
  } catch {
    st.audio = null;
  }
  applyVideoSettings();
  return st.audio;
}

function applyVideoSettings() {
  if (!st.video || !st.media) return;
  st.media.playbackRate = st.doc.video.speed;
  if (st.audio) {
    st.audio.gain.gain.value = st.doc.video.volume;
  } else {
    st.media.volume = clamp(st.doc.video.volume, 0, 1);
  }
}

function nextFrame(fn) {
  const v = st.media;
  if (v?.requestVideoFrameCallback) v.requestVideoFrameCallback(() => fn());
  else requestAnimationFrame(fn);
}

function playLoop() {
  const v = st.media;
  if (!st.video || !v || v.paused || st.exporting) return;
  const { start, end } = trim();
  if (v.currentTime >= end - 0.03 || v.currentTime < start - 0.05) {
    v.currentTime = start;
    restartMusic(0);
  }
  renderNow();
  updateTimeline();
  if (st.doc.portrait.mode !== "off") updateMask();
  nextFrame(playLoop);
}

async function togglePlay() {
  const v = st.media;
  if (!st.video || !v || st.exporting) return;
  if (!v.paused) return v.pause();
  const { start, end } = trim();
  if (v.currentTime < start || v.currentTime >= end - 0.05) v.currentTime = start;
  ensureAudio();
  await st.audio?.ctx.resume().catch(() => {});
  applyVideoSettings();
  try {
    await v.play();
  } catch (err) {
    toast(`Couldn't play: ${err.message}`, "error");
    return;
  }
  startMusic();
  nextFrame(playLoop);
}

// ---------- Music ----------

const musicOn = (doc = st.doc) => doc.music.track !== "none" && st.musicBuffers.has(doc.music.track);

/** Seconds into the saved clip at the playhead (after trimming and speed). */
function clipTime() {
  const { start, end } = trim();
  return clamp(st.media.currentTime - start, 0, end - start) / st.doc.video.speed;
}

/** Starts the music in step with the video, `at` seconds into the clip. */
function startMusic(at = clipTime()) {
  stopMusic();
  if (!st.video || !musicOn()) return;
  const a = ensureAudio();
  if (!a) return;
  const m = st.doc.music;
  const buf = st.musicBuffers.get(m.track);
  const { start, end } = trim();
  const len = (end - start) / st.doc.video.speed;
  const now = a.ctx.currentTime;
  const src = a.ctx.createBufferSource();
  src.buffer = buf;
  src.loop = true;
  const g = a.ctx.createGain();
  const vol = m.volume / 100;
  g.gain.setValueAtTime(at < 0.05 ? 0.0001 : vol, now);
  if (at < 0.05) g.gain.linearRampToValueAtTime(vol, now + 0.4);
  const left = len - at;
  if (m.fade && left > 0.3) {
    const fadeAt = Math.max(now + 0.05, now + left - 1.5);
    g.gain.setValueAtTime(vol, fadeAt);
    g.gain.linearRampToValueAtTime(0.0001, now + left);
  }
  src.connect(g);
  g.connect(a.speakers);
  g.connect(a.dest);
  src.start(now, (m.offset + at) % buf.duration);
  st.musicNode = { src, g };
}

function stopMusic() {
  const n = st.musicNode;
  st.musicNode = null;
  if (!n) return;
  try {
    n.src.stop();
  } catch {}
  n.src.disconnect();
  n.g.disconnect();
}

function restartMusic(at) {
  if (st.media && !st.media.paused) startMusic(at);
  else stopMusic();
}

async function chooseMusic(track, file) {
  const m = st.doc.music;
  try {
    if (file) {
      busy("Loading your music…");
      const data = await file.arrayBuffer();
      const buf = await new OfflineAudioContext(2, 1, 44100).decodeAudioData(data);
      st.musicBuffers.set("file", buf);
      Object.assign(m, { track: "file", name: file.name.replace(/\.[^.]+$/, "").slice(0, 60), offset: 0 });
    } else if (track === "none") {
      m.track = "none";
    } else {
      if (!st.musicBuffers.has(track)) {
        busy("Making the music…");
        st.musicBuffers.set(track, await renderTrack(track));
      }
      Object.assign(m, { track, name: MUSIC.find((x) => x.id === track)?.name ?? track, offset: 0 });
    }
  } catch (err) {
    toast(file ? `Couldn't read that music file: ${err.message}` : `Couldn't make the music: ${err.message}`, "error", 6000);
  } finally {
    busy(null);
  }
  commit();
  renderPanel();
  restartMusic();
}

function updatePlayButton() {
  const playing = st.video && st.media && !st.media.paused;
  $("#ed-play").textContent = playing ? "Pause" : "Play";
}

function seek(t) {
  const v = st.media;
  if (!st.video || !v) return;
  v.currentTime = clamp(t, 0, v.duration);
}

function updateTimeline() {
  if (!st.video || !st.media) return;
  const { start, end, D } = trim();
  const pct = (x) => `${(x / (D || 1)) * 100}%`;
  $("#ed-dim-start").style.width = pct(start);
  $("#ed-dim-end").style.width = `${((D - end) / (D || 1)) * 100}%`;
  $("#ed-hstart").style.left = pct(start);
  $("#ed-hend").style.left = pct(end);
  $("#ed-head").style.left = pct(st.media.currentTime);
  $("#ed-range").style.left = pct(start);
  $("#ed-range").style.width = pct(end - start);
  // Both in the saved clip's time (after trimming and speed).
  const speed = st.doc.video.speed;
  const pos = clamp(st.media.currentTime - start, 0, end - start) / speed;
  $("#ed-time").textContent = `${fmtSec(pos)} / ${fmtSec((end - start) / speed)}`;
  const marks = $("#ed-marks");
  const sig = JSON.stringify(st.doc.reactions);
  if (marks.dataset.sig !== sig) {
    marks.dataset.sig = sig;
    marks.replaceChildren(...st.doc.reactions.map((r) => {
      const m = el("span", {}, REACTIONS[r.kind]?.icon ?? "•");
      m.style.left = pct(r.t);
      return m;
    }));
  }
}

{
  let dragging = null;
  const track = $("#ed-track");
  const timeAt = (e) => {
    const r = track.getBoundingClientRect();
    return clamp((e.clientX - r.left) / r.width, 0, 1) * (st.media?.duration || 0);
  };
  track.addEventListener("pointerdown", (e) => {
    if (!st.video || st.exporting) return;
    track.setPointerCapture(e.pointerId);
    st.media.pause();
    dragging = e.target.id === "ed-hstart" ? "start" : e.target.id === "ed-hend" ? "end" : "seek";
    track.dispatchEvent(new PointerEvent("pointermove", e));
  });
  track.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const t = timeAt(e);
    const { start, end } = trim();
    if (dragging === "start") {
      st.doc.video.start = clamp(t, 0, end - 0.3);
      seek(st.doc.video.start);
    } else if (dragging === "end") {
      st.doc.video.end = clamp(t, start + 0.3, st.media.duration);
      seek(st.doc.video.end);
    } else {
      seek(t);
    }
    updateTimeline();
  });
  const up = () => {
    if (dragging === "start" || dragging === "end") {
      commit();
      if (st.tab === "video") renderPanel();
    }
    dragging = null;
  };
  track.addEventListener("pointerup", up);
  track.addEventListener("pointercancel", up);
}

// ---------- Canvas interaction ----------

function toCanvas(e) {
  const r = ov.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * ov.width, ((e.clientY - r.top) / r.height) * ov.height];
}

function select(id) {
  if (st.selected === id) return;
  st.selected = id;
  const L = selectedLayer();
  if (L && (L.type === "text" || L.type === "sticker") && st.tab !== L.type + (L.type === "sticker" ? "s" : "")) {
    setTab(L.type === "text" ? "text" : "stickers");
  } else {
    renderPanel();
  }
  requestRender();
}

ov.addEventListener("pointerdown", (e) => {
  if (!st.media || st.exporting || st.comparing) return;
  const [x, y] = toCanvas(e);
  const W = ov.width;
  const H = ov.height;
  ov.setPointerCapture(e.pointerId);
  if (cropMode()) return cropDown(x / W, y / H);
  if (st.tab === "erase") {
    if (st.erasing) return;
    const S = { width: st.eraseBrush, points: [[x / W, y / H]] };
    st.eraseStrokes.push(S);
    st.drag = { mode: "erase", layer: S };
    requestRender();
    return;
  }
  if (st.tab === "draw") {
    const L = { id: uid(), type: "stroke", tool: st.pen.tool, color: st.pen.color, width: st.pen.width, points: [[x / W, y / H]] };
    st.doc.layers.push(L);
    st.drag = { mode: "draw", layer: L };
    requestRender();
    return;
  }
  const L = selectedLayer();
  if (st.handle && L && Math.hypot(x - st.handle.x, y - st.handle.y) < st.handle.r) {
    const cx = L.x * W;
    const cy = L.y * H;
    st.drag = { mode: "handle", layer: L, cx, cy, d0: Math.hypot(x - cx, y - cy), a0: Math.atan2(y - cy, x - cx), size0: L.size, rot0: L.rotation || 0 };
    return;
  }
  const hit = hitLayer(st.doc, st.bounds, x, y, W, H);
  if (hit) {
    select(hit.id);
    st.drag = { mode: "move", layer: hit, dx: hit.x - x / W, dy: hit.y - y / H, moved: false };
  } else {
    select(null);
  }
});

ov.addEventListener("pointermove", (e) => {
  const d = st.drag;
  if (!d) return;
  const [x, y] = toCanvas(e);
  const W = ov.width;
  const H = ov.height;
  if (d.mode === "draw" || d.mode === "erase") {
    const last = d.layer.points[d.layer.points.length - 1];
    const p = [clamp(x / W, 0, 1), clamp(y / H, 0, 1)];
    if (Math.hypot((p[0] - last[0]) * W, (p[1] - last[1]) * H) > 2) d.layer.points.push(p);
  } else if (d.mode === "move") {
    d.layer.x = clamp(x / W + d.dx, 0, 1);
    d.layer.y = clamp(y / H + d.dy, 0, 1);
    d.moved = true;
  } else if (d.mode === "handle") {
    const dist = Math.hypot(x - d.cx, y - d.cy);
    d.layer.size = clamp((d.size0 * dist) / Math.max(1, d.d0), 0.015, 0.8);
    let rot = d.rot0 + Math.atan2(y - d.cy, x - d.cx) - d.a0;
    // Snap to level when close.
    const snap = Math.round(rot / (Math.PI / 2)) * (Math.PI / 2);
    if (Math.abs(rot - snap) < 0.06) rot = snap;
    d.layer.rotation = rot;
    d.moved = true;
  } else if (d.mode === "crop") {
    cropMove(x / W, y / H);
  }
  requestRender();
});

function pointerUp() {
  const d = st.drag;
  st.drag = null;
  if (!d) return;
  if (d.mode === "draw" || d.mode === "crop" || d.moved) commit();
  if (d.mode === "crop" || d.mode === "draw" || d.mode === "erase") renderPanel();
}

// ---------- Object eraser ----------

function drawEraseStrokes() {
  const W = ov.width;
  const H = ov.height;
  octx.save();
  octx.globalAlpha = 0.5;
  octx.strokeStyle = "#ff2d55";
  octx.lineCap = "round";
  octx.lineJoin = "round";
  for (const s of st.eraseStrokes) {
    octx.lineWidth = s.width * H;
    octx.beginPath();
    s.points.forEach(([x, y], i) => (i ? octx.lineTo(x * W, y * H) : octx.moveTo(x * W, y * H)));
    if (s.points.length === 1) octx.lineTo(s.points[0][0] * W + 0.1, s.points[0][1] * H);
    octx.stroke();
  }
  octx.restore();
}

function runWorker(job) {
  st.eraser ??= new Worker("/js/erase-worker.js");
  return new Promise((resolve, reject) => {
    const id = Math.random();
    st.eraser.onmessage = ({ data }) => {
      if (data.id !== id) return;
      if (data.progress !== undefined) busy("Erasing…", { progress: data.progress });
      else if (data.error) reject(new Error(data.error));
      else resolve(data.rgba);
    };
    st.eraser.onerror = (e) => reject(new Error(e.message || "eraser failed"));
    st.eraser.postMessage({ id, ...job }, [job.rgba.buffer]);
  });
}

/** Fills the painted area from its surroundings, as a new erase step (undoable). */
async function runErase() {
  if (!st.eraseStrokes.length || st.erasing || st.video) return;
  st.erasing = true;
  busy("Erasing…", { progress: 0 });
  try {
    const base = baseSource(st.doc);
    const W = base.naturalWidth || base.width;
    const H = base.naturalHeight || base.height;
    // The painted strokes, from the edited view back onto the original picture.
    const g = geometry(st.doc, W, H);
    const m = g.matrix;
    const toSrc = (nx, ny) => {
      const u = nx;
      const v = 1 - ny;
      return [(m[0] * u + m[3] * v + m[6]) * W, (1 - (m[1] * u + m[4] * v + m[7])) * H];
    };
    const maskC = document.createElement("canvas");
    maskC.width = W;
    maskC.height = H;
    const mctx = maskC.getContext("2d", { willReadFrequently: true });
    mctx.lineCap = "round";
    mctx.lineJoin = "round";
    mctx.strokeStyle = "#fff";
    for (const s of st.eraseStrokes) {
      mctx.lineWidth = s.width * g.height;
      mctx.beginPath();
      s.points.forEach(([x, y], i) => {
        const [px, py] = toSrc(x, y);
        if (i) mctx.lineTo(px, py);
        else mctx.moveTo(px, py);
      });
      if (s.points.length === 1) {
        const [px, py] = toSrc(...s.points[0]);
        mctx.lineTo(px + 0.1, py);
      }
      mctx.stroke();
    }
    const md = mctx.getImageData(0, 0, W, H).data;
    let x0 = W, y0 = H, x1 = -1, y1 = -1, holes = 0;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (md[(y * W + x) * 4 + 3] < 128) continue;
        holes++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
    if (x1 < 0) throw new Error("nothing painted");
    // Work on the area around the strokes, shrunk if it's large (keeps it to a few seconds).
    const pad = Math.max(48, 1.2 * Math.max(x1 - x0, y1 - y0));
    const rx = Math.max(0, Math.floor(x0 - pad));
    const ry = Math.max(0, Math.floor(y0 - pad));
    const rw = Math.min(W, Math.ceil(x1 + pad)) - rx;
    const rh = Math.min(H, Math.ceil(y1 + pad)) - ry;
    const k = Math.min(1, Math.sqrt(1_600_000 / (rw * rh)), Math.sqrt(150_000 / Math.max(1, holes)));
    const sw = Math.max(16, Math.round(rw * k));
    const sh = Math.max(16, Math.round(rh * k));
    const roi = document.createElement("canvas");
    roi.width = sw;
    roi.height = sh;
    const rctx = roi.getContext("2d", { willReadFrequently: true });
    rctx.drawImage(base, rx, ry, rw, rh, 0, 0, sw, sh);
    const rgba = rctx.getImageData(0, 0, sw, sh).data;
    rctx.clearRect(0, 0, sw, sh);
    rctx.drawImage(maskC, rx, ry, rw, rh, 0, 0, sw, sh);
    const ma = rctx.getImageData(0, 0, sw, sh).data;
    const mask = new Uint8Array(sw * sh);
    for (let i = 0; i < mask.length; i++) mask[i] = ma[i * 4 + 3] > 60 ? 1 : 0;
    const filled = await runWorker({ width: sw, height: sh, rgba, mask });

    // Put the filled area back into a copy of the picture, with a soft edge.
    rctx.putImageData(new ImageData(filled, sw, sh), 0, 0);
    const patch = document.createElement("canvas");
    patch.width = rw;
    patch.height = rh;
    const pctx = patch.getContext("2d");
    pctx.drawImage(roi, 0, 0, rw, rh);
    pctx.globalCompositeOperation = "destination-in";
    pctx.filter = `blur(${Math.max(1, 1.5 / k)}px)`;
    pctx.drawImage(maskC, rx, ry, rw, rh, 0, 0, rw, rh);
    const out = document.createElement("canvas");
    out.width = W;
    out.height = H;
    const octx2 = out.getContext("2d");
    octx2.drawImage(base, 0, 0, W, H);
    octx2.drawImage(patch, rx, ry);
    const id = uid();
    st.eraseResults.set(id, out);
    st.doc.erase.push(id);
    st.eraseStrokes = [];
    st.faceCache = null;
    commit();
  } catch (err) {
    toast(`Couldn't erase: ${err.message}`, "error", 6000);
  } finally {
    st.erasing = false;
    busy(null);
    renderPanel();
    requestRender();
  }
}
ov.addEventListener("pointerup", pointerUp);
ov.addEventListener("pointercancel", pointerUp);
ov.addEventListener("dblclick", (e) => {
  const [x, y] = toCanvas(e);
  const hit = hitLayer(st.doc, st.bounds, x, y, ov.width, ov.height);
  if (hit?.type === "text") {
    select(hit.id);
    setTab("text");
    const ta = $("#ed-panel textarea");
    ta?.focus();
    ta?.select();
  }
});

// ---------- Crop ----------

function frameAspect() {
  const [W, H] = renderer.sourceSize;
  const [FW, FH] = frameSize(st.doc, W, H);
  return FW / FH;
}

/** Target crop aspect in pixels (w/h), or null for free. */
function cropAspect() {
  const a = ASPECTS[st.doc.crop.aspect];
  if (a === "original") return frameAspect();
  return a ?? null;
}

function setAspect(name) {
  const c = st.doc.crop;
  c.aspect = name;
  const target = cropAspect();
  if (target) {
    const fa = frameAspect();
    let w = 1;
    let h = 1;
    if (target > fa) h = fa / target;
    else w = target / fa;
    Object.assign(c, { x: (1 - w) / 2, y: (1 - h) / 2, w, h });
  }
  commit();
  requestRender();
  renderPanel();
}

function drawCropUI() {
  const W = ov.width;
  const H = ov.height;
  const c = st.doc.crop;
  const x = c.x * W;
  const y = c.y * H;
  const w = c.w * W;
  const h = c.h * H;
  octx.save();
  octx.fillStyle = "rgba(0, 0, 0, 0.55)";
  octx.beginPath();
  octx.rect(0, 0, W, H);
  octx.rect(x, y, w, h);
  octx.fill("evenodd");
  octx.strokeStyle = "rgba(255, 255, 255, 0.45)";
  octx.lineWidth = st.dpr;
  octx.beginPath();
  for (let i = 1; i < 3; i++) {
    octx.moveTo(x + (w * i) / 3, y);
    octx.lineTo(x + (w * i) / 3, y + h);
    octx.moveTo(x, y + (h * i) / 3);
    octx.lineTo(x + w, y + (h * i) / 3);
  }
  octx.stroke();
  octx.strokeStyle = "#fff";
  octx.lineWidth = 2 * st.dpr;
  octx.strokeRect(x, y, w, h);
  const k = 18 * st.dpr;
  octx.lineWidth = 4 * st.dpr;
  for (const [cx, cy, sx, sy] of [[x, y, 1, 1], [x + w, y, -1, 1], [x, y + h, 1, -1], [x + w, y + h, -1, -1]]) {
    octx.beginPath();
    octx.moveTo(cx, cy + sy * k);
    octx.lineTo(cx, cy);
    octx.lineTo(cx + sx * k, cy);
    octx.stroke();
  }
  octx.restore();
}

function cropDown(u, v) {
  const c = st.doc.crop;
  const tol = (24 * st.dpr) / ov.width;
  const tolY = (24 * st.dpr) / ov.height;
  const corners = { nw: [c.x, c.y], ne: [c.x + c.w, c.y], sw: [c.x, c.y + c.h], se: [c.x + c.w, c.y + c.h] };
  let mode = null;
  for (const [name, [cx, cy]] of Object.entries(corners)) {
    if (Math.abs(u - cx) < tol && Math.abs(v - cy) < tolY) mode = name;
  }
  if (!mode && u > c.x && u < c.x + c.w && v > c.y && v < c.y + c.h) mode = "move";
  if (!mode) return;
  st.drag = { mode: "crop", corner: mode, u0: u, v0: v, start: { ...c } };
}

function cropMove(u, v) {
  const d = st.drag;
  const c = st.doc.crop;
  const s = d.start;
  const min = 0.06;
  if (d.corner === "move") {
    c.x = clamp(s.x + u - d.u0, 0, 1 - s.w);
    c.y = clamp(s.y + v - d.v0, 0, 1 - s.h);
    return;
  }
  // Opposite corner stays put.
  const ax = d.corner.includes("w") ? s.x + s.w : s.x;
  const ay = d.corner.includes("n") ? s.y + s.h : s.y;
  let w = clamp(Math.abs(u - ax), min, d.corner.includes("w") ? ax : 1 - ax);
  let h = clamp(Math.abs(v - ay), min, d.corner.includes("n") ? ay : 1 - ay);
  const target = cropAspect();
  if (target) {
    const fa = frameAspect();
    // In normalized units, w/h must equal target / fa.
    const r = target / fa;
    if (w / h > r) w = h * r;
    else h = w / r;
  }
  c.w = w;
  c.h = h;
  c.x = d.corner.includes("w") ? ax - w : ax;
  c.y = d.corner.includes("n") ? ay - h : ay;
}

function rotate(dir) {
  const c = st.doc.crop;
  c.rotate = (c.rotate + (dir > 0 ? 1 : 3)) % 4;
  Object.assign(c, { x: 0, y: 0, w: 1, h: 1, aspect: "free" });
  commit();
  layout();
  renderPanel();
}

// ---------- Auto enhance ----------

function autoEnhance() {
  const [W, H] = renderer.sourceSize;
  const c = document.createElement("canvas");
  c.width = 96;
  c.height = Math.max(1, Math.round((96 * H) / W));
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(st.media, 0, 0, c.width, c.height);
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  const ys = [];
  let sum = 0;
  for (let i = 0; i < d.length; i += 4) {
    const y = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
    ys.push(y);
    sum += y;
  }
  ys.sort((a, b) => a - b);
  const pct = (p) => ys[Math.min(ys.length - 1, Math.floor(p * ys.length))];
  const mean = sum / ys.length;
  const lo = pct(0.02);
  const hi = pct(0.98);
  const a = st.doc.adjust;
  a.exposure = Math.round(clamp(Math.log2(0.46 / Math.max(mean, 0.02)) * 32, -45, 60));
  a.contrast = hi - lo < 0.55 ? 25 : hi - lo < 0.8 ? 12 : 4;
  a.shadows = lo < 0.05 ? 22 : 8;
  a.highlights = hi > 0.96 ? -28 : -6;
  a.vibrance = 22;
  a.sharpness = 15;
  commit();
  renderPanel();
  requestRender();
}

// ---------- Panels ----------

const tabFits = (tab) => (tab === "video" || tab === "music" ? st.video : tab === "erase" ? !st.video : true);

function setTab(tab) {
  if (!tabFits(tab)) tab = "adjust";
  const wasCrop = cropMode();
  st.tab = tab;
  view.dataset.tab = tab;
  $$("#ed-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  if (wasCrop !== cropMode()) layout();
  renderPanel();
  requestRender();
}

$("#ed-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-tab]");
  if (b) setTab(b.dataset.tab);
});

function renderPanel() {
  const panel = $("#ed-panel");
  if (!st.item) return panel.replaceChildren();
  const build = PANELS[st.tab] ?? PANELS.adjust;
  panel.replaceChildren(...[build()].flat().filter((x) => x !== null && x !== undefined && x !== false));
}

const PANELS = {
  adjust() {
    const out = [el("div", { class: "ed-row" }, el("button", { type: "button", onclick: autoEnhance }, "✨ Auto enhance"))];
    for (const [group, items] of ADJUSTMENTS) {
      out.push(el("h4", {}, group));
      for (const [key, label, min] of items) {
        out.push(slider({
          label, min, value: st.doc.adjust[key] ?? 0,
          onInput: (v) => {
            st.doc.adjust[key] = v;
            requestRender();
          },
          onCommit: commit,
        }));
      }
    }
    out.push(el("p", { class: "hint" }, "Double-click a slider to reset it."));
    return out;
  },

  filters() {
    const grid = el("div", { class: "ed-filters" });
    for (const f of FILTERS) {
      const c = el("canvas", { width: 120, height: 120 });
      const b = el("button", {
        type: "button", class: st.doc.filter.id === f.id ? "on" : "",
        onclick: () => {
          st.doc.filter = { id: f.id, amount: 100 };
          commit();
          renderPanel();
          requestRender();
        },
      }, c, f.name);
      grid.append(b);
    }
    queueMicrotask(() => drawFilterThumbs(grid));
    const out = [grid];
    if (st.doc.filter.id !== "none") {
      out.push(slider({
        label: "Strength", min: 0, max: 100, reset: 100, value: st.doc.filter.amount,
        onInput: (v) => {
          st.doc.filter.amount = v;
          requestRender();
        },
        onCommit: commit,
      }));
    }
    return out;
  },

  crop() {
    const c = st.doc.crop;
    return [
      el("h4", {}, "Aspect ratio"),
      chips([["free", "Free"], ["original", "Original"], ["square", "Square"], ["4:5", "4:5"], ["3:4", "3:4"], ["9:16", "9:16"], ["16:9", "16:9"]], c.aspect, setAspect),
      el("h4", {}, "Rotate and flip"),
      el("div", { class: "ed-row" },
        el("button", { type: "button", onclick: () => rotate(-1) }, "⟲ Left"),
        el("button", { type: "button", onclick: () => rotate(1) }, "⟳ Right")),
      el("div", { class: "ed-row" },
        el("button", { type: "button", onclick: () => { c.flipH = !c.flipH; commit(); requestRender(); } }, "⇋ Flip horizontal"),
        el("button", { type: "button", onclick: () => { c.flipV = !c.flipV; commit(); requestRender(); } }, "⇵ Flip vertical")),
      slider({
        label: "Straighten", min: -45, max: 45, step: 0.5, value: c.straighten, fmt: (v) => `${v}°`,
        onInput: (v) => {
          c.straighten = v;
          requestRender();
        },
        onCommit: commit,
      }),
      el("div", { class: "ed-row" }, el("button", {
        type: "button",
        onclick: () => {
          Object.assign(c, { x: 0, y: 0, w: 1, h: 1, rotate: 0, flipH: false, flipV: false, straighten: 0, aspect: "free" });
          commit();
          layout();
          renderPanel();
        },
      }, "Reset crop")),
      el("p", { class: "hint" }, "Drag the corners to crop, or drag inside the box to move it."),
    ];
  },

  portrait() {
    const p = st.doc.portrait;
    const out = [
      chips(PORTRAIT_MODES, p.mode, (mode) => {
        p.mode = mode;
        commit();
        renderPanel();
        if (mode !== "off") updateMask(true);
        requestRender();
      }),
    ];
    if (p.mode !== "off") {
      const label = { blur: "Blur", studio: "Light", pop: "", color: "Strength" }[p.mode];
      if (label) {
        out.push(slider({
          label, min: 0, max: 100, reset: 70, value: p.amount,
          onInput: (v) => {
            p.amount = v;
            requestRender();
          },
          onCommit: commit,
        }));
      }
      if (p.mode === "color") {
        out.push(swatches(p.color, (c, done) => {
          p.color = c;
          requestRender();
          if (done) {
            commit();
            renderPanel();
          }
        }));
      }
    }
    out.push(el("p", { class: "hint" }, "Finds the person in the picture automatically and works best when someone is clearly in view. Portrait blur softens the background, studio light brightens the person and dims the room, color pop turns the background black and white."));
    return out;
  },

  effects() {
    const grid = el("div", { class: "ed-grid" }, Object.entries(REACTIONS).map(([kind, r]) => el("button", {
      type: "button",
      onclick: () => {
        const t = st.video ? st.media.currentTime : 0;
        st.doc.reactions.push({ id: uid(), kind, t, seed: Math.floor(Math.random() * 2 ** 31) });
        commit();
        renderPanel();
        updateTimeline();
        if (st.video && st.media.paused) togglePlay();
        requestRender();
      },
    }, el("span", { class: "big" }, r.icon), r.name)));
    const list = el("div", { class: "ed-list" }, st.doc.reactions.map((r) => el("div", {},
      el("span", {}, `${REACTIONS[r.kind]?.icon ?? ""} ${REACTIONS[r.kind]?.name ?? r.kind}${st.video ? ` at ${fmtSec(r.t)}` : ""}`),
      el("button", {
        type: "button", class: "small ghost", "aria-label": "Remove",
        onclick: () => {
          st.doc.reactions = st.doc.reactions.filter((x) => x.id !== r.id);
          commit();
          renderPanel();
          updateTimeline();
          requestRender();
        },
      }, "Remove"))));
    return [
      grid,
      el("p", { class: "hint" }, st.video ? "Effects start at the playhead and last about 3 seconds." : "Effects are added on top of the photo."),
      st.doc.reactions.length ? list : null,
    ];
  },

  text() {
    const L = selectedLayer();
    const out = [el("div", { class: "ed-row" }, el("button", { type: "button", class: "primary", onclick: addText }, "+ Add text"))];
    if (L?.type === "text") {
      const ta = el("textarea", { rows: 2, "aria-label": "Text" });
      ta.value = L.text;
      ta.addEventListener("input", () => {
        L.text = ta.value;
        requestRender();
      });
      ta.addEventListener("change", commit);
      out.push(ta,
        el("h4", {}, "Style"),
        chips(Object.entries(TEXT_STYLES).map(([k, s]) => [k, s.name]), L.style, (style) => {
          L.style = style;
          st.textDefaults.style = style;
          commit();
          renderPanel();
          requestRender();
        }),
        el("h4", {}, "Color"),
        swatches(L.color, (c, done) => {
          L.color = c;
          st.textDefaults.color = c;
          requestRender();
          if (done) {
            commit();
            renderPanel();
          }
        }),
        slider({
          label: "Size", min: 2, max: 30, reset: 8, value: Math.round(L.size * 100), fmt: (v) => `${v}`,
          onInput: (v) => {
            L.size = v / 100;
            requestRender();
          },
          onCommit: commit,
        }),
        el("div", { class: "ed-row" },
          el("button", { type: "button", onclick: () => { L.rotation = 0; commit(); requestRender(); } }, "Straighten"),
          el("button", { type: "button", class: "danger", onclick: deleteSelected }, "Delete text")));
    } else {
      out.push(el("p", { class: "hint" }, "Add text, then drag it into place. Drag the blue dot to resize and rotate. Double-click text on the picture to change it."));
    }
    return out;
  },

  stickers() {
    const L = selectedLayer();
    const out = [];
    if (L?.type === "sticker") {
      out.push(
        slider({
          label: "Size", min: 4, max: 60, reset: 16, value: Math.round(L.size * 100), fmt: (v) => `${v}`,
          onInput: (v) => {
            L.size = v / 100;
            requestRender();
          },
          onCommit: commit,
        }),
        el("div", { class: "ed-row" },
          el("button", { type: "button", onclick: () => { L.rotation = 0; commit(); requestRender(); } }, "Straighten"),
          el("button", { type: "button", class: "danger", onclick: deleteSelected }, "Delete sticker")),
      );
    }
    out.push(
      el("div", { class: "ed-row" },
        el("button", { type: "button", onclick: () => addSticker({ kind: "time" }) }, "🕒 Time"),
        el("button", { type: "button", onclick: () => addSticker({ kind: "date" }) }, "📅 Date")),
      el("div", { class: "ed-emoji" }, EMOJI.map((e) => el("button", { type: "button", onclick: () => addSticker({ kind: "emoji", emoji: e }) }, e))),
      el("p", { class: "hint" }, "Drag stickers into place. Drag the blue dot to resize and rotate."),
    );
    return out;
  },

  draw() {
    const pen = st.pen;
    const strokes = st.doc.layers.filter((l) => l.type === "stroke");
    return [
      chips(Object.entries(STROKE_TOOLS), pen.tool, (tool) => {
        pen.tool = tool;
        renderPanel();
      }),
      pen.tool === "blur"
        ? el("p", { class: "hint" }, "Paint over anything you want to hide (faces, screens, addresses). It gets pixelated.")
        : swatches(pen.color, (c) => {
          pen.color = c;
          renderPanel();
        }),
      slider({
        label: "Brush size", min: 2, max: 60, reset: 12, value: Math.round(pen.width * 1000), fmt: (v) => `${v}`,
        onInput: (v) => (pen.width = v / 1000),
      }),
      el("div", { class: "ed-row" },
        el("button", {
          type: "button", disabled: !strokes.length,
          onclick: () => {
            const last = strokes[strokes.length - 1];
            st.doc.layers = st.doc.layers.filter((l) => l !== last);
            commit();
            renderPanel();
            requestRender();
          },
        }, "Undo stroke"),
        el("button", {
          type: "button", class: "danger", disabled: !strokes.length,
          onclick: () => {
            st.doc.layers = st.doc.layers.filter((l) => l.type !== "stroke");
            commit();
            renderPanel();
            requestRender();
          },
        }, "Clear drawing")),
      el("p", { class: "hint" }, "Draw right on the picture."),
    ];
  },

  lenses() {
    const f = st.doc.face;
    const pick = async (patch) => {
      Object.assign(f, patch);
      if (patch.lens && patch.lens !== "none") f.avatar = "none";
      if (patch.avatar && patch.avatar !== "none") f.lens = "none";
      commit();
      renderPanel();
      if (faceOn(st.doc) && (await ensureFaces())) renderPanel();
      requestRender();
    };
    const grid = (items, current, key) => el("div", { class: "ed-grid" }, items.map((x) => el("button", {
      type: "button", class: current === x.id ? "on" : "", title: x.name, onclick: () => pick({ [key]: x.id }),
    }, el("span", { class: "big" }, x.icon), x.name)));
    const backdrop = el("input", { type: "checkbox" });
    backdrop.checked = f.backdrop;
    backdrop.addEventListener("change", () => pick({ backdrop: backdrop.checked }));
    return [
      el("h4", {}, "Lenses"),
      grid(LENSES, f.lens, "lens"),
      el("h4", {}, "Avatars"),
      grid(AVATARS, f.avatar, "avatar"),
      f.avatar !== "none" ? el("label", { class: "check" }, backdrop, "Avatar only (hide the background)") : null,
      el("p", { class: "ed-note", id: "ed-face-note" }, faceNote()),
      el("p", { class: "hint" }, "Lenses and avatars follow every face in the picture, including its expressions (blinks, smiles, an open mouth). Face swap trades the faces of two people."),
    ];
  },

  erase() {
    return [
      slider({
        label: "Brush size", min: 2, max: 15, reset: 5, value: Math.round(st.eraseBrush * 100), fmt: (v) => `${v}`,
        onInput: (v) => (st.eraseBrush = v / 100),
      }),
      el("div", { class: "ed-row" },
        el("button", { type: "button", class: "primary", disabled: !st.eraseStrokes.length || st.erasing, onclick: runErase }, "Erase"),
        el("button", {
          type: "button", disabled: !st.eraseStrokes.length,
          onclick: () => {
            st.eraseStrokes = [];
            renderPanel();
            requestRender();
          },
        }, "Clear brush")),
      st.doc.erase.length ? el("p", { class: "ed-note" }, `${st.doc.erase.length} area${st.doc.erase.length > 1 ? "s" : ""} erased. Undo takes the last one back.`) : null,
      el("p", { class: "hint" }, "Paint over what you want gone (someone in the background, a wire, a spot, a sign), then tap Erase. It's filled in from the area around it. Works best on plain or textured backgrounds."),
    ];
  },

  music() {
    const m = st.doc.music;
    const tracks = [{ id: "none", name: "No music", icon: "⊘" }, ...MUSIC];
    const file = el("input", { type: "file", accept: "audio/*", "aria-label": "Choose a music file" });
    file.addEventListener("change", () => file.files[0] && chooseMusic("file", file.files[0]));
    const out = [
      el("div", { class: "ed-grid" }, tracks.map((t) => el("button", {
        type: "button", class: m.track === t.id ? "on" : "", title: t.mood ?? t.name, onclick: () => chooseMusic(t.id),
      }, el("span", { class: "big" }, t.icon), t.name))),
      el("div", { class: "ed-row" }, el("label", { class: "button ed-file" }, m.track === "file" ? `🎵 ${m.name}` : "🎵 Your own music file…", file)),
    ];
    if (musicOn()) {
      const buf = st.musicBuffers.get(m.track);
      out.push(
        slider({
          label: "Music volume", min: 0, max: 100, reset: 80, value: m.volume, fmt: (x) => `${x}%`,
          onInput: (x) => {
            m.volume = x;
            st.musicNode?.g.gain.cancelScheduledValues(0);
            if (st.musicNode) st.musicNode.g.gain.value = x / 100;
          },
          onCommit: commit,
        }),
        slider({
          label: "Video's own sound", min: 0, max: 200, reset: 100, value: Math.round(st.doc.video.volume * 100), fmt: (x) => (x === 0 ? "Muted" : `${x}%`),
          onInput: (x) => {
            st.doc.video.volume = x / 100;
            if (x > 100) ensureAudio();
            applyVideoSettings();
          },
          onCommit: commit,
        }),
        slider({
          label: "Start the music at", min: 0, max: Math.max(1, Math.floor(buf.duration)), reset: 0, value: Math.round(m.offset), fmt: (x) => fmtSec(x),
          onInput: (x) => (m.offset = x),
          onCommit: () => {
            commit();
            restartMusic();
          },
        }),
      );
      const fade = el("input", { type: "checkbox" });
      fade.checked = m.fade;
      fade.addEventListener("change", () => {
        m.fade = fade.checked;
        commit();
        restartMusic();
      });
      out.push(el("label", { class: "check" }, fade, "Fade out at the end"));
    } else if (m.track !== "none") {
      out.push(el("p", { class: "ed-note" }, "Pick the music again to use it (music files aren't kept after you leave the editor)."));
    }
    out.push(el("p", { class: "hint" }, "Press Play to hear it with the video. The built-in tracks are made right here in your browser, so they're free to use. Music from your own file is only mixed into the saved copy."));
    return out;
  },

  video() {
    const v = st.doc.video;
    const { start, end } = trim();
    const len = (end - start) / v.speed;
    return [
      el("h4", {}, "Speed"),
      chips(SPEEDS.map((s) => [s, `${s}×`]), v.speed, (s) => {
        v.speed = s;
        applyVideoSettings();
        commit();
        renderPanel();
        updateTimeline();
      }),
      el("h4", {}, "Sound"),
      slider({
        label: "Volume", min: 0, max: 200, reset: 100, value: Math.round(v.volume * 100), fmt: (x) => (x === 0 ? "Muted" : `${x}%`),
        onInput: (x) => {
          v.volume = x / 100;
          if (x > 100) ensureAudio();
          applyVideoSettings();
        },
        onCommit: commit,
      }),
      el("h4", {}, "Trim"),
      el("div", { class: "ed-row" },
        el("button", { type: "button", onclick: () => { v.start = clamp(st.media.currentTime, 0, end - 0.3); commit(); renderPanel(); updateTimeline(); } }, "Start here"),
        el("button", { type: "button", onclick: () => { v.end = clamp(st.media.currentTime, start + 0.3, st.media.duration); commit(); renderPanel(); updateTimeline(); } }, "End here")),
      el("p", { class: "hint" }, `New length ${fmtSec(len)}. Drag the yellow handles under the video to trim. Saving plays the clip through once, so it takes about ${Math.max(1, Math.round(len))} seconds; keep this tab open.`),
    ];
  },
};

async function drawFilterThumbs(grid) {
  if (!st.media) return;
  try {
    thumbRenderer ??= new EditRenderer(document.createElement("canvas"));
  } catch {
    return;
  }
  thumbRenderer.setSource(st.media);
  const [W, H] = thumbRenderer.sourceSize;
  const g = geometry(st.doc, W, H);
  const size = 120;
  const w = g.width >= g.height ? Math.round((size * g.width) / g.height) : size;
  const h = g.width >= g.height ? size : Math.round((size * g.height) / g.width);
  const canvases = grid.querySelectorAll("canvas");
  FILTERS.forEach((f, i) => {
    const doc = { ...st.doc, portrait: { ...st.doc.portrait, mode: "off" }, filter: { id: f.id, amount: 100 } };
    thumbRenderer.render(doc, w, h);
    const ctx = canvases[i]?.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(thumbRenderer.canvas, (w - size) / 2, (h - size) / 2, size, size, 0, 0, size, size);
  });
}

// ---------- Layers ----------

function addText() {
  const L = {
    id: uid(), type: "text", text: "Your text", x: 0.5, y: 0.5, size: 0.08, rotation: 0,
    style: st.textDefaults.style, color: st.textDefaults.color,
  };
  st.doc.layers.push(L);
  st.selected = L.id;
  commit();
  setTab("text");
  const ta = $("#ed-panel textarea");
  ta?.focus();
  ta?.select();
}

function addSticker(props) {
  const L = {
    id: uid(), type: "sticker", x: 0.5 + (Math.random() - 0.5) * 0.2, y: 0.5 + (Math.random() - 0.5) * 0.2,
    size: props.kind === "emoji" ? 0.18 : 0.16, rotation: 0, ...props,
  };
  st.doc.layers.push(L);
  st.selected = L.id;
  commit();
  renderPanel();
  requestRender();
}

function deleteSelected() {
  if (!st.selected) return;
  st.doc.layers = st.doc.layers.filter((l) => l.id !== st.selected);
  st.selected = null;
  commit();
  renderPanel();
  requestRender();
}

// ---------- Saving ----------

function pickMime(hasAudio) {
  const list = hasAudio
    ? ["video/mp4;codecs=avc1,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"]
    : ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
  return list.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
}

function exportSize(maxSide) {
  const [W, H] = renderer.sourceSize;
  const g = geometry(st.doc, W, H);
  const k = Math.min(1, maxSide / Math.max(g.width, g.height));
  return [Math.max(2, Math.round((g.width * k) / 2) * 2), Math.max(2, Math.round((g.height * k) / 2) * 2)];
}

async function makeThumb(from) {
  const c = document.createElement("canvas");
  c.width = Math.min(480, from.width);
  c.height = Math.round((c.width * from.height) / from.width);
  c.getContext("2d").drawImage(from, 0, 0, c.width, c.height);
  return toBlob(c, "image/jpeg", 0.75);
}

async function exportPhoto() {
  const [w, h] = exportSize(4096);
  busy("Saving…", { progress: 0.2 });
  if (st.doc.portrait.mode !== "off") await updateMask(true);
  if (faceOn(st.doc)) await ensureFaces();
  const { faces, fresh } = prepare(st.doc);
  renderer.render(st.doc, w, h, { seed: 0, fresh });
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  const ctx = out.getContext("2d");
  ctx.drawImage(glCanvas, 0, 0);
  drawFaces(ctx, st.doc, faces, w, h, 1);
  drawOverlays(ctx, st.doc, w, h, { photo: true, base: glCanvas, info: st.item });
  busy("Saving…", { progress: 0.5 });
  const [blob, thumb] = await Promise.all([toBlob(out, "image/jpeg", 0.92), makeThumb(out)]);
  const fd = new FormData();
  fd.append("file", blob, "edited.jpg");
  fd.append("thumb", thumb, "thumb.jpg");
  fd.append("width", w);
  fd.append("height", h);
  fd.append("source", "edit");
  busy("Uploading…", { progress: 0.8 });
  return api("/api/captures", { method: "POST", body: fd });
}

async function exportVideo() {
  const v = st.media;
  const job = st.exporting;
  v.pause();
  const [w, h] = exportSize(1920);
  const { start, end } = trim();
  const speed = st.doc.video.speed;
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  const ctx = out.getContext("2d");
  const audio = st.doc.video.volume > 0 || musicOn() ? ensureAudio() : null;
  if (faceOn(st.doc)) await ensureFaces();
  await audio?.ctx.resume().catch(() => {});
  const videoTrack = out.captureStream(30).getVideoTracks()[0];
  const tracks = [videoTrack];
  if (audio) tracks.push(audio.dest.stream.getAudioTracks()[0]);
  const mime = pickMime(tracks.length > 1);
  if (!mime) throw new Error("this browser can't record video");

  const drawFrame = () => {
    const { faces, fresh } = prepare(st.doc);
    renderer.render(st.doc, w, h, { seed: v.currentTime, fresh });
    ctx.drawImage(glCanvas, 0, 0, w, h);
    drawFaces(ctx, st.doc, faces, w, h, v.currentTime);
    drawOverlays(ctx, st.doc, w, h, { time: v.currentTime, base: glCanvas, info: st.item });
  };

  v.currentTime = start;
  await waitFor(v, "seeked", 3000).catch(() => {});
  if (st.doc.portrait.mode !== "off") await updateMask(true);
  drawFrame();
  const fd = new FormData();
  fd.append("mime", mime);
  fd.append("width", w);
  fd.append("height", h);
  fd.append("source", "edit");
  fd.append("thumb", await makeThumb(out), "thumb.jpg");
  const { id, partSize } = await api("/api/recordings", { method: "POST", body: fd });
  const upload = new PartUploader(id, partSize);
  const bits = clamp(w * h * 30 * 0.1, 1_500_000, 8_000_000);
  const rec = new MediaRecorder(new MediaStream(tracks), { mimeType: mime, videoBitsPerSecond: bits, audioBitsPerSecond: 128_000 });
  rec.ondataavailable = (e) => upload.push(e.data);
  const stopped = new Promise((r) => (rec.onstop = r));

  if (audio) audio.speakers.gain.value = 0; // record the sound without playing it out loud
  v.playbackRate = speed;
  rec.start(1000);
  await v.play();
  startMusic(0);
  await new Promise((resolve) => {
    const finish = () => {
      v.removeEventListener("ended", finish);
      resolve();
    };
    v.addEventListener("ended", finish);
    const step = () => {
      if (job.cancelled) return finish();
      if (st.doc.portrait.mode !== "off") updateMask();
      drawFrame();
      busy("Saving video…", { progress: clamp((v.currentTime - start) / Math.max(0.01, end - start), 0, 1), cancel: true });
      if (v.currentTime >= end - 0.01 || v.ended || v.paused) return finish();
      nextFrame(step);
    };
    nextFrame(step);
  });
  v.pause();
  stopMusic();
  rec.stop();
  await stopped;
  videoTrack.stop();
  if (audio) audio.speakers.gain.value = 1;
  applyVideoSettings();
  if (job.cancelled) {
    await upload.queue;
    await api(`/api/recordings/${id}/abort`, { method: "POST" }).catch(() => {});
    throw new Error("cancelled");
  }
  busy("Uploading…", { progress: 1 });
  return upload.finish(Math.round(((end - start) / speed) * 1000));
}

async function save() {
  if (st.exporting || !st.media) return;
  st.exporting = { cancelled: false };
  st.selected = null;
  octx.clearRect(0, 0, ov.width, ov.height);
  updateBar();
  try {
    const item = st.video ? await exportVideo() : await exportPhoto();
    st.saved = snapshot();
    toast(`Saved a new ${item?.kind === "video" ? "video" : "photo"} to your library`, "ok", 3500);
  } catch (err) {
    if (!st.exporting?.cancelled) toast(`Couldn't save: ${err.message}`, "error", 7000);
    else toast("Saving cancelled", "info", 2000);
  } finally {
    st.exporting = null;
    busy(null);
    layout();
    renderNow();
    updateBar();
  }
}

// ---------- Toolbar ----------

function goTo(path) {
  history.pushState({}, "", path);
  dispatchEvent(new PopStateEvent("popstate"));
}

$("#ed-save").addEventListener("click", save);
$("#ed-undo").addEventListener("click", undo);
$("#ed-redo").addEventListener("click", redo);
$("#ed-cancel").addEventListener("click", () => {
  if (st.exporting) st.exporting.cancelled = true;
});
$("#ed-reset").addEventListener("click", () => {
  if (!confirm("Undo every edit and start over?")) return;
  const fresh = newDoc();
  if (st.video) fresh.video.end = st.media.duration;
  st.doc = fresh;
  st.selected = null;
  commit();
  restore(snapshot());
});
$("#ed-back").addEventListener("click", () => {
  if (history.length > 1) history.back();
  else goTo("/library");
});
$("#ed-delete").addEventListener("click", async () => {
  if (!st.item || st.exporting) return;
  if (!confirm(`Delete this ${st.item.kind} from the library? This can't be undone.`)) return;
  try {
    await api(`/api/media/${st.item.id}`, { method: "DELETE" });
    st.saved = snapshot();
    toast("Deleted", "ok", 1800);
    goTo("/library");
  } catch (err) {
    toast(`Couldn't delete: ${err.message}`, "error");
  }
});
{
  const cmp = $("#ed-compare");
  const on = () => {
    st.comparing = true;
    cmp.classList.add("on");
    renderNow();
  };
  const off = () => {
    if (!st.comparing) return;
    st.comparing = false;
    cmp.classList.remove("on");
    renderNow();
  };
  cmp.addEventListener("pointerdown", on);
  for (const ev of ["pointerup", "pointerleave", "pointercancel"]) cmp.addEventListener(ev, off);
}
$("#ed-play").addEventListener("click", togglePlay);

document.addEventListener("keydown", (e) => {
  if (view.hidden || !st.item || st.exporting) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && e.target.type !== "range";
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === "z") {
    if (typing) return;
    e.preventDefault();
    e.shiftKey ? redo() : undo();
  } else if (mod && e.key.toLowerCase() === "y") {
    if (typing) return;
    e.preventDefault();
    redo();
  } else if (typing) {
    return;
  } else if ((e.key === "Delete" || e.key === "Backspace") && st.selected) {
    e.preventDefault();
    deleteSelected();
  } else if (e.key === " " && st.video) {
    e.preventDefault();
    togglePlay();
  } else if (e.key === "Escape") {
    select(null);
  }
});

new ResizeObserver(() => {
  if (!view.hidden && !st.exporting) layout();
}).observe(stage);

// ---------- View lifecycle ----------

export function enter({ path } = {}) {
  st.path = path ?? location.pathname;
  const id = st.path.split("/").pop();
  if (st.item?.id === id && st.media) {
    layout();
    return;
  }
  load(id);
}

export function leave() {
  st.token++;
  if (st.exporting) st.exporting.cancelled = true;
  cleanup();
  busy(null);
  $("#ed-panel").replaceChildren();
}

/** Asks before leaving with unsaved edits or while saving. */
export function canLeave() {
  if (st.exporting) return confirm("Your edit is still saving. Stop saving and leave?");
  if (dirty()) return confirm("Leave without saving your edits?");
  return true;
}

export function isBusy() {
  return !!st.exporting || dirty();
}

export function path() {
  return st.path;
}
