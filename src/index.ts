import { createSession, fakeVerify, hashPassword, isConfigured, isOwnerPassword, readSession, sessionCookie, sessionEpoch, verifyPassword, type Role } from "./auth";
import { Library, publicItem, type Account, type MediaRecord, type VideoPlan } from "./library";
import { LiveRoom } from "./live";
import { HttpError, ID_RE, fail, json, newId } from "./http";
import { dropPostsForMedia, handleSocial } from "./social";

export { Library, LiveRoom };

/** Size of every recording part except the last (R2 requires equal-sized parts). */
const PART_SIZE = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

const intOrNull = (v: unknown) => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};
const cleanSource = (v: unknown) => (v === "timelapse" || v === "remote" || v === "edit" || v === "upload" ? v : "manual");

function fileName(item: MediaRecord): string {
	const stamp = new Date(item.createdAt).toISOString().slice(0, 19).replace("T", "_").replace(/:/g, "-");
	const ext = item.key.split(".").pop();
	return `camemory-${stamp}.${ext}`;
}

async function serveObject(request: Request, env: Env, key: string, disposition?: string): Promise<Response> {
	const obj = await env.MEDIA.get(key, { range: request.headers, onlyIf: request.headers });
	if (!obj) return fail(404, "Not found");
	const headers = new Headers();
	obj.writeHttpMetadata(headers);
	headers.set("etag", obj.httpEtag);
	headers.set("accept-ranges", "bytes");
	headers.set("cache-control", "private, max-age=31536000, immutable");
	if (disposition) headers.set("content-disposition", disposition);
	if (!("body" in obj)) return new Response(null, { status: 304, headers });

	const range = obj.range as { offset?: number; length?: number; suffix?: number } | undefined;
	if (request.headers.has("range") && range) {
		let offset: number, length: number;
		if (range.suffix !== undefined) {
			length = Math.min(range.suffix, obj.size);
			offset = obj.size - length;
		} else {
			offset = range.offset ?? 0;
			length = range.length ?? obj.size - offset;
		}
		headers.set("content-range", `bytes ${offset}-${offset + length - 1}/${obj.size}`);
		return new Response(obj.body, { status: 206, headers });
	}
	return new Response(obj.body, { headers });
}

/**
 * Serves a recording with its playback index (see mp4.ts): the original bytes, with the
 * header swapped for one that knows the length and an index inserted before the first
 * fragment. Supports single byte ranges, which is what video players ask for.
 */
async function serveIndexed(request: Request, env: Env, item: MediaRecord, plan: VideoPlan, disposition?: string): Promise<Response> {
	type Seg = { from: number; to: number } | { data: Uint8Array };
	const segs: Seg[] = [
		{ from: 0, to: plan.moovStart },
		{ data: new Uint8Array(plan.head) },
		{ data: new Uint8Array(plan.sidx) },
		{ from: plan.firstMoof, to: plan.dataEnd },
	];
	const segLen = (s: Seg) => ("data" in s ? s.data.length : s.to - s.from);
	const total = segs.reduce((n, s) => n + segLen(s), 0);
	const headers = new Headers({
		"content-type": "video/mp4",
		"accept-ranges": "bytes",
		// Not "immutable": the index can be rebuilt by a newer version of the server.
		"cache-control": "private, max-age=86400",
		etag: `"${item.id}-ix-${plan.dataEnd}-${plan.sidx.byteLength}"`,
	});
	if (disposition) headers.set("content-disposition", disposition);
	let start = 0;
	let end = total - 1;
	const range = request.headers.get("range");
	const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
	if (range && m && (m[1] || m[2])) {
		if (m[1] === "") start = Math.max(0, total - Number(m[2]));
		else {
			start = Number(m[1]);
			if (m[2]) end = Math.min(total - 1, Number(m[2]));
		}
		if (start > end || start >= total) {
			headers.set("content-range", `bytes */${total}`);
			return new Response(null, { status: 416, headers });
		}
		headers.set("content-range", `bytes ${start}-${end}/${total}`);
	}
	if (request.method === "HEAD") {
		headers.set("content-length", String(end - start + 1));
		return new Response(null, { status: m ? 206 : 200, headers });
	}
	const { readable, writable } = new FixedLengthStream(end - start + 1);
	(async () => {
		const w = writable.getWriter();
		try {
			let pos = 0;
			for (const s of segs) {
				const len = segLen(s);
				const a = Math.max(start, pos);
				const b = Math.min(end + 1, pos + len);
				if (a < b) {
					if ("data" in s) await w.write(s.data.subarray(a - pos, b - pos));
					else {
						const obj = await env.MEDIA.get(item.key, { range: { offset: s.from + (a - pos), length: b - a } });
						if (!obj) throw new Error("file is gone");
						const r = obj.body.getReader();
						for (;;) {
							const { value, done } = await r.read();
							if (done) break;
							await w.write(value);
						}
					}
				}
				pos += len;
			}
			await w.close();
		} catch (err) {
			await w.abort(err).catch(() => {});
		}
	})();
	return new Response(readable, { status: m ? 206 : 200, headers });
}

/** A Library item's file (?v=2: with the playback index, ?download) or its thumbnail. */
async function serveMedia(request: Request, env: Env, url: URL, lib: DurableObjectStub<Library>, item: MediaRecord, what: "file" | "thumb"): Promise<Response> {
	if (item.status !== "ready") return fail(409, "Still uploading");
	if (what === "thumb") {
		return item.thumbKey ? serveObject(request, env, item.thumbKey) : fail(404, "No thumbnail");
	}
	const download = url.searchParams.has("download");
	const disposition = `${download ? "attachment" : "inline"}; filename="${fileName(item)}"`;
	// ?v=2: recordings with a playback index, so they start and seek instantly. (A separate
	// URL, because browsers may have cached the original bytes under the plain one.)
	if (url.searchParams.get("v") === "2" && item.kind === "video" && item.mime === "video/mp4") {
		const plan = await lib.videoPlan(item.id).catch((err) => {
			console.error("video plan failed", item.id, String(err));
			return null;
		});
		if (plan) return serveIndexed(request, env, item, plan, disposition);
	}
	return serveObject(request, env, item.key, disposition);
}

async function handleApi(request: Request, env: Env, url: URL, ctx: ExecutionContext): Promise<Response> {
	const { pathname: path } = url;
	const method = request.method;

	// Requests that change things must come from our own page (blocks CSRF).
	if (method !== "GET" && method !== "HEAD" && request.headers.get("x-camemory") !== "1") {
		return fail(403, "Missing x-camemory header");
	}

	if (!isConfigured(env)) return fail(503, "Server has no OWNER_PASSWORD set yet");
	const lib = env.LIBRARY.get(env.LIBRARY.idFromName("main"));
	const secure = url.protocol === "https:";
	const limited = async (what: string) => {
		const ip = request.headers.get("cf-connecting-ip") ?? "local";
		const { success } = await env.LOGIN_LIMIT.limit({ key: `${what}:${ip}` });
		if (!success) throw new HttpError(429, "Too many attempts. Wait a minute and try again.");
	};
	const readCredentials = async () => {
		const body = (await request.json().catch(() => null)) as { name?: unknown; password?: unknown } | null;
		return {
			name: typeof body?.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "",
			password: typeof body?.password === "string" ? body.password : "",
		};
	};

	// Sign in with an account name and password, or (name left empty) the owner password.
	if (path === "/api/login" && method === "POST") {
		await limited("login");
		const { name, password } = await readCredentials();
		if (!name || name.toLowerCase() === "owner") {
			if (await isOwnerPassword(env, password)) {
				const cookie = sessionCookie(await createSession(env, { role: "owner" }), secure);
				return json({ role: "owner", name: "Owner" }, { headers: { "set-cookie": cookie } });
			}
			await new Promise((r) => setTimeout(r, 400));
			return fail(401, name ? "Wrong name or password" : "Wrong password");
		}
		const acct = await lib.userForLogin(name);
		if (!acct) {
			await fakeVerify(password);
			return fail(401, "Wrong name or password");
		}
		if (!(await verifyPassword(password, acct.pass))) return fail(401, "Wrong name or password");
		const cookie = sessionCookie(await createSession(env, { role: "account", user: acct.id }), secure);
		return json({ role: acct.status === "approved" ? "member" : "pending", name: acct.name }, { headers: { "set-cookie": cookie } });
	}

	// Anyone can sign up; Studio and the Library open once the owner approves them.
	if (path === "/api/signup" && method === "POST") {
		await limited("signup");
		const { name, password } = await readCredentials();
		if (!/^[\p{L}\p{N} _.'-]{2,30}$/u.test(name)) return fail(400, "Pick a name of 2 to 30 letters, numbers or spaces");
		if (password.length < 8 || password.length > 200) return fail(400, "Use a password of at least 8 characters");
		const made = await lib.createUser(name, await hashPassword(password));
		if ("error" in made) return fail(409, made.error);
		const cookie = sessionCookie(await createSession(env, { role: "account", user: made.id }), secure);
		return json({ role: "pending", name: made.name }, { status: 201, headers: { "set-cookie": cookie } });
	}

	if (path === "/api/logout" && method === "POST") {
		return json({ ok: true }, { headers: { "set-cookie": sessionCookie("", secure, 0) } });
	}

	// Who's asking: the owner, someone with an account (approved or not), or a guest.
	const session = await readSession(request, env);
	let role: Role = "guest";
	let account: Account | null = null;
	if (session?.role === "owner") role = "owner";
	else if (session?.role === "account") {
		account = await lib.user(session.user);
		if (account) role = account.status === "approved" ? "member" : "pending";
	}
	const requireOwner = () => {
		if (role !== "owner") throw new HttpError(role === "guest" ? 401 : 403, role === "guest" ? "Sign in required" : "Only the owner can do that");
	};
	/** Studio and the Library: approved accounts and the owner. */
	const requireMember = () => {
		if (role === "owner" || role === "member") return;
		if (role === "pending") throw new HttpError(403, "Your account is waiting for the owner's approval");
		throw new HttpError(401, "Sign in required");
	};

	if (path === "/api/me") return json({ role, name: role === "owner" ? "Owner" : account?.name ?? null });

	// ---- Accounts (owner approves sign-ups) --------------------------------
	if (path === "/api/accounts" && method === "GET") {
		requireOwner();
		return json({ accounts: await lib.listUsers() });
	}
	const am = path.match(/^\/api\/accounts\/([0-9a-f-]{36})(\/approve)?$/);
	if (am) {
		requireOwner();
		const [, id, approve] = am;
		if (approve && method === "POST") {
			const a = await lib.approveUser(id);
			return a ? json(a) : fail(404, "Not found");
		}
		if (!approve && method === "DELETE") {
			if (!(await lib.removeUser(id))) return fail(404, "Not found");
			// Take them off the air if they're live.
			const room = env.LIVE.get(env.LIVE.idFromName("main"));
			await room.fetch(`https://live/kick?user=${id}`).catch(() => null);
			return json({ ok: true });
		}
		return fail(405, "Method not allowed");
	}

	// ---- Live: watching (and talking, reacting) is open to everyone ----------
	if (path.startsWith("/api/live/")) {
		const room = env.LIVE.get(env.LIVE.idFromName("main"));
		if (path === "/api/live/ws") {
			if (request.headers.get("upgrade") !== "websocket") return fail(426, "Expected a WebSocket upgrade");
			const origin = request.headers.get("origin");
			if (origin && origin !== url.origin) return fail(403, "Cross-origin WebSocket refused");
			// Going live (your own box in Studio) needs an approved account.
			const wanted = url.searchParams.get("role") === "broadcaster" ? "broadcaster" : "viewer";
			if (wanted === "broadcaster") requireMember();
			const headers = new Headers(request.headers);
			headers.set("x-cm-role", wanted);
			headers.set("x-cm-owner", role === "owner" ? "1" : "0");
			headers.set("x-cm-user", role === "owner" ? "owner" : account?.id ?? "");
			headers.set("x-cm-epoch", await sessionEpoch(env));
			const cam = url.searchParams.get("cam") ?? "";
			headers.set("x-cm-cam", /^[0-9a-z-]{1,40}$/.test(cam) ? cam : "");
			headers.set("x-cm-v", url.searchParams.get("v") === "2" ? "2" : "");
			return room.fetch(new Request("https://live/ws", { headers }));
		}
		if (path === "/api/live/frame") {
			const cam = url.searchParams.get("cam");
			return room.fetch(`https://live/frame${cam && /^\d$/.test(cam) ? `?cam=${cam}` : ""}`);
		}
		if (path === "/api/live/status") return room.fetch("https://live/status");
		return fail(404, "Not found");
	}

	// ---- Videos: posts, comments, likes, categories (open to everyone, see social.ts) ----
	const social = await handleSocial({ request, env, url, ctx, role, account, lib, secure });
	if (social) return social;

	// A posted item's file and thumbnail are public; the rest of the Library isn't.
	const pm = path.match(/^\/api\/media\/([0-9a-z]{9}-[0-9a-f]{10})\/(file|thumb)$/);
	if (pm && (method === "GET" || method === "HEAD") && role !== "owner" && role !== "member") {
		const item = await lib.get(pm[1]);
		if (item?.posted) return serveMedia(request, env, url, lib, item, pm[2] as "file" | "thumb");
	}

	// Everything below is the Library and saving to it: approved accounts and the owner.
	requireMember();

	// Problems Studio ran into on someone's device (camera, effects), logged so they can be
	// looked up in the Worker's logs.
	if (path === "/api/client-log" && method === "POST") {
		await limited("clog");
		const text = (await request.text()).slice(0, 4000);
		console.log(JSON.stringify({ clientLog: text, who: role === "owner" ? "owner" : account?.name ?? role, ua: request.headers.get("user-agent") }));
		return new Response(null, { status: 204 });
	}

	// ---- Library -----------------------------------------------------------
	if (path === "/api/media" && method === "GET") {
		const p = url.searchParams;
		return json(
			await lib.list({
				before: p.get("before") ?? undefined,
				limit: Number(p.get("limit")) || undefined,
				kind: p.get("kind") ?? undefined,
				source: p.get("source") ?? undefined,
			}),
		);
	}

	// Bulk delete: { ids: [...] } or { all: true, kind?, source? } (everything matching a filter).
	if (path === "/api/media/delete" && method === "POST") {
		requireOwner();
		const body = (await request.json().catch(() => null)) as { ids?: unknown; all?: unknown; kind?: unknown; source?: unknown } | null;
		if (!body) return fail(400, "Expected JSON");
		let gone: string[];
		if (body.all === true) {
			gone = await lib.removeMany({
				all: true,
				kind: typeof body.kind === "string" ? body.kind : undefined,
				source: typeof body.source === "string" ? body.source : undefined,
			});
		} else {
			if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 1000) return fail(400, "Expected 1 to 1000 ids");
			const ids = body.ids.filter((id): id is string => typeof id === "string" && ID_RE.test(id));
			gone = await lib.removeMany({ ids });
		}
		// Their posts go too (the files are gone).
		await dropPostsForMedia(env, gone);
		return json({ deleted: gone.length });
	}

	let m = path.match(/^\/api\/media\/([^/]+)(?:\/(file|thumb))?$/);
	if (m) {
		const [, id, what] = m;
		if (!ID_RE.test(id)) return fail(404, "Not found");
		const item = await lib.get(id);
		if (!item) return fail(404, "Not found");
		if (method === "DELETE" && !what) {
			requireOwner();
			await lib.remove(id);
			await dropPostsForMedia(env, [id]);
			return json({ ok: true });
		}
		if (method !== "GET" && method !== "HEAD") return fail(405, "Method not allowed");
		if (!what) return json(publicItem(item));
		return serveMedia(request, env, url, lib, item, what as "file" | "thumb");
	}

	// ---- Photos ------------------------------------------------------------
	// Anyone signed in can save photos and recordings from Studio (and edited copies);
	// only the owner can delete.
	if (path === "/api/captures" && method === "POST") {
		const form = await request.formData();
		const file = form.get("file");
		const thumb = form.get("thumb");
		if (!(file instanceof File) || !/^image\/(jpeg|png|webp)$/.test(file.type)) return fail(400, "Expected an image");
		if (file.size > MAX_IMAGE_BYTES) return fail(413, "Image too large");
		const id = newId();
		const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
		const key = `media/${id}.${ext}`;
		const thumbKey = thumb instanceof File && thumb.size > 0 && thumb.size < 2_000_000 ? `thumbs/${id}.jpg` : null;
		await Promise.all([
			env.MEDIA.put(key, file, { httpMetadata: { contentType: file.type } }),
			thumbKey ? env.MEDIA.put(thumbKey, thumb as File, { httpMetadata: { contentType: "image/jpeg" } }) : null,
		]);
		const item = await lib.add({
			id, kind: "photo", source: cleanSource(form.get("source")), key, thumbKey, mime: file.type, size: file.size,
			width: intOrNull(form.get("width")), height: intOrNull(form.get("height")),
		});
		return json(item, { status: 201 });
	}

	// ---- Recordings (streamed to R2 as a multipart upload while recording) --
	if (path === "/api/recordings" && method === "POST") {
		const form = await request.formData();
		const mime = String(form.get("mime") ?? "").split(";")[0].trim();
		// QuickTime (.mov) only comes from uploading a file from disk.
		const ext = ({ "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" } as Record<string, string>)[mime];
		if (!ext) return fail(400, "Unsupported video type (MP4, WebM or MOV)");
		const id = newId();
		const key = `media/${id}.${ext}`;
		const thumb = form.get("thumb");
		const thumbKey = thumb instanceof File && thumb.size > 0 && thumb.size < 2_000_000 ? `thumbs/${id}.jpg` : null;
		const upload = await env.MEDIA.createMultipartUpload(key, { httpMetadata: { contentType: mime } });
		if (thumbKey) await env.MEDIA.put(thumbKey, thumb as File, { httpMetadata: { contentType: "image/jpeg" } });
		await lib.add({
			id, kind: "video", source: cleanSource(form.get("source")), key, thumbKey, mime,
			width: intOrNull(form.get("width")), height: intOrNull(form.get("height")), uploadId: upload.uploadId,
		});
		return json({ id, partSize: PART_SIZE }, { status: 201 });
	}

	m = path.match(/^\/api\/recordings\/([^/]+)\/(parts\/(\d+)|complete|abort)$/);
	if (m) {
		const [, id, action, partNo] = m;
		if (!ID_RE.test(id)) return fail(404, "Not found");
		const item = await lib.get(id);
		if (!item) return fail(404, "Not found");

		if (partNo && method === "PUT") {
			if (item.status !== "uploading" || !item.uploadId) return fail(409, "Recording is already finished");
			const n = Number(partNo);
			if (!Number.isInteger(n) || n < 1 || n > 10000) return fail(400, "Bad part number");
			const body = await request.arrayBuffer();
			if (body.byteLength === 0) return fail(400, "Empty part");
			if (body.byteLength > 64 * 1024 * 1024) return fail(413, "Part too large");
			const part = await env.MEDIA.resumeMultipartUpload(item.key, item.uploadId).uploadPart(n, body);
			await lib.recordPart(id, part.partNumber, part.etag, body.byteLength);
			return json({ ok: true, partNumber: n });
		}
		if (action === "complete" && method === "POST") {
			const body = (await request.json().catch(() => ({}))) as { durationMs?: unknown };
			const done = await lib.finalize(id, intOrNull(body.durationMs));
			// Work out the playback index now, so the recording opens quickly later.
			if (done) ctx.waitUntil(lib.videoPlan(id).catch(() => null));
			return done ? json(done) : fail(400, "Recording was empty");
		}
		if (action === "abort" && method === "POST") {
			// Abandoning an upload in progress; deleting a finished recording is the owner's call.
			if (item.status !== "uploading") requireOwner();
			await lib.remove(id);
			return json({ ok: true });
		}
		return fail(405, "Method not allowed");
	}

	return fail(404, "Not found");
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const url = new URL(request.url);
		if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
		try {
			return await handleApi(request, env, url, ctx);
		} catch (err) {
			if (err instanceof HttpError) return fail(err.status, err.message);
			console.error("api error", url.pathname, err);
			return fail(500, "Something went wrong");
		}
	},
} satisfies ExportedHandler<Env>;
