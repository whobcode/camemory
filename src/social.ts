// The public Videos side (ported from mevid): posts, categories, tags, comments, likes and
// the 18+ check for Legal+. Data lives in D1 (SOCIAL); accounts and media stay in the
// Library Durable Object, so posts carry a copy of their author's id and name.
//
// Who can do what: anyone can browse and watch; anyone signed in (even waiting for
// approval) can comment and like; approved members and the owner post; a post's author or
// the owner can edit or remove it; only the owner deletes the media itself (Library).

import { ageCookie, hasAgeCookie, type Role } from "./auth";
import { embedFromCode, providerFor, resolveVideoUrl } from "./embeds";
import { feedFor } from "./feeds";
import { HttpError, ID_RE, fail, json, newId } from "./http";
import { nameKey, type Account, type Library } from "./library";

export interface Who {
	request: Request;
	env: Env;
	url: URL;
	ctx: ExecutionContext;
	role: Role;
	account: Account | null;
	lib: DurableObjectStub<Library>;
	secure: boolean;
}

type Row = Record<string, unknown>;

const POST_SELECT = `SELECT p.*, c.slug AS category_slug, c.name AS category_name
	FROM posts p LEFT JOIN categories c ON c.id = p.category_id`;

const TAG_RE = /^[\p{L}\p{N}][\p{L}\p{N}-]{0,29}$/u;
const MAX_TITLE = 150;
const MAX_DESCRIPTION = 5000;
const MAX_COMMENT = 2000;

function toPost(r: Row) {
	return {
		id: r.id as string,
		kind: r.kind as "media" | "link",
		author: { id: r.author_id as string, name: r.author_name as string, key: r.author_key as string },
		mediaId: (r.media_id as string | null) ?? null,
		mediaKind: (r.media_kind as "photo" | "video" | null) ?? null,
		hasThumb: r.has_thumb === 1,
		width: (r.width as number | null) ?? null,
		height: (r.height as number | null) ?? null,
		durationMs: (r.duration_ms as number | null) ?? null,
		sourceUrl: (r.source_url as string | null) ?? null,
		embedUrl: (r.embed_url as string | null) ?? null,
		provider: (r.provider as string | null) ?? null,
		thumbUrl: (r.thumb_url as string | null) ?? null,
		title: r.title as string,
		description: r.description as string,
		category: r.category_slug ? { slug: r.category_slug as string, name: r.category_name as string } : null,
		isAdult: r.is_adult === 1,
		visibility: r.visibility as "public" | "unlisted",
		views: r.view_count as number,
		likes: r.like_count as number,
		comments: r.comment_count as number,
		createdAt: r.created_at as number,
	};
}

function toComment(r: Row, me: string | null, owner: boolean) {
	return {
		id: r.id as string,
		parentId: (r.parent_id as string | null) ?? null,
		author: { id: r.author_id as string, name: r.author_name as string },
		body: r.body as string,
		createdAt: r.created_at as number,
		canDelete: owner || (me !== null && me === r.author_id),
	};
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

function cleanTags(v: unknown): string[] {
	const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\s#]+/) : [];
	const out = new Set<string>();
	for (const t of list) {
		if (typeof t !== "string") continue;
		const tag = t.trim().toLowerCase();
		if (TAG_RE.test(tag)) out.add(tag);
		if (out.size >= 10) break;
	}
	return [...out];
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** Removes posts of Library items that were deleted (the files are gone). */
export async function dropPostsForMedia(env: Env, ids: string[]): Promise<void> {
	if (!ids.length) return;
	await env.SOCIAL.prepare("DELETE FROM posts WHERE media_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids)).run();
}

/** Handles /api/posts, /api/comments, /api/categories, /api/age and /api/feeds; null for anything else. */
export async function handleSocial(w: Who): Promise<Response | null> {
	const { request, env, url, ctx, role, account, lib } = w;
	const path = url.pathname;
	const method = request.method;
	const db = env.SOCIAL;
	if (!/^\/api\/(posts|comments|categories|age|feeds)(\/|$)/.test(path)) return null;

	const isOwner = role === "owner";
	/** Who's asking, for authorship: the owner, or an account (approved or not). */
	const me = isOwner
		? { id: "owner", name: "Owner", key: "owner" }
		: account && (role === "member" || role === "pending")
			? { id: account.id, name: account.name, key: nameKey(account.name) }
			: null;
	const ageOk = await hasAgeCookie(request, env);

	const requireSignedIn = (what: string) => {
		if (!me) throw new HttpError(401, `Sign in to ${what}`);
		return me;
	};
	const requirePoster = () => {
		if (role === "owner" || role === "member") return me!;
		if (role === "pending") throw new HttpError(403, "Your account is waiting for the owner's approval");
		throw new HttpError(401, "Sign in to post");
	};
	const body = async () => ((await request.json().catch(() => null)) ?? {}) as Record<string, unknown>;
	const category = async (slug: unknown) => {
		if (typeof slug !== "string" || !slug) return null;
		const c = await db.prepare("SELECT * FROM categories WHERE slug = ?").bind(slug).first<Row>();
		if (!c) throw new HttpError(400, "No such category");
		return c;
	};
	const loadPost = async (id: string) => {
		const r = await db.prepare(`${POST_SELECT} WHERE p.id = ?`).bind(id).first<Row>();
		if (!r) throw new HttpError(404, "Post not found");
		return r;
	};
	/** Legal+ posts are only for visitors who've said they're 18+. */
	const gate = (r: Row) => {
		if (r.is_adult === 1 && !ageOk) throw new HttpError(403, "Confirm you're 18 or older to see this");
	};
	const canEdit = (r: Row) => isOwner || (me !== null && role !== "pending" && me.id === r.author_id);
	const tagsOf = async (id: string) =>
		(await db.prepare("SELECT tag FROM post_tags WHERE post_id = ? ORDER BY tag").bind(id).all<{ tag: string }>()).results.map((t) => t.tag);
	const setTags = (id: string, tags: string[]) => [
		db.prepare("DELETE FROM post_tags WHERE post_id = ?").bind(id),
		...tags.map((t) => db.prepare("INSERT OR IGNORE INTO post_tags (post_id, tag) VALUES (?, ?)").bind(id, t)),
	];
	const full = async (id: string) => {
		const r = await loadPost(id);
		return { ...toPost(r), tags: await tagsOf(id), canEdit: canEdit(r) };
	};

	// ---- Age check ----------------------------------------------------------
	if (path === "/api/age") {
		if (method === "GET") return json({ ok: ageOk });
		if (method === "POST") {
			const b = await body();
			if (b.confirm !== true) return fail(400, "Expected { confirm: true }");
			return json({ ok: true }, { headers: { "set-cookie": await ageCookie(env, w.secure) } });
		}
		return fail(405, "Method not allowed");
	}

	// ---- Categories ---------------------------------------------------------
	if (path === "/api/categories" && method === "GET") {
		const rows = await db
			.prepare(
				`SELECT c.*, (SELECT COUNT(*) FROM posts p WHERE p.category_id = c.id AND p.visibility = 'public') AS n
				 FROM categories c ORDER BY c.is_adult, c.name`,
			)
			.all<Row>();
		return json({
			categories: rows.results.map((c) => ({ slug: c.slug, name: c.name, description: c.description, isAdult: c.is_adult === 1, posts: c.n })),
			ageOk,
		});
	}

	// ---- Videos from around the web (category pages) ------------------------
	if (path === "/api/feeds" && method === "GET") {
		const slug = url.searchParams.get("category") ?? "";
		return json({ items: await feedFor(env, ctx, slug) }, { headers: { "cache-control": "public, max-age=600" } });
	}

	// ---- Posts: list --------------------------------------------------------
	if (path === "/api/posts" && method === "GET") {
		const p = url.searchParams;
		const limit = Math.min(Math.max(Number(p.get("limit")) || 24, 1), 60);
		const where: string[] = [];
		const args: unknown[] = [];
		const cat = await category(p.get("category")).catch(() => {
			throw new HttpError(404, "No such category");
		});
		if (cat) {
			if (cat.is_adult === 1 && !ageOk) {
				return json({ ageGate: true, posts: [], next: null, category: { slug: cat.slug, name: cat.name, description: cat.description, isAdult: true } });
			}
			where.push("p.category_id = ?");
			args.push(cat.id);
		}
		const author = p.get("author");
		if (author) {
			where.push("p.author_key = ?");
			args.push(author.toLowerCase());
		}
		// Unlisted posts show only on their author's own channel (and to the owner).
		if (!(author && (isOwner || me?.key === author.toLowerCase()))) where.push("p.visibility = 'public'");
		if (!ageOk) where.push("p.is_adult = 0");
		const q = (p.get("q") ?? "").trim().slice(0, 100);
		if (q) {
			const like = `%${likeEscape(q)}%`;
			where.push(
				`(p.title LIKE ? ESCAPE '\\' OR p.description LIKE ? ESCAPE '\\' OR p.author_name LIKE ? ESCAPE '\\'
				  OR EXISTS (SELECT 1 FROM post_tags t WHERE t.post_id = p.id AND t.tag = ?))`,
			);
			args.push(like, like, like, q.toLowerCase().replace(/^#/, ""));
		}
		const exclude = p.get("exclude");
		if (exclude) {
			where.push("p.id != ?");
			args.push(exclude);
		}
		const before = p.get("before");
		if (before) {
			where.push("p.id < ?");
			args.push(before);
		}
		const sql = `${POST_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY p.id DESC LIMIT ?`;
		const rows = (await db.prepare(sql).bind(...args, limit + 1).all<Row>()).results;
		const posts = rows.slice(0, limit).map(toPost);
		return json({
			posts,
			next: rows.length > limit ? posts[posts.length - 1].id : null,
			category: cat ? { slug: cat.slug, name: cat.name, description: cat.description, isAdult: cat.is_adult === 1 } : null,
			ageOk,
		});
	}

	// ---- Posts: create ------------------------------------------------------
	if (path === "/api/posts" && method === "POST") {
		const who = requirePoster();
		const b = await body();
		const cat = await category(b.category);
		const visibility = b.visibility === "unlisted" ? "unlisted" : "public";
		const description = text(b.description, MAX_DESCRIPTION);
		const tags = cleanTags(b.tags);
		let title = text(b.title, MAX_TITLE);
		const now = Date.now();
		const base = {
			author_id: who.id,
			author_name: who.name,
			author_key: who.key,
			description,
			category_id: cat?.id ?? null,
			is_adult: cat?.is_adult === 1 ? 1 : 0,
			visibility,
		};
		let row: Record<string, unknown>;

		if (typeof b.mediaId === "string") {
			const id = b.mediaId;
			if (!ID_RE.test(id)) return fail(400, "Bad media id");
			const item = await lib.get(id);
			if (!item) return fail(404, "That item is no longer in the Library");
			if (item.status !== "ready") return fail(409, "That recording is still uploading");
			if (await db.prepare("SELECT 1 FROM posts WHERE id = ?").bind(id).first()) return fail(409, "That's already posted");
			if (!title) return fail(400, "Give it a title");
			row = {
				...base, id, kind: "media", media_id: id, media_kind: item.kind, has_thumb: item.hasThumb ? 1 : 0,
				width: item.width, height: item.height, duration_ms: item.durationMs, title,
			};
		} else if (typeof b.url === "string" && b.url.trim()) {
			const link = b.url.trim();
			if (!/^https?:\/\//i.test(link) || link.length > 500) return fail(400, "Paste a full link starting with https://");
			const found = await resolveVideoUrl(link);
			if (!found) return fail(400, "That site isn't supported by link. Paste its embed code instead.");
			row = {
				...base, id: newId(), kind: "link", source_url: found.sourceUrl, embed_url: found.embedUrl, provider: found.provider,
				thumb_url: found.thumbUrl || null, title: title || found.title || `${found.provider} video`,
			};
		} else if (typeof b.embed === "string" && b.embed.trim()) {
			const got = embedFromCode(b.embed.slice(0, 5000));
			if ("error" in got) return fail(400, got.error);
			// A player we recognise also gets its title and thumbnail.
			const found = await resolveVideoUrl(got.url).catch(() => null);
			title ||= found?.title ?? "";
			if (!title) return fail(400, "Give it a title");
			row = {
				...base, id: newId(), kind: "link", embed_url: got.url, provider: found?.provider ?? providerFor(got.url),
				source_url: found && found.sourceUrl !== got.url ? found.sourceUrl : null, thumb_url: found?.thumbUrl || null, title,
			};
		} else {
			return fail(400, "Pick something from your Library, or paste a link or embed code");
		}
		title = row.title as string;

		const cols = Object.keys(row);
		await db.batch([
			db
				.prepare(`INSERT INTO posts (${cols.join(", ")}, created_at, updated_at) VALUES (${cols.map(() => "?").join(", ")}, ?, ?)`)
				.bind(...cols.map((c) => row[c] ?? null), now, now),
			...setTags(row.id as string, tags),
		]);
		if (row.kind === "media") await lib.setPosted(row.id as string, true);
		return json(await full(row.id as string), { status: 201 });
	}

	// ---- One post -----------------------------------------------------------
	let m = path.match(/^\/api\/posts\/([0-9a-z]{9}-[0-9a-f]{10})(?:\/(comments|like))?$/);
	if (m) {
		const [, id, sub] = m;
		const r = await loadPost(id);

		if (!sub) {
			if (method === "GET") {
				if (r.is_adult === 1 && !ageOk) return json({ ageGate: true, id });
				if (url.searchParams.get("view") !== "0") {
					ctx.waitUntil(db.prepare("UPDATE posts SET view_count = view_count + 1 WHERE id = ?").bind(id).run());
				}
				const liked = me ? !!(await db.prepare("SELECT 1 FROM likes WHERE post_id = ? AND user_id = ?").bind(id, me.id).first()) : false;
				return json({ ...toPost(r), tags: await tagsOf(id), canEdit: canEdit(r), liked });
			}
			if (method === "PATCH") {
				if (!canEdit(r)) throw new HttpError(me ? 403 : 401, me ? "Only its author or the owner can change this" : "Sign in required");
				const b = await body();
				const sets: string[] = [];
				const args: unknown[] = [];
				if ("title" in b) {
					const t = text(b.title, MAX_TITLE);
					if (!t) return fail(400, "Give it a title");
					sets.push("title = ?");
					args.push(t);
				}
				if ("description" in b) {
					sets.push("description = ?");
					args.push(text(b.description, MAX_DESCRIPTION));
				}
				if ("category" in b) {
					const cat = await category(b.category);
					sets.push("category_id = ?", "is_adult = ?");
					args.push(cat?.id ?? null, cat?.is_adult === 1 ? 1 : 0);
				}
				if ("visibility" in b) {
					sets.push("visibility = ?");
					args.push(b.visibility === "unlisted" ? "unlisted" : "public");
				}
				const stmts = [db.prepare(`UPDATE posts SET ${[...sets, "updated_at = ?"].join(", ")} WHERE id = ?`).bind(...args, Date.now(), id)];
				if ("tags" in b) stmts.push(...setTags(id, cleanTags(b.tags)));
				await db.batch(stmts);
				return json(await full(id));
			}
			if (method === "DELETE") {
				if (!canEdit(r)) throw new HttpError(me ? 403 : 401, me ? "Only its author or the owner can remove this" : "Sign in required");
				await db.prepare("DELETE FROM posts WHERE id = ?").bind(id).run();
				if (r.media_id) await lib.setPosted(r.media_id as string, false);
				return json({ ok: true });
			}
			return fail(405, "Method not allowed");
		}

		gate(r);

		if (sub === "like") {
			const who = requireSignedIn("like this");
			const change =
				method === "POST"
					? db.prepare("INSERT OR IGNORE INTO likes (post_id, user_id, created_at) VALUES (?, ?, ?)").bind(id, who.id, Date.now())
					: method === "DELETE"
						? db.prepare("DELETE FROM likes WHERE post_id = ? AND user_id = ?").bind(id, who.id)
						: null;
			if (!change) return fail(405, "Method not allowed");
			const [, , counted] = await db.batch([
				change,
				db.prepare("UPDATE posts SET like_count = (SELECT COUNT(*) FROM likes WHERE post_id = ?1) WHERE id = ?1").bind(id),
				db.prepare("SELECT like_count FROM posts WHERE id = ?").bind(id),
			]);
			const likes = (counted.results[0] as Row | undefined)?.like_count ?? 0;
			return json({ liked: method === "POST", likes });
		}

		// Comments
		if (method === "GET") {
			const rows = await db.prepare("SELECT * FROM comments WHERE post_id = ? ORDER BY created_at LIMIT 1000").bind(id).all<Row>();
			return json({ comments: rows.results.map((c) => toComment(c, me?.id ?? null, isOwner)) });
		}
		if (method === "POST") {
			const who = requireSignedIn("comment");
			const { success } = await env.COMMENT_LIMIT.limit({ key: who.id });
			if (!success) return fail(429, "You're commenting very fast. Wait a minute and try again.");
			const b = await body();
			const said = text(b.body, MAX_COMMENT);
			if (!said) return fail(400, "Write something first");
			let parent: string | null = null;
			if (typeof b.parentId === "string" && b.parentId) {
				const p = await db.prepare("SELECT id, parent_id FROM comments WHERE id = ? AND post_id = ?").bind(b.parentId, id).first<Row>();
				if (!p) return fail(400, "That comment is gone");
				// Replies stay one level deep: a reply to a reply joins the same thread.
				parent = (p.parent_id as string | null) ?? (p.id as string);
			}
			const cid = newId();
			await db.batch([
				db
					.prepare("INSERT INTO comments (id, post_id, parent_id, author_id, author_name, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
					.bind(cid, id, parent, who.id, who.name, said, Date.now()),
				db.prepare("UPDATE posts SET comment_count = (SELECT COUNT(*) FROM comments WHERE post_id = ?1) WHERE id = ?1").bind(id),
			]);
			const c = await db.prepare("SELECT * FROM comments WHERE id = ?").bind(cid).first<Row>();
			return json(toComment(c!, who.id, isOwner), { status: 201 });
		}
		return fail(405, "Method not allowed");
	}

	m = path.match(/^\/api\/comments\/([0-9a-z]{9}-[0-9a-f]{10})$/);
	if (m && method === "DELETE") {
		const c = await db.prepare("SELECT * FROM comments WHERE id = ?").bind(m[1]).first<Row>();
		if (!c) return fail(404, "Comment not found");
		if (!(isOwner || (me && me.id === c.author_id))) throw new HttpError(me ? 403 : 401, me ? "Only its author or the owner can remove this" : "Sign in required");
		await db.batch([
			db.prepare("DELETE FROM comments WHERE id = ?").bind(m[1]),
			db.prepare("UPDATE posts SET comment_count = (SELECT COUNT(*) FROM comments WHERE post_id = ?1) WHERE id = ?1").bind(c.post_id),
		]);
		return json({ ok: true });
	}

	return fail(404, "Not found");
}

