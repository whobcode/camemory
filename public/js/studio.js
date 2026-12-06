import { $, api, toast, wsUrl, fmtBytes, fmtDuration, report } from "./util.js";
import { NightVision } from "./night.js";
import { PartUploader } from "./upload.js";
import { LiveFX, FX_DEFAULTS } from "./live-fx.js";
import { LENSES, AVATARS } from "./lenses.js";
import { FILTERS } from "./edit-gl.js";
import { REACTIONS } from "./edit-overlays.js";
import { PacketPlayer, packetTag, TALK_PACKET } from "./audio-net.js";
import { OthersView } from "./others.js";

// Live stream presets. `audio` is the sample rate of the live sound (IMA ADPCM: 4 bits per sample).
const QUALITY = {
  low: { w: 480, fps: 8, q: 0.5, audio: 16000 },
  standard: { w: 640, fps: 12, q: 0.6, audio: 24000 },
  high: { w: 960, fps: 15, q: 0.62, audio: 24000 },
  hd: { w: 1280, fps: 15, q: 0.68, audio: 24000 },
};
const VIDEO_BITRATE = { 480: 1_200_000, 720: 2_500_000, 1080: 5_000_000 };

const preview = $("#preview");
const sel = {
  camera: $("#sel-camera"),
  mic: $("#sel-mic"),
  res: $("#sel-res"),
  quality: $("#sel-quality"),
  tl: $("#sel-tl"),
};

// A second <video> feeds captures, effects and the live stream, so they keep working while
// another page of the app is showing. It sits on the page (too small and faint to see):
// Safari on iPad and iPhone stops giving pictures to a video that isn't on the page.
const source = document.createElement("video");
source.muted = true;
source.playsInline = true;
source.setAttribute("playsinline", "");
source.setAttribute("aria-hidden", "true");
source.className = "cam-source";
document.body.append(source);
/** play() that can't hang: Safari sometimes never settles it for a camera video. */
const playSoon = (v) => Promise.race([v.play().catch(() => {}), new Promise((r) => setTimeout(r, 2500))]);
/** Frees a canvas's memory now. Safari keeps it until garbage collection otherwise, and an
 *  iPad that runs out of canvas memory freezes the picture and then reloads the page. */
const release = (c) => { c.width = c.height = 0; };
const isApple = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

let stream = null;
let starting = null;
let frameType = "image/jpeg";
let wakeLock = null;
let statusText = "";

const live = { want: false, ws: null, retry: 0, retryTimer: null, encoding: false, viewers: 0, total: 0, cameras: 0, frames: 0, bytes: 0, camId: null, canvas: document.createElement("canvas") };
let rec = null;
let tlSeconds = 0;
let tlFailures = 0;

// Lets Live pages in this browser (this tab or others) know this computer is the camera,
// so they don't play its sound back into the microphone.
const channel = "BroadcastChannel" in self ? new BroadcastChannel("camemory") : null;
const pageId = crypto.randomUUID();
let announced = false;
function announce(force = false) {
  if (!channel || (!force && announced === live.want)) return;
  announced = live.want;
  channel.postMessage({ type: "studio", id: pageId, live: live.want });
}
if (channel) channel.onmessage = (e) => e.data?.type === "who" && live.want && announce(true);
addEventListener("pagehide", () => channel?.postMessage({ type: "studio", id: pageId, live: false }));

// ---------- Timers that keep running in background tabs ----------
const timerWorker = new Worker(URL.createObjectURL(new Blob([
  "const t={};onmessage=({data:{id,ms}})=>{clearInterval(t[id]);delete t[id];if(ms>0)t[id]=setInterval(()=>postMessage(id),ms)}",
], { type: "text/javascript" })));
const timerFns = {};
timerWorker.onmessage = (e) => timerFns[e.data]?.();
const timers = {
  set(id, ms, fn) { timerFns[id] = fn; timerWorker.postMessage({ id, ms }); },
  clear(id) { delete timerFns[id]; timerWorker.postMessage({ id, ms: 0 }); },
};

// ---------- Settings ----------
const settings = (() => {
  try { return JSON.parse(localStorage.getItem("camemory.studio") ?? "{}"); } catch { return {}; }
})();
// Before Dec 2026 a microphone the list couldn't match was saved as "No audio" and stuck
// there. Start each device over on its default microphone once.
if (settings.micV !== 2) {
  if (settings.micId === "none") delete settings.micId;
  settings.micV = 2;
}
const fxOpts = { ...FX_DEFAULTS, ...(settings.fx ?? {}) };
function saveSettings() {
  Object.assign(settings, {
    cameraId: sel.camera.value, micId: sel.mic.value, res: sel.res.value,
    quality: sel.quality.value, mirror: $("#chk-mirror").checked, awake: $("#chk-awake").checked,
    sound: $("#chk-sound").checked, talk: $("#chk-talk").checked, react: $("#chk-react").checked,
    talkVolume: $("#talk-vol").value, name: $("#cam-name").value.trim(),
    night: nightWanted, nightBrightness: $("#night-bright").value, nightNoise: $("#night-noise").value, nightLook: $("#night-look").value,
    fx: fxOpts,
  });
  try { localStorage.setItem("camemory.studio", JSON.stringify(settings)); } catch {}
}
if (settings.res) sel.res.value = settings.res;
if (settings.quality) sel.quality.value = settings.quality;
if (settings.mirror === false) $("#chk-mirror").checked = false;
if (settings.awake === false) $("#chk-awake").checked = false;
if (settings.sound === false) $("#chk-sound").checked = false;
if (settings.talk === false) $("#chk-talk").checked = false;
if (settings.react === false) $("#chk-react").checked = false;
if (settings.talkVolume) $("#talk-vol").value = settings.talkVolume;
if (settings.name) $("#cam-name").value = settings.name;
if (settings.nightBrightness) $("#night-bright").value = settings.nightBrightness;
if (settings.nightNoise) $("#night-noise").value = settings.nightNoise;
if (settings.nightLook) $("#night-look").value = settings.nightLook;
const mirrored = [preview, $("#preview-night"), $("#preview-fx")];
for (const el of mirrored) el.classList.toggle("mirror", $("#chk-mirror").checked);

// ---------- Helpers ----------
const videoReady = () => !!stream && source.readyState >= 2 && source.videoWidth > 0;
const toBlob = (canvas, type, q) => new Promise((res) => canvas.toBlob(res, type, q));

/** What Studio shows and sends: the camera, night-processed and with effects as chosen. */
function picture() {
  if (fx?.ready) return fx.canvas;
  if (nightActive()) return night.canvas;
  return source;
}

/** Draws the current picture into `canvas`, at most `maxW` wide. */
function drawTo(canvas, maxW) {
  const src = picture();
  const sw = src === source ? source.videoWidth : src.width;
  const sh = src === source ? source.videoHeight : src.height;
  const w = Math.min(sw, maxW);
  const h = Math.round((w * sh) / sw);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  canvas.getContext("2d").drawImage(src, 0, 0, w, h);
  return canvas;
}

// ---------- Picture pipeline (night mode and effects) ----------
// Runs from the worker timer so it keeps going while this tab is in the background.
let night = null; // NightVision, created the first time night mode is turned on
let nightWanted = false;
const nightActive = () => nightWanted && !!night?.ready;
let fx = null; // LiveFX, created the first time an effect is used or a recording starts
let pipeRunning = false;
let tickN = 0;
let fxShown = false;
// Effects slow down (fewer frames per second) on a slow computer, instead of starving the
// live stream and the rest of the page.
let pipeMs = 33;
let pipeCost = 0;

function ensureFx() {
  if (!fx) {
    fx = new LiveFX($("#preview-fx"));
    fx.set(fxOpts);
    fx.onChange = () => updateUI();
  }
  return fx;
}

// Notices when the camera stops sending pictures during a recording (another app took it,
// the computer slept, a USB camera came loose), so it doesn't silently record a frozen frame.
const stall = { last: -1, since: 0, warned: false };
function checkStall(now) {
  if (!rec || rec.starting) {
    stall.last = -1;
    stall.warned = false;
    return;
  }
  if (source.currentTime !== stall.last) {
    stall.last = source.currentTime;
    stall.since = now;
    if (stall.warned) {
      stall.warned = false;
      toast("The camera is sending pictures again", "ok");
    }
  } else if (!stall.warned && now - stall.since > 4000) {
    stall.warned = true;
    toast("The camera stopped sending pictures, so the recording is frozen. Check that no other app is using it.", "error", 10000);
    notifyViewers("The camera stopped sending pictures", "error");
  }
}

function tick() {
  if (!stream) return;
  const t0 = performance.now();
  checkStall(t0);
  if (nightWanted && night) night.render();
  if (fx?.active) fx.render(nightActive() ? night.canvas : source);
  pipeCost = pipeCost * 0.85 + (performance.now() - t0) * 0.15;
  const want = Math.round(Math.min(125, Math.max(33, pipeCost * 2)));
  if (Math.abs(want - pipeMs) >= 8) {
    pipeMs = want;
    if (pipeRunning) timers.set("pipe", pipeMs, tick);
  }
  if (!!fx?.wanted !== fxShown) syncPipeline();
  if (++tickN % 15 === 0) {
    renderNightChip();
    renderFxChip();
  }
}

function syncPipeline() {
  const need = !!stream && (nightWanted || !!fx?.active);
  if (need && !pipeRunning) timers.set("pipe", pipeMs, tick);
  else if (!need && pipeRunning) timers.clear("pipe");
  pipeRunning = need;
  fxShown = !!fx?.wanted;
  if (fx && !fx.active) fx.drawn = false;
  $("#preview-fx").hidden = !fxShown;
  $("#preview-night").hidden = !nightWanted || fxShown;
  $("#studio-stage").classList.toggle("processed", nightWanted || fxShown);
  renderFxChip();
}

function nightOptions() {
  return { brightness: Number($("#night-bright").value), noise: $("#night-noise").value, look: $("#night-look").value };
}

function setNight(on) {
  if (on && !night) {
    try {
      night = new NightVision(source, $("#preview-night"));
    } catch (err) {
      toast(`Night mode isn't available in this browser: ${err.message}`, "error", 6000);
      on = false;
    }
  }
  nightWanted = on;
  if (on) {
    night.set(nightOptions());
    night.reset();
    night.render();
  }
  $("#chk-night").checked = on;
  $("#night-opts").hidden = !on;
  syncPipeline();
  saveSettings();
  sendState();
  updateUI();
}

function renderNightChip() {
  const chip = $("#st-night");
  chip.hidden = !nightActive();
  if (night) chip.textContent = night.gain >= 1.5 ? `Night · ${Math.round(night.gain)}× brighter` : "Night";
}

function renderFxChip() {
  const chip = $("#st-fx");
  const text = fx?.wanted && stream ? fx.hint : "";
  chip.hidden = !text;
  chip.textContent = text;
}

/** Applies effect settings (from the panel, or saved). */
function setFx(patch) {
  Object.assign(fxOpts, patch);
  if (patch.lens && patch.lens !== "none") fxOpts.avatar = "none";
  if (patch.avatar && patch.avatar !== "none") fxOpts.lens = "none";
  const f = ensureFx();
  f.set(fxOpts);
  syncPipeline();
  renderFxPanel();
  saveSettings();
}

function playReaction(kind) {
  if (!REACTIONS[kind]) return;
  ensureFx().react(kind);
  syncPipeline();
}

// ---------- Effects panel ----------
function fxButton(item, on, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = on ? "on" : "";
  b.title = item.name;
  b.innerHTML = `<span class="big"></span><span class="name"></span>`;
  b.querySelector(".big").textContent = item.icon;
  b.querySelector(".name").textContent = item.name;
  b.addEventListener("click", onClick);
  return b;
}

function renderFxPanel() {
  $("#fx-lenses").replaceChildren(...LENSES.map((l) => fxButton(l, fxOpts.lens === l.id, () => setFx({ lens: l.id }))));
  $("#fx-avatars").replaceChildren(...AVATARS.map((a) => fxButton(a, fxOpts.avatar === a.id, () => setFx({ avatar: a.id }))));
  $("#fx-backdrop-row").hidden = fxOpts.avatar === "none";
  $("#fx-backdrop").checked = fxOpts.backdrop;
  $("#fx-frame").checked = fxOpts.frame;
  $("#fx-portrait").value = fxOpts.portrait;
  $("#fx-filter").value = fxOpts.filter;
  $("#fx-off").disabled = !fx?.effects;
  renderDock();
}

// ---------- Settings dock and drawer ----------
// The settings are tucked behind a row of buttons under your box. A button opens its panel
// (beside your box on a wide screen, right under the buttons on a narrow one); pressing it
// again, ✕ or Esc puts it away. ✨ and 🌙 on the box itself open Effects and Night too.
let pane = null;

function showPane(name) {
  pane = name;
  const drawer = $("#st-drawer");
  drawer.hidden = !pane;
  $("#studio").classList.toggle("drawer-open", !!pane);
  for (const p of drawer.querySelectorAll(".st-pane")) p.hidden = p.dataset.pane !== pane;
  if (pane) $("#st-drawer-title").textContent = drawer.querySelector(`.st-pane[data-pane="${pane}"]`)?.dataset.title ?? "";
  for (const b of document.querySelectorAll("#view-studio button[data-pane]")) {
    b.classList.toggle("on", b.dataset.pane === pane);
    b.setAttribute("aria-expanded", String(b.dataset.pane === pane));
  }
  if (pane && matchMedia("(max-width: 960px)").matches) drawer.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

document.querySelector("#view-studio").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-pane]");
  if (b) showPane(pane === b.dataset.pane ? null : b.dataset.pane);
});
$("#st-drawer-close").addEventListener("click", () => showPane(null));
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !pane || $("#view-studio").hidden) return;
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) && e.target.type !== "checkbox") return;
  showPane(null);
});
$("#st-name").addEventListener("click", () => {
  showPane("stream");
  const input = $("#cam-name");
  input.focus();
  input.select();
});

/** One-line summaries on the dock buttons, so you can see what's on without opening them. */
function renderDock() {
  const set = (name, text, on) => {
    const b = $(`#st-dock button[data-pane="${name}"]`);
    $(`#dock-${name}`).textContent = text;
    b.classList.toggle("set", !!on);
  };
  const lens = LENSES.find((l) => l.id === fxOpts.lens);
  const avatar = AVATARS.find((a) => a.id === fxOpts.avatar);
  const fxBits = [
    fxOpts.lens !== "none" && lens?.name,
    fxOpts.avatar !== "none" && avatar?.name,
    fxOpts.frame && "Auto-frame",
    fxOpts.portrait !== "off" && $("#fx-portrait").selectedOptions[0]?.text,
    fxOpts.filter !== "none" && $("#fx-filter").selectedOptions[0]?.text,
  ].filter(Boolean);
  set("effects", fxBits.length ? fxBits.join(" · ") : "Off", fxBits.length);
  set("camera", `${sel.res.value}p${sel.mic.value === "none" ? " · no mic" : ""}`, false);
  const micOn = $("#chk-sound").checked && sel.mic.value !== "none";
  set("sound", micOn ? "Mic on" : "Mic off", micOn);
  set("night", nightWanted ? "On" : "Off", nightWanted);
  set("stream", sel.quality.selectedOptions[0]?.text.split(" ·")[0] ?? "", false);
  set("timelapse", tlSeconds ? `Every ${sel.tl.selectedOptions[0]?.text ?? ""}` : "Off", tlSeconds);
  $("#st-name .label").textContent = cameraName();
  for (const b of document.querySelectorAll("#studio-stage button[data-pane]")) {
    b.classList.toggle("lit", b.dataset.pane === "night" ? nightWanted : fxBits.length > 0);
  }
}

// ---------- Everyone else who's live ----------
const others = new OthersView($("#st-others"), $("#st-others-grid"), {
  ownId: () => (live.want ? live.camId : null),
  isLiveHere: () => live.want && !!sound.node,
  onCount: (n) => {
    $("#st-others-title").textContent = n === 1 ? "Also live" : `Also live · ${n}`;
    $("#studio").classList.toggle("has-others", n > 0);
  },
  onOpen: (cam) => {
    if (!cam) return;
    try { localStorage.setItem("camemory.live", JSON.stringify({ mode: "single", focus: cam.id })); } catch {}
    history.pushState({}, "", "/");
    dispatchEvent(new PopStateEvent("popstate"));
  },
});

$("#fx-filter").replaceChildren(...FILTERS.map((f) => new Option(f.name, f.id)));
$("#fx-react").replaceChildren(...Object.entries(REACTIONS).map(([kind, r]) => {
  const b = document.createElement("button");
  b.type = "button";
  b.title = r.name;
  b.setAttribute("aria-label", r.name);
  b.textContent = r.icon;
  b.addEventListener("click", () => playReaction(kind));
  return b;
}));
$("#fx-backdrop").addEventListener("change", (e) => setFx({ backdrop: e.target.checked }));
$("#fx-frame").addEventListener("change", (e) => setFx({ frame: e.target.checked }));
$("#fx-portrait").addEventListener("change", (e) => setFx({ portrait: e.target.value }));
$("#fx-filter").addEventListener("change", (e) => setFx({ filter: e.target.value }));
$("#fx-off").addEventListener("click", () => setFx({ ...FX_DEFAULTS }));

const makeThumb = async (from) => {
  const c = document.createElement("canvas");
  c.width = Math.min(480, from.width);
  c.height = Math.round((c.width * from.height) / from.width);
  c.getContext("2d").drawImage(from, 0, 0, c.width, c.height);
  try {
    return await toBlob(c, "image/jpeg", 0.72);
  } finally {
    release(c);
  }
};

function flash() {
  const f = $("#flash");
  f.classList.remove("go");
  void f.offsetWidth;
  f.classList.add("go");
}

function setStatus(text) {
  statusText = text;
  renderStatus();
}

function notifyViewers(text, level = "info") {
  if (live.ws?.readyState === WebSocket.OPEN) live.ws.send(JSON.stringify({ type: "event", text, level }));
}

// ---------- Recent items (edit or delete right from Studio) ----------
let recentTimer = null;
function addRecent() {
  clearTimeout(recentTimer);
  recentTimer = setTimeout(refreshRecent, 300);
}

async function refreshRecent() {
  let items;
  try {
    ({ items } = await api("/api/media?limit=12"));
  } catch {
    return;
  }
  const strip = $("#recent-strip");
  strip.replaceChildren(...items.map((item) => {
    const tile = document.createElement("div");
    tile.className = "tile";
    tile.dataset.id = item.id;
    const open = document.createElement("a");
    open.href = `/edit/${item.id}`;
    open.dataset.link = "";
    open.className = "tile-open";
    open.title = "Edit";
    if (item.hasThumb || item.kind === "photo") {
      const img = new Image();
      img.loading = "lazy";
      img.src = `/api/media/${item.id}/${item.hasThumb ? "thumb" : "file"}`;
      img.alt = item.kind === "video" ? "Recording" : "Photo";
      open.append(img);
    } else {
      open.textContent = "Video";
    }
    if (item.kind === "video") {
      const b = document.createElement("span");
      b.className = "tile-badge";
      b.textContent = item.durationMs ? fmtDuration(item.durationMs) : "Video";
      open.append(b);
    }
    const del = document.createElement("button");
    del.className = "tile-del owner-only";
    del.type = "button";
    del.setAttribute("aria-label", "Delete");
    del.title = "Delete";
    del.textContent = "×";
    tile.append(open, del);
    return tile;
  }));
  $("#recent").hidden = items.length === 0;
}

(async () => {
  const c = document.createElement("canvas");
  c.width = c.height = 8;
  const b = await toBlob(c, "image/webp", 0.5);
  if (b?.type === "image/webp") frameType = "image/webp";
})();

// ---------- Camera ----------
// Microphone ids that mean "whatever the system uses" rather than one microphone: the
// unnamed, id-less entry browsers list before they're allowed the microphone, and
// Chrome's "default" and "communications" entries. "Default microphone" stands for them.
const SYSTEM_MIC = new Set(["", "default", "communications"]);

/** The microphone picked in the list (or saved, before the list is filled). */
const chosenMic = () => (sel.mic.options.length ? sel.mic.value : settings.micId ?? "");

async function listDevices(askedMic = chosenMic()) {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const cams = devices.filter((d) => d.kind === "videoinput");
  const mics = devices.filter((d) => d.kind === "audioinput" && !SYSTEM_MIC.has(d.deviceId));
  // Whatever can't be matched lands on the first option. For the microphone that's the
  // default one, never "No audio".
  const fill = (select, options, wanted) => {
    select.replaceChildren(...options.map(([v, t]) => new Option(t, v)));
    select.value = options.some(([v]) => v === wanted) ? wanted : options[0]?.[0] ?? "";
  };
  const camNow = stream?.getVideoTracks()[0]?.getSettings().deviceId;
  fill(sel.camera, cams.map((d, i) => [d.deviceId, d.label || `Camera ${i + 1}`]), camNow ?? settings.cameraId);

  // Show the microphone actually in use. Safari doesn't always report a matching id for it
  // (or any id), so try its name, then what was asked for. A failed microphone keeps the
  // choice, so the next start asks for it again instead of settling on "No audio".
  const track = stream?.getAudioTracks()[0];
  let mic = askedMic;
  if (track) {
    const id = track.getSettings().deviceId;
    const using = mics.find((d) => d.deviceId === id) ?? mics.find((d) => d.label && d.label === track.label);
    mic = using?.deviceId ?? (askedMic === "none" ? "" : askedMic);
  }
  fill(sel.mic, [
    ["", "Default microphone"],
    ...mics.map((d, i) => [d.deviceId, d.label || `Microphone ${i + 1}`]),
    ["none", "No audio"],
  ], mic);
}
navigator.mediaDevices?.addEventListener?.("devicechange", () => {
  if (stream) listDevices().catch(() => {});
});

// ---------- Keeping the camera going ----------
// iPadOS pauses the camera while Safari is in the background, in Split View or Slide Over,
// while Control Center is open, or when another app or tab takes it. The picture freezes
// until it comes back. This notices that, says so, nudges the video when the camera returns,
// and reopens the camera if the picture stays frozen.
const health = { last: -1, since: 0, kicked: false, reopens: 0, lastReopen: -Infinity, paused: false, pausedToast: false };

function kickVideos() {
  playSoon(source);
  playSoon(preview);
}

function cameraPaused(on) {
  if (health.paused === on) return;
  health.paused = on;
  if (on && !health.pausedToast && document.visibilityState === "visible") {
    health.pausedToast = true;
    toast("The camera is paused by the system (another app or tab, Split View or Control Center). It comes back by itself.", "error", 8000);
    notifyViewers("The camera is paused", "error");
  }
}

async function reopenCamera(why) {
  health.reopens++;
  health.lastReopen = performance.now();
  report("camera-reopen", why, { reopens: health.reopens, res: sel.res.value, fx: !!fx?.active, night: nightWanted, live: live.want });
  try {
    await startCamera();
    toast("The camera froze, so it was restarted", "ok", 4000);
  } catch {
    /* startCamera shows what went wrong */
  }
}

function checkCamera() {
  if (!stream || starting) return;
  noteAlive();
  const now = performance.now();
  const vt = stream.getVideoTracks()[0];
  if (source.currentTime !== health.last) {
    health.last = source.currentTime;
    health.since = now;
    health.kicked = false;
    if (vt && !vt.muted) cameraPaused(false);
    if (now - health.lastReopen > 60000) health.reopens = 0;
    return;
  }
  // In the background the camera is paused on purpose; start counting again on return.
  if (document.visibilityState !== "visible" || vt?.muted) {
    health.since = now;
    return;
  }
  const frozen = now - health.since;
  if (frozen > 1500 && !health.kicked) {
    health.kicked = true;
    kickVideos();
  } else if (frozen > 7000 && !rec && health.reopens < 3 && now - health.lastReopen > 15000) {
    reopenCamera(vt?.readyState === "ended" ? "ended" : "frozen");
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !stream) return;
  health.since = performance.now();
  kickVideos();
});

// When Safari on an iPad runs out of memory it kills the page and loads it again. While the
// camera is on, a note in sessionStorage (it survives that reload) says what was running;
// a clean exit removes it. Finding it on load means the page crashed: log it, and step a
// high resolution down to 720p so it doesn't happen again.
const ALIVE = "camemory.alive";
function noteAlive() {
  try {
    sessionStorage.setItem(ALIVE, JSON.stringify({ at: Date.now(), res: sel.res.value, fx: fx?.active ? { ...fxOpts } : null, night: nightWanted, live: live.want, rec: !!rec, }));
  } catch {}
}
addEventListener("pagehide", () => {
  try { sessionStorage.removeItem(ALIVE); } catch {}
});
let crashed = null;
try {
  crashed = JSON.parse(sessionStorage.getItem(ALIVE) ?? "null");
  sessionStorage.removeItem(ALIVE);
} catch {}

async function startCamera() {
  if (starting) return starting;
  starting = (async () => {
    const res = Number(sel.res.value) || 720;
    const camId = sel.camera.value || settings.cameraId;
    const micId = chosenMic();
    const video = {
      width: { ideal: Math.round((res * 16) / 9) },
      height: { ideal: res },
      frameRate: { ideal: 30 },
      ...(camId ? { deviceId: { ideal: camId } } : {}),
    };
    const audio = micId === "none" ? false : { echoCancellation: true, noiseSuppression: true, ...(micId ? { deviceId: { ideal: micId } } : {}) };
    $("#camera-title").textContent = "Starting camera…";
    $("#camera-start").hidden = true;
    if (!navigator.mediaDevices?.getUserMedia) {
      $("#camera-title").textContent = "Couldn't open the camera";
      $("#camera-msg").textContent = "This browser can't use the camera here. On an iPad or iPhone, open the site in Safari.";
      $("#camera-start").hidden = false;
      throw new Error("getUserMedia unavailable");
    }
    // iPad Safari only lets one page use the camera at a time: let go of ours before asking
    // again (switching camera or resolution), or the new request can fail or freeze.
    if (isApple && stream && !rec) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    // If the exact settings fail (some iPads refuse a size or frame rate, or a saved camera is
    // gone), fall back to simpler requests before giving up.
    const tries = [{ video, audio }, { video: { deviceId: video.deviceId ?? undefined }, audio }, { video: true, audio }];
    if (audio) tries.push({ video: true, audio: false });
    let next = null;
    let error = null;
    let micError = null;
    for (let i = 0; i < tries.length; i++) {
      const c = tries[i];
      try {
        next = await navigator.mediaDevices.getUserMedia(c);
        break;
      } catch (err) {
        error ??= err;
        if (c.audio) micError = err;
        if (err.name === "NotAllowedError" || err.name === "SecurityError") {
          // Blocking only the microphone refuses the whole request; still try the camera alone.
          if (!c.audio) break;
          i = tries.length - 2;
        }
      }
    }
    if (!next) {
      const e = error ?? new Error("No camera");
      report("camera-start", e, { res, tries: tries.length });
      $("#camera-title").textContent = "Couldn't open the camera";
      $("#camera-msg").textContent = e.name === "NotAllowedError"
        ? "Camera access was blocked. Allow it in the browser's site settings (on an iPad: Settings › Apps › Safari › Camera, or the aA menu › Website Settings), then try again."
        : e.name === "NotReadableError" || e.name === "AbortError"
          ? "The camera is busy. Close other apps or tabs that use it (FaceTime, another Studio tab), then try again."
          : e.name === "NotFoundError"
            ? "No camera was found."
            : `${e.message || e.name}`;
      $("#camera-start").hidden = false;
      $("#camera-start").textContent = "Try again";
      if (!stream) {
        preview.srcObject = source.srcObject = null;
        $("#camera-off").hidden = false;
        syncPipeline();
        updateUI();
      }
      throw e;
    }
    stream?.getTracks().forEach((t) => t.stop());
    stream = next;
    preview.srcObject = stream;
    source.srcObject = stream;
    await Promise.all([playSoon(preview), playSoon(source)]);
    const vt = stream.getVideoTracks()[0];
    vt.addEventListener("ended", () => {
      if (stream?.getVideoTracks()[0] !== vt) return;
      // iPadOS ends the camera when it takes it away for good; try to get it back once.
      if (document.visibilityState === "visible" && !rec && health.reopens < 3) return reopenCamera("ended");
      toast("The camera was disconnected", "error");
      if (rec) stopRecording();
      stream = null;
      syncPipeline();
      updateUI();
    });
    vt.addEventListener("mute", () => stream?.getVideoTracks()[0] === vt && cameraPaused(true));
    vt.addEventListener("unmute", () => {
      if (stream?.getVideoTracks()[0] !== vt) return;
      cameraPaused(false);
      kickVideos();
    });
    health.last = -1;
    health.since = performance.now();
    timers.set("health", 1000, checkCamera);
    $("#camera-off").hidden = true;
    night?.reset();
    if (audio && !stream.getAudioTracks().length) {
      const e = micError ?? new Error("No audio track");
      report("mic-start", e, { mic: SYSTEM_MIC.has(micId) ? "default" : "chosen" });
      toast(
        e.name === "NotAllowedError"
          ? "Microphone access is blocked, so the camera started without sound. Allow the microphone in the browser's site settings, then reload the page."
          : e.name === "NotReadableError" || e.name === "AbortError"
            ? "The microphone is busy (another app or tab has it), so the camera started without sound. Reload the page to try again."
            : `The microphone didn't start (${e.message || e.name}), so the camera started without sound. Reload the page to try again.`,
        "error",
        9000,
      );
    }
    await listDevices(micId);
    $("#cam-name").placeholder = defaultName();
    saveSettings();
    syncPipeline();
    sendMeta();
    syncSound();
    updateUI();
  })();
  try {
    await starting;
  } finally {
    starting = null;
  }
}

function stopCamera() {
  timers.clear("health");
  try { sessionStorage.removeItem(ALIVE); } catch {}
  cameraPaused(false);
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  preview.srcObject = null;
  source.srcObject = null;
  syncPipeline();
  $("#camera-off").hidden = false;
  $("#camera-title").textContent = "Camera is off";
  $("#camera-start").hidden = false;
  $("#camera-start").textContent = "Turn on camera";
}

// ---------- Photo ----------
async function capture(src = "manual") {
  if (!videoReady()) throw new Error("Camera isn't ready");
  flash();
  const full = drawTo(document.createElement("canvas"), Infinity);
  const [width, height] = [full.width, full.height];
  const [blob, thumb] = await Promise.all([toBlob(full, "image/jpeg", 0.92), makeThumb(full)]).finally(() => release(full));
  if (!blob || !thumb) throw new Error("Couldn't make the photo (the device may be low on memory)");
  const fd = new FormData();
  fd.append("file", blob, "photo.jpg");
  fd.append("thumb", thumb, "thumb.jpg");
  fd.append("width", width);
  fd.append("height", height);
  fd.append("source", src);
  const item = await api("/api/captures", { method: "POST", body: fd });
  addRecent(item);
  return item;
}

// ---------- Recording (uploaded to R2 in parts while recording) ----------
function pickMime(hasAudio) {
  const list = hasAudio
    ? ["video/mp4;codecs=avc1,mp4a.40.2", "video/mp4", "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"]
    : ["video/mp4;codecs=avc1", "video/mp4", "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
  return list.find((m) => MediaRecorder.isTypeSupported(m)) ?? "";
}

async function startRecording(src = "manual") {
  if (rec || !videoReady()) return;
  const hasAudio = stream.getAudioTracks().length > 0;
  const mimeType = pickMime(hasAudio);
  if (!mimeType) throw new Error("This browser can't record video");
  rec = { starting: true, startedAt: Date.now() };
  updateUI();
  try {
    // Record what Studio shows (effects and night mode included), so they can be
    // switched on and off while recording.
    const f = ensureFx();
    f.hold = true;
    f.render(nightActive() ? night.canvas : source);
    syncPipeline();
    const still = drawTo(document.createElement("canvas"), Infinity);
    const fd = new FormData();
    fd.append("mime", mimeType);
    fd.append("width", still.width);
    fd.append("height", still.height);
    fd.append("source", src);
    fd.append("thumb", await makeThumb(still), "thumb.jpg");
    release(still);
    const { id, partSize } = await api("/api/recordings", { method: "POST", body: fd });
    const canvasTrack = f.canvas.captureStream(30).getVideoTracks()[0];
    const recorder = new MediaRecorder(new MediaStream([canvasTrack, ...stream.getAudioTracks()]), {
      mimeType,
      videoBitsPerSecond: VIDEO_BITRATE[sel.res.value] ?? 2_500_000,
      audioBitsPerSecond: 128_000,
    });
    const upload = new PartUploader(id, partSize, renderStatus);
    recorder.ondataavailable = (e) => upload.push(e.data);
    recorder.onerror = (e) => {
      toast(`Recorder error: ${e.error?.message ?? "unknown"}`, "error");
      stopRecording();
    };
    recorder.start(1000);
    rec = { id, recorder, upload, startedAt: Date.now(), canvasTrack };
    timers.set("rec", 1000, () => updateUI());
    flash();
    updateUI();
    sendState();
  } catch (err) {
    rec = null;
    if (fx) fx.hold = false;
    syncPipeline();
    updateUI();
    throw err;
  }
}

async function stopRecording() {
  if (!rec || rec.starting || rec.stopping) return;
  const r = rec;
  r.stopping = true;
  await new Promise((res) => {
    if (r.recorder.state === "inactive") return res();
    r.recorder.addEventListener("stop", res, { once: true });
    r.recorder.stop();
  });
  r.canvasTrack?.stop();
  const durationMs = Date.now() - r.startedAt;
  rec = null;
  if (fx) fx.hold = false;
  syncPipeline();
  timers.clear("rec");
  updateUI();
  sendState();
  setStatus("Saving recording…");
  try {
    const item = await r.upload.finish(durationMs);
    if (item) {
      addRecent(item);
      toast(`Recording saved (${fmtDuration(durationMs)})`, "ok");
      notifyViewers("Recording saved to the library");
    }
  } catch (err) {
    if (err.item) addRecent(err.item);
    toast(`Some of the recording didn't upload: ${err.message}`, "error", 8000);
  } finally {
    setStatus("");
  }
}

// ---------- Live ----------
function defaultName() {
  const label = sel.camera.selectedOptions[0]?.text || stream?.getVideoTracks()[0]?.label || "";
  return label.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, "").replace(/^Device \d+$/, "").trim().slice(0, 40) || "Camera";
}
const cameraName = () => $("#cam-name").value.trim().slice(0, 40) || defaultName();

/** Stable id for this device + webcam, so a reload takes back the same spot on the Live page. */
async function cameraId() {
  let device = "";
  try {
    device = localStorage.getItem("camemory.device") ?? "";
    if (!device) localStorage.setItem("camemory.device", (device = crypto.randomUUID()));
  } catch {
    device = pageId;
  }
  const cam = stream?.getVideoTracks()[0]?.getSettings().deviceId ?? sel.camera.value ?? "";
  try {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${device}|${cam}`));
    return [...new Uint8Array(hash).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return device.replace(/[^0-9a-z]/g, "").slice(0, 16) || "main";
  }
}

function sendMeta() {
  if (live.ws?.readyState !== WebSocket.OPEN) return;
  const q = QUALITY[sel.quality.value] ?? QUALITY.standard;
  const w = Math.min(source.videoWidth || q.w, q.w);
  const h = source.videoWidth ? Math.round((w * source.videoHeight) / source.videoWidth) : null;
  const audio = sound.node ? { codec: "ima-adpcm", rate: sound.rate } : null;
  live.ws.send(JSON.stringify({ type: "meta", meta: { mime: frameType, width: w, height: h, fps: q.fps, audio, name: cameraName() } }));
}

// ---------- Live sound ----------
// The mic is encoded on the audio thread (mic-worklet.js) and sent over the same
// WebSocket as the frames. Viewers only receive it after they turn sound on.
const sound = { ctx: null, ready: null, node: null, src: null, duck: null, sink: null, track: null, rate: 0, level: 0, queue: Promise.resolve() };

/** Creates or resumes the AudioContext. Call from a click so the browser lets it run. */
function primeAudio() {
  if (!sound.ctx) {
    try {
      sound.ctx = new AudioContext();
    } catch {
      return;
    }
    sound.ready = sound.ctx.audioWorklet.addModule("/js/mic-worklet.js");
    sound.ctx.addEventListener("statechange", () => updateUI());
  }
  if (sound.ctx.state !== "running") sound.ctx.resume().catch(() => {});
}

function wantSound() {
  return live.ws?.readyState === WebSocket.OPEN && $("#chk-sound").checked && !!stream?.getAudioTracks()[0];
}

function teardownSound() {
  if (!sound.node) return;
  sound.node.port.onmessage = null;
  sound.node.port.postMessage("stop");
  for (const n of [sound.src, sound.duck, sound.node, sound.sink]) n.disconnect();
  Object.assign(sound, { node: null, src: null, duck: null, sink: null, track: null, rate: 0, level: 0 });
}

async function applySound() {
  const track = wantSound() ? stream.getAudioTracks()[0] : null;
  const rate = (QUALITY[sel.quality.value] ?? QUALITY.standard).audio;
  if (track && sound.track === track && sound.rate === rate) return;
  const had = !!sound.node;
  teardownSound();
  if (!track) {
    // Stay running while live: viewers' voices play through it.
    if (sound.ctx?.state === "running" && !live.want) sound.ctx.suspend().catch(() => {});
    if (had) sendMeta();
    updateUI();
    return;
  }
  primeAudio();
  if (!sound.ctx) throw new Error("this browser can't process audio");
  await sound.ready;
  if (!wantSound() || stream.getAudioTracks()[0] !== track) return applySound();
  const node = new AudioWorkletNode(sound.ctx, "mic-encoder", {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    processorOptions: { rate, packetMs: 60 },
  });
  node.port.onmessage = ({ data }) => {
    const ws = live.ws;
    if (ws?.readyState === WebSocket.OPEN && ws.bufferedAmount < 2_000_000) {
      ws.send(data.packet);
      live.bytes += data.packet.byteLength;
    }
    sound.level = Math.max(data.peak, sound.level * 0.75);
    const db = sound.level > 0 ? 20 * Math.log10(sound.level) : -100;
    $("#st-sound").style.setProperty("--level", String(Math.max(0, Math.min(1, (db + 54) / 54))));
  };
  const src = sound.ctx.createMediaStreamSource(new MediaStream([track]));
  // Turned down while a viewer's voice plays on the speakers, so it isn't sent back out.
  const duck = sound.ctx.createGain();
  // The encoder has to be connected to the speakers to run, so route it through silence.
  const sink = sound.ctx.createGain();
  sink.gain.value = 0;
  src.connect(duck);
  duck.connect(node);
  node.connect(sink);
  sink.connect(sound.ctx.destination);
  Object.assign(sound, { node, src, duck, sink, track, rate });
  if (sound.ctx.state !== "running") sound.ctx.resume().catch(() => {});
  sendMeta();
  updateUI();
}

function syncSound() {
  sound.queue = sound.queue.then(applySound).catch((err) => {
    teardownSound();
    toast(`Live sound isn't working: ${err.message}`, "error", 6000);
    updateUI();
  });
  return sound.queue;
}

// ---------- Talk back (viewers' voices on this computer's speakers) ----------
const talkback = { out: null, players: new Map(), voices: new Map(), until: 0, ducked: false };

function duckMic(on) {
  if (talkback.ducked === on) return;
  talkback.ducked = on;
  const g = sound.duck?.gain;
  if (g) g.setTargetAtTime(on ? 0.25 : 1, sound.ctx.currentTime, on ? 0.02 : 0.25);
  if (on) {
    timers.set("duck", 100, () => {
      if (!sound.ctx || sound.ctx.currentTime > talkback.until + 0.35) {
        timers.clear("duck");
        duckMic(false);
      }
    });
  }
}

function playTalk(buf) {
  if (!$("#chk-talk").checked) return;
  if (!sound.ctx) primeAudio();
  const ctx = sound.ctx;
  if (!ctx) return;
  if (ctx.state !== "running") {
    ctx.resume().catch(() => {});
    return;
  }
  if (!talkback.out) {
    talkback.out = ctx.createGain();
    talkback.out.connect(ctx.destination);
  }
  talkback.out.gain.value = Number($("#talk-vol").value) / 100;
  const id = packetTag(buf);
  let p = talkback.players.get(id);
  if (!p) talkback.players.set(id, (p = new PacketPlayer(ctx, talkback.out, { min: 0.12, max: 0.5 })));
  const end = p.play(buf);
  if (end) {
    talkback.until = Math.max(talkback.until, end);
    duckMic(true);
  }
}

function renderTalkChip() {
  const chip = $("#st-talk");
  const n = talkback.voices.size;
  chip.hidden = !n;
  if (!n) return;
  const blocked = sound.ctx?.state !== "running";
  const who = n > 1 ? `${n} people talking` : [...talkback.voices.values()][0].owner ? "Owner talking" : "Viewer talking";
  chip.classList.toggle("paused", blocked);
  chip.textContent = blocked ? `${who} · click to hear` : who;
}

// The browser may pause audio until the page is clicked again (e.g. after sleep).
document.addEventListener("pointerdown", () => {
  if ((sound.node || talkback.voices.size || live.want) && sound.ctx && sound.ctx.state !== "running") sound.ctx.resume().catch(() => {});
});

function sendState() {
  if (live.ws?.readyState !== WebSocket.OPEN) return;
  live.ws.send(JSON.stringify({
    type: "state",
    state: {
      recording: !!rec && !rec.starting, recStartedAt: rec?.startedAt ?? null, timelapse: tlSeconds || null, night: nightWanted,
      talk: $("#chk-talk").checked, reactions: $("#chk-react").checked,
    },
  }));
}

async function sendFrame() {
  const ws = live.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN || live.encoding || !videoReady()) return;
  if (ws.bufferedAmount > 1_000_000) return; // uplink is behind: drop this frame
  live.encoding = true;
  try {
    const q = QUALITY[sel.quality.value] ?? QUALITY.standard;
    const blob = await toBlob(drawTo(live.canvas, q.w), frameType, q.q);
    if (blob && ws.readyState === WebSocket.OPEN) {
      ws.send(blob);
      live.frames++;
      live.bytes += blob.size;
    }
  } finally {
    live.encoding = false;
  }
}

function startFrameTimer() {
  const q = QUALITY[sel.quality.value] ?? QUALITY.standard;
  timers.set("frame", Math.round(1000 / q.fps), sendFrame);
}

function connectLive() {
  clearTimeout(live.retryTimer);
  const ws = new WebSocket(wsUrl(`/api/live/ws?role=broadcaster&cam=${live.camId ?? "main"}`));
  ws.binaryType = "arraybuffer";
  live.ws = ws;
  let opened = false;
  ws.onopen = () => {
    opened = true;
    live.retry = 0;
    sendMeta();
    sendState();
    syncSound();
    startFrameTimer();
    timers.set("live-stats", 1000, renderStats);
    updateUI();
  };
  ws.onmessage = (e) => {
    if (typeof e.data !== "string") {
      if (e.data.byteLength > 16 && new Uint8Array(e.data, 0, 1)[0] === TALK_PACKET) playTalk(e.data);
      return;
    }
    const msg = JSON.parse(e.data);
    if (msg.type === "viewers") {
      live.viewers = msg.count;
      live.total = msg.total ?? msg.count;
      live.cameras = msg.cameras ?? 1;
      updateUI();
    } else if (msg.type === "command") {
      handleCommand(msg.cmd);
    } else if (msg.type === "talk") {
      if (msg.on) talkback.voices.set(msg.voice, { owner: !!msg.owner });
      else {
        talkback.voices.delete(msg.voice);
        talkback.players.delete(msg.voice);
      }
      renderTalkChip();
    } else if (msg.type === "react") {
      if ($("#chk-react").checked) playReaction(msg.kind);
    } else if (msg.type === "replaced") {
      live.want = false;
    }
  };
  ws.onclose = (e) => {
    if (live.ws !== ws) return;
    live.ws = null;
    timers.clear("frame");
    timers.clear("live-stats");
    talkback.voices.clear();
    renderTalkChip();
    if (e.code === 4000) {
      live.want = false;
      toast("Another Studio window on this device took over this camera's live stream", "error", 6000);
    } else if (e.code === 4002) {
      live.want = false;
      toast(e.reason || "Too many cameras are live", "error", 6000);
    }
    // Signed out (passwords changed)? api() then shows the sign-in screen. Studio keeps
    // retrying in the background and goes live again once you sign back in.
    // Refused, or the account was signed out or removed: the app checks who we are now.
    if (!opened || e.code === 4001) dispatchEvent(new Event("unauthorized"));
    if (live.want) {
      setStatus("Live connection lost, reconnecting…");
      live.retryTimer = setTimeout(connectLive, Math.min(15000, 1000 * 2 ** live.retry++));
    }
    syncSound();
    updateUI();
  };
}

async function goLive() {
  // Audio starts from this click: the mic for the stream, and the speakers for talk-back.
  primeAudio();
  live.want = true;
  updateUI();
  live.camId = await cameraId();
  if (live.want) connectLive();
  others.refresh();
  updateUI();
}

function stopLive() {
  live.want = false;
  clearTimeout(live.retryTimer);
  const ws = live.ws;
  live.ws = null;
  timers.clear("frame");
  timers.clear("live-stats");
  ws?.close(1000, "stopped");
  live.viewers = 0;
  talkback.voices.clear();
  syncSound();
  others.refresh();
  updateUI();
}

async function handleCommand(cmd) {
  try {
    if (cmd === "snapshot") {
      await capture("remote");
      notifyViewers("Photo saved to the library");
    } else if (cmd === "record-start") {
      await startRecording("remote");
      notifyViewers("Recording started");
    } else if (cmd === "record-stop") {
      await stopRecording();
    } else if (cmd === "night-on" || cmd === "night-off") {
      setNight(cmd === "night-on");
      notifyViewers(nightWanted ? "Night mode on" : "Night mode off");
    }
  } catch (err) {
    notifyViewers(`Camera couldn't do that: ${err.message}`, "error");
  }
}

// ---------- Timelapse ----------
function setTimelapse(seconds) {
  tlSeconds = seconds;
  tlFailures = 0;
  timers.clear("tl");
  if (seconds > 0) {
    timers.set("tl", seconds * 1000, async () => {
      try {
        await capture("timelapse");
        tlFailures = 0;
      } catch (err) {
        if (tlFailures++ === 0) toast(`Timelapse photo failed: ${err.message}`, "error");
      }
    });
  }
  sendState();
  updateUI();
}

// ---------- Wake lock ----------
async function syncWakeLock() {
  const want = $("#chk-awake").checked && isBusy() && document.visibilityState === "visible";
  if (want && !wakeLock && "wakeLock" in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => (wakeLock = null));
    } catch {}
  } else if (!want && wakeLock) {
    wakeLock.release().catch(() => {});
    wakeLock = null;
  }
}
document.addEventListener("visibilitychange", syncWakeLock);

// ---------- UI ----------
function renderStats() {
  const el = $("#st-stats");
  el.hidden = !live.ws;
  el.textContent = `${live.frames} fps · ${Math.round((live.bytes * 8) / 1000)} kbps`;
  live.frames = 0;
  live.bytes = 0;
}

function renderStatus() {
  let text = statusText;
  if (rec?.upload) {
    const u = rec.upload;
    text = u.failing
      ? `Recording · can't reach the server, retrying · ${fmtBytes(u.pending)} waiting to upload`
      : `Recording · ${fmtBytes(u.uploaded)} saved to the cloud${u.pending ? ` · ${fmtBytes(u.pending)} buffered` : ""}`;
  }
  $("#st-status").textContent = text;
}

function updateUI() {
  const ready = videoReady() || (!!stream && !starting);
  const isLive = !!live.ws && live.ws.readyState === WebSocket.OPEN;
  $("#btn-snap").disabled = !ready;
  $("#btn-rec").disabled = !ready || !!rec?.starting || !!rec?.stopping;
  $("#btn-rec").classList.toggle("on", !!rec);
  $("#btn-rec .label").textContent = rec ? "Stop" : "Record";
  $("#btn-live").disabled = !ready && !live.want;
  $("#btn-live").classList.toggle("on", live.want);
  $("#btn-live .label").textContent = live.want ? (isLive ? "End live" : "Connecting…") : "Go live";

  $("#st-live").hidden = !isLive;
  $("#st-viewers").hidden = !isLive;
  $("#st-viewers").textContent = live.cameras > 1 ? `${live.viewers} watching · ${live.cameras} cameras live` : `${live.viewers} watching`;
  $("#st-rec").hidden = !rec || rec.starting;
  if (rec && !rec.starting) $("#st-rec").textContent = `Rec ${fmtDuration(Date.now() - rec.startedAt)}`;
  const sending = isLive && !!sound.node;
  $("#st-sound").hidden = !sending;
  $("#st-sound").classList.toggle("paused", sending && sound.ctx?.state !== "running");
  $("#st-sound .label").textContent = sending && sound.ctx?.state !== "running" ? "Sound paused · click to resume" : "Sound";
  $("#st-tl").hidden = !tlSeconds;
  renderNightChip();
  renderFxChip();
  renderTalkChip();
  $("#st-tl").textContent = `Timelapse · every ${sel.tl.selectedOptions[0]?.text ?? ""}`;
  if (!live.ws) $("#st-stats").hidden = true;
  $("#talk-opts").hidden = !$("#chk-talk").checked;
  $("#fx-off").disabled = !fx?.effects;

  for (const s of [sel.camera, sel.mic, sel.res]) s.disabled = !!rec;
  if (isLive && statusText.startsWith("Live connection")) statusText = "";
  renderStatus();
  syncWakeLock();
  announce();
  renderDock();
}

// ---------- Events ----------
$("#camera-start").addEventListener("click", () => startCamera().catch(() => {}));

$("#btn-snap").addEventListener("click", async () => {
  try {
    await capture("manual");
    toast("Photo saved", "ok", 1800);
  } catch (err) {
    toast(`Couldn't save photo: ${err.message}`, "error");
  }
});

$("#btn-rec").addEventListener("click", async () => {
  try {
    if (rec) await stopRecording();
    else await startRecording("manual");
  } catch (err) {
    toast(`Couldn't start recording: ${err.message}`, "error");
  }
});

$("#btn-live").addEventListener("click", () => (live.want ? stopLive() : goLive()));

for (const s of [sel.camera, sel.mic, sel.res]) {
  s.addEventListener("change", () => {
    saveSettings();
    if (stream && !rec) startCamera().catch(() => {});
  });
}
sel.quality.addEventListener("change", () => {
  saveSettings();
  if (live.ws?.readyState === WebSocket.OPEN) {
    sendMeta();
    startFrameTimer();
    syncSound();
  }
});
$("#chk-sound").addEventListener("change", (e) => {
  saveSettings();
  if (e.target.checked && live.want && stream?.getAudioTracks()[0]) primeAudio();
  syncSound();
});
for (const id of ["#chk-talk", "#chk-react"]) {
  $(id).addEventListener("change", () => {
    saveSettings();
    if ($("#chk-talk").checked && live.want) primeAudio();
    sendState();
    updateUI();
  });
}
$("#talk-vol").addEventListener("input", () => {
  if (talkback.out) talkback.out.gain.value = Number($("#talk-vol").value) / 100;
  saveSettings();
});
$("#cam-name").addEventListener("input", () => ($("#st-name .label").textContent = cameraName()));
$("#cam-name").addEventListener("change", () => {
  saveSettings();
  sendMeta();
});
sel.tl.addEventListener("change", () => setTimelapse(Number(sel.tl.value)));
$("#chk-mirror").addEventListener("change", (e) => {
  for (const el of mirrored) el.classList.toggle("mirror", e.target.checked);
  saveSettings();
});
$("#chk-night").addEventListener("change", (e) => setNight(e.target.checked));
for (const id of ["#night-bright", "#night-noise", "#night-look"]) {
  $(id).addEventListener("input", () => {
    night?.set(nightOptions());
    saveSettings();
  });
}
if (settings.night) setNight(true);
renderFxPanel();
if (Object.entries(FX_DEFAULTS).some(([k, v]) => fxOpts[k] !== v)) setFx({});
$("#chk-awake").addEventListener("change", () => {
  saveSettings();
  syncWakeLock();
});
$("#st-talk").addEventListener("click", () => primeAudio());
$("#recent-strip").addEventListener("click", async (e) => {
  const del = e.target.closest(".tile-del");
  if (!del) return;
  const tile = del.closest(".tile");
  if (!confirm("Delete this from the library? This can't be undone.")) return;
  try {
    await api(`/api/media/${tile.dataset.id}`, { method: "DELETE" });
    tile.remove();
    toast("Deleted", "ok", 1500);
    refreshRecent();
  } catch (err) {
    toast(`Couldn't delete: ${err.message}`, "error");
  }
});

// ---------- View lifecycle ----------
function afterCrash() {
  if (!crashed) return;
  const c = crashed;
  crashed = null;
  report("page-crash", "Studio was reloaded by the browser", c);
  if (Number(c.res) > 720) {
    sel.res.value = "720";
    saveSettings();
    toast("Studio stopped unexpectedly (the device ran low on memory), so the camera is now 720p.", "error", 9000);
  } else {
    toast("Studio stopped unexpectedly and was reloaded.", "error", 6000);
  }
}

export async function enter({ role = "guest", name = null } = {}) {
  // Studio is for approved accounts (and the owner); everyone else gets a sign-up card.
  const allowed = role === "owner" || role === "member";
  $("#studio-gate").hidden = allowed;
  $("#studio").hidden = !allowed;
  if (!allowed) {
    $("#gate-title").textContent = role === "pending" ? "Waiting for approval" : "Get your own box";
    $("#gate-text").textContent = role === "pending"
      ? `Thanks${name ? `, ${name}` : ""}! The owner needs to approve your account before you can go live here. This page opens by itself once they do. You can watch Live meanwhile.`
      : "Studio is where people go live with their own camera, effects and all. Create an account and the owner will let you in.";
    return;
  }
  afterCrash();
  updateUI();
  refreshRecent();
  others.start();
  if (stream || starting) return;
  let granted = false;
  try {
    granted = (await navigator.permissions.query({ name: "camera" })).state === "granted";
  } catch {}
  if (granted) startCamera().catch(() => {});
  else {
    $("#camera-title").textContent = "Camera is off";
    $("#camera-start").hidden = false;
  }
}

export function leave() {
  // Keep the camera, live stream, recording and timelapse running in the background;
  // only stop watching the others.
  others.stop();
  showPane(null);
}

/** True while this tab is the live camera. */
export function isLive() {
  return live.want;
}

export function isBusy() {
  return live.want || !!rec || tlSeconds > 0;
}

export function shutdown() {
  if (rec) stopRecording();
  stopLive();
  sel.tl.value = "0";
  setTimelapse(0);
  stopCamera();
}

