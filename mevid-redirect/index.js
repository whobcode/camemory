// mevid.hwmnbn.me moved into camemory as its Videos side. This Worker takes over the old
// "mevid" Worker name and route and sends every request there with a 301.
// Old mevid code stays in its version history (`npx wrangler rollback` restores it).
const TARGET = "https://camemory.hwmnbn.me";

export default {
	fetch(request) {
		const url = new URL(request.url);
		const category = url.pathname.match(/^\/category\/([a-z0-9-]+)\/?$/);
		const q = url.searchParams.get("q")?.trim();
		let to = `${TARGET}/videos`;
		if (category) to = `${TARGET}/c/${category[1]}`;
		else if (url.pathname === "/browse" && q) to = `${TARGET}/videos?q=${encodeURIComponent(q)}`;
		return new Response(null, {
			status: 301,
			headers: { location: to, "cache-control": "public, max-age=86400" },
		});
	},
};
