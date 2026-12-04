// Videos from other sites, posted by link or by pasting their embed code (ported from
// mevid's oembed.ts and embed-sanitizer.ts). We only ever keep a player URL on an allowed
// host and build the iframe ourselves, so no posted HTML reaches the page.
//
// Keep EMBED_HOSTS in step with frame-src in public/_headers.

export const EMBED_HOSTS = [
	"www.youtube-nocookie.com",
	"www.youtube.com",
	"player.vimeo.com",
	"www.dailymotion.com",
	"geo.dailymotion.com",
	"player.twitch.tv",
	"clips.twitch.tv",
	"streamable.com",
	"rumble.com",
	"odysee.com",
	"archive.org",
];

/** The URL as a player we're willing to frame, or null. */
export function allowedEmbed(raw: string): string | null {
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		return null;
	}
	if (u.protocol !== "https:" || !EMBED_HOSTS.includes(u.hostname)) return null;
	// Twitch needs a parent= naming the page that frames it; the page adds its own.
	if (u.hostname.endsWith("twitch.tv")) u.searchParams.delete("parent");
	return u.toString();
}

export interface Resolved {
	provider: string;
	embedUrl: string;
	sourceUrl: string;
	thumbUrl: string;
	title: string;
}

interface Provider {
	name: string;
	match: RegExp;
	embed: (id: string) => string;
	/** The video's own page (what oEmbed wants, and where "Open on …" goes). */
	page?: (id: string) => string;
	thumb?: (id: string) => string;
	oembed?: string;
}

const PROVIDERS: Provider[] = [
	{
		name: "YouTube",
		match: /(?:youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/,
		embed: (id) => `https://www.youtube-nocookie.com/embed/${id}`,
		page: (id) => `https://www.youtube.com/watch?v=${id}`,
		thumb: (id) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
		oembed: "https://www.youtube.com/oembed",
	},
	{
		name: "Vimeo",
		match: /vimeo\.com\/(?:video\/)?(\d+)/,
		embed: (id) => `https://player.vimeo.com/video/${id}`,
		page: (id) => `https://vimeo.com/${id}`,
		oembed: "https://vimeo.com/api/oembed.json",
	},
	{
		name: "Dailymotion",
		match: /(?:dailymotion\.com\/(?:embed\/)?video\/|dai\.ly\/)([a-zA-Z0-9]+)/,
		embed: (id) => `https://www.dailymotion.com/embed/video/${id}`,
		page: (id) => `https://www.dailymotion.com/video/${id}`,
		oembed: "https://www.dailymotion.com/services/oembed",
	},
	{
		name: "Twitch",
		match: /twitch\.tv\/videos\/(\d+)/,
		embed: (id) => `https://player.twitch.tv/?video=${id}`,
	},
	{
		name: "Twitch",
		match: /(?:clips\.twitch\.tv\/|twitch\.tv\/\w+\/clip\/)([\w-]+)/,
		embed: (id) => `https://clips.twitch.tv/embed?clip=${id}`,
	},
	{
		name: "Streamable",
		match: /streamable\.com\/(?:e\/)?([a-zA-Z0-9]+)/,
		embed: (id) => `https://streamable.com/e/${id}`,
		page: (id) => `https://streamable.com/${id}`,
		oembed: "https://api.streamable.com/oembed.json",
	},
	{
		name: "Rumble",
		match: /rumble\.com\/embed\/([a-zA-Z0-9]+)/,
		embed: (id) => `https://rumble.com/embed/${id}/`,
	},
	{
		name: "Internet Archive",
		match: /archive\.org\/(?:details|embed)\/([\w.-]+)/,
		embed: (id) => `https://archive.org/embed/${id}`,
		page: (id) => `https://archive.org/details/${id}`,
		thumb: (id) => `https://archive.org/services/img/${id}`,
	},
];

/** A video page's player, title and thumbnail, or null if we don't know the site. */
export async function resolveVideoUrl(url: string): Promise<Resolved | null> {
	for (const p of PROVIDERS) {
		const m = url.match(p.match);
		if (!m) continue;
		const page = p.page?.(m[1]) ?? url;
		const res: Resolved = { provider: p.name, embedUrl: p.embed(m[1]), sourceUrl: page, thumbUrl: p.thumb?.(m[1]) ?? "", title: "" };
		if (p.oembed) {
			try {
				const r = await fetch(`${p.oembed}?url=${encodeURIComponent(page)}&format=json`, {
					cf: { cacheTtl: 86400 },
					signal: AbortSignal.timeout(5000),
				});
				if (r.ok) {
					const data = (await r.json()) as { title?: string; thumbnail_url?: string };
					res.title = typeof data.title === "string" ? data.title.slice(0, 200) : "";
					if (!res.thumbUrl && typeof data.thumbnail_url === "string" && data.thumbnail_url.startsWith("https://")) res.thumbUrl = data.thumbnail_url;
				}
			} catch {
				// Title and thumbnail are extras; the player works without them.
			}
		}
		return res;
	}
	return null;
}

/** The player URL from a pasted <iframe> embed code, or an error to show. */
export function embedFromCode(code: string): { url: string } | { error: string } {
	const tag = code.match(/<iframe\s[^>]*>/i)?.[0];
	if (!tag) return { error: "Paste the site's <iframe> embed code (nothing else is accepted)." };
	const src = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1];
	if (!src) return { error: "That iframe has no src." };
	const decoded = src.replace(/&amp;/g, "&");
	const ok = allowedEmbed(decoded.startsWith("//") ? `https:${decoded}` : decoded);
	if (!ok) {
		let host = "that site";
		try {
			host = new URL(decoded).hostname;
		} catch {}
		return { error: `Players from ${host} aren't allowed. Allowed: YouTube, Vimeo, Dailymotion, Twitch, Streamable, Rumble, Odysee, Internet Archive.` };
	}
	return { url: ok };
}

/** A friendly provider name for an allowed player URL. */
export function providerFor(embedUrl: string): string {
	const host = new URL(embedUrl).hostname;
	if (host.includes("youtube")) return "YouTube";
	if (host.includes("vimeo")) return "Vimeo";
	if (host.includes("dailymotion")) return "Dailymotion";
	if (host.includes("twitch")) return "Twitch";
	if (host.includes("streamable")) return "Streamable";
	if (host.includes("rumble")) return "Rumble";
	if (host.includes("odysee")) return "Odysee";
	if (host.includes("archive.org")) return "Internet Archive";
	return host;
}
