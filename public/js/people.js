import { $, api, toast, fmtDateTime } from "./util.js";

// People (owner only): approve sign-ups so they can use Studio and the Library, or remove
// accounts. Removing someone also takes their box off the air.

let timer = null;

function ago(t) {
  if (!t) return "never";
  const s = (Date.now() - t) / 1000;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return fmtDateTime(t);
}

function setBadge(accounts) {
  const n = accounts.filter((a) => a.status === "pending").length;
  const b = $("#people-badge");
  b.hidden = !n;
  b.textContent = String(n);
  b.title = `${n} waiting for approval`;
}

/** Updates the count of sign-ups waiting on the People tab. */
export async function refreshBadge() {
  try {
    setBadge((await api("/api/accounts")).accounts);
  } catch {
    /* not the owner, or offline */
  }
}
setInterval(() => document.body.classList.contains("is-owner") && document.visibilityState === "visible" && refreshBadge(), 60000);

async function act(a, what) {
  try {
    if (what === "approve") {
      await api(`/api/accounts/${a.id}/approve`, { method: "POST" });
      toast(`${a.name} can now use Studio`, "ok", 2500);
    } else {
      const q = a.status === "pending"
        ? `Decline ${a.name}'s sign-up? They'll still be able to watch Live.`
        : `Remove ${a.name}'s account? They'll lose Studio and the Library, and their box goes off the air. Photos and recordings they saved stay in the library.`;
      if (!confirm(q)) return;
      await api(`/api/accounts/${a.id}`, { method: "DELETE" });
      toast(a.status === "pending" ? "Declined" : "Removed", "ok", 2000);
    }
  } catch (err) {
    toast(`Couldn't do that: ${err.message}`, "error");
  }
  load();
}

async function load() {
  let accounts;
  try {
    ({ accounts } = await api("/api/accounts"));
  } catch (err) {
    toast(`Couldn't load accounts: ${err.message}`, "error");
    return;
  }
  setBadge(accounts);
  const pending = accounts.filter((a) => a.status === "pending").length;
  $("#people-stats").textContent = accounts.length ? `${accounts.length - pending} member${accounts.length - pending === 1 ? "" : "s"}${pending ? ` · ${pending} waiting` : ""}` : "";
  $("#people-empty").hidden = accounts.length > 0;
  $("#people-list").replaceChildren(...accounts.map((a) => {
    const row = document.createElement("div");
    row.className = `person ${a.status}`;
    const who = document.createElement("div");
    who.className = "who";
    const name = document.createElement("b");
    name.textContent = a.name;
    const chip = document.createElement("span");
    chip.className = `chip ${a.status === "pending" ? "waiting" : "member"}`;
    chip.textContent = a.status === "pending" ? "Waiting for you" : "Member";
    const meta = document.createElement("span");
    meta.className = "muted small";
    meta.textContent = `Signed up ${ago(a.createdAt)} · last seen ${ago(a.lastSeen)}`;
    who.append(name, chip, meta);
    const buttons = document.createElement("div");
    buttons.className = "acts";
    const button = (text, cls, what) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = cls;
      b.textContent = text;
      b.addEventListener("click", () => act(a, what));
      return b;
    };
    if (a.status === "pending") buttons.append(button("Approve", "primary small", "approve"), button("Decline", "small ghost", "remove"));
    else buttons.append(button("Remove", "small ghost danger", "remove"));
    row.append(who, buttons);
    return row;
  }));
}

export function enter() {
  load();
  clearInterval(timer);
  timer = setInterval(load, 20000);
}

export function leave() {
  clearInterval(timer);
}
