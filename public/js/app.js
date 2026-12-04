import { $, $$, api, toast, report } from "./util.js";
import * as live from "./live.js";
import * as studio from "./studio.js";
import * as library from "./library.js";
import * as editor from "./editor.js";
import * as people from "./people.js";
import * as videos from "./videos.js";
import * as watch from "./watch.js";

// Anyone can watch Live and Videos without signing in. Studio and the Library need an
// approved account (or the owner); People (approving sign-ups) is the owner's.

const login = { enter: enterLogin };
const views = { live, studio, library, edit: editor, people, login, videos, watch };
const routes = { "/": "live", "/live": "live", "/studio": "studio", "/library": "library", "/people": "people", "/signin": "login", "/videos": "videos" };
const routeFor = (path) => {
  if (/^\/edit\/[0-9a-z-]+$/.test(path)) return "edit";
  if (/^\/v\/[^/]+$/.test(path)) return "watch";
  if (/^\/(c|u)\/[^/]+$/.test(path)) return "videos";
  return routes[path] ?? "live";
};
// Views that show something different for each address, so they're entered again.
const reenter = new Set(["edit", "studio", "login", "videos", "watch"]);

let me = { role: "guest", name: null };
let current = null;
let afterLogin = null; // where to go once signed in
const isMember = () => me.role === "owner" || me.role === "member";

function applyRole() {
  const b = document.body.classList;
  b.toggle("is-owner", me.role === "owner");
  b.toggle("is-member", isMember());
  b.toggle("is-guest", me.role === "guest");
  b.toggle("is-pending", me.role === "pending");
  $("#me").textContent = me.role === "pending" ? `${me.name} · waiting for approval` : me.role === "guest" ? "" : me.name ?? "";
  $(".topbar").hidden = false;
  if (me.role === "owner") people.refreshBadge();
}

function show(name) {
  // The Library and editor need an approved account; People is the owner's.
  if ((name === "library" || name === "edit") && !isMember()) {
    afterLogin = location.pathname;
    name = me.role === "pending" ? "studio" : "login";
  }
  if (name === "people" && me.role !== "owner") name = "live";
  // The editor and Studio are re-entered (a new item, or after signing in).
  if (current === name && !reenter.has(name)) return;
  if (current) {
    views[current].leave?.();
    $(`#view-${current}`).hidden = true;
  }
  current = name;
  $(`#view-${name}`).hidden = false;
  const tab = name === "watch" ? "videos" : name;
  $$(".topbar nav a").forEach((a) => a.classList.toggle("active", a.dataset.route === tab));
  const titles = { edit: "Edit", login: "Sign in" };
  document.title = `${titles[name] ?? name[0].toUpperCase() + name.slice(1)} · Camemory`;
  views[name].enter?.({ role: me.role, name: me.name, path: location.pathname });
}

function navigate(path, push = true) {
  const url = new URL(path, location.origin);
  const name = routeFor(url.pathname);
  // Unsaved edits or an export in progress: let the editor ask first.
  if (current === "edit" && url.pathname !== editor.path() && !editor.canLeave()) {
    if (!push) history.pushState({}, "", editor.path());
    return;
  }
  const full = url.pathname + url.search;
  if (push && location.pathname + location.search !== full) history.pushState({}, "", full);
  show(name);
}

// ---------- Sign in / create an account ----------

function enterLogin() {
  const signup = new URLSearchParams(location.search).has("signup");
  $("#login-form").hidden = signup;
  $("#signup-form").hidden = !signup;
  $("#login-error").textContent = "";
  $("#signup-error").textContent = "";
  $("#login-why").textContent = afterLogin?.startsWith("/library") || afterLogin?.startsWith("/edit")
    ? "Sign in to see the Library."
    : /^\/(v|c|u|videos)\b/.test(afterLogin ?? "")
      ? "Sign in to comment, like and post. Anyone can watch without an account."
      : "Sign in to use Studio and the Library. Anyone can watch Live and Videos without an account.";
  setTimeout(() => (signup ? $("#signup-name") : $("#login-name")).focus(), 50);
}

function signedIn(r) {
  me = { role: r.role, name: r.name };
  applyRole();
  const to = afterLogin ?? (me.role === "pending" ? "/" : "/studio");
  afterLogin = null;
  navigate(to);
  if (me.role === "pending") {
    toast(`Thanks, ${me.name}! The owner needs to approve your account before you can use Studio. You can watch Live meanwhile.`, "ok", 9000);
  }
  watchApproval();
}

$("#to-signup").addEventListener("click", (e) => {
  e.preventDefault();
  navigate("/signin?signup=1");
});
$("#to-signin").addEventListener("click", (e) => {
  e.preventDefault();
  navigate("/signin");
});

$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#login-form button");
  btn.disabled = true;
  $("#login-error").textContent = "";
  try {
    signedIn(await api("/api/login", { method: "POST", body: { name: $("#login-name").value, password: $("#password").value } }));
    $("#password").value = "";
  } catch (err) {
    $("#login-error").textContent = err.message;
    $("#password").select();
  } finally {
    btn.disabled = false;
  }
});

$("#signup-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("#signup-form button");
  $("#signup-error").textContent = "";
  if ($("#signup-password").value !== $("#signup-password2").value) {
    $("#signup-error").textContent = "The passwords don't match";
    return;
  }
  btn.disabled = true;
  try {
    signedIn(await api("/api/signup", { method: "POST", body: { name: $("#signup-name").value, password: $("#signup-password").value } }));
    $("#signup-password").value = $("#signup-password2").value = "";
  } catch (err) {
    $("#signup-error").textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

$("#logout").addEventListener("click", async () => {
  if (studio.isBusy() && !confirm("You're live or recording. Sign out and stop?")) return;
  studio.shutdown();
  await api("/api/logout", { method: "POST" }).catch(() => {});
  me = { role: "guest", name: null };
  applyRole();
  watchApproval();
  navigate("/");
});

// While an account waits for approval, check now and then so Studio opens by itself.
let approvalTimer = null;
function watchApproval() {
  clearInterval(approvalTimer);
  if (me.role !== "pending") return;
  approvalTimer = setInterval(async () => {
    const r = await api("/api/me").catch(() => null);
    if (!r || r.role === "pending") return;
    clearInterval(approvalTimer);
    me = { role: r.role, name: r.name };
    applyRole();
    if (me.role === "member") {
      toast("You're approved! Studio is open: you can go live with your own box.", "ok", 8000);
      if (current === "studio") show("studio");
    }
  }, 30000);
}

/** Something said "sign in required": find out who we are now and react. */
async function recheck() {
  const r = await api("/api/me").catch(() => null);
  if (!r) return;
  const was = me.role;
  me = { role: r.role, name: r.name };
  applyRole();
  if (was === me.role) return;
  // No longer allowed in Studio: stop the camera, live stream and recording here too.
  if (!isMember()) studio.shutdown();
  if ((current === "library" || current === "edit") && !isMember()) {
    afterLogin = location.pathname;
    navigate("/signin");
    toast("Please sign in again.", "error");
  } else if (current === "studio" || current === "people") {
    show(current);
  }
  if (!isMember() && was !== "guest") toast(me.role === "guest" ? "You've been signed out." : "Your account is waiting for approval.", "error", 6000);
}

document.addEventListener("click", (e) => {
  const a = e.target.closest("a[data-link]");
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  const u = new URL(a.href);
  if (u.pathname === "/signin" && current !== "login") afterLogin ??= current === "live" ? null : location.pathname;
  navigate(u.pathname + u.search);
});
window.addEventListener("popstate", () => navigate(location.pathname + location.search, false));
// Views ask to go somewhere (after posting, searching) with this event.
window.addEventListener("navigate", (e) => navigate(e.detail));
window.addEventListener("unauthorized", recheck);
// Anything that breaks for a signed-in member is logged on the server (see util.report).
window.addEventListener("error", (e) => report("error", e.error ?? e.message, { at: `${e.filename?.split("/").pop()}:${e.lineno}` }));
window.addEventListener("unhandledrejection", (e) => report("rejection", e.reason));
window.addEventListener("beforeunload", (e) => {
  if (studio.isBusy() || editor.isBusy() || library.isBusy()) e.preventDefault();
});

try {
  const r = await api("/api/me");
  me = { role: r.role, name: r.name };
} catch {
  me = { role: "guest", name: null };
}
applyRole();
watchApproval();
navigate(location.pathname + location.search, false);
