// Optional Worker secrets (npx wrangler secret put …), not in wrangler.jsonc.
interface Env {
	/** "From around the web" on category pages: YouTube search. */
	YOUTUBE_API_KEY?: string;
	/** "From around the web": Twitch clips. */
	TWITCH_CLIENT_ID?: string;
	TWITCH_CLIENT_SECRET?: string;
}
