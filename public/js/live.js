import { $, api, toast, wsUrl, fmtDuration } from "./util.js";
import { PacketPlayer, packetTag, AUDIO_PACKET, FRAME_PACKET, TALK_PACKET } from "./audio-net.js";

// Live page: shows every camera that's live (one big, or all of them in a grid), plays
// the sound of the one you're focused on, and lets you talk back to it and send reactions.

const canvas = $("#live-canvas");
const ctx = canvas.getContext("2d");
const stage = $("#live-stage");
// Fullscreen takes the picture and the bar under it, so the buttons stay off the picture.
const wrap = $("#live-wrap");
const grid = $("#live-grid");

export const REACTION_BUTTONS = [
  ["hearts", "❤️", "Hearts"], ["thumbs", "👍", "Thumbs up"], ["confetti", "🎉", "Confetti"], ["balloons", "🎈", "Balloons"],
  ["fireworks", "🎆", "Fireworks"], ["lasers", "🔦", "Lasers"], ["rain", "🌧️", "Rain"], ["snow", "❄️", "Snow"],
];

let ws = null;
let active = false;
let retry = 0;
let retryTimer = null;
let pingTimer = null;
let statsTimer = null;
let status = { live: false, cams: [] };
let audioBytes = 0;
let lastWatch = "";

/** Per camera: its newest frame and tile. */
const cams = new Map();

const prefs = (() => {
  try { return JSON.parse(localStorage.getItem("camemory.live") ?? "{}"); } catch { return {}; }
})();
let mode = prefs.mode === "single" ? "single" : "grid";
let focusId = prefs.focus ?? null; // camera id the viewer picked
let focus = null; // its slot
function savePrefs() {
  try { localStorage.setItem("camemory.live", JSON.stringify({ mode, focus: focusId })); } catch {}
}

const camList = () => status.cams ?? [];
const camInfo = (slot) => camList().find((c) => c.slot === slot) ?? null;
const camName = (c) => (typeof c?.meta?.name === "string" && c.meta.name.trim()) || `Camera ${(c?.slot ?? 0) + 1}`;
const isMulti = () => camList().length > 1;
const gridOn = () => isMulti() && mode === "grid";

function cam(slot) {
  let c = cams.get(slot);
  if (!c) {
    c = { slot, bmp: null, frames: 0, bytes: 0, lastFrameAt: 0, tile: null, tileCanvas: null };
    cams.set(slot, c);
  }
  return c;
}

function resolveFocus() {
  const list = camList();
  const pick = list.find((c) => c.id === focusId) ?? list.find((c) => c.slot === focus) ?? list[0] ?? null;
  const before = focus;
  focus = pick?.slot ?? null;
  if (before !== focus) sound.player?.reset();
}

function setView(nextMode, slot = focus) {
  mode = nextMode;
  const info = camInfo(slot);
  if (info) {
    focus = info.slot;
    focusId = info.id;
  }
  savePrefs();
  sound.player?.reset();
  if (talk.on || talk.want) send({ type: "talk", on: true, cam: focus });
  render();
  paintAll();
}

// ---------- Sound ----------
const sound = {
  want: (() => { try { return localStorage.getItem("camemory.sound") === "1"; } catch { return false; } })(),
  ctx: null,
  out: null, // camera sound (ducked while you talk)
  voices: null, // other people talking
  player: null,
  talkers: new Map(),
  allowLocal: false, // play even though this computer is the camera (headphones)
};
// Set when this computer is the camera (Studio is live in this browser): playing the
// sound here would feed it straight back into the microphone.
let localCamera = false;
const localStudios = new Set();
const channel = "BroadcastChannel" in self ? new BroadcastChannel("camemory") : null;
if (channel) {
  channel.onmessage = (e) => {
    if (e.data?.type !== "studio") return;
    if (e.data.live) localStudios.add(e.data.id);
    else localStudios.delete(e.data.id);
    localCamera = localStudios.size > 0;
    render();
  };
}

function ensureAudio() {
  if (!sound.ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    // iPhone: play even when the ring/silent switch is on silent.
    try { if (navigator.audioSession && !talk.stream) navigator.audioSession.type = "playback"; } catch {}
    sound.ctx = new AC({ latencyHint: "playback" });
    sound.out = sound.ctx.createGain();
    sound.out.connect(sound.ctx.destination);
    sound.voices = sound.ctx.createGain();
    sound.voices.connect(sound.ctx.destination);
    sound.player = new PacketPlayer(sound.ctx, sound.out);
    sound.ctx.addEventListener("statechange", () => render());
  }
  if (sound.ctx.state !== "running") sound.ctx.resume().then(() => render(), () => {});
}

const hearing = () => sound.want && !(localCamera && !sound.allowLocal);

function setSound(on) {
  sound.want = on;
  try { localStorage.setItem("camemory.sound", on ? "1" : "0"); } catch {}
  sound.player?.reset();
  if (on) ensureAudio();
  else if (sound.ctx?.state === "running" && !talk.stream) sound.ctx.suspend().catch(() => {});
  render();
}

/** Why the focused camera's sound can't be played right now, if it can't. */
function soundProblem() {
  const info = camInfo(focus);
  if (!info) return { label: "No sound", text: "The camera is offline." };
  if (info.meta && !("audio" in info.meta)) {
    return { label: "Reload Studio", text: "The camera computer is running an older version of Studio. Reload the Studio page there to send sound." };
  }
  if (!info.meta?.audio) {
    return { label: "No sound", text: `${camName(info)} isn't sending sound. In Studio, pick a microphone and check that Include sound is on.` };
  }
  if (localCamera && !sound.allowLocal) {
    return { label: "Muted here", text: "This computer is the camera, so playing its sound here will echo. Tap again to play it anyway (use headphones).", local: true };
  }
  return null;
}

function renderSound() {
  const btn = $("#live-sound");
  const problem = soundProblem();
  btn.hidden = !camInfo(focus);
  let label;
  if (problem) label = problem.label;
  else if (!sound.want) label = "Sound off";
  else if (sound.ctx?.state !== "running") label = "Tap for sound";
  else label = "Sound on";
  btn.classList.toggle("unavailable", !!problem);
  btn.classList.toggle("on", label === "Sound on");
  btn.classList.toggle("waiting", label === "Tap for sound");
  btn.setAttribute("aria-pressed", String(label === "Sound on"));
  btn.setAttribute("aria-label", label);
  btn.title = problem?.text ?? label;
  btn.querySelector(".label").textContent = label;
}

function playCameraAudio(buf) {
  audioBytes += buf.byteLength;
  if (!hearing() || packetTag(buf) !== focus || !sound.player) return;
  sound.player.play(buf);
}

function playVoice(buf) {
  if (!hearing() || !sound.ctx) return;
  const id = packetTag(buf);
  let p = sound.talkers.get(id);
  if (!p) sound.talkers.set(id, (p = new PacketPlayer(sound.ctx, sound.voices, { min: 0.15, max: 0.6 })));
  p.play(buf);
}

const hints = new Map();
/** Shows `problem`; a second tap on the same "this computer is the camera" hint overrides it. */
function hintOrOverride(key, problem) {
  if (problem.local && hints.get(key) === problem.text) {
    hints.delete(key);
    return true;
  }
  toast(problem.text, "error", 6000);
  hints.set(key, problem.text);
  return false;
}

$("#live-sound").addEventListener("click", () => {
  const problem = soundProblem();
  if (problem) {
    if (hintOrOverride("sound", problem)) {
      sound.allowLocal = true;
      setSound(true);
    }
    return;
  }
  hints.delete("sound");
  if (!sound.want) setSound(true);
  else if (sound.ctx?.state !== "running") ensureAudio();
  else setSound(false);
});
// Browsers only start audio after a tap or key press on the page.
for (const ev of ["pointerdown", "keydown"]) {
  document.addEventListener(ev, () => {
    if (active && (sound.want || talk.stream) && sound.ctx?.state !== "running") ensureAudio();
  });
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && active && sound.want && sound.ctx) {
    sound.player.reset();
    ensureAudio();
  }
});

// ---------- Talk back ----------
// Your voice goes to the camera you're focused on (out of its speakers) and to
// everyone else listening to it. Tap Talk to start and stop, or hold Space.
const talk = { want: false, on: false, ptt: false, starting: null, stream: null, node: null, src: null, sink: null, ready: null, level: 0, allowLocal: false };

function talkProblem() {
  const info = camInfo(focus);
  if (!info) return { text: "The camera is offline." };
  const t = info.state?.talk;
  if (t === undefined) return { text: "The camera computer is running an older version of Studio. Reload Studio there so it can hear you." };
  if (t !== true) return { text: `${camName(info)} has talk-back turned off. The owner can turn it on in Studio under Live stream.` };
  if (!navigator.mediaDevices?.getUserMedia) return { text: "This browser can't use the microphone here." };
  if (localCamera && !talk.allowLocal) {
    return { local: true, text: "This computer is the camera, so your voice would come out of its own speakers. Tap again to talk anyway." };
  }
  return null;
}

function duck(on) {
  if (!sound.out || !sound.ctx) return;
  sound.out.gain.setTargetAtTime(on ? 0.3 : 1, sound.ctx.currentTime, on ? 0.04 : 0.25);
}

function teardownTalk() {
  if (talk.node) {
    talk.node.port.onmessage = null;
    talk.node.port.postMessage("stop");
    for (const n of [talk.src, talk.node, talk.sink]) n.disconnect();
  }
  talk.stream?.getTracks().forEach((t) => t.stop());
  Object.assign(talk, { on: false, stream: null, node: null, src: null, sink: null, level: 0 });
  try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch {}
  duck(false);
  renderTalk();
}

async function startTalk() {
  if (talk.want) return;
  talk.want = true;
  renderTalk();
  talk.starting = (async () => {
    ensureAudio();
    const actx = sound.ctx;
    if (!actx?.audioWorklet) throw new Error("this browser can't process audio");
    try { if (navigator.audioSession) navigator.audioSession.type = "play-and-record"; } catch {}
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (!talk.want) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    talk.ready ??= actx.audioWorklet.addModule("/js/mic-worklet.js");
    await talk.ready;
    if (actx.state !== "running") await actx.resume().catch(() => {});
    if (!talk.want) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    const node = new AudioWorkletNode(actx, "mic-encoder", {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      processorOptions: { rate: 16000, packetMs: 60 },
    });
    node.port.onmessage = ({ data }) => {
      if (talk.on && ws?.readyState === WebSocket.OPEN && ws.bufferedAmount < 256_000) ws.send(data.packet);
      talk.level = Math.max(data.peak, talk.level * 0.7);
      const db = talk.level > 0 ? 20 * Math.log10(talk.level) : -100;
      $("#live-talk").style.setProperty("--level", String(Math.max(0, Math.min(1, (db + 54) / 54))));
    };
    const src = actx.createMediaStreamSource(stream);
    // The encoder has to be connected to the speakers to run, so route it through silence.
    const sink = actx.createGain();
    sink.gain.value = 0;
    src.connect(node);
    node.connect(sink);
    sink.connect(actx.destination);
    Object.assign(talk, { stream, node, src, sink });
    stream.getAudioTracks()[0]?.addEventListener("ended", () => stopTalk());
    send({ type: "talk", on: true, cam: focus });
  })();
  try {
    await talk.starting;
  } catch (err) {
    talk.want = false;
    teardownTalk();
    toast(err.name === "NotAllowedError"
      ? "Microphone access was blocked. Allow it in the browser's site settings to talk."
      : `Couldn't start the microphone: ${err.message || err.name}`, "error", 6000);
  } finally {
    talk.starting = null;
    renderTalk();
  }
}

function stopTalk() {
  if (!talk.want && !talk.stream) return;
  talk.want = false;
  talk.ptt = false;
  send({ type: "talk", on: false });
  teardownTalk();
}

function renderTalk() {
  const btn = $("#live-talk");
  const info = camInfo(focus);
  btn.hidden = !info;
  const problem = talkProblem();
  const label = talk.on ? "Talking" : talk.want ? "Starting…" : "Talk";
  btn.classList.toggle("on", talk.on);
  btn.classList.toggle("unavailable", !!problem && !talk.want);
  btn.setAttribute("aria-pressed", String(talk.want));
  btn.title = talk.want ? "Tap to stop talking" : problem?.text ?? `Talk to ${info ? camName(info) : "the camera"} (tap, or hold Space)`;
  btn.querySelector(".label").textContent = label;
}

$("#live-talk").addEventListener("click", () => {
  if (talk.want) return stopTalk();
  const problem = talkProblem();
  if (problem) {
    if (!hintOrOverride("talk", problem)) return;
    talk.allowLocal = true;
  }
  hints.delete("talk");
  startTalk();
});

// Space on a focused button presses that button, so it isn't push-to-talk there.
const typing = (e) => /^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(e.target.tagName) || e.target.isContentEditable;
document.addEventListener("keydown", (e) => {
  if (!active || e.code !== "Space" || e.repeat || typing(e) || $("#view-live").hidden) return;
  e.preventDefault();
  if (talk.want || talkProblem()) return;
  talk.ptt = true;
  startTalk();
});
document.addEventListener("keyup", (e) => {
  if (e.code === "Space" && talk.ptt) stopTalk();
});

// ---------- Reactions ----------
{
  const tray = $("#live-react-tray");
  tray.replaceChildren(...REACTION_BUTTONS.map(([kind, icon, name]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "glass";
    b.dataset.kind = kind;
    b.title = name;
    b.setAttribute("aria-label", name);
    b.textContent = icon;
    return b;
  }));
  tray.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-kind]");
    if (!b) return;
    send({ type: "react", kind: b.dataset.kind, cam: focus });
    b.classList.remove("sent");
    void b.offsetWidth;
    b.classList.add("sent");
  });
  $("#live-react").addEventListener("click", () => {
    tray.hidden = !tray.hidden;
    $("#live-react").setAttribute("aria-expanded", String(!tray.hidden));
  });
  document.addEventListener("pointerdown", (e) => {
    if (!tray.hidden && !e.target.closest("#live-react-tray, #live-react")) {
      tray.hidden = true;
      $("#live-react").setAttribute("aria-expanded", "false");
    }
  });
}

// ---------- Frames ----------

/** The canvas a camera's frames go to right now, if it's on screen. */
function targetCanvas(slot) {
  if (gridOn()) return cams.get(slot)?.tileCanvas ?? null;
  return slot === focus ? canvas : null;
}

function paint(slot) {
  const c = cams.get(slot);
  const target = targetCanvas(slot);
  if (!c?.bmp || !target) return;
  if (target.width !== c.bmp.width || target.height !== c.bmp.height) {
    target.width = c.bmp.width;
    target.height = c.bmp.height;
    // On a phone the picture area takes the video's shape (no black bands).
    if (target === canvas) stage.style.setProperty("--ar", `${c.bmp.width} / ${c.bmp.height}`);
  }
  target.getContext("2d").drawImage(c.bmp, 0, 0);
}

function paintAll() {
  for (const slot of cams.keys()) paint(slot);
}

async function drawFrame(slot, data) {
  const c = cam(slot);
  try {
    const mime = camInfo(slot)?.meta?.mime ?? "image/jpeg";
    const bmp = await createImageBitmap(new Blob([data], { type: mime }));
    c.bmp?.close?.();
    c.bmp = bmp;
    paint(slot);
    c.frames++;
    c.bytes += data.byteLength;
    const first = !c.lastFrameAt;
    c.lastFrameAt = Date.now();
    if (first) render();
  } catch {
    /* skip undecodable frame */
  } finally {
    if (ws?.readyState === WebSocket.OPEN) ws.send(`a${slot}`);
  }
}

// ---------- Layout ----------

function renderSwitcher(list) {
  const bar = $("#live-cams");
  bar.hidden = list.length < 2;
  if (bar.hidden) return;
  const want = JSON.stringify([gridOn(), focus, list.map((c) => [c.slot, camName(c), !!c.state?.recording])]);
  if (bar.dataset.sig === want) return;
  bar.dataset.sig = want;
  const button = (text, on, onClick, rec) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = on ? "on" : "";
    b.textContent = text;
    if (rec) b.append(Object.assign(document.createElement("i"), { className: "dot-rec", title: "Recording" }));
    b.addEventListener("click", onClick);
    return b;
  };
  bar.replaceChildren(
    button(`All cameras · ${list.length}`, gridOn(), () => setView("grid")),
    ...list.map((c) => button(camName(c), !gridOn() && c.slot === focus, () => setView("single", c.slot), c.state?.recording)),
  );
}

function renderGrid(list) {
  const r = stage.getBoundingClientRect();
  const wide = r.width >= r.height * 1.1;
  const n = list.length;
  const cols = n <= 1 ? 1 : n === 2 ? (wide ? 2 : 1) : n <= 4 ? 2 : wide ? 3 : 2;
  grid.style.setProperty("--cols", String(cols));
  grid.style.setProperty("--rows", String(Math.ceil(n / cols)));
  const slots = list.map((c) => c.slot);
  for (const [slot, c] of cams) {
    if (!slots.includes(slot) && c.tile) {
      c.tile.remove();
      c.tile = c.tileCanvas = null;
    }
  }
  for (const info of list) {
    const c = cam(info.slot);
    if (!c.tile) {
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "cam-tile";
      tile.innerHTML = `<canvas></canvas><span class="cam-wait">Starting…</span><span class="cam-label"><b></b><i class="cam-rec">Rec</i><i class="cam-night">Night</i><i class="cam-snd" title="You hear and talk to this camera">🔊</i></span>`;
      tile.addEventListener("click", () => setView("single", info.slot));
      c.tile = tile;
      c.tileCanvas = tile.querySelector("canvas");
      paint(info.slot);
    }
    const t = c.tile;
    t.querySelector("b").textContent = camName(info);
    t.querySelector(".cam-rec").hidden = !info.state?.recording;
    t.querySelector(".cam-night").hidden = !info.state?.night;
    t.querySelector(".cam-snd").hidden = info.slot !== focus || !(sound.want || talk.want);
    t.querySelector(".cam-wait").hidden = !!c.bmp;
    t.classList.toggle("focus", info.slot === focus);
    t.title = `Watch ${camName(info)}`;
    grid.append(t); // keeps the order by slot
  }
}

function render() {
  resolveFocus();
  const list = camList();
  const live = list.length > 0;
  const inGrid = gridOn();
  const info = camInfo(focus);
  const c = focus === null ? null : cams.get(focus);
  renderSwitcher(list);
  grid.hidden = !inGrid;
  stage.classList.toggle("grid-mode", inGrid);
  canvas.hidden = inGrid;
  if (inGrid) renderGrid(list);
  const hasFrame = inGrid ? list.some((x) => cams.get(x.slot)?.bmp) : !!c?.bmp;
  $("#live-offline").hidden = live && hasFrame;
  $("#live-offline h2").textContent = live ? "Starting stream…" : "Camera is offline";
  const badge = $("#live-badge");
  badge.textContent = live ? (inGrid ? `Live · ${list.length} cameras` : "Live") : ws?.readyState === WebSocket.OPEN ? "Offline" : "Connecting";
  badge.classList.toggle("live", live);
  const recording = !inGrid && !!info?.state?.recording;
  $("#live-rec").hidden = !recording;
  $("#live-viewers").hidden = !live;
  $("#live-viewers").textContent = `${inGrid || !info ? status.viewers : info.viewers ?? status.viewers} watching`;
  if (isMulti() && !inGrid && info) $("#live-viewers").textContent = `${camName(info)} · ${info.viewers ?? 0} watching`;
  $("#live-save").hidden = inGrid;
  $("#live-save").disabled = !c?.bmp;
  $("#remote").hidden = inGrid;
  $("#remote-snap").disabled = !info;
  const rec = $("#remote-rec");
  rec.disabled = !info;
  rec.textContent = recording ? "Stop recording" : "Start recording";
  rec.classList.toggle("recording", recording);
  const night = !!info?.state?.night;
  $("#live-night").hidden = inGrid || !night;
  const nb = $("#remote-night");
  nb.disabled = !info;
  nb.classList.toggle("on", night);
  nb.setAttribute("aria-pressed", String(night));
  const others = Math.max(0, (info?.talkers ?? 0) - (talk.on ? 1 : 0));
  $("#live-talking").hidden = !others;
  $("#live-talking").textContent = others > 1 ? `${others} people talking` : "Someone is talking";
  const reactOk = info?.state?.reactions === true;
  $("#live-react").hidden = !reactOk;
  if (!reactOk) $("#live-react-tray").hidden = true;
  renderSound();
  renderTalk();
  syncWatch();
}

/** Tells the server which cameras to send and which one we hear. */
function syncWatch() {
  if (ws?.readyState !== WebSocket.OPEN) return;
  const msg = { type: "watch", cams: gridOn() ? null : focus === null ? [] : [focus], audio: sound.want && focus !== null ? focus : null };
  const s = JSON.stringify(msg);
  if (s === lastWatch) return;
  lastWatch = s;
  ws.send(s);
}

function updateStats() {
  const el = $("#live-stats");
  const list = camList();
  const shown = gridOn() ? list.map((x) => cams.get(x.slot)).filter(Boolean) : [cams.get(focus)].filter(Boolean);
  const lastAt = Math.max(0, ...shown.map((c) => c.lastFrameAt));
  if (!list.length || !lastAt) {
    el.hidden = true;
  } else {
    const age = (Date.now() - lastAt) / 1000;
    const info = camInfo(focus);
    const up = !gridOn() && info?.since ? fmtDuration(Date.now() - info.since) : "";
    const frames = shown.reduce((s, c) => s + c.frames, 0);
    const bytes = shown.reduce((s, c) => s + c.bytes, 0) + audioBytes;
    el.hidden = false;
    el.textContent = age > 3
      ? `last frame ${Math.round(age)}s ago`
      : `${gridOn() ? `${frames} frames/s` : `${frames} fps`} · ${Math.round((bytes * 8) / 1000)} kbps${up ? ` · up ${up}` : ""}`;
  }
  for (const c of cams.values()) {
    c.frames = 0;
    c.bytes = 0;
  }
  audioBytes = 0;
}

// ---------- Connection ----------

function connect() {
  clearTimeout(retryTimer);
  ws = new WebSocket(wsUrl("/api/live/ws?v=2"));
  ws.binaryType = "arraybuffer";
  const sock = ws;
  let opened = false;
  lastWatch = "";
  sock.onopen = () => {
    opened = true;
    retry = 0;
    render();
  };
  sock.onmessage = (e) => {
    if (sock !== ws) return;
    if (typeof e.data !== "string") {
      const buf = e.data;
      if (!buf.byteLength) return;
      const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
      if (head[0] === AUDIO_PACKET) playCameraAudio(buf);
      else if (head[0] === TALK_PACKET) playVoice(buf);
      else if (head[0] === FRAME_PACKET && buf.byteLength > 2) drawFrame(head[1], new Uint8Array(buf, 2));
      return;
    }
    if (e.data === "pong") return;
    const msg = JSON.parse(e.data);
    if (msg.type === "status") {
      status = msg;
      const slots = new Set(camList().map((c) => c.slot));
      for (const [slot, c] of cams) {
        if (slots.has(slot)) continue;
        c.bmp?.close?.();
        c.tile?.remove();
        cams.delete(slot);
      }
      render();
      if (talk.want && !talk.starting && !talk.on && talk.stream) send({ type: "talk", on: true, cam: focus });
    } else if (msg.type === "talk") {
      if (msg.on) {
        talk.on = talk.want;
        if (talk.on) duck(true);
        if (!talk.want) send({ type: "talk", on: false });
      } else if (talk.want) {
        if (msg.text) toast(msg.text, "error", 6000);
        talk.want = false;
        teardownTalk();
      }
      render();
    } else if (msg.type === "event") {
      const from = isMulti() && msg.cam !== undefined && camInfo(msg.cam) ? `${camName(camInfo(msg.cam))}: ` : "";
      toast(`${from}${msg.text}`, msg.level === "error" ? "error" : "ok");
    }
  };
  sock.onclose = (e) => {
    if (sock !== ws) return;
    status = { live: false, cams: [] };
    for (const c of cams.values()) {
      c.bmp?.close?.();
      c.tile?.remove();
    }
    cams.clear();
    talk.on = false;
    render();
    if (!active) return;
    // Refused, or dropped because the passwords changed: if the session is gone,
    // this shows the sign-in screen (api() reports the 401) and stops reconnecting.
    // Refused, or the account was signed out or removed: the app checks who we are now.
    if (!opened || e.code === 4001) dispatchEvent(new Event("unauthorized"));
    // Reconnect with backoff (also re-checks auth: a 401 upgrade just fails).
    retryTimer = setTimeout(connect, Math.min(15000, 1000 * 2 ** retry++));
  };
}

function send(obj) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

$("#remote-snap").addEventListener("click", () => send({ type: "command", cmd: "snapshot", cam: focus }));
$("#remote-night").addEventListener("click", () =>
  send({ type: "command", cmd: camInfo(focus)?.state?.night ? "night-off" : "night-on", cam: focus }),
);
$("#remote-rec").addEventListener("click", () =>
  send({ type: "command", cmd: camInfo(focus)?.state?.recording ? "record-stop" : "record-start", cam: focus }),
);

$("#live-save").addEventListener("click", () => {
  canvas.toBlob((blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().slice(0, 19).replace("T", "_").replace(/:/g, "-");
    a.download = `camemory-frame-${stamp}.jpg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }, "image/jpeg", 0.92);
});

// ---------- Fullscreen ----------
// The picture fills the screen and the buttons float over it. They tuck themselves away
// after a few seconds; a tap on the picture shows or hides them (or move the mouse).
const CHROME_MS = 3500;
const bars = [$("#live-cams"), wrap.querySelector(".live-bar")];
let chromeTimer = null;
let mouse = false; // the last pointer was a mouse (a touch leaves :hover stuck on iPhone)
let hinted = false;
let moved = 0;
let lastXY = null;
let movedOnAt = -Infinity;
const isFull = () => document.fullscreenElement === wrap || wrap.classList.contains("pseudo-full");
const chromeOff = () => wrap.classList.contains("chrome-off");

function showChrome(on) {
  clearTimeout(chromeTimer);
  wrap.classList.toggle("chrome-off", !on);
  moved = 0;
  if (on) chromeTimer = setTimeout(autoHide, CHROME_MS);
}

function autoHide() {
  if (!isFull()) return;
  // Keep them up while you're talking, picking a reaction, or using them.
  const busy = talk.want || (mouse && bars.some((b) => b.matches(":hover"))) || !$("#live-react-tray").hidden || bars.some((b) => b.querySelector(":focus-visible"));
  if (busy) return void (chromeTimer = setTimeout(autoHide, CHROME_MS));
  showChrome(false);
  if (!hinted) {
    hinted = true;
    const hint = $("#live-full-hint");
    hint.textContent = matchMedia("(hover: hover)").matches ? "Move the mouse or click to show the buttons" : "Tap the picture to show the buttons";
    hint.hidden = false;
    setTimeout(() => (hint.hidden = true), 2600);
  }
}

function renderFull() {
  const on = isFull();
  $("#live-full").textContent = on ? "Exit fullscreen" : "Fullscreen";
  if (on === wrap.classList.contains("full")) return;
  wrap.classList.toggle("full", on);
  if (on) showChrome(true); // show them for a moment, then tuck them away
  else {
    clearTimeout(chromeTimer);
    wrap.classList.remove("chrome-off");
    $("#live-full-hint").hidden = true;
  }
  if (active && gridOn()) renderGrid(camList());
}

// Capture phase: while the buttons are hidden, the first tap only brings them back
// (it doesn't also pick a camera in the grid).
stage.addEventListener("click", (e) => {
  if (!isFull() || e.target.closest("a")) return;
  const tile = e.target.closest(".cam-tile");
  if (chromeOff()) {
    showChrome(true);
    if (tile) {
      e.stopPropagation();
      e.preventDefault();
    }
  } else if (e.pointerType === "mouse" && performance.now() - movedOnAt < 1000) {
    showChrome(true); // moving the mouse to click already brought them up: keep them
  } else showChrome(!!tile); // a tile picks that camera and keeps the buttons up a moment
}, true);
for (const ev of ["pointerdown", "pointermove"]) document.addEventListener(ev, (e) => (mouse = e.pointerType === "mouse"), true);
wrap.addEventListener("pointermove", (e) => {
  if (e.pointerType !== "mouse" || !isFull()) return;
  if (lastXY) moved += Math.hypot(e.clientX - lastXY[0], e.clientY - lastXY[1]);
  lastXY = [e.clientX, e.clientY];
  if (moved <= 30) return;
  if (chromeOff()) movedOnAt = performance.now();
  showChrome(true);
});
for (const b of bars) b.addEventListener("pointerdown", () => isFull() && showChrome(true));
document.addEventListener("keydown", (e) => {
  if (isFull() && e.code !== "Space" && e.key !== "Escape") showChrome(true);
}, true);
$("#live-full").addEventListener("click", async () => {
  if (document.fullscreenElement) return document.exitFullscreen().finally(renderFull);
  if (wrap.classList.contains("pseudo-full")) {
    wrap.classList.remove("pseudo-full");
    return renderFull();
  }
  if (wrap.requestFullscreen) {
    try {
      await wrap.requestFullscreen();
      return renderFull();
    } catch {}
  }
  wrap.classList.add("pseudo-full"); // iPhone Safari has no element fullscreen
  renderFull();
});
document.addEventListener("fullscreenchange", renderFull);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  wrap.classList.remove("pseudo-full");
  renderFull();
});
new ResizeObserver(() => {
  if (active && gridOn()) renderGrid(camList());
}).observe(stage);

export function enter() {
  active = true;
  channel?.postMessage({ type: "who" });
  if (sound.want) ensureAudio();
  sound.player?.reset();
  render();
  connect();
  pingTimer = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send("ping"), 25000);
  statsTimer = setInterval(updateStats, 1000);
}

export function leave() {
  active = false;
  stopTalk();
  clearTimeout(retryTimer);
  clearInterval(pingTimer);
  clearInterval(statsTimer);
  wrap.classList.remove("pseudo-full");
  renderFull();
  const sock = ws;
  ws = null;
  sock?.close();
  status = { live: false, cams: [] };
  for (const c of cams.values()) {
    c.bmp?.close?.();
    c.tile?.remove();
  }
  cams.clear();
  if (sound.ctx?.state === "running") sound.ctx.suspend().catch(() => {});
}
