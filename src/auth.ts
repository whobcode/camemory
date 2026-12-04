/**
 * owner: you (OWNER_PASSWORD). member: someone with an approved account. pending: an account
 * waiting for approval. guest: anyone else (no account needed to watch Live).
 */
export type Role = "owner" | "member" | "pending" | "guest";

/** What a session cookie says: the owner, or an account (whose status is checked per request). */
export type Session = { role: "owner" } | { role: "account"; user: string };

const COOKIE = "cm_session";
export const SESSION_MAX_AGE = 60 * 60 * 24 * 30; // 30 days

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64url(bytes: ArrayBuffer | Uint8Array): string {
	const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let s = "";
	for (const b of u8) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
	const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

const sha256 = (s: string) => crypto.subtle.digest("SHA-256", enc.encode(s));

async function safeEqual(a: string, b: string): Promise<boolean> {
	const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
	return crypto.subtle.timingSafeEqual(ha, hb);
}

// The signing key is derived from the passwords, so changing either password
// signs everyone out.
async function signingKey(env: Env): Promise<CryptoKey> {
	const material = await sha256(`camemory-session\0${env.OWNER_PASSWORD}\0${env.VIEWER_PASSWORD ?? ""}`);
	return crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

/**
 * Identifies the current passwords without revealing them. Live connections remember the
 * epoch they were opened under, so they can be dropped once the passwords change.
 */
export async function sessionEpoch(env: Env): Promise<string> {
	const sig = await crypto.subtle.sign("HMAC", await signingKey(env), enc.encode("camemory-live-epoch"));
	return b64url(sig).slice(0, 22);
}

export function isConfigured(env: Env): boolean {
	return typeof env.OWNER_PASSWORD === "string" && env.OWNER_PASSWORD.length >= 8;
}

/** True if `password` is the owner password. (The old shared viewer password is retired.) */
export async function isOwnerPassword(env: Env, password: string): Promise<boolean> {
	if (!isConfigured(env) || !password) return false;
	return safeEqual(password, env.OWNER_PASSWORD);
}

// ---------- Account passwords (PBKDF2-SHA256) ----------
const ITERATIONS = 100_000;

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
	return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256));
}

export async function hashPassword(password: string): Promise<string> {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const hash = await pbkdf2(password, salt, ITERATIONS);
	return ["pbkdf2", String(ITERATIONS), b64url(salt), b64url(hash)].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const [kind, iter, salt, hash] = stored.split("$");
	if (kind !== "pbkdf2" || !salt || !hash) return false;
	const got = await pbkdf2(password, fromB64url(salt), Number(iter) || ITERATIONS);
	const want = fromB64url(hash);
	return got.length === want.length && crypto.subtle.timingSafeEqual(got, want);
}

/** Spends about as long as a real check, so a wrong name and a wrong password look alike. */
export async function fakeVerify(password: string): Promise<void> {
	await pbkdf2(password, new Uint8Array(16), ITERATIONS);
}

// ---------- Sessions ----------
export async function createSession(env: Env, s: Session): Promise<string> {
	const data = s.role === "owner" ? { r: "owner" } : { r: "account", u: s.user };
	const payload = b64url(enc.encode(JSON.stringify({ ...data, e: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE })));
	const sig = await crypto.subtle.sign("HMAC", await signingKey(env), enc.encode(payload));
	return `${payload}.${b64url(sig)}`;
}

export async function readSession(request: Request, env: Env): Promise<Session | null> {
	if (!isConfigured(env)) return null;
	const match = (request.headers.get("cookie") ?? "").match(/(?:^|;\s*)cm_session=([^;]+)/);
	if (!match) return null;
	const [payload, sig] = match[1].split(".");
	if (!payload || !sig) return null;
	try {
		const ok = await crypto.subtle.verify("HMAC", await signingKey(env), fromB64url(sig), enc.encode(payload));
		if (!ok) return null;
		const data = JSON.parse(dec.decode(fromB64url(payload))) as { r?: unknown; u?: unknown; e?: unknown };
		if (typeof data.e !== "number" || data.e < Date.now() / 1000) return null;
		if (data.r === "owner") return { role: "owner" };
		if (data.r === "account" && typeof data.u === "string") return { role: "account", user: data.u };
		return null; // includes sessions from the retired shared viewer password
	} catch {
		return null;
	}
}

// ---------- Age check (Legal+ posts) ----------
// A visitor who confirms they're 18+ gets a signed cookie, so it works without an account.
const AGE_COOKIE = "cm_age";
const AGE_MAX_AGE = 60 * 60 * 24 * 365;

export async function ageCookie(env: Env, secure: boolean): Promise<string> {
	const payload = b64url(enc.encode(JSON.stringify({ a: 18, e: Math.floor(Date.now() / 1000) + AGE_MAX_AGE })));
	const sig = await crypto.subtle.sign("HMAC", await signingKey(env), enc.encode(`age\0${payload}`));
	return `${AGE_COOKIE}=${payload}.${b64url(sig)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${AGE_MAX_AGE}${secure ? "; Secure" : ""}`;
}

export async function hasAgeCookie(request: Request, env: Env): Promise<boolean> {
	if (!isConfigured(env)) return false;
	const match = (request.headers.get("cookie") ?? "").match(/(?:^|;\s*)cm_age=([^;]+)/);
	if (!match) return false;
	const [payload, sig] = match[1].split(".");
	if (!payload || !sig) return false;
	try {
		const ok = await crypto.subtle.verify("HMAC", await signingKey(env), fromB64url(sig), enc.encode(`age\0${payload}`));
		if (!ok) return false;
		const data = JSON.parse(dec.decode(fromB64url(payload))) as { e?: unknown };
		return typeof data.e === "number" && data.e > Date.now() / 1000;
	} catch {
		return false;
	}
}

export function sessionCookie(value: string, secure: boolean, maxAge = SESSION_MAX_AGE): string {
	return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}
