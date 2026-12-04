import { DurableObject } from "cloudflare:workers";
import { planMp4 } from "./mp4";

export type MediaKind = "photo" | "video";

export interface MediaItem {
	id: string;
	kind: MediaKind;
	source: string;
	mime: string;
	size: number;
	width: number | null;
	height: number | null;
	durationMs: number | null;
	hasThumb: boolean;
	status: "uploading" | "ready";
	createdAt: number;
	/** Posted on the public Videos side: anyone can fetch its file and thumbnail. */
	posted: boolean;
}

export interface MediaRecord extends MediaItem {
	key: string;
	thumbKey: string | null;
	uploadId: string | null;
}

export interface NewMedia {
	id: string;
	kind: MediaKind;
	source: string;
	key: string;
	thumbKey: string | null;
	mime: string;
	size?: number;
	width?: number | null;
	height?: number | null;
	durationMs?: number | null;
	uploadId?: string | null;
}

/** A recording with no new part for this long is finalized with whatever was uploaded. */
const STALE_MS = 10 * 60 * 1000;
/** Bump when planMp4 changes, so recordings get planned again. */
const PLAN_VERSION = 2;

/** How to serve a recording with a playback index (see mp4.ts). */
export interface VideoPlan {
	moovStart: number;
	firstMoof: number;
	dataEnd: number;
	head: ArrayBuffer;
	sidx: ArrayBuffer;
	durationMs: number;
}

type Row = Record<string, SqlStorageValue>;

/** Sign-ups waiting for approval are capped, so a flood of them can't fill the database. */
const MAX_PENDING = 100;

export interface Account {
	id: string;
	name: string;
	status: "pending" | "approved";
	createdAt: number;
	approvedAt: number | null;
	lastSeen: number | null;
}

export const nameKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, " ");

function toAccount(r: Row): Account {
	return {
		id: r.id as string,
		name: r.name as string,
		status: r.status === "approved" ? "approved" : "pending",
		createdAt: r.created_at as number,
		approvedAt: (r.approved_at as number | null) ?? null,
		lastSeen: (r.last_seen as number | null) ?? null,
	};
}

function toRecord(r: Row): MediaRecord {
	return {
		id: r.id as string,
		kind: r.kind as MediaKind,
		source: r.source as string,
		mime: r.mime as string,
		size: (r.size as number) ?? 0,
		width: (r.width as number | null) ?? null,
		height: (r.height as number | null) ?? null,
		durationMs: (r.duration_ms as number | null) ?? null,
		hasThumb: r.thumb_key != null,
		status: r.status as MediaItem["status"],
		createdAt: r.created_at as number,
		posted: r.public === 1,
		key: r.key as string,
		thumbKey: (r.thumb_key as string | null) ?? null,
		uploadId: (r.upload_id as string | null) ?? null,
	};
}

export function publicItem(r: MediaRecord): MediaItem {
	const { key: _k, thumbKey: _t, uploadId: _u, ...item } = r;
	return item;
}

/** Index of everything stored in R2 (one instance, SQLite-backed). */
export class Library extends DurableObject<Env> {
	private sql: SqlStorage;
	private finalizing = new Set<string>();
	private planning = new Map<string, Promise<VideoPlan | null>>();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql = ctx.storage.sql;
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS media (
				id TEXT PRIMARY KEY,
				kind TEXT NOT NULL,
				source TEXT NOT NULL DEFAULT 'manual',
				key TEXT NOT NULL,
				thumb_key TEXT,
				mime TEXT NOT NULL,
				size INTEGER NOT NULL DEFAULT 0,
				width INTEGER,
				height INTEGER,
				duration_ms INTEGER,
				status TEXT NOT NULL DEFAULT 'ready',
				upload_id TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS parts (
				media_id TEXT NOT NULL,
				part_number INTEGER NOT NULL,
				etag TEXT NOT NULL,
				size INTEGER NOT NULL,
				PRIMARY KEY (media_id, part_number)
			);
			CREATE TABLE IF NOT EXISTS users (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				name_key TEXT NOT NULL UNIQUE,
				pass TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'pending',
				created_at INTEGER NOT NULL,
				approved_at INTEGER,
				last_seen INTEGER
			);
			CREATE TABLE IF NOT EXISTS video_plans (
				media_id TEXT PRIMARY KEY,
				version INTEGER NOT NULL,
				ok INTEGER NOT NULL,
				moov_start INTEGER,
				first_moof INTEGER,
				data_end INTEGER,
				head BLOB,
				sidx BLOB,
				duration_ms INTEGER
			);
		`);
		// Added with the public Videos side: 1 while the item is posted.
		const cols = this.sql.exec("PRAGMA table_info(media)").toArray();
		if (!cols.some((c) => c.name === "public")) this.sql.exec("ALTER TABLE media ADD COLUMN public INTEGER NOT NULL DEFAULT 0");
	}

	/** Marks an item posted (anyone can fetch it) or not. False if there's no such item. */
	setPosted(id: string, on: boolean): boolean {
		return this.sql.exec("UPDATE media SET public = ? WHERE id = ?", on ? 1 : 0, id).rowsWritten > 0;
	}

	private row(id: string): Row | null {
		return this.sql.exec("SELECT * FROM media WHERE id = ?", id).toArray()[0] ?? null;
	}

	async add(m: NewMedia): Promise<MediaItem> {
		const now = Date.now();
		const uploading = !!m.uploadId;
		this.sql.exec(
			`INSERT INTO media (id, kind, source, key, thumb_key, mime, size, width, height, duration_ms, status, upload_id, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			m.id, m.kind, m.source, m.key, m.thumbKey, m.mime, m.size ?? 0, m.width ?? null, m.height ?? null,
			m.durationMs ?? null, uploading ? "uploading" : "ready", m.uploadId ?? null, now, now,
		);
		if (uploading) await this.scheduleAlarm();
		return publicItem(toRecord(this.row(m.id)!));
	}

	get(id: string): MediaRecord | null {
		const r = this.row(id);
		return r ? toRecord(r) : null;
	}

	private filter(opts: { kind?: string; source?: string }) {
		const where = ["status = 'ready'"];
		const args: SqlStorageValue[] = [];
		if (opts.kind === "photo" || opts.kind === "video") {
			where.push("kind = ?");
			args.push(opts.kind);
		}
		if (opts.source) {
			where.push("source = ?");
			args.push(opts.source);
		}
		return { where, args };
	}

	list(opts: { before?: string; limit?: number; kind?: string; source?: string }) {
		const limit = Math.min(Math.max(opts.limit ?? 60, 1), 200);
		const { where, args } = this.filter(opts);
		const total = this.sql.exec(`SELECT COUNT(*) AS n FROM media WHERE ${where.join(" AND ")}`, ...args).one().n as number;
		if (opts.before) {
			where.push("id < ?");
			args.push(opts.before);
		}
		const rows = this.sql
			.exec(`SELECT * FROM media WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`, ...args, limit + 1)
			.toArray();
		const items = rows.slice(0, limit).map((r) => publicItem(toRecord(r)));
		const stats = this.sql
			.exec(
				`SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes,
				        SUM(kind = 'photo') AS photos, SUM(kind = 'video') AS videos
				 FROM media WHERE status = 'ready'`,
			)
			.one();
		return {
			items,
			next: rows.length > limit ? items[items.length - 1].id : null,
			/** How many items match this filter (all pages). */
			total,
			stats: {
				count: stats.count as number,
				bytes: stats.bytes as number,
				photos: (stats.photos as number) ?? 0,
				videos: (stats.videos as number) ?? 0,
			},
		};
	}

	async recordPart(id: string, partNumber: number, etag: string, size: number): Promise<void> {
		this.sql.exec(
			"INSERT OR REPLACE INTO parts (media_id, part_number, etag, size) VALUES (?, ?, ?, ?)",
			id, partNumber, etag, size,
		);
		this.sql.exec("UPDATE media SET updated_at = ? WHERE id = ?", Date.now(), id);
		await this.scheduleAlarm();
	}

	/** Completes a multipart recording using the parts the server has seen. */
	async finalize(id: string, durationMs: number | null): Promise<MediaItem | null> {
		const r = this.row(id);
		if (!r) return null;
		const rec = toRecord(r);
		if (rec.status === "ready") return publicItem(rec);
		if (this.finalizing.has(id)) throw new Error("Recording is already being finalized");
		this.finalizing.add(id);
		try {
			const parts = this.sql
				.exec("SELECT part_number, etag FROM parts WHERE media_id = ? ORDER BY part_number", id)
				.toArray()
				.map((p) => ({ partNumber: p.part_number as number, etag: p.etag as string }));
			const upload = this.env.MEDIA.resumeMultipartUpload(rec.key, rec.uploadId!);
			if (parts.length === 0) {
				await upload.abort().catch(() => {});
				await this.drop(rec);
				return null;
			}
			const obj = await upload.complete(parts);
			this.sql.exec(
				"UPDATE media SET status = 'ready', size = ?, duration_ms = ?, upload_id = NULL, updated_at = ? WHERE id = ?",
				obj.size, durationMs, Date.now(), id,
			);
			this.sql.exec("DELETE FROM parts WHERE media_id = ?", id);
			return publicItem(toRecord(this.row(id)!));
		} finally {
			this.finalizing.delete(id);
		}
	}

	// ---------- Accounts ----------
	// People sign up with a name and password; they can use Studio and the Library once the
	// owner approves them. Passwords are hashed by the Worker (see auth.ts) before they get here.

	async createUser(name: string, pass: string): Promise<Account | { error: string }> {
		const key = nameKey(name);
		if (key === "owner") return { error: "That name is taken" };
		if (this.sql.exec("SELECT 1 FROM users WHERE name_key = ?", key).toArray().length) return { error: "That name is taken" };
		const pending = this.sql.exec("SELECT COUNT(*) AS n FROM users WHERE status = 'pending'").one().n as number;
		if (pending >= MAX_PENDING) return { error: "Sign-ups are closed for now. Try again later." };
		const id = crypto.randomUUID();
		this.sql.exec("INSERT INTO users (id, name, name_key, pass, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)", id, name, key, pass, Date.now());
		return this.user(id)!;
	}

	/** For signing in: the account and its password hash. */
	userForLogin(name: string): (Account & { pass: string }) | null {
		const r = this.sql.exec("SELECT * FROM users WHERE name_key = ?", nameKey(name)).toArray()[0];
		return r ? { ...toAccount(r), pass: r.pass as string } : null;
	}

	user(id: string): Account | null {
		const r = this.sql.exec("SELECT * FROM users WHERE id = ?", id).toArray()[0];
		if (!r) return null;
		// Remember when they were last around (at most once a minute).
		if (Date.now() - ((r.last_seen as number) ?? 0) > 60_000) this.sql.exec("UPDATE users SET last_seen = ? WHERE id = ?", Date.now(), id);
		return toAccount(r);
	}

	listUsers(): Account[] {
		return this.sql.exec("SELECT * FROM users ORDER BY status = 'approved', created_at DESC").toArray().map(toAccount);
	}

	approveUser(id: string): Account | null {
		this.sql.exec("UPDATE users SET status = 'approved', approved_at = ? WHERE id = ? AND status != 'approved'", Date.now(), id);
		return this.user(id);
	}

	removeUser(id: string): boolean {
		const n = this.sql.exec("DELETE FROM users WHERE id = ?", id).rowsWritten;
		return n > 0;
	}

	/**
	 * The playback index for a recorded MP4, worked out on first use by reading the file
	 * once (see mp4.ts) and kept. Also corrects the recorded length to what's in the file.
	 * Null if the file isn't a fragmented MP4 (it's then served as it is).
	 */
	async videoPlan(id: string): Promise<VideoPlan | null> {
		const row = this.sql.exec("SELECT * FROM video_plans WHERE media_id = ? AND version = ?", id, PLAN_VERSION).toArray()[0];
		if (row) {
			if (!row.ok) return null;
			return {
				moovStart: row.moov_start as number,
				firstMoof: row.first_moof as number,
				dataEnd: row.data_end as number,
				head: row.head as ArrayBuffer,
				sidx: row.sidx as ArrayBuffer,
				durationMs: row.duration_ms as number,
			};
		}
		let p = this.planning.get(id);
		if (!p) {
			p = this.makePlan(id).finally(() => this.planning.delete(id));
			this.planning.set(id, p);
		}
		return p;
	}

	private async makePlan(id: string): Promise<VideoPlan | null> {
		const rec = this.get(id);
		if (!rec || rec.kind !== "video" || rec.status !== "ready" || rec.mime !== "video/mp4") return null;
		const obj = await this.env.MEDIA.get(rec.key);
		if (!obj) return null;
		const plan = await planMp4(obj.body, obj.size);
		if (!this.get(id)) return null; // deleted meanwhile
		this.sql.exec(
			`INSERT OR REPLACE INTO video_plans (media_id, version, ok, moov_start, first_moof, data_end, head, sidx, duration_ms)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id, PLAN_VERSION, plan ? 1 : 0, plan?.moovStart ?? null, plan?.firstMoof ?? null, plan?.dataEnd ?? null,
			plan ? plan.head : null, plan ? plan.sidx : null, plan?.durationMs ?? null,
		);
		if (!plan) return null;
		if (plan.durationMs > 0 && Math.abs((rec.durationMs ?? 0) - plan.durationMs) > 1500) {
			this.sql.exec("UPDATE media SET duration_ms = ? WHERE id = ?", plan.durationMs, id);
		}
		const copy = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
		return { ...plan, head: copy(plan.head), sidx: copy(plan.sidx) };
	}

	/** Deletes the index entry and its R2 objects (aborting an in-progress upload). */
	async remove(id: string): Promise<boolean> {
		const r = this.row(id);
		if (!r) return false;
		const rec = toRecord(r);
		if (rec.status === "uploading" && rec.uploadId) {
			await this.env.MEDIA.resumeMultipartUpload(rec.key, rec.uploadId).abort().catch(() => {});
		} else {
			await this.env.MEDIA.delete(rec.key);
		}
		await this.drop(rec);
		return true;
	}

	/**
	 * Deletes many items at once: either the given ids, or everything matching a filter.
	 * Returns the ids that were deleted.
	 */
	async removeMany(sel: { ids?: string[]; all?: boolean; kind?: string; source?: string }): Promise<string[]> {
		let rows: Record<string, SqlStorageValue>[];
		if (sel.all) {
			const { where, args } = this.filter(sel);
			rows = this.sql.exec(`SELECT * FROM media WHERE ${where.join(" AND ")}`, ...args).toArray();
		} else {
			const ids = [...new Set(sel.ids ?? [])].slice(0, 1000);
			rows = ids.map((id) => this.row(id)).filter((r): r is Record<string, SqlStorageValue> => !!r);
		}
		const recs = rows.map(toRecord);
		const keys: string[] = [];
		for (const rec of recs) {
			if (rec.status === "uploading" && rec.uploadId) {
				await this.env.MEDIA.resumeMultipartUpload(rec.key, rec.uploadId).abort().catch(() => {});
			} else {
				keys.push(rec.key);
			}
			if (rec.thumbKey) keys.push(rec.thumbKey);
		}
		// R2 deletes up to 1000 keys per call.
		for (let i = 0; i < keys.length; i += 1000) await this.env.MEDIA.delete(keys.slice(i, i + 1000));
		for (const rec of recs) {
			this.sql.exec("DELETE FROM parts WHERE media_id = ?", rec.id);
			this.sql.exec("DELETE FROM video_plans WHERE media_id = ?", rec.id);
			this.sql.exec("DELETE FROM media WHERE id = ?", rec.id);
		}
		return recs.map((r) => r.id);
	}

	private async drop(rec: MediaRecord) {
		if (rec.thumbKey) await this.env.MEDIA.delete(rec.thumbKey);
		this.sql.exec("DELETE FROM parts WHERE media_id = ?", rec.id);
		this.sql.exec("DELETE FROM video_plans WHERE media_id = ?", rec.id);
		this.sql.exec("DELETE FROM media WHERE id = ?", rec.id);
	}

	private async scheduleAlarm() {
		const t = this.sql.exec("SELECT MIN(updated_at) AS t FROM media WHERE status = 'uploading'").one().t as number | null;
		if (t == null) {
			await this.ctx.storage.deleteAlarm();
			return;
		}
		await this.ctx.storage.setAlarm(t + STALE_MS + 1000);
	}

	/** Rescues recordings whose browser went away mid-upload. */
	async alarm() {
		const stale = this.sql
			.exec("SELECT id FROM media WHERE status = 'uploading' AND updated_at < ?", Date.now() - STALE_MS)
			.toArray();
		for (const { id } of stale) {
			if (this.finalizing.has(id as string)) continue;
			try {
				await this.finalize(id as string, null);
			} catch (err) {
				const r = this.row(id as string);
				if (!r) continue;
				const rec = toRecord(r);
				const gone = /NoSuchUpload|10024/.test(String(err));
				const tooOld = Date.now() - rec.createdAt > 6 * 24 * 3600 * 1000; // R2 expires uploads at 7 days
				console.error("auto-finalize failed", id, String(err), gone || tooOld ? "(dropping)" : "(will retry)");
				if (gone || tooOld) await this.drop(rec);
				else this.sql.exec("UPDATE media SET updated_at = ? WHERE id = ?", Date.now(), id);
			}
		}
		await this.scheduleAlarm();
	}
}
