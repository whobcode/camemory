/** Small helpers shared by the API modules. */

export class HttpError extends Error {
	constructor(public status: number, message: string) {
		super(message);
	}
}

export const json = (data: unknown, init: ResponseInit = {}) => {
	const headers = new Headers(init.headers);
	headers.set("cache-control", "no-store");
	return Response.json(data, { ...init, headers });
};

export const fail = (status: number, message: string) => json({ error: message }, { status });

/** Fixed-width base36 time prefix, so ids sort chronologically. */
export function newId(): string {
	const rand = crypto.getRandomValues(new Uint8Array(5));
	return Date.now().toString(36).padStart(9, "0") + "-" + [...rand].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const ID_RE = /^[0-9a-z]{9}-[0-9a-f]{10}$/;
