import { api } from "./util.js";

// Uploads a growing video to R2 as a multipart upload: data is buffered into equal-size
// parts (R2 requires that) and each part is sent as soon as it fills.
//
// A part that fails is retried until it gets through (the network dropping for a few
// minutes mustn't cost the rest of the recording), and later parts wait their turn behind
// it, because a missing piece in the middle would make everything after it unplayable.
// Once recording stops, finish() keeps trying for up to FINISH_WAIT_MS.
const FINISH_WAIT_MS = 10 * 60 * 1000;

export class PartUploader {
  /** onProgress is called after each part uploads. */
  constructor(id, partSize, onProgress = () => {}) {
    this.id = id;
    this.onProgress = onProgress;
    this.partSize = partSize;
    this.buf = [];
    this.bufBytes = 0;
    this.queuedBytes = 0;
    this.partNo = 0;
    this.uploaded = 0;
    this.queue = Promise.resolve();
    this.error = null;
    this.failing = false;
    this.deadline = Infinity;
  }
  push(blob) {
    if (!blob.size) return;
    this.buf.push(blob);
    this.bufBytes += blob.size;
    while (this.bufBytes >= this.partSize) {
      const all = new Blob(this.buf);
      const rest = all.slice(this.partSize);
      this.enqueue(all.slice(0, this.partSize));
      this.buf = rest.size ? [rest] : [];
      this.bufBytes = rest.size;
    }
  }
  enqueue(part) {
    const n = ++this.partNo;
    this.queuedBytes += part.size;
    this.queue = this.queue.then(() => (this.error ? null : this.send(n, part)));
    this.queue = this.queue.catch((err) => {
      this.error = err;
    });
  }
  async send(n, part) {
    for (let attempt = 0; ; attempt++) {
      try {
        await api(`/api/recordings/${this.id}/parts/${n}`, { method: "PUT", body: part, headers: { "content-type": "application/octet-stream" } });
        this.uploaded += part.size;
        this.queuedBytes -= part.size;
        this.failing = false;
        this.onProgress(this);
        return;
      } catch (err) {
        // 4xx (other than timeouts/rate limits) won't get better by retrying.
        const retryable = !err.status || err.status >= 500 || err.status === 429 || err.status === 408;
        if (!retryable || Date.now() > this.deadline) throw err;
        this.failing = true;
        this.onProgress(this);
        await new Promise((r) => setTimeout(r, Math.min(30000, 1000 * 2 ** Math.min(attempt, 5))));
      }
    }
  }
  /** Bytes recorded but not uploaded yet. */
  get pending() {
    return this.bufBytes + this.queuedBytes;
  }
  async finish(durationMs) {
    this.deadline = Date.now() + FINISH_WAIT_MS;
    if (this.bufBytes > 0) {
      this.enqueue(new Blob(this.buf));
      this.buf = [];
      this.bufBytes = 0;
    }
    await this.queue;
    if (this.partNo === 0) {
      await api(`/api/recordings/${this.id}/abort`, { method: "POST" }).catch(() => {});
      return null;
    }
    // Even if a part failed for good, complete with what made it (all in order, no gaps).
    const item = await api(`/api/recordings/${this.id}/complete`, { method: "POST", body: { durationMs } });
    if (this.error) throw Object.assign(this.error, { item });
    return item;
  }
}
