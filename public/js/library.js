import { $, $$, api, toast, fmtBytes, fmtDuration, fmtTime, fmtDay, fmtDateTime, fixVideoDuration } from "./util.js";
import { PartUploader } from "./upload.js";
import { openPostDialog } from "./post.js";
import { go } from "./posts.js";

const grid = $("#lib-grid");
const lightbox = $("#lightbox");

let filter = "";
let items = [];
let next = null;
let loading = false;
let openIndex = -1;
let lastDay = null;
let loadToken = 0;
let total = 0;

// Select mode (owner): pick items, whole days, or everything in the current filter, then delete.
const sel = { on: false, ids: new Set(), all: false };

function query() {
  const q = new URLSearchParams({ limit: "60" });
  if (filter === "timelapse") q.set("source", "timelapse");
  else if (filter) q.set("kind", filter);
  if (next) q.set("before", next);
  return q;
}

function card(item, index) {
  const b = document.createElement("button");
  b.className = "card";
  b.dataset.index = index;
  b.dataset.id = item.id;
  b.dataset.day = fmtDay(item.createdAt);
  b.setAttribute("aria-label", `${item.kind === "video" ? "Video" : "Photo"} from ${fmtDateTime(item.createdAt)}`);
  if (item.hasThumb || item.kind === "photo") {
    const img = new Image();
    img.loading = "lazy";
    img.decoding = "async";
    img.alt = "";
    img.src = `/api/media/${item.id}/${item.hasThumb ? "thumb" : "file"}`;
    b.append(img);
  } else {
    const d = document.createElement("div");
    d.className = "noimg";
    d.textContent = "Video";
    b.append(d);
  }
  const meta = document.createElement("div");
  meta.className = "meta";
  const time = document.createElement("span");
  time.textContent = fmtTime(item.createdAt);
  meta.append(time);
  const tag = document.createElement("span");
  if (item.kind === "video") {
    tag.className = "tag video";
    tag.textContent = item.durationMs ? fmtDuration(item.durationMs) : "Video";
  } else if (item.source === "timelapse") {
    tag.className = "tag";
    tag.textContent = "Timelapse";
  } else if (item.source === "remote") {
    tag.className = "tag";
    tag.textContent = "Remote";
  }
  if (tag.textContent) meta.append(tag);
  if (item.posted) {
    const p = document.createElement("span");
    p.className = "tag posted";
    p.textContent = "Posted";
    meta.append(p);
  }
  b.append(meta);
  return b;
}

function append(newItems) {
  const frag = document.createDocumentFragment();
  for (const item of newItems) {
    const day = fmtDay(item.createdAt);
    if (day !== lastDay) {
      const h = document.createElement("div");
      h.className = "day";
      h.textContent = day;
      h.dataset.day = day;
      frag.append(h);
      lastDay = day;
    }
    const c = card(item, items.length);
    if (sel.all || sel.ids.has(item.id)) c.classList.add("selected");
    frag.append(c);
    items.push(item);
  }
  grid.append(frag);
}

async function load(reset = false) {
  if (loading && !reset) return;
  const token = ++loadToken;
  loading = true;
  if (reset) next = null;
  try {
    const data = await api(`/api/media?${query()}`);
    if (token !== loadToken) return;
    if (reset) {
      grid.replaceChildren();
      items = [];
      lastDay = null;
    }
    append(data.items);
    next = data.next;
    total = data.total ?? items.length;
    renderSelection();
    const s = data.stats;
    $("#lib-stats").textContent = s.count
      ? `${s.photos} photo${s.photos === 1 ? "" : "s"} · ${s.videos} video${s.videos === 1 ? "" : "s"} · ${fmtBytes(s.bytes)}`
      : "";
    $("#lib-empty").hidden = items.length > 0;
    $("#lib-more").hidden = !next;
  } catch (err) {
    if (err.status !== 401) toast(`Couldn't load the library: ${err.message}`, "error");
  } finally {
    if (token === loadToken) loading = false;
  }
}

// ---------- Lightbox ----------
function openItem(index) {
  const item = items[index];
  if (!item) return;
  openIndex = index;
  const box = $("#lb-media");
  box.querySelector("video")?.pause();
  // Videos use ?v=2: served with a playback index, so long recordings start and seek right away.
  const src = `/api/media/${item.id}/file${item.kind === "video" ? "?v=2" : ""}`;
  let el;
  if (item.kind === "video") {
    el = document.createElement("video");
    el.controls = true;
    el.playsInline = true;
    el.autoplay = true;
    el.preload = "auto";
    if (item.hasThumb) el.poster = `/api/media/${item.id}/thumb`;
    fixVideoDuration(el);
    el.src = src;
  } else {
    el = new Image();
    el.alt = "Photo";
    el.src = src;
  }
  box.replaceChildren(el);
  $("#lb-title").textContent = fmtDateTime(item.createdAt);
  const bits = [item.kind === "video" ? "Video" : "Photo"];
  if (item.source === "timelapse") bits.push("timelapse");
  if (item.source === "remote") bits.push("taken remotely");
  if (item.width && item.height) bits.push(`${item.width}×${item.height}`);
  if (item.durationMs) bits.push(fmtDuration(item.durationMs));
  bits.push(fmtBytes(item.size));
  $("#lb-sub").textContent = bits.join(" · ");
  $("#lb-download").href = `${src}${src.includes("?") ? "&" : "?"}download=1`;
  $("#lb-edit").href = `/edit/${item.id}`;
  $("#lb-post").textContent = item.posted ? "View post" : "Post";
  $("#lb-prev").disabled = index <= 0;
  $("#lb-next").disabled = index >= items.length - 1 && !next;
  if (!lightbox.open) lightbox.showModal();
}

function closeLightbox() {
  $("#lb-media video")?.pause();
  $("#lb-media").replaceChildren();
  if (lightbox.open) lightbox.close();
  openIndex = -1;
}

async function step(dir) {
  const target = openIndex + dir;
  if (target >= items.length && next) await load();
  if (target >= 0 && target < items.length) openItem(target);
}

grid.addEventListener("click", (e) => {
  if (sel.on) {
    const c = e.target.closest(".card");
    const day = e.target.closest(".day");
    if (c) toggle([c.dataset.id]);
    else if (day) toggle(items.filter((i) => fmtDay(i.createdAt) === day.dataset.day).map((i) => i.id));
    return;
  }
  const c = e.target.closest(".card");
  if (c) openItem(Number(c.dataset.index));
});

// ---------- Selection ----------
function setSelecting(on) {
  sel.on = on;
  sel.ids.clear();
  sel.all = false;
  grid.classList.toggle("selecting", on);
  $("#lib-select").textContent = on ? "Cancel" : "Select";
  renderSelection();
}

/** Selects the given ids, or deselects them if they're all selected already. */
function toggle(ids) {
  if (sel.all) {
    sel.all = false;
    for (const i of items) sel.ids.add(i.id);
  }
  const allOn = ids.every((id) => sel.ids.has(id));
  for (const id of ids) allOn ? sel.ids.delete(id) : sel.ids.add(id);
  renderSelection();
}

function selectedCount() {
  return sel.all ? total : sel.ids.size;
}

function renderSelection() {
  $("#lib-selbar").hidden = !sel.on;
  if (!sel.on) {
    for (const c of grid.querySelectorAll(".card.selected")) c.classList.remove("selected");
    return;
  }
  for (const c of grid.querySelectorAll(".card")) c.classList.toggle("selected", sel.all || sel.ids.has(c.dataset.id));
  const n = selectedCount();
  $("#lib-selcount").textContent = `${n.toLocaleString()} selected`;
  $("#lib-seldel").disabled = n === 0;
  $("#lib-seldel").textContent = n ? `Delete ${n.toLocaleString()}` : "Delete";
  const everything = sel.all || (sel.ids.size === total && total > 0);
  $("#lib-selall").textContent = everything ? "Select none" : `Select all ${total.toLocaleString()}`;
}

$("#lib-select").addEventListener("click", () => setSelecting(!sel.on));
$("#lib-selcancel").addEventListener("click", () => setSelecting(false));
$("#lib-selall").addEventListener("click", () => {
  const everything = sel.all || (sel.ids.size === total && total > 0);
  sel.ids.clear();
  // Everything in this filter, including items not loaded yet.
  sel.all = !everything;
  renderSelection();
});
$("#lib-seldel").addEventListener("click", async () => {
  const n = selectedCount();
  if (!n) return;
  const what = filter === "photo" ? "photo" : filter === "video" ? "video" : filter === "timelapse" ? "timelapse photo" : "item";
  if (!confirm(`Delete ${n.toLocaleString()} ${what}${n === 1 ? "" : "s"}? This can't be undone.`)) return;
  const body = sel.all
    ? { all: true, ...(filter === "timelapse" ? { source: "timelapse" } : filter ? { kind: filter } : {}) }
    : { ids: [...sel.ids] };
  $("#lib-seldel").disabled = true;
  try {
    const { deleted } = await api("/api/media/delete", { method: "POST", body });
    toast(`Deleted ${deleted.toLocaleString()} item${deleted === 1 ? "" : "s"}`, "ok", 2500);
    setSelecting(false);
    load(true);
  } catch (err) {
    toast(`Couldn't delete: ${err.message}`, "error");
    renderSelection();
  }
});
$("#lb-close").addEventListener("click", closeLightbox);
$("#lb-prev").addEventListener("click", () => step(-1));
$("#lb-next").addEventListener("click", () => step(1));
lightbox.addEventListener("close", () => {
  $("#lb-media video")?.pause();
  $("#lb-media").replaceChildren();
  openIndex = -1;
});
lightbox.addEventListener("keydown", (e) => {
  if (e.key === "ArrowLeft") step(-1);
  if (e.key === "ArrowRight") step(1);
});
$("#lb-delete").addEventListener("click", async () => {
  const item = items[openIndex];
  if (!item) return;
  if (!confirm(`Delete this ${item.kind}? This can't be undone.`)) return;
  try {
    await api(`/api/media/${item.id}`, { method: "DELETE" });
    toast("Deleted", "ok", 1600);
    closeLightbox();
    load(true);
  } catch (err) {
    toast(`Couldn't delete: ${err.message}`, "error");
  }
});

// Post to Videos, or open the post if it's already up.
$("#lb-post").addEventListener("click", async () => {
  const item = items[openIndex];
  if (!item) return;
  if (item.posted) {
    closeLightbox();
    go(`/v/${item.id}`);
    return;
  }
  $("#lb-media video")?.pause();
  const post = await openPostDialog({ mediaItem: item });
  if (!post) return;
  item.posted = true;
  closeLightbox();
  toast("Posted. Anyone can watch it now.", "ok", 3000);
  go(`/v/${post.id}`);
});

// ---------- Upload from this device ----------
const VIDEO_TYPES = ["video/mp4", "video/webm", "video/quicktime"];
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];

/** A small JPEG of a picture or video frame, for the Library grid. */
async function thumbOf(source, w, h) {
  const scale = Math.min(1, 480 / w);
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  c.getContext("2d").drawImage(source, 0, 0, c.width, c.height);
  return new Promise((r) => c.toBlob(r, "image/jpeg", 0.8));
}

/** Size, length and a frame of a video file, as far as this browser can decode it. */
function probeVideo(file) {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    const url = URL.createObjectURL(file);
    const done = async (ok) => {
      clearTimeout(timer);
      const info = { width: v.videoWidth || null, height: v.videoHeight || null, durationMs: isFinite(v.duration) ? Math.round(v.duration * 1000) : null, thumb: null };
      if (ok && v.videoWidth) info.thumb = await thumbOf(v, v.videoWidth, v.videoHeight).catch(() => null);
      URL.revokeObjectURL(url);
      resolve(info);
    };
    const timer = setTimeout(() => done(false), 8000);
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    v.onloadedmetadata = () => (v.currentTime = Math.min(1, (v.duration || 2) / 2));
    v.onseeked = () => done(true);
    v.onerror = () => done(false);
    v.src = url;
  });
}

async function uploadOne(file, onProgress) {
  if (IMAGE_TYPES.includes(file.type)) {
    const bmp = await createImageBitmap(file).catch(() => null);
    const form = new FormData();
    form.set("file", file);
    form.set("source", "upload");
    if (bmp) {
      form.set("width", bmp.width);
      form.set("height", bmp.height);
      const thumb = await thumbOf(bmp, bmp.width, bmp.height).catch(() => null);
      if (thumb) form.set("thumb", thumb, "thumb.jpg");
    }
    await api("/api/captures", { method: "POST", body: form });
    onProgress(1);
    return;
  }
  const mime = file.type || (/\.mov$/i.test(file.name) ? "video/quicktime" : "");
  const info = await probeVideo(file);
  const form = new FormData();
  form.set("mime", mime);
  form.set("source", "upload");
  if (info.width) form.set("width", info.width);
  if (info.height) form.set("height", info.height);
  if (info.thumb) form.set("thumb", info.thumb, "thumb.jpg");
  const { id, partSize } = await api("/api/recordings", { method: "POST", body: form });
  const up = new PartUploader(id, partSize, (u) => onProgress(u.uploaded / file.size));
  up.push(file);
  await up.finish(info.durationMs);
}

let uploading = false;
$("#lib-upload").addEventListener("change", async (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  if (!files.length || uploading) return;
  const ok = files.filter((f) => IMAGE_TYPES.includes(f.type) || VIDEO_TYPES.includes(f.type) || /\.mov$/i.test(f.name));
  if (ok.length < files.length) toast(`Skipped ${files.length - ok.length} file${files.length - ok.length === 1 ? "" : "s"}: only JPEG, PNG, WebP, MP4, WebM and MOV.`, "error", 6000);
  if (!ok.length) return;
  uploading = true;
  const status = $("#lib-upload-status");
  status.hidden = false;
  let done = 0;
  let failed = 0;
  for (const [i, f] of ok.entries()) {
    const label = ok.length > 1 ? `Uploading ${i + 1} of ${ok.length}` : "Uploading";
    status.textContent = `${label}…`;
    try {
      await uploadOne(f, (frac) => (status.textContent = `${label} · ${Math.round(frac * 100)}%`));
      done++;
    } catch (err) {
      failed++;
      toast(`Couldn't upload ${f.name}: ${err.message}`, "error", 6000);
    }
  }
  uploading = false;
  status.hidden = true;
  if (done) toast(`Uploaded ${done} item${done === 1 ? "" : "s"}${failed ? `, ${failed} failed` : ""}. Press Post on one to share it.`, "ok", 4000);
  load(true);
});

$("#lib-filters").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-filter]");
  if (!b) return;
  $$("#lib-filters button").forEach((x) => x.classList.toggle("on", x === b));
  filter = b.dataset.filter;
  if (sel.on) setSelecting(true);
  load(true);
});
$("#lib-more").addEventListener("click", () => load());

const sentinel = new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting) && next && !loading) load();
}, { rootMargin: "600px" });
sentinel.observe($("#lib-more"));

export function enter() {
  load(true);
}

/** Files still uploading (leaving the page would cut them off). */
export const isBusy = () => uploading;

export function leave() {
  closeLightbox();
  setSelecting(false);
}
