// Shared bits of the Videos side: post cards, thumbnails, players for other sites, the 18+
// check and the category list.
import { api, fmtDuration } from "./util.js";

export const go = (path) => window.dispatchEvent(new CustomEvent("navigate", { detail: path }));

export function fmtCount(n) {
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0).replace(/\.0$/, "")}K`;
  return `${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
}

export function fmtAgo(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  const steps = [[60, "second"], [60, "minute"], [24, "hour"], [7, "day"], [4.345, "week"], [12, "month"], [Infinity, "year"]];
  let v = s;
  for (const [n, unit] of steps) {
    if (v < n) {
      const k = Math.floor(v);
      return k <= 0 && unit === "second" ? "just now" : `${k} ${unit}${k === 1 ? "" : "s"} ago`;
    }
    v /= n;
  }
  return "";
}

export const plural = (n, word) => `${fmtCount(n)} ${word}${n === 1 ? "" : "s"}`;

/** The picture for a post's card, or null. */
export function thumbFor(post) {
  if (post.kind === "media") {
    if (post.hasThumb) return `/api/media/${post.mediaId}/thumb`;
    if (post.mediaKind === "photo") return `/api/media/${post.mediaId}/file`;
    return null;
  }
  return post.thumbUrl || null;
}

/** A player URL from another site, ready for an iframe on this page. */
export function embedSrc(url) {
  const u = new URL(url);
  // Twitch only plays inside pages it's told about.
  if (u.hostname.endsWith("twitch.tv")) u.searchParams.set("parent", location.hostname);
  return u.toString();
}

export function iframe(url, title) {
  const f = document.createElement("iframe");
  f.src = embedSrc(url);
  f.title = title || "Video";
  f.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
  // Players such as YouTube refuse to load without knowing which site embeds them.
  f.referrerPolicy = "strict-origin-when-cross-origin";
  return f;
}

/** A card linking to a post. `extra` adds likes and comments (your channel). */
export function postCard(post, { extra = false } = {}) {
  const a = document.createElement("a");
  a.className = "vcard";
  a.href = `/v/${post.id}`;
  a.dataset.link = "";
  const pic = document.createElement("div");
  pic.className = "vthumb";
  const src = thumbFor(post);
  if (src) {
    const img = new Image();
    img.loading = "lazy";
    img.decoding = "async";
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.src = src;
    img.onerror = () => img.remove();
    pic.append(img);
  }
  const corner = document.createElement("span");
  corner.className = "vbadge";
  if (post.mediaKind === "video" && post.durationMs) corner.textContent = fmtDuration(post.durationMs);
  else if (post.mediaKind === "photo") corner.textContent = "Photo";
  else if (post.provider) corner.textContent = post.provider;
  if (corner.textContent) pic.append(corner);
  if (post.visibility === "unlisted") {
    const u = document.createElement("span");
    u.className = "vbadge left";
    u.textContent = "Unlisted";
    pic.append(u);
  }
  if (post.isAdult) {
    const u = document.createElement("span");
    u.className = "vbadge left adult";
    u.textContent = "18+";
    pic.append(u);
  }
  const meta = document.createElement("div");
  meta.className = "vmeta";
  const t = document.createElement("b");
  t.textContent = post.title;
  const sub = document.createElement("span");
  sub.className = "muted small";
  const bits = [post.author.name, plural(post.views, "view"), fmtAgo(post.createdAt)];
  if (extra) bits.splice(2, 0, plural(post.likes, "like"), plural(post.comments, "comment"));
  sub.textContent = bits.join(" · ");
  meta.append(t, sub);
  a.append(pic, meta);
  return a;
}

/** A card for a video from another site; opens a player (or the site) when clicked. */
export function feedCard(item, onPlay) {
  const el = document.createElement(item.embedUrl ? "button" : "a");
  el.className = "vcard";
  if (!item.embedUrl) {
    el.href = item.sourceUrl;
    el.target = "_blank";
    el.rel = "noopener noreferrer";
  } else {
    el.type = "button";
    el.addEventListener("click", () => onPlay(item));
  }
  const pic = document.createElement("div");
  pic.className = "vthumb";
  if (item.thumbUrl) {
    const img = new Image();
    img.loading = "lazy";
    img.alt = "";
    img.referrerPolicy = "no-referrer";
    img.src = item.thumbUrl;
    img.onerror = () => img.remove();
    pic.append(img);
  }
  const corner = document.createElement("span");
  corner.className = "vbadge";
  corner.textContent = item.embedUrl ? item.provider : `${item.provider} ↗`;
  pic.append(corner);
  const meta = document.createElement("div");
  meta.className = "vmeta";
  const t = document.createElement("b");
  t.textContent = item.title;
  const sub = document.createElement("span");
  sub.className = "muted small";
  sub.textContent = item.author || item.provider;
  meta.append(t, sub);
  el.append(pic, meta);
  return el;
}

let categoriesP = null;
/** The categories (cached for the page's life; pass fresh to reload). */
export function categories(fresh = false) {
  if (fresh || !categoriesP) categoriesP = api("/api/categories").then((r) => r.categories).catch((e) => ((categoriesP = null), Promise.reject(e)));
  return categoriesP;
}

/** Fills `box` with the 18+ question; calls onOk once confirmed. */
export function ageGate(box, onOk) {
  box.replaceChildren();
  const card = document.createElement("div");
  card.className = "login-card age-gate";
  card.innerHTML = `
    <div class="age-mark">18+</div>
    <h1>Adults only</h1>
    <p class="muted">Legal+ is for viewers 18 and older. Are you 18 or older?</p>
    <button class="primary" type="button" data-yes>Yes, I'm 18 or older</button>
    <a class="button" href="/videos" data-link>No, take me back</a>`;
  card.querySelector("[data-yes]").addEventListener("click", async (e) => {
    e.currentTarget.disabled = true;
    try {
      await api("/api/age", { method: "POST", body: { confirm: true } });
      onOk();
    } catch {
      e.currentTarget.disabled = false;
    }
  });
  box.append(card);
}
