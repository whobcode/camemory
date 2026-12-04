// The Post dialog: post something from the Library, a link to a video on another site, or
// another site's embed code; or edit a post's title, description, category, tags and who
// can see it.
import { $, $$, api, fmtDuration, fmtDateTime } from "./util.js";
import { categories } from "./posts.js";

const dlg = $("#post-dialog");
let tab = "library";
let chosen = null; // Library item
let editing = null; // post being edited
let resolve = null;
let pickNext = null;

function setTab(name) {
  tab = name;
  $$("#pd-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  $$("#post-dialog [data-pane]").forEach((p) => (p.hidden = p.dataset.pane !== name));
  $("#pd-error").textContent = "";
  if (name === "library" && !$("#pd-pick").children.length) loadPicker(true);
}

async function fillCategories(selected) {
  const sel = $("#pd-cat");
  const cats = await categories().catch(() => []);
  sel.replaceChildren(new Option("No category", ""), ...cats.map((c) => new Option(c.isAdult ? `${c.name} (18+)` : c.name, c.slug)));
  sel.value = selected ?? "";
}

function itemThumb(item) {
  if (item.hasThumb) return `/api/media/${item.id}/thumb`;
  return item.kind === "photo" ? `/api/media/${item.id}/file` : null;
}

function defaultTitle(item) {
  return `${item.kind === "video" ? "Video" : "Photo"} from ${new Date(item.createdAt).toLocaleDateString([], { month: "long", day: "numeric", year: "numeric" })}`;
}

function choose(item) {
  chosen = item;
  $$("#pd-pick .pick").forEach((b) => b.classList.toggle("on", b.dataset.id === item?.id));
  const box = $("#pd-chosen");
  box.hidden = !item;
  if (!item) return;
  const src = itemThumb(item);
  const img = box.querySelector("img");
  img.hidden = !src;
  if (src) img.src = src;
  const bits = [item.kind === "video" ? "Video" : "Photo", fmtDateTime(item.createdAt)];
  if (item.durationMs) bits.push(fmtDuration(item.durationMs));
  box.querySelector("span").textContent = bits.join(" · ");
  if (!$("#pd-name").value || $("#pd-name").dataset.auto === "1") {
    $("#pd-name").value = defaultTitle(item);
    $("#pd-name").dataset.auto = "1";
  }
}

async function loadPicker(reset = false) {
  const box = $("#pd-pick");
  if (reset) {
    box.replaceChildren();
    pickNext = null;
  }
  try {
    const data = await api(`/api/media?limit=48${pickNext ? `&before=${pickNext}` : ""}`);
    for (const item of data.items) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "pick";
      b.dataset.id = item.id;
      const src = itemThumb(item);
      if (src) {
        const img = new Image();
        img.loading = "lazy";
        img.alt = "";
        img.src = src;
        b.append(img);
      } else b.append(Object.assign(document.createElement("span"), { textContent: "Video" }));
      if (item.posted) {
        b.disabled = true;
        b.title = "Already posted";
        b.append(Object.assign(document.createElement("i"), { textContent: "Posted" }));
      } else if (item.kind === "video") b.append(Object.assign(document.createElement("i"), { textContent: item.durationMs ? fmtDuration(item.durationMs) : "▶" }));
      b.addEventListener("click", () => choose(item));
      box.append(b);
    }
    pickNext = data.next;
    $("#pd-pick-more").hidden = !pickNext;
    $("#pd-pick-empty").hidden = box.children.length > 0;
  } catch (err) {
    $("#pd-error").textContent = `Couldn't load the Library: ${err.message}`;
  }
}

/**
 * Opens the dialog. One of:
 *  - { mediaItem }: post this Library item
 *  - { post }: edit this post
 *  - { link, title?, category? }: post a link (prefilled)
 *  - { category? }: post something new (pick a Library item, a link or embed code)
 * Resolves with the saved post, or null if cancelled.
 */
export function openPostDialog(opts = {}) {
  resolve?.(null);
  chosen = null;
  editing = opts.post ?? null;
  $("#post-form").reset();
  $("#pd-name").dataset.auto = "";
  $("#pd-error").textContent = "";
  $("#pd-pick").replaceChildren();
  $("#pd-chosen").hidden = true;

  const fixed = !!(opts.mediaItem || editing);
  $("#pd-tabs").hidden = fixed;
  $("#pd-heading").textContent = editing ? "Edit post" : "Post to Videos";
  $("#pd-submit").textContent = editing ? "Save" : "Post";
  $("#pd-note").hidden = !!editing;

  if (editing) {
    $$("#post-dialog [data-pane]").forEach((p) => (p.hidden = true));
    $("#pd-name").value = editing.title;
    $("#pd-desc").value = editing.description;
    $("#pd-tags").value = (editing.tags ?? []).join(", ");
    $("#pd-vis").value = editing.visibility;
    fillCategories(editing.category?.slug);
  } else if (opts.mediaItem) {
    setTab("library");
    $("#pd-pick-wrap").hidden = true;
    choose(opts.mediaItem);
    fillCategories(opts.category);
  } else {
    $("#pd-pick-wrap").hidden = false;
    const canLibrary = document.body.classList.contains("is-member");
    $("#pd-tabs [data-tab=library]").hidden = !canLibrary;
    setTab(opts.link || !canLibrary ? "link" : "library");
    if (opts.link) $("#pd-url").value = opts.link;
    if (opts.title) $("#pd-name").value = opts.title;
    fillCategories(opts.category);
  }
  dlg.showModal();
  return new Promise((r) => (resolve = r));
}

function finish(result) {
  const r = resolve;
  resolve = null;
  if (dlg.open) dlg.close();
  r?.(result);
}

$("#pd-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-tab]");
  if (b) setTab(b.dataset.tab);
});
$("#pd-pick-more").addEventListener("click", () => loadPicker());
$("#pd-name").addEventListener("input", () => ($("#pd-name").dataset.auto = ""));
$("#pd-cancel").addEventListener("click", () => finish(null));
dlg.addEventListener("close", () => finish(null));

$("#post-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fields = {
    title: $("#pd-name").value.trim(),
    description: $("#pd-desc").value.trim(),
    category: $("#pd-cat").value,
    tags: $("#pd-tags").value,
    visibility: $("#pd-vis").value,
  };
  let req;
  if (editing) req = { path: `/api/posts/${editing.id}`, method: "PATCH", body: fields };
  else if (tab === "library") {
    if (!chosen) return void ($("#pd-error").textContent = "Pick a photo or recording first.");
    req = { path: "/api/posts", method: "POST", body: { ...fields, mediaId: chosen.id } };
  } else if (tab === "link") {
    const url = $("#pd-url").value.trim();
    if (!url) return void ($("#pd-error").textContent = "Paste a link to the video.");
    req = { path: "/api/posts", method: "POST", body: { ...fields, url } };
  } else {
    const embed = $("#pd-embed").value.trim();
    if (!embed) return void ($("#pd-error").textContent = "Paste the embed code.");
    req = { path: "/api/posts", method: "POST", body: { ...fields, embed } };
  }
  const btn = $("#pd-submit");
  btn.disabled = true;
  $("#pd-error").textContent = "";
  try {
    const saved = await api(req.path, { method: req.method, body: req.body });
    categories(true);
    finish(saved);
  } catch (err) {
    $("#pd-error").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});
