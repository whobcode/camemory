// "From around the web" on category pages (ported from mevid's sources.ts and
// aggregator.ts): recent videos from other sites, never stored as posts. Results are
// cached for 4 hours with the Cache API.
//
// Sources:
//  - Dailymotion, PeerTube (Sepia Search) and Odysee: no keys needed, always on.
//  - YouTube: set the YOUTUBE_API_KEY secret.
//  - Twitch clips: set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET.
//  - RSS_FEEDS and SCRAPER_SITES below: add entries to pull from more sites.
// Legal+ never gets a feed.

import { allowedEmbed } from "./embeds";

export interface FeedItem {
	id: string;
	title: string;
	description: string;
	thumbUrl: string;
	author: string;
	/** A player we can frame, or null (then the card links out to sourceUrl). */
	embedUrl: string | null;
	sourceUrl: string;
	provider: string;
}

type Raw = Omit<FeedItem, "provider" | "embedUrl"> & { embedUrl: string };

const CACHE_TTL = 4 * 60 * 60;
const PER_SOURCE = 8;
const TIMEOUT_MS = 6000;

/** Search terms per category (and YouTube's category id). */
export const CATEGORY_CONFIG: Record<string, { query: string; ytCategoryId?: string }> = {
	gaming: { query: "gaming gameplay walkthrough", ytCategoryId: "20" },
	music: { query: "music video official", ytCategoryId: "10" },
	education: { query: "tutorial educational lecture", ytCategoryId: "27" },
	entertainment: { query: "entertainment comedy vlog", ytCategoryId: "24" },
	technology: { query: "tech review programming", ytCategoryId: "28" },
	sports: { query: "sports highlights fitness", ytCategoryId: "17" },
	news: { query: "breaking news current events", ytCategoryId: "25" },
	"art-design": { query: "digital art animation design", ytCategoryId: "26" },
	// legal-plus intentionally left out
};

/** RSS/Atom feeds to include in every category, e.g. a YouTube channel's
 *  https://www.youtube.com/feeds/videos.xml?channel_id=… or a PeerTube instance's /feeds/videos.xml. */
export const RSS_FEEDS: { name: string; prefix: string; feedUrl: string; baseUrl?: string }[] = [];

/** Sites to scrape with simple selectors ({query} in searchUrl is the category's search terms). */
export const SCRAPER_SITES: {
	name: string;
	prefix: string;
	searchUrl: string;
	selectors: { container: string; title: string; link: string; thumbnail?: string; author?: string; description?: string };
	linkAttr?: string;
	thumbnailAttr?: string;
	embedTransform?: (url: string) => string;
}[] = [];

const get = (url: string, init: RequestInit = {}) => fetch(url, { cf: { cacheTtl: 600 }, signal: AbortSignal.timeout(TIMEOUT_MS), ...init });
const https = (u: string | undefined | null) => (u && u.startsWith("https://") ? u : "");

interface ApiSource {
	name: string;
	prefix: string;
	enabled: (env: Env) => boolean;
	fetch: (env: Env, query: string, opts: { limit: number; categoryId?: string }) => Promise<Raw[]>;
}

const API_SOURCES: ApiSource[] = [
	{
		name: "YouTube",
		prefix: "yt",
		enabled: (env) => !!env.YOUTUBE_API_KEY,
		fetch: async (env, query, { limit, categoryId }) => {
			const params = new URLSearchParams({
				part: "snippet", type: "video", q: query, maxResults: String(limit), order: "date",
				key: env.YOUTUBE_API_KEY!, videoEmbeddable: "true", safeSearch: "strict",
			});
			if (categoryId) params.set("videoCategoryId", categoryId);
			const res = await get(`https://www.googleapis.com/youtube/v3/search?${params}`);
			if (!res.ok) return [];
			const data = (await res.json()) as {
				items?: { id: { videoId: string }; snippet: { title: string; description: string; channelTitle: string; thumbnails: Record<string, { url: string } | undefined> } }[];
			};
			return (data.items ?? []).map((it) => ({
				id: it.id.videoId,
				title: decodeEntities(it.snippet.title),
				description: decodeEntities(it.snippet.description),
				thumbUrl: https(it.snippet.thumbnails.high?.url ?? it.snippet.thumbnails.medium?.url ?? it.snippet.thumbnails.default?.url),
				author: it.snippet.channelTitle,
				embedUrl: `https://www.youtube-nocookie.com/embed/${it.id.videoId}`,
				sourceUrl: `https://www.youtube.com/watch?v=${it.id.videoId}`,
			}));
		},
	},
	{
		name: "Dailymotion",
		prefix: "dm",
		enabled: () => true,
		fetch: async (_env, query, { limit }) => {
			const params = new URLSearchParams({
				search: query, fields: "id,title,description,thumbnail_360_url,owner.screenname,url", limit: String(limit),
				sort: "recent", longer_than: "1", family_filter: "true",
			});
			const res = await get(`https://api.dailymotion.com/videos?${params}`);
			if (!res.ok) return [];
			const data = (await res.json()) as { list?: Record<string, string>[] };
			return (data.list ?? []).map((v) => ({
				id: v.id,
				title: v.title ?? "",
				description: v.description ?? "",
				thumbUrl: https(v.thumbnail_360_url),
				author: v["owner.screenname"] ?? "",
				embedUrl: `https://www.dailymotion.com/embed/video/${v.id}`,
				sourceUrl: v.url || `https://www.dailymotion.com/video/${v.id}`,
			}));
		},
	},
	{
		name: "Twitch",
		prefix: "tw",
		enabled: (env) => !!env.TWITCH_CLIENT_ID && !!env.TWITCH_CLIENT_SECRET,
		fetch: async (env, query, { limit }) => {
			const token = await twitchToken(env);
			if (!token) return [];
			const headers = { Authorization: `Bearer ${token}`, "Client-Id": env.TWITCH_CLIENT_ID! };
			const res = await get(`https://api.twitch.tv/helix/search/channels?${new URLSearchParams({ query, first: String(limit) })}`, { headers });
			if (!res.ok) return [];
			const channels = ((await res.json()) as { data?: { id: string; display_name: string; is_live: boolean }[] }).data ?? [];
			const top = channels.sort((a, b) => Number(b.is_live) - Number(a.is_live)).slice(0, 4);
			const clips = await Promise.all(
				top.map(async (ch) => {
					const r = await get(`https://api.twitch.tv/helix/clips?${new URLSearchParams({ broadcaster_id: ch.id, first: "2" })}`, { headers });
					if (!r.ok) return [];
					const d = (await r.json()) as { data?: { id: string; title: string; thumbnail_url: string; creator_name: string; url: string }[] };
					return (d.data ?? []).map((c) => ({
						id: c.id,
						title: c.title,
						description: "",
						thumbUrl: https(c.thumbnail_url),
						author: c.creator_name || ch.display_name,
						embedUrl: `https://clips.twitch.tv/embed?clip=${encodeURIComponent(c.id)}`,
						sourceUrl: c.url,
					}));
				}),
			);
			return clips.flat().slice(0, limit);
		},
	},
	{
		name: "PeerTube",
		prefix: "pt",
		enabled: () => true,
		fetch: async (_env, query, { limit }) => {
			const params = new URLSearchParams({ search: query, count: String(limit), sort: "-publishedAt", nsfw: "false" });
			const res = await get(`https://search.joinpeertube.org/api/v1/search/videos?${params}`);
			if (!res.ok) return [];
			const data = (await res.json()) as {
				data?: { uuid: string; name: string; description: string | null; thumbnailUrl: string; account?: { displayName: string }; embedUrl?: string; url: string }[];
			};
			return (data.data ?? []).map((v) => ({
				id: v.uuid,
				title: v.name,
				description: v.description ?? "",
				thumbUrl: https(v.thumbnailUrl),
				author: v.account?.displayName ?? "",
				embedUrl: v.embedUrl ?? "",
				sourceUrl: v.url,
			}));
		},
	},
	{
		name: "Odysee",
		prefix: "od",
		enabled: () => true,
		fetch: async (_env, query, { limit }) => {
			const res = await get("https://lighthouse.odysee.tv/search", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ s: query, size: limit, from: 0, nsfw: false, mediaType: ["video"] }),
			});
			if (!res.ok) return [];
			const data = (await res.json()) as { claimId: string; name: string; title?: string; description?: string; thumbnail_url?: string; channel?: string }[];
			return (Array.isArray(data) ? data : []).map((v) => ({
				id: v.claimId,
				title: v.title || v.name,
				description: v.description ?? "",
				thumbUrl: https(v.thumbnail_url),
				author: v.channel ?? "",
				embedUrl: `https://odysee.com/$/embed/${encodeURIComponent(v.name)}/${v.claimId}`,
				sourceUrl: `https://odysee.com/${encodeURIComponent(v.name)}:${v.claimId}`,
			}));
		},
	},
];

async function twitchToken(env: Env): Promise<string | null> {
	const key = new Request("https://feeds.camemory/twitch-token");
	const hit = await caches.default.match(key);
	if (hit) return hit.text();
	try {
		const res = await fetch("https://id.twitch.tv/oauth2/token", {
			method: "POST",
			body: new URLSearchParams({ client_id: env.TWITCH_CLIENT_ID!, client_secret: env.TWITCH_CLIENT_SECRET!, grant_type: "client_credentials" }),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!res.ok) return null;
		const data = (await res.json()) as { access_token: string; expires_in: number };
		const ttl = Math.max(data.expires_in - 300, 3600);
		await caches.default.put(key, new Response(data.access_token, { headers: { "cache-control": `max-age=${ttl}` } }));
		return data.access_token;
	} catch {
		return null;
	}
}

/** Recent videos from other sites for a category (empty for Legal+ and unknown ones). */
export async function feedFor(env: Env, ctx: ExecutionContext, slug: string): Promise<FeedItem[]> {
	const config = CATEGORY_CONFIG[slug];
	if (!config) return [];
	const key = new Request(`https://feeds.camemory/category/${encodeURIComponent(slug)}`);
	const hit = await caches.default.match(key);
	if (hit) return hit.json();

	const tagged = (name: string, prefix: string, items: Raw[]): FeedItem[] =>
		items
			.filter((v) => v.id && v.title && v.sourceUrl?.startsWith("http"))
			.map((v) => ({
				...v,
				id: `${prefix}-${v.id}`,
				title: decodeEntities(stripHtml(v.title)).slice(0, 200),
				description: decodeEntities(stripHtml(v.description)).slice(0, 500),
				embedUrl: v.embedUrl ? allowedEmbed(v.embedUrl) : null,
				provider: name,
			}));
	const jobs: Promise<FeedItem[]>[] = [
		...API_SOURCES.filter((s) => s.enabled(env)).map((s) =>
			s.fetch(env, config.query, { limit: PER_SOURCE, categoryId: config.ytCategoryId }).then((r) => tagged(s.name, s.prefix, r)),
		),
		...RSS_FEEDS.map((f) => parseRssFeed(f.feedUrl, PER_SOURCE, f.baseUrl).then((r) => tagged(f.name, f.prefix, r))),
		...SCRAPER_SITES.map((s) => scrapeHtml(s, config.query, PER_SOURCE).then((r) => tagged(s.name, s.prefix, r))),
	].map((p) =>
		p.catch((err) => {
			console.warn("feed source failed", slug, String(err));
			return [];
		}),
	);
	const lists = (await Promise.all(jobs)).filter((l) => l.length);

	// Take turns between sources so one doesn't fill the row.
	const out: FeedItem[] = [];
	for (let i = 0; i < Math.max(0, ...lists.map((l) => l.length)); i++) for (const l of lists) if (l[i]) out.push(l[i]);

	if (out.length) {
		ctx.waitUntil(caches.default.put(key, Response.json(out, { headers: { "cache-control": `max-age=${CACHE_TTL}` } })));
	}
	return out;
}

// ---------- RSS / Atom ----------

export async function parseRssFeed(feedUrl: string, limit: number, baseUrl?: string): Promise<Raw[]> {
	const res = await get(feedUrl);
	if (!res.ok) return [];
	const xml = await res.text();
	const items = (xml.match(/<item[^>]*>[\s\S]*?<\/item>/gi) ?? []).slice(0, limit).map((i) => parseItem(i, false, baseUrl));
	const entries = items.length ? [] : (xml.match(/<entry[^>]*>[\s\S]*?<\/entry>/gi) ?? []).slice(0, limit).map((e) => parseItem(e, true, baseUrl));
	return [...items, ...entries].filter((v): v is Raw => !!v);
}

function parseItem(x: string, atom: boolean, baseUrl?: string): Raw | null {
	const title = tag(x, "title");
	const link = atom
		? (x.match(/<link[^>]+rel=["']alternate["'][^>]+href=["']([^"']+)["']/i) ?? x.match(/<link[^>]+href=["']([^"']+)["']/i))?.[1] ?? ""
		: tag(x, "link") || tag(x, "guid");
	if (!title || !link) return null;
	const description = atom ? tag(x, "summary") || tag(x, "media:description") || tag(x, "content") : tag(x, "description") || tag(x, "content:encoded");
	const author = atom ? tag(x, "name") : tag(x, "author") || tag(x, "dc:creator");
	const thumb =
		x.match(/<media:thumbnail[^>]+url=["']([^"']+)["']/i)?.[1] ??
		x.match(/<media:content[^>]+url=["']([^"']+)["'][^>]*medium=["']image/i)?.[1] ??
		x.match(/<enclosure[^>]+url=["']([^"']+)["'][^>]*type=["']image/i)?.[1] ??
		description.match(/<img[^>]+src=["']([^"']+)["']/i)?.[1] ??
		"";
	const source = absolute(decodeEntities(link), baseUrl);
	return {
		id: hashId(source),
		title: decodeEntities(title),
		description: decodeEntities(stripHtml(description)).slice(0, 500),
		thumbUrl: https(absolute(decodeEntities(thumb), baseUrl)),
		author: decodeEntities(author),
		embedUrl: embedGuess(source),
		sourceUrl: source,
	};
}

// ---------- HTML scraping ----------

export async function scrapeHtml(cfg: (typeof SCRAPER_SITES)[number], query: string, limit: number): Promise<Raw[]> {
	const url = cfg.searchUrl.replace("{query}", encodeURIComponent(query)).replace("{limit}", String(limit));
	const res = await get(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; Camemory/1.0)", accept: "text/html" } });
	if (!res.ok) return [];
	const html = await res.text();
	const base = new URL(url).origin;
	const out: Raw[] = [];
	for (const block of (html.match(containerRegex(cfg.selectors.container)) ?? []).slice(0, limit)) {
		const title = bySelector(block, cfg.selectors.title);
		const href = bySelector(block, cfg.selectors.link, cfg.linkAttr ?? "href");
		if (!title || !href) continue;
		const link = absolute(href, base);
		out.push({
			id: hashId(link),
			title: decodeEntities(title),
			description: cfg.selectors.description ? decodeEntities(stripHtml(bySelector(block, cfg.selectors.description))).slice(0, 500) : "",
			thumbUrl: cfg.selectors.thumbnail ? https(absolute(bySelector(block, cfg.selectors.thumbnail, cfg.thumbnailAttr ?? "src"), base)) : "",
			author: cfg.selectors.author ? decodeEntities(bySelector(block, cfg.selectors.author)) : "",
			embedUrl: cfg.embedTransform ? cfg.embedTransform(link) : embedGuess(link),
			sourceUrl: link,
		});
	}
	return out;
}

function containerRegex(selector: string): RegExp {
	const name = selector.slice(1).split(/[.#[\]]/)[0];
	if (selector.startsWith(".")) return new RegExp(`<(\\w+)[^>]+class=["'][^"']*\\b${name}\\b[^"']*["'][^>]*>[\\s\\S]*?</\\1>`, "gi");
	if (selector.startsWith("#")) return new RegExp(`<(\\w+)[^>]+id=["']${name}["'][^>]*>[\\s\\S]*?</\\1>`, "gi");
	return new RegExp(`<${selector}[^>]*>[\\s\\S]*?</${selector}>`, "gi");
}

function bySelector(html: string, selector: string, attr?: string): string {
	const name = selector.replace(/^[.#]/, "").replace(/[.#[\]="']/g, "");
	if (attr) {
		const scope = selector.startsWith(".")
			? html.match(new RegExp(`<[^>]+class=["'][^"']*\\b${name}\\b[^"']*["'][^>]*>`, "i"))?.[0]
			: html.match(new RegExp(`<${name}\\b[^>]*>`, "i"))?.[0];
		return (scope ?? html).match(new RegExp(`\\b${attr}=["']([^"']+)["']`, "i"))?.[1] ?? "";
	}
	const re = selector.startsWith(".")
		? new RegExp(`<[^>]+class=["'][^"']*\\b${name}\\b[^"']*["'][^>]*>([^<]*)`, "i")
		: selector.startsWith("#")
			? new RegExp(`<[^>]+id=["']${name}["'][^>]*>([^<]*)`, "i")
			: new RegExp(`<${name}\\b[^>]*>([^<]*)`, "i");
	return html.match(re)?.[1]?.trim() ?? "";
}

// ---------- Helpers ----------

/** The player for a video page on a site we know, or "" (the card then links out). */
function embedGuess(url: string): string {
	const yt = url.match(/(?:youtube\.com\/watch\?(?:.*&)?v=|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
	if (yt) return `https://www.youtube-nocookie.com/embed/${yt[1]}`;
	const vimeo = url.match(/vimeo\.com\/(\d+)/);
	if (vimeo) return `https://player.vimeo.com/video/${vimeo[1]}`;
	const dm = url.match(/dailymotion\.com\/video\/([a-zA-Z0-9]+)/);
	if (dm) return `https://www.dailymotion.com/embed/video/${dm[1]}`;
	const ia = url.match(/archive\.org\/details\/([\w.-]+)/);
	if (ia) return `https://archive.org/embed/${ia[1]}`;
	return "";
}

function hashId(s: string): string {
	let h = 0;
	for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
	return (h >>> 0).toString(36);
}

function absolute(u: string, base?: string): string {
	if (!u) return "";
	if (/^https?:\/\//i.test(u)) return u;
	if (u.startsWith("//")) return `https:${u}`;
	if (!base) return u;
	try {
		return new URL(u, base).toString();
	} catch {
		return "";
	}
}

function tag(xml: string, name: string): string {
	const m = xml.match(new RegExp(`<${name}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${name}>`, "i"));
	return m ? m[1].trim() : "";
}

function decodeEntities(s: string): string {
	return s
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#0*39;|&#x27;|&apos;/g, "'")
		.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
		.replace(/&amp;/g, "&");
}

const stripHtml = (h: string) => h.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
