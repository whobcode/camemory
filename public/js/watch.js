// One post (/v/<id>): the photo, recording or other site's player, likes, comments, and
// more to watch.
import { $, api, toast, fixVideoDuration, fmtDateTime } from "./util.js";
import { ageGate, fmtAgo, go, iframe, plural, postCard } from "./posts.js";
import { openPostDialog } from "./post.js";

let me = { role: "guest", name: null };
let post = null;
let token = 0;
let replyTo = null;

const signedIn = () => me.role !== "guest";

function idFrom(path) {
  return new URL(path, location.origin).pathname.split("/")[2] ?? "";
}

function stop() {
  $("#w-player video")?.pause();
  $("#w-player").replaceChildren();
}

function renderPlayer(p) {
  const box = $("#w-player");
  box.classList.toggle("photo", p.mediaKind === "photo");
  if (p.kind === "link") {
    box.replaceChildren(iframe(p.embedUrl, p.title));
  } else if (p.mediaKind === "video") {
    const v = document.createElement("video");
    v.controls = true;
    v.playsInline = true;
    v.preload = "metadata";
    if (p.hasThumb) v.poster = `/api/media/${p.mediaId}/thumb`;
    fixVideoDuration(v);
    // ?v=2: served with a playback index, so it starts and seeks right away.
    v.src = `/api/media/${p.mediaId}/file?v=2`;
    box.replaceChildren(v);
  } else {
    const img = new Image();
    img.alt = p.title;
    img.src = `/api/media/${p.mediaId}/file`;
    box.replaceChildren(img);
  }
}

function renderInfo(p) {
  $("#w-title").textContent = p.title;
  document.title = `${p.title} · Camemory`;
  const by = $("#w-author");
  by.textContent = p.author.name;
  by.href = `/u/${encodeURIComponent(p.author.key)}`;
  const bits = [plural(p.views, "view"), fmtAgo(p.createdAt)];
  if (p.visibility === "unlisted") bits.push("Unlisted");
  $("#w-stats").textContent = bits.join(" · ");
  $("#w-stats").title = fmtDateTime(p.createdAt);
  const cat = $("#w-cat");
  cat.hidden = !p.category;
  if (p.category) {
    cat.textContent = p.category.name;
    cat.href = `/c/${encodeURIComponent(p.category.slug)}`;
  }
  renderLike();
  $("#w-source").hidden = !p.sourceUrl;
  if (p.sourceUrl) {
    $("#w-source").href = p.sourceUrl;
    $("#w-source").textContent = `Open on ${p.provider}`;
  }
  $("#w-edit").hidden = !p.canEdit;
  $("#w-remove").hidden = !p.canEdit;
  $("#w-desc").textContent = p.description;
  $("#w-desc").hidden = !p.description;
  $("#w-tags").replaceChildren(
    ...p.tags.map((t) => {
      const a = document.createElement("a");
      a.href = `/videos?q=${encodeURIComponent("#" + t)}`;
      a.dataset.link = "";
      a.textContent = `#${t}`;
      return a;
    }),
  );
}

function renderLike() {
  const b = $("#w-like");
  b.classList.toggle("on", !!post.liked);
  b.setAttribute("aria-pressed", String(!!post.liked));
  $("#w-like-n").textContent = post.likes;
}

// ---------- Comments ----------
function commentEl(c) {
  const el = document.createElement("div");
  el.className = "comment";
  el.dataset.id = c.id;
  const head = document.createElement("div");
  head.className = "c-head";
  const who = document.createElement("b");
  who.textContent = c.author.name;
  const when = document.createElement("span");
  when.className = "muted small";
  when.textContent = fmtAgo(c.createdAt);
  when.title = fmtDateTime(c.createdAt);
  head.append(who, when);
  const body = document.createElement("p");
  body.textContent = c.body;
  const acts = document.createElement("div");
  acts.className = "c-acts";
  if (signedIn()) {
    const r = document.createElement("button");
    r.type = "button";
    r.className = "ghost small";
    r.textContent = "Reply";
    r.addEventListener("click", () => startReply(c));
    acts.append(r);
  }
  if (c.canDelete) {
    const d = document.createElement("button");
    d.type = "button";
    d.className = "ghost small danger";
    d.textContent = "Delete";
    d.addEventListener("click", () => removeComment(c));
    acts.append(d);
  }
  el.append(head, body, acts);
  return el;
}

async function loadComments() {
  const t = token;
  const list = $("#w-comments");
  try {
    const { comments } = await api(`/api/posts/${post.id}/comments`);
    if (t !== token) return;
    const top = comments.filter((c) => !c.parentId);
    const replies = new Map();
    for (const c of comments) if (c.parentId) replies.set(c.parentId, [...(replies.get(c.parentId) ?? []), c]);
    list.replaceChildren(
      ...top.map((c) => {
        const el = commentEl(c);
        const kids = replies.get(c.id);
        if (kids) {
          const box = document.createElement("div");
          box.className = "replies";
          box.append(...kids.map(commentEl));
          el.append(box);
        }
        return el;
      }),
    );
    $("#w-ccount").textContent = comments.length ? plural(comments.length, "comment") : "Comments";
    $("#w-cempty").hidden = comments.length > 0;
  } catch (err) {
    if (t === token) toast(`Couldn't load comments: ${err.message}`, "error");
  }
}

function startReply(c) {
  replyTo = c;
  $("#w-replying").hidden = false;
  $("#w-replying-to").textContent = c.author.name;
  $("#w-cbody").focus();
}
function cancelReply() {
  replyTo = null;
  $("#w-replying").hidden = true;
}

async function removeComment(c) {
  if (!confirm("Delete this comment? Replies to it go too.")) return;
  try {
    await api(`/api/comments/${c.id}`, { method: "DELETE" });
    loadComments();
  } catch (err) {
    toast(`Couldn't delete: ${err.message}`, "error");
  }
}

$("#w-cancel-reply").addEventListener("click", cancelReply);
$("#w-cform").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#w-cbody").value.trim();
  if (!text) return;
  const btn = $("#w-csend");
  btn.disabled = true;
  try {
    await api(`/api/posts/${post.id}/comments`, { method: "POST", body: { body: text, parentId: replyTo?.id } });
    $("#w-cbody").value = "";
    cancelReply();
    loadComments();
  } catch (err) {
    toast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
});

// ---------- Actions ----------
$("#w-like").addEventListener("click", async () => {
  if (!signedIn()) {
    toast("Sign in to like videos.", "info");
    return;
  }
  const want = !post.liked;
  try {
    const r = await api(`/api/posts/${post.id}/like`, { method: want ? "POST" : "DELETE" });
    post.liked = r.liked;
    post.likes = r.likes;
    renderLike();
  } catch (err) {
    toast(err.message, "error");
  }
});

$("#w-share").addEventListener("click", async () => {
  const link = `${location.origin}/v/${post.id}`;
  try {
    if (navigator.share && matchMedia("(pointer: coarse)").matches) await navigator.share({ title: post.title, url: link });
    else {
      await navigator.clipboard.writeText(link);
      toast("Link copied", "ok", 1800);
    }
  } catch {
    // Share sheet dismissed.
  }
});

$("#w-edit").addEventListener("click", async () => {
  const saved = await openPostDialog({ post });
  if (saved) {
    post = { ...post, ...saved };
    renderInfo(post);
    loadRelated();
  }
});

$("#w-remove").addEventListener("click", async () => {
  const what = post.kind === "media" ? " It stays in the Library." : "";
  if (!confirm(`Take this post down? Its likes and comments go with it.${what}`)) return;
  try {
    await api(`/api/posts/${post.id}`, { method: "DELETE" });
    toast("Post removed", "ok", 2000);
    go(`/u/${encodeURIComponent(post.author.key)}`);
  } catch (err) {
    toast(`Couldn't remove it: ${err.message}`, "error");
  }
});

async function loadRelated() {
  const t = token;
  const p = new URLSearchParams({ limit: "12", exclude: post.id });
  if (post.category) p.set("category", post.category.slug);
  else p.set("author", post.author.key);
  try {
    let { posts } = await api(`/api/posts?${p}`);
    if (!posts.length && post.category) ({ posts } = await api(`/api/posts?limit=12&exclude=${post.id}`));
    if (t !== token) return;
    $("#w-related-title").textContent = post.category ? `More in ${post.category.name}` : `More from ${post.author.name}`;
    $("#w-related").replaceChildren(...posts.map((x) => postCard(x)));
    $("#w-side").hidden = posts.length === 0;
  } catch {
    $("#w-side").hidden = true;
  }
}

async function load(id) {
  const t = ++token;
  stop();
  cancelReply();
  $("#w-gate").hidden = true;
  $("#w-page").hidden = true;
  $("#w-missing").hidden = true;
  try {
    const p = await api(`/api/posts/${encodeURIComponent(id)}`);
    if (t !== token) return;
    if (p.ageGate) {
      $("#w-gate").hidden = false;
      ageGate($("#w-gate"), () => load(id));
      return;
    }
    post = p;
    $("#w-page").hidden = false;
    renderPlayer(p);
    renderInfo(p);
    $("#w-cform").hidden = !signedIn();
    $("#w-csignin").hidden = signedIn();
    loadComments();
    loadRelated();
  } catch (err) {
    if (t !== token) return;
    $("#w-missing").hidden = false;
    document.title = "Not found · Camemory";
    if (err.status !== 404) toast(err.message, "error");
  }
}

export function enter({ role, name, path }) {
  me = { role, name };
  load(idFrom(path));
  scrollTo(0, 0);
}

export function leave() {
  token++;
  stop();
}
