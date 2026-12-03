export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** fetch() wrapper: JSON in/out, CSRF header, and a global "unauthorized" event on 401. */
export async function api(path, { method = "GET", body, headers = {}, signal } = {}) {
  const h = { "x-camemory": "1", ...headers };
  let payload = body;
  if (body && !(body instanceof FormData) && !(body instanceof Blob) && typeof body === "object") {
    h["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, { method, body: payload, headers: h, credentials: "same-origin", signal });
  } catch (err) {
    if (err.name === "AbortError") throw err;
    throw new ApiError(0, "Network error — check your connection");
  }
  const data = res.headers.get("content-type")?.includes("json") ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    if (res.status === 401 && path !== "/api/login") window.dispatchEvent(new Event("unauthorized"));
    throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`);
  }
  return data;
}

export function toast(text, kind = "info", ms = 3200) {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = text;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), ms);
}

export function wsUrl(path) {
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`;
}

export function fmtBytes(n) {
  if (!n) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), u.length - 1);
  return `${(n / 1024 ** i).toFixed(i < 2 ? 0 : 1)} ${u[i]}`;
}

export function fmtDuration(ms) {
  if (ms == null || !isFinite(ms)) return "";
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

export function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
}

export function fmtDay(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], {
    weekday: "short", month: "short", day: "numeric",
    year: d.getFullYear() === today.getFullYear() ? undefined : "numeric",
  });
}

export function fmtDateTime(ts) {
  return new Date(ts).toLocaleString([], { dateStyle: "medium", timeStyle: "medium" });
}

/** Chrome's MediaRecorder output often has no duration; this forces the browser to compute it. */
export function fixVideoDuration(video) {
  video.addEventListener("loadedmetadata", () => {
    if (video.duration !== Infinity && !isNaN(video.duration)) return;
    const reset = () => {
      if (video.duration === Infinity || isNaN(video.duration)) return;
      video.removeEventListener("durationchange", reset);
      video.currentTime = 0;
    };
    video.addEventListener("durationchange", reset);
    video.currentTime = 1e101;
  }, { once: true });
}

// Problems a signed-in member's browser runs into (camera, effects, crashes of a feature)
// go to the server's logs, so a device we can't test on (an iPad) can still be diagnosed.
const reported = new Set();
let reports = 0;
export function report(where, err, extra = {}) {
  if (!document.body.classList.contains("is-member") || reports >= 30) return;
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? "");
  const key = `${where}|${message}`;
  if (reported.has(key)) return;
  reported.add(key);
  reports++;
  const body = JSON.stringify({ where, message, stack: err?.stack?.split("\n").slice(0, 6).join("\n"), ...extra });
  fetch("/api/client-log", { method: "POST", body, keepalive: true, headers: { "x-camemory": "1", "content-type": "application/json" }, credentials: "same-origin" }).catch(() => {});
}
