// WebSocket RPC chunking & backpressure helpers (shared wire contract with src/acp.ts and web/src/workbench/store.ts).
// Splits outbound frames exceeding MAX_CHUNK_BYTES (512 KiB) into:
//   { type: 'chunk_start', chunkId, totalChunks, totalBytes }
//   { type: 'chunk_part', chunkId, index, data }
//   { type: 'chunk_end', chunkId }
// and pauses sending while ws.bufferedAmount > BACKPRESSURE_BYTES (2 MiB).
import { randomUUID } from 'node:crypto';

export const MAX_CHUNK_BYTES = 512 * 1024;
export const BACKPRESSURE_BYTES = 2 * 1024 * 1024;
export const MAX_WS_MSG_BYTES = 32 * 1024 * 1024;
const MAX_CHUNKS = 256;
const MAX_INFLIGHT = 8;
const REASSEMBLY_TTL_MS = 30_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Splits a JSON string `raw` into UTF-8 safe slices whose serialized `chunk_part` envelope fits within `maxChunkBytes`. */
export function splitWsPayload(raw, { maxChunkBytes = MAX_CHUNK_BYTES, maxTotalBytes = MAX_WS_MSG_BYTES, chunkId = randomUUID() } = {}) {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes > maxTotalBytes) {
    throw new Error(`WebSocket message exceeds ${Math.round(maxTotalBytes / (1024 * 1024))} MiB cap (${totalBytes} bytes).`);
  }
  if (totalBytes <= maxChunkBytes) return { chunked: false, raw: text, totalBytes, frames: [text] };

  // Reserve room for JSON escaping & envelope fields (`{"type":"chunk_part",...}`), then binary-shrink only if needed
  const targetChars = Math.max(1024, maxChunkBytes - 512);
  const parts = [];
  let pos = 0;
  while (pos < text.length) {
    let end = Math.min(text.length, pos + targetChars);
    // Never split a UTF-16 surrogate pair
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
      if (end <= pos) end = Math.min(text.length, pos + 2);
    }
    let slice = text.slice(pos, end);
    // Shrink if JSON escaping pushes the serialized chunk_part frame above maxChunkBytes
    while (slice.length > 1 && Buffer.byteLength(JSON.stringify({ type: 'chunk_part', chunkId, index: parts.length, data: slice }), 'utf8') > maxChunkBytes) {
      end = pos + Math.max(1, Math.floor((end - pos) / 2));
      if (end < text.length) {
        const c = text.charCodeAt(end - 1);
        if (c >= 0xd800 && c <= 0xdbff && end > pos + 1) end--;
      }
      slice = text.slice(pos, end);
    }
    parts.push(slice);
    pos = end;
  }

  const totalChunks = parts.length;
  const frames = [
    JSON.stringify({ type: 'chunk_start', chunkId, totalChunks, totalBytes }),
    ...parts.map((data, index) => JSON.stringify({ type: 'chunk_part', chunkId, index, data })),
    JSON.stringify({ type: 'chunk_end', chunkId }),
  ];
  return { chunked: true, chunkId, totalChunks, totalBytes, frames };
}

/** Serialized WebSocket sender enforcing 512 KiB chunking, 32 MiB message cap, and 2 MiB bufferedAmount backpressure. */
export class WsSender {
  constructor(o = {}) {
    this.maxChunkBytes = o.maxChunkBytes ?? MAX_CHUNK_BYTES;
    this.backpressureBytes = o.backpressureBytes ?? BACKPRESSURE_BYTES;
    this.maxTotalBytes = o.maxTotalBytes ?? MAX_WS_MSG_BYTES;
    this.pollMs = o.pollMs ?? 10;
    this.backpressureTimeoutMs = o.backpressureTimeoutMs ?? 30_000;
    this.chain = Promise.resolve();
    this.backpressureWaits = 0;
  }

  async waitForDrain(ws, canSend) {
    if (!ws || typeof ws.bufferedAmount !== 'number') return;
    const deadline = Date.now() + this.backpressureTimeoutMs;
    while (ws.bufferedAmount > this.backpressureBytes) {
      if (canSend && !canSend()) return;
      if (ws.readyState !== undefined && ws.readyState !== 1) return;
      if (Date.now() >= deadline) throw new Error('WebSocket backpressure drain timed out.');
      this.backpressureWaits++;
      await sleep(this.pollMs);
    }
  }

  send(ws, msg, { canSend, onDrop } = {}) {
    let packed;
    try {
      packed = splitWsPayload(msg, { maxChunkBytes: this.maxChunkBytes, maxTotalBytes: this.maxTotalBytes });
    } catch (e) {
      onDrop?.(e);
      return Promise.resolve(false);
    }
    const task = async () => {
      if (canSend && !canSend()) { onDrop?.(new Error('Socket closed')); return false; }
      for (const frame of packed.frames) {
        if (canSend && !canSend()) { onDrop?.(new Error('Socket closed')); return false; }
        await this.waitForDrain(ws, canSend);
        if (canSend && !canSend()) { onDrop?.(new Error('Socket closed')); return false; }
        ws.send(frame);
      }
      return true;
    };
    const next = this.chain.catch(() => false).then(task);
    this.chain = next.catch(() => false);
    return next;
  }
}

/** Transient per-connection reassembler for inbound chunked WS RPC messages. */
export class ChunkReassembler {
  constructor(o = {}) {
    this.maxTotalBytes = o.maxTotalBytes ?? MAX_WS_MSG_BYTES;
    this.maxChunks = o.maxChunks ?? MAX_CHUNKS;
    this.maxInflight = o.maxInflight ?? MAX_INFLIGHT;
    this.ttlMs = o.ttlMs ?? REASSEMBLY_TTL_MS;
    this.now = o.now || Date.now;
    this.inflight = new Map();
  }

  prune() {
    const t = this.now();
    for (const [id, entry] of this.inflight) {
      if (t - entry.updatedAt > this.ttlMs) this.inflight.delete(id);
    }
  }

  clear() {
    this.inflight.clear();
  }

  feed(m) {
    if (!m || typeof m !== 'object') return { handled: false };
    const type = m.type;
    if (type !== 'chunk_start' && type !== 'chunk_part' && type !== 'chunk_end') return { handled: false };
    this.prune();

    const chunkId = typeof m.chunkId === 'string' && m.chunkId.length > 0 && m.chunkId.length <= 80 ? m.chunkId : null;
    if (!chunkId) return { handled: true, complete: false, error: 'Invalid chunkId' };

    if (type === 'chunk_start') {
      const totalChunks = Number(m.totalChunks), totalBytes = Number(m.totalBytes);
      if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > this.maxChunks) {
        return { handled: true, complete: false, error: 'Invalid totalChunks' };
      }
      if (!Number.isInteger(totalBytes) || totalBytes < 0 || totalBytes > this.maxTotalBytes) {
        return { handled: true, complete: false, error: 'Chunked message exceeds size limit' };
      }
      while (this.inflight.size >= this.maxInflight && !this.inflight.has(chunkId)) {
        const oldest = this.inflight.keys().next().value;
        this.inflight.delete(oldest);
      }
      this.inflight.set(chunkId, {
        totalChunks,
        totalBytes,
        parts: new Array(totalChunks),
        received: 0,
        bytes: 0,
        updatedAt: this.now(),
      });
      return { handled: true, complete: false };
    }

    const entry = this.inflight.get(chunkId);
    if (!entry) return { handled: true, complete: false, error: 'Unknown chunkId' };
    entry.updatedAt = this.now();

    if (type === 'chunk_part') {
      const index = Number(m.index);
      if (!Number.isInteger(index) || index < 0 || index >= entry.totalChunks || typeof m.data !== 'string') {
        this.inflight.delete(chunkId);
        return { handled: true, complete: false, error: 'Invalid chunk_part' };
      }
      if (entry.parts[index] !== undefined) {
        this.inflight.delete(chunkId);
        return { handled: true, complete: false, error: 'Duplicate chunk_part index' };
      }
      const partBytes = Buffer.byteLength(m.data, 'utf8');
      if (entry.bytes + partBytes > this.maxTotalBytes || entry.bytes + partBytes > entry.totalBytes) {
        this.inflight.delete(chunkId);
        return { handled: true, complete: false, error: 'Chunked message overshot totalBytes' };
      }
      entry.parts[index] = m.data;
      entry.received++;
      entry.bytes += partBytes;
      return { handled: true, complete: false };
    }

    // chunk_end
    this.inflight.delete(chunkId);
    if (entry.received !== entry.totalChunks || entry.parts.some((p) => typeof p !== 'string')) {
      return { handled: true, complete: false, error: 'Incomplete chunked message' };
    }
    const raw = entry.parts.join('');
    if (Buffer.byteLength(raw, 'utf8') !== entry.totalBytes) {
      return { handled: true, complete: false, error: 'Chunked message byte length mismatch' };
    }
    try {
      const message = JSON.parse(raw);
      return { handled: true, complete: true, message };
    } catch {
      return { handled: true, complete: false, error: 'Invalid JSON in chunked message' };
    }
  }
}
