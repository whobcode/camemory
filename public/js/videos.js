// The Videos page: everything posted (/videos, with search), one category (/c/<slug>, plus
// videos from around the web) or one person's channel (/u/<name>).
import { $, api, toast } from "./util.js";
import { ageGate, categories, feedCard, go, iframe, postCard } from "./posts.js";
import { openPostDialog } from "./post.js";

const grid = $("#v-grid");
const view = $("#view-videos");

let mode = "all"; // all | category | channel
let slug = "";
let author = "";
let q = "";
let next = null;
let loading = false;
let token = 0;
let me = { role: "guest", name: null };

function parse(path) {
  const u = new URL(path, location.origin);
  const c = u.pathname.match(/^\/c\/([^/]+)$/);
  const a = u.pathname.match(/^\/u\/([^/]+)$/);
  mode = c ? "category" : a ? "channel" : "all";
  slug = c ? decodeURIComponent(c[1]) : "";
  author = a ? decodeURIComponent(a[1]).toLowerCase() : "";
  q = mode === "all" ? (u.searchParams.get("q") ?? "").trim() : "";
}

async function renderChips() {
  const box = $("#v-cats");
  let cats = [];
  try {
    cats = await categories();
  } catch {
    return;
  }
  const chip = (href, label, on, adult) => {
    const a = document.createElement("a");
    a.href = href;
    a.dataset.link = "";
    a.className = `vchip${on ? " on" : ""}${adult ? " adult" : ""}`;
    a.textContent = label;
    return a;
  };
  box.replaceChildren(
    chip("/videos", "All", mode === "all" && !q),
    ...cats.map((c) => chip(`/c/${encodeURIComponent(c.slug)}`, c.isAdult ? `${c.name} · 18+` : c.name, mode === "category" && c.slug === slug, c.isAdult)),
  );
}

function setHead(title, sub) {
  $("#v-title").textContent = title;
  $("#v-sub").textContent = sub ?? "";
  $("#v-sub").hidden = !sub;
  document.title = `${title} · Camemory`;
}

function query() {
  const p = new URLSearchParams({ limit: "24" });
  if (mode === "category") p.set("category", slug);
  if (mode === "channel") p.set("author", author);
  if (q) p.set("q", q);
  if (next) p.set("before", next);
  return p;
}

async function load(reset = false) {
  if (loading && !reset) return;
  const t = ++token;
  loading = true;
  if (reset) next = null;
  try {
    const data = await api(`/api/posts?${query()}`);
    if (t !== token) return;
    if (reset) grid.replaceChildren();
    if (data.ageGate) {
      if (data.category) setHead(data.category.name, data.category.description);
      $("#v-gate").hidden = false;
      $("#v-body").hidden = true;
      ageGate($("#v-gate"), () => {
        categories(true);
        enter({ ...me, path: location.pathname + location.search });
      });
      return;
    }
    $("#v-gate").hidden = true;
    $("#v-body").hidden = false;
    if (reset) {
      if (mode === "category" && data.category) setHead(data.category.name, data.category.description);
      else if (mode === "channel") {
        const name = data.posts[0]?.author.name ?? (author === "owner" ? "Owner" : author);
        const mine = (me.role === "owner" && author === "owner") || (me.name && me.name.toLowerCase().replace(/\s+/g, " ") === author);
        setHead(name, mine ? "Your channel. Unlisted posts show here too, only for you." : "Channel");
      } else setHead(q ? `Search: ${q}` : "Videos", q ? null : "Everything people have posted. Anyone can watch.");
    }
    for (const p of data.posts) grid.append(postCard(p, { extra: mode === "channel" }));
    next = data.next;
    $("#v-more").hidden = !next;
    const empty = grid.children.length === 0;
    $("#v-empty").hidden = !empty;
    if (empty) {
      $("#v-empty-title").textContent = q ? "Nothing matches" : mode === "channel" ? "No posts yet" : "Nothing posted yet";
      $("#v-empty-text").textContent = q
        ? "Try other words, a name, or a #tag."
        : "Members post photos and recordings from the Library, or videos from other sites by link.";
    }
  } catch (err) {
    if (t !== token) return;
    if (err.status === 404) {
      setHead("Not found", "There's no such category.");
      grid.replaceChildren();
      $("#v-empty").hidden = true;
    } else toast(`Couldn't load videos: ${err.message}`, "error");
  } finally {
    if (t === token) loading = false;
  }
}

// ---------- From around the web (category pages) ----------
async function loadFeed() {
  const box = $("#v-feed");
  box.hidden = true;
  if (mode !== "category") return;
  const t = token;
  try {
    const { items } = await api(`/api/feeds?category=${encodeURIComponent(slug)}`);
    if (t !== token || !items.length) return;
    $("#v-feed-grid").replaceChildren(...items.map((it) => feedCard(it, play)));
    box.hidden = false;
  } catch {
    // Optional extra; nothing to show.
  }
}

const player = $("#feed-player");
let playing = null;
function play(item) {
  playing = item;
  $("#fp-frame").replaceChildren(iframe(item.embedUrl, item.title));
  $("#fp-title").textContent = item.title;
  $("#fp-sub").textContent = [item.author, item.provider].filter(Boolean).join(" · ");
  $("#fp-open").href = item.sourceUrl;
  $("#fp-open").textContent = `Open on ${item.provider}`;
  if (!player.open) player.showModal();
}
player.addEventListener("close", () => $("#fp-frame").replaceChildren());
$("#fp-close").addEventListener("click", () => player.close());
$("#fp-post").addEventListener("click", async () => {
  const item = playing;
  player.close();
  const post = await openPostDialog({ link: item.sourceUrl, title: item.title, category: slug });
  if (post) go(`/v/${post.id}`);
});

// ---------- Search and posting ----------
$("#v-search").addEventListener("submit", (e) => {
  e.preventDefault();
  const term = $("#v-q").value.trim();
  go(term ? `/videos?q=${encodeURIComponent(term)}` : "/videos");
});
$("#v-post").addEventListener("click", async () => {
  const post = await openPostDialog({ category: mode === "category" ? slug : "" });
  if (post) go(`/v/${post.id}`);
});
$("#v-more").addEventListener("click", () => load());
new IntersectionObserver((entries) => {
  if (entries.some((e) => e.isIntersecting) && next && !loading) load();
}, { rootMargin: "600px" }).observe($("#v-more"));

export function enter({ role, name, path }) {
  me = { role, name };
  parse(path);
  $("#v-q").value = q;
  view.dataset.mode = mode;
  $("#v-feed").hidden = true;
  renderChips();
  load(true).then(loadFeed);
}

export function leave() {
  token++;
  if (player.open) player.close();
}
