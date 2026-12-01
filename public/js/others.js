import { wsUrl, toast } from "./util.js";
import { PacketPlayer, packetTag, AUDIO_PACKET, FRAME_PACKET } from "./audio-net.js";

// Everyone else who's live, shown as small boxes in Studio (like the other people in a
// call). Watches over its own viewer connection; tap a box's speaker to hear that person.

const camName = (c) => (typeof c?.meta?.name === "string" && c.meta.name.trim()) || `Camera ${(c?.slot ?? 0) + 1}`;

export class OthersView {
  /**
   * root: section to show/hide; grid: where the boxes go.
   * ownId(): this Studio's camera id while it's live (to leave yourself out).
   * onOpen(cam): a box was tapped (cam = its status entry).
   * isLiveHere(): this device is sending its own mic (to suggest headphones).
   */
  constructor(root, grid, { ownId, onOpen, isLiveHere, onCount }) {
    this.root = root;
    this.grid = grid;
    this.ownId = ownId;
    this.onOpen = onOpen;
    this.isLiveHere = isLiveHere;
    this.onCount = onCount ?? (() => {});
    this.ws = null;
    this.active = false;
    this.retry = 0;
    this.timer = null;
    this.ping = null;
    this.cams = [];
    this.tiles = new Map();
    this.hear = null;
    this.lastWatch = "";
    this.audio = null;
    this.player = null;
    this.hinted = false;
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.connect();
    this.ping = setInterval(() => this.ws?.readyState === WebSocket.OPEN && this.ws.send("ping"), 25000);
  }

  stop() {
    this.active = false;
    clearTimeout(this.timer);
    clearInterval(this.ping);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.setHear(null);
    this.cams = [];
    this.render();
  }

  /** Call when this Studio goes live or stops (its own box shouldn't be listed). */
  refresh() {
    this.render();
  }

  connect() {
    clearTimeout(this.timer);
    const ws = new WebSocket(wsUrl("/api/live/ws?v=2"));
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.lastWatch = "";
    ws.onopen = () => {
      this.retry = 0;
      this.sync();
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      if (typeof e.data !== "string") {
        const buf = e.data;
        if (!buf.byteLength) return;
        const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
        if (head[0] === FRAME_PACKET && buf.byteLength > 2) this.frame(head[1], new Uint8Array(buf, 2));
        else if (head[0] === AUDIO_PACKET && this.player && packetTag(buf) === this.hear) this.player.play(buf);
        return;
      }
      if (e.data === "pong") return;
      const msg = JSON.parse(e.data);
      if (msg.type === "status") {
        this.cams = msg.cams ?? [];
        this.render();
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.cams = [];
      this.render();
      if (this.active) this.timer = setTimeout(() => this.connect(), Math.min(15000, 1000 * 2 ** this.retry++));
    };
  }

  others() {
    const own = this.ownId();
    return this.cams.filter((c) => c.id !== own);
  }

  /** Frames for everyone else (not ourselves), sound from the one we're hearing. */
  sync() {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const slots = this.others().map((c) => c.slot);
    if (this.hear !== null && !slots.includes(this.hear)) this.setHear(null);
    const msg = JSON.stringify({ type: "watch", cams: slots, audio: this.hear });
    if (msg === this.lastWatch) return;
    this.lastWatch = msg;
    this.ws.send(msg);
  }

  async frame(slot, data) {
    try {
      const t = this.tiles.get(slot);
      const mime = this.cams.find((c) => c.slot === slot)?.meta?.mime ?? "image/jpeg";
      const bmp = await createImageBitmap(new Blob([data], { type: mime }));
      if (t) {
        const c = t.canvas;
        if (c.width !== bmp.width || c.height !== bmp.height) {
          c.width = bmp.width;
          c.height = bmp.height;
        }
        c.getContext("2d").drawImage(bmp, 0, 0);
        t.wait.hidden = true;
      }
      bmp.close();
    } catch {
      /* skip a bad frame */
    } finally {
      if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(`a${slot}`);
    }
  }

  setHear(slot) {
    this.hear = slot;
    if (slot !== null) {
      if (!this.audio) {
        try {
          this.audio = new AudioContext({ latencyHint: "playback" });
          this.player = new PacketPlayer(this.audio, this.audio.destination);
        } catch {
          return;
        }
      }
      this.audio.resume().catch(() => {});
      this.player.reset();
      if (this.isLiveHere() && !this.hinted) {
        this.hinted = true;
        toast("Use headphones while you listen, so your microphone doesn't send their voice back out.", "info", 6000);
      }
    } else if (this.audio?.state === "running") {
      this.audio.suspend().catch(() => {});
    }
    for (const [s, t] of this.tiles) {
      const on = s === slot;
      t.el.classList.toggle("hearing", on);
      t.snd.textContent = on ? "🔊" : "🔇";
      t.snd.setAttribute("aria-pressed", String(on));
    }
    this.lastWatch = "";
    this.sync();
  }

  render() {
    const list = this.others();
    this.root.hidden = !this.active || list.length === 0;
    this.onCount(list.length);
    const slots = new Set(list.map((c) => c.slot));
    for (const [slot, t] of this.tiles) {
      if (slots.has(slot)) continue;
      t.el.remove();
      this.tiles.delete(slot);
    }
    for (const cam of list) {
      let t = this.tiles.get(cam.slot);
      if (!t) {
        const el = document.createElement("div");
        el.className = "other";
        el.innerHTML = `<canvas></canvas><span class="cam-wait">Starting…</span><span class="cam-label"><b></b><i class="cam-rec">Rec</i></span><button type="button" class="glass round snd" aria-pressed="false">🔇</button>`;
        t = { el, canvas: el.querySelector("canvas"), wait: el.querySelector(".cam-wait"), snd: el.querySelector(".snd") };
        const slot = cam.slot;
        t.snd.addEventListener("click", () => this.setHear(this.hear === slot ? null : slot));
        t.canvas.addEventListener("click", () => this.onOpen(this.cams.find((c) => c.slot === slot)));
        this.tiles.set(slot, t);
      }
      t.el.querySelector("b").textContent = camName(cam);
      t.el.querySelector(".cam-rec").hidden = !cam.state?.recording;
      t.snd.title = cam.meta?.audio ? `Hear ${camName(cam)}` : `${camName(cam)} isn't sending sound`;
      t.snd.disabled = !cam.meta?.audio;
      t.canvas.title = `Watch ${camName(cam)} on the Live page`;
      this.grid.append(t.el);
    }
    this.sync();
  }
}
