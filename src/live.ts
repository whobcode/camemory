import { DurableObject } from "cloudflare:workers";
import { sessionEpoch } from "./auth";

type Role = "broadcaster" | "viewer";

interface Attachment {
	role: Role;
	owner: boolean;
	id: string;
	since: number;
	/** Which passwords were current when this connection signed in (see sessionEpoch). */
	epoch?: string;
	/** The account behind this connection ("owner", an account id, or "" for a guest). */
	user?: string;

	// ---- Viewers ----
	/** 2 for pages that understand several cameras; older pages only see the main camera. */
	v?: number;
	/** Older pages: sound on for the main camera. Newer pages: the camera slot to hear, or null. */
	audio?: boolean | number | null;
	/** Camera slots to send frames for (null = every camera). */
	watch?: number[] | null;
	/** Camera slot this viewer is talking to, if they are. */
	talk?: number | null;
	/** Tags this viewer's voice packets (1-250) while talking. */
	voice?: number;

	// ---- Cameras (Studio) ----
	/** Stable id of the camera (one per device and webcam), so a reload takes over its old slot. */
	cam?: string;
	/** Small number viewers use to tell cameras apart. */
	slot?: number;
	/** Stream info and studio state, kept here so they survive hibernation. */
	meta?: Record<string, unknown> | null;
	state?: Record<string, unknown> | null;
}

interface Frame {
	raw: ArrayBuffer;
	tagged: ArrayBuffer | null;
	at: number;
	seq: number;
}

const COMMANDS = new Set(["snapshot", "record-start", "record-stop", "night-on", "night-off"]);
const REACTIONS = new Set(["hearts", "balloons", "confetti", "fireworks", "lasers", "rain", "snow", "thumbs"]);
const OPEN = 1;
const MAX_CAMERAS = 8;
/** Binary message types (first byte). Images start with 0xFF (JPEG) or "R" (WebP). */
const AUDIO_PACKET = 1; // camera sound; also a viewer's voice on the way in. Byte 11 = camera slot.
const FRAME_PACKET = 2; // [2, slot, ...image] to pages that understand several cameras
const TALK_PACKET = 3; // a viewer's voice on the way out. Byte 11 = voice id.
const MAX_TALK_BYTES = 4096;
const STALE_MS = 90_000;
/** Close code telling the page its session ended (passwords changed): it should show sign-in. */
const SIGNED_OUT = 4001;
const REACT_GAP_MS = 1200;

function parse(msg: string): Record<string, unknown> | null {
	try {
		const v = JSON.parse(msg);
		return v && typeof v === "object" ? v : null;
	} catch {
		return null;
	}
}

const slotOf = (v: unknown): number | null => (Number.isInteger(v) && (v as number) >= 0 && (v as number) < MAX_CAMERAS ? (v as number) : null);

/**
 * Relays camera frames from any number of Studio cameras to any number of viewers.
 *
 * Frames are binary WebSocket messages (JPEG/WebP). Each viewer acks a camera's frame
 * once it has drawn it, and only then gets that camera's newest frame, so slow viewers
 * drop frames instead of building up a backlog.
 *
 * Audio packets (binary, first byte 1, ~60 ms each) go straight to every viewer that
 * listens to that camera. Viewers can talk back: their voice packets go to the camera
 * they're watching (played on its speakers) and to the other people listening to it.
 */
export class LiveRoom extends DurableObject<Env> {
	private frames = new Map<number, Frame>();
	private sent = new Map<WebSocket, Map<number, number>>();
	private waiting = new Map<WebSocket, Set<number>>();
	private lastReact = new Map<WebSocket, number>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// Keepalive pings are answered without waking the object.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
		// Connections can outlive a deploy while the object hibernates; drop any opened
		// under passwords that have since changed.
		ctx.blockConcurrencyWhile(async () => this.dropSignedOut(await sessionEpoch(env)));
	}

	/** Closes every connection that signed in under different passwords. */
	private dropSignedOut(epoch: string) {
		let dropped = false;
		for (const ws of this.ctx.getWebSockets()) {
			if (this.attachment(ws).epoch === epoch) continue;
			try {
				ws.close(SIGNED_OUT, "Signed out");
			} catch {}
			dropped = true;
		}
		if (dropped) {
			this.frames.clear();
			this.waiting.clear();
			this.sent.clear();
		}
	}

	private open(tag: Role, except?: WebSocket): WebSocket[] {
		const now = Date.now();
		return this.ctx.getWebSockets(tag).filter((ws) => ws !== except && ws.readyState === OPEN && !this.stale(ws, now));
	}

	/** Viewers ping every 25 s; one that has stopped (closed laptop, lost network) is dropped. */
	private stale(ws: WebSocket, now: number): boolean {
		const a = this.attachment(ws);
		if (a.role !== "viewer") return false;
		const last = Math.max(a.since, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0);
		if (now - last < STALE_MS) return false;
		try {
			ws.close(1001, "No keepalive");
		} catch {}
		return true;
	}

	private attachment(ws: WebSocket): Attachment {
		return ws.deserializeAttachment() as Attachment;
	}

	private update(ws: WebSocket, patch: Partial<Attachment>): Attachment {
		const next = { ...this.attachment(ws), ...patch };
		ws.serializeAttachment(next);
		return next;
	}

	// ---------- Cameras ----------

	private cameras(except?: WebSocket): WebSocket[] {
		return this.open("broadcaster", except).sort((x, y) => (this.attachment(x).slot ?? 0) - (this.attachment(y).slot ?? 0));
	}

	private camera(slot: number | null | undefined, except?: WebSocket): WebSocket | null {
		if (slot === null || slot === undefined) return null;
		return this.cameras(except).find((b) => this.attachment(b).slot === slot) ?? null;
	}

	/** The camera older pages see: the one with the lowest slot. */
	private mainSlot(except?: WebSocket): number | null {
		const b = this.cameras(except)[0];
		return b ? (this.attachment(b).slot ?? 0) : null;
	}

	private watches(a: Attachment, slot: number, main: number | null): boolean {
		if (a.v === 2) return a.watch == null || a.watch.includes(slot);
		return slot === main;
	}

	private hears(a: Attachment, slot: number, main: number | null): boolean {
		if (a.v === 2) return a.audio === slot;
		return a.audio === true && slot === main;
	}

	private talkAllowed(cam: WebSocket): boolean {
		return this.attachment(cam).state?.talk === true;
	}

	// ---------- Status ----------

	private status(except?: WebSocket) {
		const viewers = this.open("viewer", except).map((v) => this.attachment(v));
		const main = this.mainSlot(except);
		const cams = this.cameras(except).map((b) => {
			const a = this.attachment(b);
			const slot = a.slot ?? 0;
			return {
				slot,
				id: a.cam ?? "main",
				since: a.since,
				meta: a.meta ?? null,
				state: a.state ?? null,
				viewers: viewers.filter((v) => this.watches(v, slot, main)).length,
				talkers: viewers.filter((v) => v.talk === slot).length,
			};
		});
		const first = cams[0];
		return {
			type: "status",
			live: !!first,
			since: first?.since ?? null,
			viewers: viewers.length,
			meta: first?.meta ?? null,
			state: first?.state ?? null,
			cams,
		};
	}

	private broadcastStatus(except?: WebSocket) {
		const status = this.status(except);
		const msg = JSON.stringify(status);
		for (const v of this.open("viewer", except)) this.trySend(v, msg);
		for (const b of this.cameras(except)) {
			const slot = this.attachment(b).slot;
			const cam = status.cams.find((c) => c.slot === slot);
			this.trySend(b, JSON.stringify({ type: "viewers", count: cam?.viewers ?? 0, total: status.viewers, cameras: status.cams.length }));
		}
	}

	private trySend(ws: WebSocket, data: string | ArrayBuffer) {
		try {
			ws.send(data);
		} catch {
			/* socket is closing */
		}
	}

	private event(ws: WebSocket, text: string, level = "error") {
		this.trySend(ws, JSON.stringify({ type: "event", level, text }));
	}

	// ---------- Frames ----------

	private sendFrame(ws: WebSocket, slot: number, a = this.attachment(ws)) {
		const f = this.frames.get(slot);
		if (!f) return;
		if (a.v === 2) {
			if (!f.tagged) {
				const out = new Uint8Array(f.raw.byteLength + 2);
				out[0] = FRAME_PACKET;
				out[1] = slot;
				out.set(new Uint8Array(f.raw), 2);
				f.tagged = out.buffer;
			}
			this.trySend(ws, f.tagged);
		} else {
			this.trySend(ws, f.raw);
		}
		let sent = this.sent.get(ws);
		if (!sent) this.sent.set(ws, (sent = new Map()));
		sent.set(slot, f.seq);
		let waiting = this.waiting.get(ws);
		if (!waiting) this.waiting.set(ws, (waiting = new Set()));
		waiting.add(slot);
	}

	/** Sends any watched camera's newest frame the viewer hasn't seen and isn't waiting on. */
	private catchUp(ws: WebSocket, a = this.attachment(ws)) {
		const main = this.mainSlot();
		for (const [slot, f] of this.frames) {
			if (!this.watches(a, slot, main) || this.waiting.get(ws)?.has(slot)) continue;
			if ((this.sent.get(ws)?.get(slot) ?? -1) < f.seq) this.sendFrame(ws, slot, a);
		}
	}

	private forgetSlot(slot: number) {
		this.frames.delete(slot);
		for (const m of this.sent.values()) m.delete(slot);
		for (const s of this.waiting.values()) s.delete(slot);
	}

	// ---------- Talk-back ----------

	private freeVoice(): number {
		const used = new Set(this.open("viewer").map((v) => this.attachment(v)).filter((a) => a.talk != null).map((a) => a.voice));
		for (let i = 1; i <= 250; i++) if (!used.has(i)) return i;
		return 250;
	}

	/** Stops a viewer talking (and tells the camera). */
	private endTalk(ws: WebSocket, why?: string) {
		const a = this.attachment(ws);
		if (a.talk == null) return;
		const cam = this.camera(a.talk);
		if (cam) this.trySend(cam, JSON.stringify({ type: "talk", voice: a.voice, on: false }));
		this.update(ws, { talk: null });
		if (ws.readyState === OPEN) this.trySend(ws, JSON.stringify({ type: "talk", on: false, cam: a.talk, text: why ?? null }));
	}

	// ---------- HTTP ----------

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/frame") {
			const slot = slotOf(Number(url.searchParams.get("cam") ?? NaN)) ?? this.mainSlot();
			const cam = this.camera(slot);
			const f = slot === null ? null : this.frames.get(slot);
			if (!cam || !f) return new Response("Camera is offline", { status: 404 });
			const meta = this.attachment(cam).meta as { mime?: string } | null;
			return new Response(f.raw.slice(0), {
				headers: {
					"content-type": meta?.mime ?? "image/jpeg",
					"cache-control": "no-store",
					"x-frame-age-ms": String(Date.now() - f.at),
				},
			});
		}
		if (url.pathname === "/status") return Response.json(this.status());
		if (url.pathname === "/kick") {
			// An account was removed: close its connections (the page then finds it's signed out).
			const user = url.searchParams.get("user");
			let n = 0;
			for (const ws of this.ctx.getWebSockets()) {
				if (!user || this.attachment(ws).user !== user) continue;
				try {
					ws.close(SIGNED_OUT, "Account removed");
				} catch {}
				n++;
			}
			return Response.json({ closed: n });
		}

		if (request.headers.get("upgrade") !== "websocket") {
			return new Response("Expected a WebSocket upgrade", { status: 426 });
		}

		const role: Role = request.headers.get("x-cm-role") === "broadcaster" ? "broadcaster" : "viewer";
		const owner = request.headers.get("x-cm-owner") === "1";
		const epoch = request.headers.get("x-cm-epoch") ?? "";
		this.dropSignedOut(epoch);
		const { 0: client, 1: server } = new WebSocketPair();
		const base: Attachment = { role, owner, id: crypto.randomUUID(), since: Date.now(), epoch, user: request.headers.get("x-cm-user") ?? "" };

		if (role === "broadcaster") {
			const cam = request.headers.get("x-cm-cam") || "main";
			// The same camera reconnecting (a reload, or another tab on the same device) takes over.
			let slot: number | null = null;
			for (const old of this.cameras()) {
				const a = this.attachment(old);
				if (a.cam !== cam && !(cam === "main" && !a.cam)) continue;
				slot = a.slot ?? 0;
				this.trySend(old, JSON.stringify({ type: "replaced" }));
				try {
					old.close(4000, "Another Studio session took over");
				} catch {}
			}
			if (slot === null) {
				const used = new Set(this.cameras().map((b) => this.attachment(b).slot));
				for (let i = 0; i < MAX_CAMERAS && slot === null; i++) if (!used.has(i)) slot = i;
			}
			this.ctx.acceptWebSocket(server, [role]);
			if (slot === null) {
				server.close(4002, `Up to ${MAX_CAMERAS} cameras can be live at once`);
				return new Response(null, { status: 101, webSocket: client });
			}
			server.serializeAttachment({ ...base, cam, slot } satisfies Attachment);
			this.forgetSlot(slot);
			this.trySend(server, JSON.stringify({ type: "hello", slot }));
			this.broadcastStatus();
			return new Response(null, { status: 101, webSocket: client });
		}

		const v = Number(request.headers.get("x-cm-v")) === 2 ? 2 : undefined;
		this.ctx.acceptWebSocket(server, [role]);
		const a: Attachment = { ...base, v, audio: v === 2 ? null : false, watch: null, talk: null };
		server.serializeAttachment(a);
		server.send(JSON.stringify(this.status()));
		if (!v && this.cameras().length > 1) {
			this.event(server, "More cameras are live. Reload this page to see all of them.", "info");
		}
		this.catchUp(server, a);
		this.broadcastStatus();
		return new Response(null, { status: 101, webSocket: client });
	}

	// ---------- Messages ----------

	async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
		if (ws.readyState !== OPEN) return; // e.g. just dropped for an old session
		const a = this.attachment(ws);
		if (a.role === "broadcaster") return this.fromCamera(ws, a, message);
		return this.fromViewer(ws, a, message);
	}

	private fromCamera(ws: WebSocket, a: Attachment, message: string | ArrayBuffer) {
		const slot = a.slot ?? 0;
		if (typeof message !== "string") {
			if (message.byteLength === 0) return;
			const bytes = new Uint8Array(message);
			const main = this.mainSlot();
			if (bytes[0] === AUDIO_PACKET) {
				if (bytes.byteLength < 16) return;
				bytes[11] = slot;
				for (const v of this.open("viewer")) if (this.hears(this.attachment(v), slot, main)) this.trySend(v, message);
				return;
			}
			const prev = this.frames.get(slot);
			this.frames.set(slot, { raw: message, tagged: null, at: Date.now(), seq: (prev?.seq ?? 0) + 1 });
			for (const v of this.open("viewer")) {
				const va = this.attachment(v);
				if (this.watches(va, slot, main) && !this.waiting.get(v)?.has(slot)) this.sendFrame(v, slot, va);
			}
			return;
		}
		const msg = parse(message);
		if (!msg) return;
		if (msg.type === "meta" || msg.type === "state") {
			const next = this.update(ws, { [msg.type]: (msg[msg.type] as Record<string, unknown>) ?? null });
			if (msg.type === "state" && next.state?.talk !== true) {
				for (const v of this.open("viewer")) {
					if (this.attachment(v).talk === slot) this.endTalk(v, "The camera turned talk-back off");
				}
			}
			this.broadcastStatus();
		} else if (msg.type === "event") {
			const out = JSON.stringify({ type: "event", level: msg.level ?? "info", text: String(msg.text ?? ""), cam: slot });
			const main = this.mainSlot();
			for (const v of this.open("viewer")) if (this.watches(this.attachment(v), slot, main)) this.trySend(v, out);
		}
	}

	private fromViewer(ws: WebSocket, a: Attachment, message: string | ArrayBuffer) {
		if (typeof message !== "string") {
			// The viewer's voice, while talking to a camera.
			if (a.talk == null || message.byteLength < 16 || message.byteLength > MAX_TALK_BYTES) return;
			const bytes = new Uint8Array(message);
			if (bytes[0] !== AUDIO_PACKET) return;
			const cam = this.camera(a.talk);
			if (!cam || !this.talkAllowed(cam)) return;
			bytes[0] = TALK_PACKET;
			bytes[11] = a.voice ?? 1;
			this.trySend(cam, message);
			const main = this.mainSlot();
			for (const v of this.open("viewer", ws)) {
				const va = this.attachment(v);
				if (va.v === 2 && this.hears(va, a.talk, main)) this.trySend(v, message);
			}
			return;
		}
		if (message === "ack") {
			// Older pages: one camera.
			this.waiting.get(ws)?.clear();
			this.catchUp(ws, a);
			return;
		}
		if (message.length < 4 && message[0] === "a") {
			const slot = slotOf(Number(message.slice(1)));
			if (slot === null) return;
			this.waiting.get(ws)?.delete(slot);
			const f = this.frames.get(slot);
			if (f && (this.sent.get(ws)?.get(slot) ?? -1) < f.seq && this.watches(a, slot, this.mainSlot())) this.sendFrame(ws, slot, a);
			return;
		}
		const msg = parse(message);
		if (!msg) return;

		if (msg.type === "audio") {
			// Older pages: sound on/off for the main camera.
			this.update(ws, { audio: msg.on === true });
			return;
		}
		if (msg.type === "watch") {
			const watch = Array.isArray(msg.cams) ? msg.cams.map(slotOf).filter((s): s is number => s !== null) : null;
			const next = this.update(ws, { watch, audio: slotOf(msg.audio) });
			this.catchUp(ws, next);
			this.broadcastStatus();
			return;
		}
		if (msg.type === "talk") {
			if (msg.on !== true) {
				this.endTalk(ws);
				this.broadcastStatus();
				return;
			}
			const slot = slotOf(msg.cam) ?? this.mainSlot();
			const cam = this.camera(slot);
			let problem: string | null = null;
			if (!cam) problem = "The camera is offline";
			else if (this.attachment(cam).state?.talk === undefined) problem = "Reload Studio on the camera computer so it can hear you";
			else if (!this.talkAllowed(cam)) problem = "The camera has talk-back turned off";
			if (problem || slot === null || !cam) {
				this.trySend(ws, JSON.stringify({ type: "talk", on: false, cam: slot, text: problem }));
				return;
			}
			if (a.talk != null && a.talk !== slot) this.endTalk(ws);
			const voice = a.talk === slot && a.voice ? a.voice : this.freeVoice();
			this.update(ws, { talk: slot, voice });
			this.trySend(cam, JSON.stringify({ type: "talk", voice, on: true, owner: a.owner }));
			this.trySend(ws, JSON.stringify({ type: "talk", on: true, cam: slot }));
			this.broadcastStatus();
			return;
		}
		if (msg.type === "react") {
			const kind = String(msg.kind ?? "");
			if (!REACTIONS.has(kind)) return;
			const cam = this.camera(slotOf(msg.cam) ?? this.mainSlot());
			if (!cam) return this.event(ws, "The camera is offline");
			if (this.attachment(cam).state?.reactions !== true) return this.event(ws, "The camera isn't taking reactions right now");
			const now = Date.now();
			if (now - (this.lastReact.get(ws) ?? 0) < REACT_GAP_MS) return;
			this.lastReact.set(ws, now);
			this.trySend(cam, JSON.stringify({ type: "react", kind, owner: a.owner }));
			return;
		}
		if (msg.type === "command" && typeof msg.cmd === "string" && COMMANDS.has(msg.cmd)) {
			if (!a.owner) return this.event(ws, "Only the owner can control the camera");
			const cam = this.camera(slotOf(msg.cam) ?? this.mainSlot());
			if (!cam) return this.event(ws, "The camera is offline");
			this.trySend(cam, JSON.stringify({ type: "command", cmd: msg.cmd }));
		}
	}

	async webSocketClose(ws: WebSocket, code: number, reason: string) {
		this.waiting.delete(ws);
		this.sent.delete(ws);
		this.lastReact.delete(ws);
		const a = this.attachment(ws);
		if (a.role === "viewer" && a.talk != null) {
			const cam = this.camera(a.talk);
			if (cam) this.trySend(cam, JSON.stringify({ type: "talk", voice: a.voice, on: false }));
		}
		if (a.role === "broadcaster" && a.slot !== undefined && !this.camera(a.slot, ws)) {
			this.forgetSlot(a.slot);
			for (const v of this.open("viewer")) if (this.attachment(v).talk === a.slot) this.endTalk(v, "The camera went offline");
		}
		this.broadcastStatus(ws);
		try {
			ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
		} catch {}
	}

	async webSocketError(ws: WebSocket) {
		await this.webSocketClose(ws, 1011, "error");
	}
}
