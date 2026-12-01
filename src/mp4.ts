// Makes recordings quick to play and seek.
//
// Browsers record fragmented MP4: a header (moov) with no timing, then a few-second
// fragment (moof + mdat) after another. With no index, a player has to read the whole file
// to learn how long it is or to jump ahead, which for a long recording means downloading
// gigabytes first. planMp4 reads a recording once and works out:
//   - a copy of the header with the total duration (an mvex/mehd box), and
//   - a segment index (sidx) giving the byte size and duration of every fragment,
// so the file can be served as ftyp + header + index + fragments without rewriting it.
// Fragments store their data offsets relative to themselves, so moving them is safe.
// A recording that was cut off mid-fragment is served up to its last complete fragment.

export interface Mp4Plan {
	/** Where the original header box starts and the first fragment begins. */
	moovStart: number;
	firstMoof: number;
	/** End of the last complete fragment. */
	dataEnd: number;
	head: Uint8Array;
	sidx: Uint8Array;
	durationMs: number;
}

interface Track {
	id: number;
	timescale: number;
	handler: string;
	defDuration: number;
	defFlags: number;
}

interface FragTrack {
	base: number;
	duration: number;
	sync: boolean;
}

const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u64 = (b: Uint8Array, o: number) => u32(b, o) * 2 ** 32 + u32(b, o + 4);
const fourcc = (b: Uint8Array, o: number) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

/** Child boxes of a box body: [type, start, end of body] (offsets into `b`). */
function* boxes(b: Uint8Array, start = 0, end = b.length): Generator<[string, number, number, number]> {
	let o = start;
	while (o + 8 <= end) {
		let size = u32(b, o);
		let hdr = 8;
		if (size === 1) {
			size = u64(b, o + 8);
			hdr = 16;
		} else if (size === 0) size = end - o;
		if (size < hdr || o + size > end) return;
		yield [fourcc(b, o + 4), o, o + hdr, o + size];
		o += size;
	}
}

function parseMoov(moov: Uint8Array) {
	let movieTimescale = 1000;
	const tracks = new Map<number, Track>();
	const trex = new Map<number, { duration: number; flags: number }>();
	for (const [type, , body, end] of boxes(moov)) {
		if (type === "mvhd") movieTimescale = u32(moov, body + (moov[body] === 1 ? 20 : 12));
		if (type === "trak") {
			const t: Track = { id: 0, timescale: 1000, handler: "", defDuration: 0, defFlags: 0 };
			for (const [tt, , tb, te] of boxes(moov, body, end)) {
				if (tt === "tkhd") t.id = u32(moov, tb + (moov[tb] === 1 ? 20 : 12));
				if (tt === "mdia") {
					for (const [mt, , mb] of boxes(moov, tb, te)) {
						if (mt === "mdhd") t.timescale = u32(moov, mb + (moov[mb] === 1 ? 20 : 12));
						if (mt === "hdlr") t.handler = fourcc(moov, mb + 8);
					}
				}
			}
			if (t.id) tracks.set(t.id, t);
		}
		if (type === "mvex") {
			for (const [xt, , xb] of boxes(moov, body, end)) {
				if (xt === "trex") trex.set(u32(moov, xb + 4), { duration: u32(moov, xb + 12), flags: u32(moov, xb + 20) });
			}
		}
	}
	for (const [id, d] of trex) {
		const t = tracks.get(id);
		if (t) {
			t.defDuration = d.duration;
			t.defFlags = d.flags;
		}
	}
	return { movieTimescale, tracks };
}

function parseMoof(moof: Uint8Array, tracks: Map<number, Track>): Map<number, FragTrack> {
	const out = new Map<number, FragTrack>();
	for (const [type, , body, end] of boxes(moof)) {
		if (type !== "traf") continue;
		let id = 0;
		let defDuration = 0;
		let defFlags = 0;
		let base = 0;
		let duration = 0;
		let firstFlags: number | null = null;
		for (const [t, , b, e] of boxes(moof, body, end)) {
			if (t === "tfhd") {
				const flags = u32(moof, b) & 0xffffff;
				id = u32(moof, b + 4);
				const tr = tracks.get(id);
				defDuration = tr?.defDuration ?? 0;
				defFlags = tr?.defFlags ?? 0;
				let q = b + 8;
				if (flags & 0x1) q += 8;
				if (flags & 0x2) q += 4;
				if (flags & 0x8) defDuration = u32(moof, (q += 4) - 4);
				if (flags & 0x10) q += 4;
				if (flags & 0x20) defFlags = u32(moof, q);
			} else if (t === "tfdt") {
				base = moof[b] === 1 ? u64(moof, b + 4) : u32(moof, b + 4);
			} else if (t === "trun") {
				const flags = u32(moof, b) & 0xffffff;
				const n = u32(moof, b + 4);
				let q = b + 8;
				if (flags & 0x1) q += 4;
				let first: number | null = null;
				if (flags & 0x4) first = u32(moof, (q += 4) - 4);
				const per = ((flags & 0x100 ? 4 : 0) + (flags & 0x200 ? 4 : 0) + (flags & 0x400 ? 4 : 0) + (flags & 0x800 ? 4 : 0));
				for (let i = 0; i < n && q + per <= e; i++) {
					let r = q;
					if (flags & 0x100) {
						duration += u32(moof, r);
						r += 4;
					} else duration += defDuration;
					if (flags & 0x200) r += 4;
					if (i === 0 && first === null && flags & 0x400) first = u32(moof, r);
					q += per;
				}
				if (firstFlags === null) firstFlags = first;
			}
		}
		if (!id) continue;
		const flags = firstFlags ?? defFlags;
		out.set(id, { base, duration, sync: (flags & 0x10000) === 0 });
	}
	return out;
}

/** Reads a stream in exact-size pieces or skips ahead, keeping count of the position. */
class Reader {
	pos = 0;
	private chunks: Uint8Array[] = [];
	private avail = 0;
	private done = false;
	private r: ReadableStreamDefaultReader<Uint8Array>;
	constructor(r: ReadableStreamDefaultReader<Uint8Array>) {
		this.r = r;
	}

	private async more(): Promise<boolean> {
		if (this.done) return false;
		const { value, done } = await this.r.read();
		if (done) {
			this.done = true;
			return false;
		}
		if (value?.length) {
			this.chunks.push(value);
			this.avail += value.length;
		}
		return true;
	}

	async read(n: number): Promise<Uint8Array | null> {
		while (this.avail < n) if (!(await this.more())) return null;
		const out = new Uint8Array(n);
		let o = 0;
		while (o < n) {
			const c = this.chunks[0];
			const take = Math.min(c.length, n - o);
			out.set(c.subarray(0, take), o);
			o += take;
			if (take === c.length) this.chunks.shift();
			else this.chunks[0] = c.subarray(take);
		}
		this.avail -= n;
		this.pos += n;
		return out;
	}

	async skip(n: number): Promise<boolean> {
		while (n > 0) {
			if (!this.avail && !(await this.more())) return false;
			if (!this.avail) continue;
			const c = this.chunks[0];
			const take = Math.min(c.length, n);
			if (take === c.length) this.chunks.shift();
			else this.chunks[0] = c.subarray(take);
			this.avail -= take;
			this.pos += take;
			n -= take;
		}
		return true;
	}

	cancel() {
		this.r.cancel().catch(() => {});
	}
}

const MAX_BOX_BODY = 32 * 1024 * 1024; // moov/moof are small; anything bigger is damage

/** Works out how to serve a fragmented MP4 with an index; null if it isn't one. */
export async function planMp4(body: ReadableStream<Uint8Array>, size: number): Promise<Mp4Plan | null> {
	const r = new Reader(body.getReader());
	let moov: Uint8Array | null = null;
	let moovStart = -1;
	let info: ReturnType<typeof parseMoov> | null = null;
	const frags: { offset: number; tracks: Map<number, FragTrack> }[] = [];
	let pending: { offset: number; tracks: Map<number, FragTrack> } | null = null;
	let dataEnd = 0;
	try {
		while (r.pos + 8 <= size) {
			const start = r.pos;
			const h = await r.read(8);
			if (!h) break;
			let boxSize = u32(h, 0);
			let hdr = 8;
			const type = fourcc(h, 4);
			if (boxSize === 1) {
				const ext = await r.read(8);
				if (!ext) break;
				boxSize = u64(ext, 0);
				hdr = 16;
			} else if (boxSize === 0) boxSize = size - start;
			// Damaged or cut short: stop at the last complete fragment.
			if (boxSize < hdr || start + boxSize > size || !/^[a-z0-9 ]{4}$/i.test(type)) break;
			const len = boxSize - hdr;
			if (type === "moov" || type === "moof") {
				if (len > MAX_BOX_BODY) break;
				const b = await r.read(len);
				if (!b) break;
				if (type === "moov") {
					moov = b;
					moovStart = start;
					info = parseMoov(b);
				} else {
					if (!info) return null;
					pending = { offset: start, tracks: parseMoof(b, info.tracks) };
				}
			} else {
				if (!(await r.skip(len))) break;
				if (type === "mdat" && pending) {
					frags.push(pending);
					pending = null;
					dataEnd = start + boxSize;
				}
			}
		}
	} finally {
		r.cancel();
	}
	if (!moov || !info || !frags.length) return null;

	// One segment index per track (video first). Players seek every track, so each needs
	// its own; with only the video indexed, finding the audio means reading from the start.
	const all = [...info.tracks.values()].filter((t) => frags.some((f) => f.tracks.has(t.id)));
	all.sort((a, b) => (a.handler === "vide" ? 0 : 1) - (b.handler === "vide" ? 0 : 1));
	if (!all.length || frags.length > 65535) return null;
	const firstMoof = frags[0].offset;
	const indexes = all.map((t) => {
		const tf = frags.filter((f) => f.tracks.has(t.id));
		const entries = tf.map((f, i) => {
			const cur = f.tracks.get(t.id)!;
			const next = tf[i + 1];
			return {
				size: (next ? next.offset : dataEnd) - f.offset,
				duration: next ? Math.max(0, next.tracks.get(t.id)!.base - cur.base) : cur.duration,
				sync: cur.sync,
			};
		});
		return { track: t, start: tf[0].offset, base: tf[0].tracks.get(t.id)!.base, entries };
	});
	const ref = indexes[0];
	const seconds = ref.entries.reduce((s, e) => s + e.duration, 0) / ref.track.timescale;

	// sidx, version 1: header(8) version/flags(4) reference_ID(4) timescale(4)
	// earliest_presentation_time(8) first_offset(8) reserved(2) reference_count(2), then
	// 12 bytes per fragment. They sit together right before the first fragment;
	// first_offset is the distance from the end of each box to that track's first fragment.
	const sizes = indexes.map((x) => 40 + 12 * x.entries.length);
	const sidx = new Uint8Array(sizes.reduce((a, b) => a + b, 0));
	const fv = new DataView(sidx.buffer);
	let at = 0;
	indexes.forEach((x, k) => {
		const after = sizes.slice(k + 1).reduce((a, b) => a + b, 0);
		fv.setUint32(at, sizes[k]);
		sidx.set([0x73, 0x69, 0x64, 0x78], at + 4); // "sidx"
		fv.setUint32(at + 8, 0x01000000);
		fv.setUint32(at + 12, x.track.id);
		fv.setUint32(at + 16, x.track.timescale);
		fv.setBigUint64(at + 20, BigInt(x.base));
		fv.setBigUint64(at + 28, BigInt(after + (x.start - firstMoof)));
		fv.setUint16(at + 36, 0);
		fv.setUint16(at + 38, x.entries.length);
		x.entries.forEach((e, i) => {
			const o = at + 40 + i * 12;
			fv.setUint32(o, e.size & 0x7fffffff); // reference_type 0 (media) + referenced_size
			fv.setUint32(o + 4, Math.min(0xffffffff, e.duration));
			fv.setUint32(o + 8, e.sync ? 0x90000000 : 0); // starts_with_SAP, SAP type 1
		});
		at += sizes[k];
	});

	// Header copy with the total duration in mvex/mehd (version 1, 64-bit).
	const mehd = new Uint8Array(20);
	const mv = new DataView(mehd.buffer);
	mv.setUint32(0, 20);
	mehd.set([0x6d, 0x65, 0x68, 0x64], 4); // "mehd"
	mv.setUint32(8, 0x01000000);
	mv.setBigUint64(12, BigInt(Math.round(seconds * info.movieTimescale)));
	const parts: Uint8Array[] = [];
	for (const [type, start, body, end] of boxes(moov)) {
		if (type !== "mvex") {
			parts.push(moov.subarray(start, end));
			continue;
		}
		const kids = [...boxes(moov, body, end)].filter(([t]) => t !== "mehd").map(([, s, , e]) => moov!.subarray(s, e));
		const len = 8 + mehd.length + kids.reduce((s, k) => s + k.length, 0);
		const hdr = new Uint8Array(8);
		new DataView(hdr.buffer).setUint32(0, len);
		hdr.set([0x6d, 0x76, 0x65, 0x78], 4); // "mvex"
		parts.push(hdr, mehd, ...kids);
	}
	const headLen = 8 + parts.reduce((s, p) => s + p.length, 0);
	const head = new Uint8Array(headLen);
	new DataView(head.buffer).setUint32(0, headLen);
	head.set([0x6d, 0x6f, 0x6f, 0x76], 4); // "moov"
	let o = 8;
	for (const p of parts) {
		head.set(p, o);
		o += p.length;
	}

	return {
		moovStart,
		firstMoof,
		dataEnd,
		head,
		sidx,
		durationMs: Math.round(seconds * 1000),
	};
}
