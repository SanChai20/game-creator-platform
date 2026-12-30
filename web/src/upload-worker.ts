// Lazy-loaded Web Worker & pure streaming helpers for Safari-16-compatible two-pass ZIP and folder uploads.
// Never imported in the main entry chunk: instantiated dynamically via `new Worker(new URL('./upload-worker.ts', import.meta.url), { type: 'module' })`
// only when the creator starts a folder or ZIP upload.
import { ZIP_MAX_BYTES, SKIP, rootFiles } from './upload-files.ts';

export const DEFAULT_WASM_URL = '/wasm/archive_guard_bg.wasm';
export const STREAM_CHUNK_BYTES = 256 * 1024;
export const TAIL_READ_BYTES = 65_558;
export const LOCAL_HEADER_READ_BYTES = 512;
export const METHOD_STORE = 0;
export const METHOD_DEFLATE = 8;

export interface SliceableChunk {
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface SliceableFile {
  readonly size: number;
  slice(start?: number, end?: number): SliceableChunk;
}

export interface EocdInfo {
  cd_offset: number;
  cd_size: number;
  total_entries: number;
  is_zip64: boolean;
  eocd_offset: number;
}

export type EocdLookup =
  | ({ status: 'ready' } & EocdInfo)
  | { status: 'need_zip64'; zip64_eocd_offset: number };

export interface LocalHeaderInfo {
  method: number;
  flags: number;
  crc32: number;
  compressed_size: number;
  original_size: number;
  data_offset_rel: number;
}

export interface ZipEntryMeta {
  raw_name: string;
  clean_path: string | null;
  compressed_size: number;
  original_size: number;
  method: number;
  crc32: number;
  local_header_offset: number;
  data_offset: number | null;
  is_dir: boolean;
  skipped: boolean;
}

export interface ZipInspectResult {
  entries: ZipEntryMeta[];
  dupes: string[];
  conflicts: string[];
  skipped: string[];
  browser_total_bytes: number;
  server_total_bytes: number;
  too_large: boolean;
}

export interface EntryStreamResult {
  sha: string;
  size: number;
  crc32: number;
  ok: boolean;
  reason: string | null;
}

export interface HashStreamResult {
  sha: string;
  size: number;
  ok: boolean;
  reason: string | null;
}

export interface ZipEntryCompactMeta {
  path: string;
  rawName: string;
  localHeaderOffset: number;
  dataOffset: number;
  compressedSize: number;
  method: number;
  uncompressedSize: number;
  crc32: number;
  sha: string;
}

export interface FolderHashInput {
  path: string;
  size: number;
  file: SliceableFile;
}

export interface FolderHashOutput {
  path: string;
  size: number;
  sha: string;
}

interface ArchiveGuardExports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  last_error_ptr(): number;
  last_error_len(): number;
  ag_find_eocd(tailPtr: number, tailLen: number, fileSizeLo: number, fileSizeHi: number, outLenPtr: number): number;
  ag_parse_zip64_eocd(slicePtr: number, sliceLen: number, fileSizeLo: number, fileSizeHi: number, eocdOffLo: number, eocdOffHi: number, outLenPtr: number): number;
  ag_inspect_zip_cd(cdPtr: number, cdLen: number, expLo: number, expHi: number, fileSizeLo: number, fileSizeHi: number, maxLo: number, maxHi: number, outLenPtr: number): number;
  ag_parse_local_header(hdrPtr: number, hdrLen: number, outLenPtr: number): number;
  ag_non_web_upload(headPtr: number, headLen: number, pathPtr: number, pathLen: number, whole: number, outLenPtr: number): number;
  ag_entry_stream_new(method: number, expLo: number, expHi: number, crc32: number, checkNonWeb: number, pathPtr: number, pathLen: number): number;
  ag_entry_stream_push(handle: number, chunkPtr: number, chunkLen: number): number;
  ag_entry_stream_finish(handle: number, outLenPtr: number): number;
  ag_entry_stream_free(handle: number): void;
  ag_hash_stream_new(checkNonWeb: number, pathPtr: number, pathLen: number): number;
  ag_hash_stream_push(handle: number, chunkPtr: number, chunkLen: number): number;
  ag_hash_stream_finish(handle: number, outLenPtr: number): number;
  ag_hash_stream_free(handle: number): void;
  ag_inflate_entry_new(method: number, expLo: number, expHi: number, crc32: number): number;
  ag_inflate_entry_chunked(handle: number, inPtr: number, inLen: number, outLenPtr: number): number;
  ag_inflate_entry_finish(handle: number, outLenPtr: number): number;
  ag_inflate_entry_free(handle: number): void;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function splitU64(n: number | null | undefined): [number, number] {
  if (n === null || n === undefined) return [0xffff_ffff, 0xffff_ffff];
  const safe = Math.max(0, Math.floor(n));
  return [safe >>> 0, Math.floor(safe / 0x1_0000_0000) >>> 0];
}

export class ArchiveGuardWasm {
  private readonly ex: ArchiveGuardExports;
  private readonly outLenPtr: number;

  constructor(instance: WebAssembly.Instance) {
    this.ex = instance.exports as unknown as ArchiveGuardExports;
    const lenPtr = this.ex.alloc(4);
    if (!lenPtr) throw new Error('Failed to allocate Wasm scratch pointer');
    this.outLenPtr = lenPtr;
  }

  private lastError(fallback: string): string {
    const ptr = this.ex.last_error_ptr();
    const len = this.ex.last_error_len();
    if (!ptr || !len) return fallback;
    const bytes = new Uint8Array(this.ex.memory.buffer, ptr, len);
    return utf8Decoder.decode(bytes) || fallback;
  }

  private withBytes<T>(bytes: Uint8Array, fn: (ptr: number, len: number) => T): T {
    const len = bytes.byteLength;
    const ptr = this.ex.alloc(len);
    if (!ptr) throw new Error('Out of Wasm linear memory');
    try {
      if (len > 0) {
        new Uint8Array(this.ex.memory.buffer, ptr, len).set(bytes);
      }
      return fn(ptr, len);
    } finally {
      if (len > 0) this.ex.dealloc(ptr, len);
    }
  }

  private withTwoBytes<T>(a: Uint8Array, b: Uint8Array, fn: (ap: number, al: number, bp: number, bl: number) => T): T {
    const al = a.byteLength, bl = b.byteLength;
    const ap = this.ex.alloc(al);
    if (!ap) throw new Error('Out of Wasm linear memory');
    const bp = this.ex.alloc(bl);
    if (!bp) {
      if (al > 0) this.ex.dealloc(ap, al);
      throw new Error('Out of Wasm linear memory');
    }
    try {
      if (al > 0) new Uint8Array(this.ex.memory.buffer, ap, al).set(a);
      if (bl > 0) new Uint8Array(this.ex.memory.buffer, bp, bl).set(b);
      return fn(ap, al, bp, bl);
    } finally {
      if (bl > 0) this.ex.dealloc(bp, bl);
      if (al > 0) this.ex.dealloc(ap, al);
    }
  }

  private readOutBytes(outPtr: number, fallbackErr: string): Uint8Array<ArrayBuffer> {
    if (!outPtr) throw new Error(this.lastError(fallbackErr));
    const view = new DataView(this.ex.memory.buffer);
    const outLen = view.getUint32(this.outLenPtr, true);
    try {
      if (outLen === 0) return new Uint8Array(new ArrayBuffer(0));
      const copy = new Uint8Array(new ArrayBuffer(outLen));
      copy.set(new Uint8Array(this.ex.memory.buffer, outPtr, outLen));
      return copy;
    } finally {
      if (outLen > 0) this.ex.dealloc(outPtr, outLen);
    }
  }

  private readOutJson<T>(outPtr: number, fallbackErr: string): T {
    const bytes = this.readOutBytes(outPtr, fallbackErr);
    return JSON.parse(utf8Decoder.decode(bytes)) as T;
  }

  findEocd(tail: Uint8Array, fileSize: number): EocdLookup {
    const [fsLo, fsHi] = splitU64(fileSize);
    return this.withBytes(tail, (ptr, len) =>
      this.readOutJson<EocdLookup>(this.ex.ag_find_eocd(ptr, len, fsLo, fsHi, this.outLenPtr), 'invalid zip archive'),
    );
  }

  parseZip64Eocd(slice: Uint8Array, fileSize: number, eocdOffset: number): EocdInfo {
    const [fsLo, fsHi] = splitU64(fileSize);
    const [eoLo, eoHi] = splitU64(eocdOffset);
    return this.withBytes(slice, (ptr, len) =>
      this.readOutJson<EocdInfo>(
        this.ex.ag_parse_zip64_eocd(ptr, len, fsLo, fsHi, eoLo, eoHi, this.outLenPtr),
        'invalid zip64 end of central directory',
      ),
    );
  }

  inspectZipCd(cd: Uint8Array, expectedEntries: number | null, fileSize: number, maxBytes: number | null): ZipInspectResult {
    const [expLo, expHi] = splitU64(expectedEntries);
    const [fsLo, fsHi] = splitU64(fileSize);
    const [maxLo, maxHi] = splitU64(maxBytes);
    return this.withBytes(cd, (ptr, len) =>
      this.readOutJson<ZipInspectResult>(
        this.ex.ag_inspect_zip_cd(ptr, len, expLo, expHi, fsLo, fsHi, maxLo, maxHi, this.outLenPtr),
        'invalid zip central directory',
      ),
    );
  }

  parseLocalHeader(hdr: Uint8Array): LocalHeaderInfo {
    return this.withBytes(hdr, (ptr, len) =>
      this.readOutJson<LocalHeaderInfo>(this.ex.ag_parse_local_header(ptr, len, this.outLenPtr), 'invalid zip local file header'),
    );
  }

  nonWebUpload(head: Uint8Array, path: string, whole: boolean): { ok: boolean; reason: string | null } {
    const pathBytes = utf8Encoder.encode(path);
    return this.withTwoBytes(head, pathBytes, (hp, hl, pp, pl) =>
      this.readOutJson<{ ok: boolean; reason: string | null }>(
        this.ex.ag_non_web_upload(hp, hl, pp, pl, whole ? 1 : 0, this.outLenPtr),
        'non-web check failed',
      ),
    );
  }

  entryStreamNew(method: number, expectedSize: number, expectedCrc32: number, checkNonWeb: boolean, path: string): number {
    const [expLo, expHi] = splitU64(expectedSize);
    const pathBytes = utf8Encoder.encode(path);
    return this.withBytes(pathBytes, (pp, pl) => {
      const h = this.ex.ag_entry_stream_new(method, expLo, expHi, expectedCrc32 >>> 0, checkNonWeb ? 1 : 0, pp, pl);
      if (!h) throw new Error(this.lastError('failed to open zip entry stream'));
      return h;
    });
  }

  entryStreamPush(handle: number, chunk: Uint8Array): void {
    this.withBytes(chunk, (ptr, len) => {
      const rc = this.ex.ag_entry_stream_push(handle, ptr, len);
      if (rc < 0) throw new Error(this.lastError('zip entry stream failed'));
    });
  }

  entryStreamFinish(handle: number): EntryStreamResult {
    return this.readOutJson<EntryStreamResult>(
      this.ex.ag_entry_stream_finish(handle, this.outLenPtr),
      'zip entry verification failed',
    );
  }

  entryStreamFree(handle: number): void {
    this.ex.ag_entry_stream_free(handle);
  }

  hashStreamNew(checkNonWeb: boolean, path: string): number {
    const pathBytes = utf8Encoder.encode(path);
    return this.withBytes(pathBytes, (pp, pl) => {
      const h = this.ex.ag_hash_stream_new(checkNonWeb ? 1 : 0, pp, pl);
      if (!h) throw new Error(this.lastError('failed to open hash stream'));
      return h;
    });
  }

  hashStreamPush(handle: number, chunk: Uint8Array): void {
    this.withBytes(chunk, (ptr, len) => {
      const rc = this.ex.ag_hash_stream_push(handle, ptr, len);
      if (rc < 0) throw new Error(this.lastError('file preflight check failed'));
    });
  }

  hashStreamFinish(handle: number): HashStreamResult {
    return this.readOutJson<HashStreamResult>(
      this.ex.ag_hash_stream_finish(handle, this.outLenPtr),
      'file hash stream failed',
    );
  }

  hashStreamFree(handle: number): void {
    this.ex.ag_hash_stream_free(handle);
  }

  inflateEntryNew(method: number, expectedSize: number, expectedCrc32: number): number {
    const [expLo, expHi] = splitU64(expectedSize);
    const h = this.ex.ag_inflate_entry_new(method, expLo, expHi, expectedCrc32 >>> 0);
    if (!h) throw new Error(this.lastError('failed to open entry inflater'));
    return h;
  }

  inflateEntryChunked(handle: number, chunk: Uint8Array): Uint8Array<ArrayBuffer> {
    return this.withBytes(chunk, (ptr, len) =>
      this.readOutBytes(this.ex.ag_inflate_entry_chunked(handle, ptr, len, this.outLenPtr), 'zip entry inflate failed'),
    );
  }

  inflateEntryFinish(handle: number): Uint8Array<ArrayBuffer> {
    return this.readOutBytes(this.ex.ag_inflate_entry_finish(handle, this.outLenPtr), 'zip entry inflate finish failed');
  }

  inflateEntryFree(handle: number): void {
    this.ex.ag_inflate_entry_free(handle);
  }
}

export async function loadArchiveGuardWasm(
  source: string | ArrayBuffer | Uint8Array = DEFAULT_WASM_URL,
): Promise<ArchiveGuardWasm> {
  if (typeof source !== 'string') {
    const bytes = source instanceof Uint8Array
      ? source.byteOffset === 0 && source.byteLength === source.buffer.byteLength
        ? source
        : source.slice()
      : source;
    const { instance } = await WebAssembly.instantiate(bytes as BufferSource, {});
    return new ArchiveGuardWasm(instance);
  }
  const res = await fetch(source);
  if (!res.ok) throw new Error(`Failed to fetch Wasm module (${res.status})`);
  if (typeof WebAssembly.instantiateStreaming === 'function' && typeof res.clone === 'function') {
    try {
      const { instance } = await WebAssembly.instantiateStreaming(res.clone(), {});
      return new ArchiveGuardWasm(instance);
    } catch {
      // Fallback for test/dev servers that serve .wasm without application/wasm MIME type.
    }
  }
  const buf = await res.arrayBuffer();
  const { instance } = await WebAssembly.instantiate(buf, {});
  return new ArchiveGuardWasm(instance);
}

function findEocdOffsetInTail(tail: Uint8Array): number | null {
  if (tail.byteLength < 22) return null;
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  for (let pos = tail.byteLength - 22; pos >= 0; pos--) {
    if (view.getUint32(pos, true) === 0x0605_4b50) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === tail.byteLength) return pos;
    }
  }
  return null;
}

/**
 * Pass 1 for ZIP uploads: reads ONLY EOCD tail, Central Directory, per-entry Local Headers, and <= 256 KB
 * compressed slices into Wasm streaming SHA-256 + CRC32 + nonWeb preflight, discarding inflated bytes immediately.
 */
export async function inspectAndHashZip(
  wasm: ArchiveGuardWasm,
  file: SliceableFile,
  opts?: {
    maxBytes?: number;
    chunkSize?: number;
    onProgress?: (done: number, total: number) => void;
  },
): Promise<{ root: string; entries: ZipEntryCompactMeta[] }> {
  const maxBytes = opts?.maxBytes ?? ZIP_MAX_BYTES;
  const chunkSize = opts?.chunkSize ?? STREAM_CHUNK_BYTES;
  if (file.size < 22) throw new Error('not a valid zip file (too small)');
  if (file.size > maxBytes) throw new Error('too_large');

  const tailStart = Math.max(0, file.size - TAIL_READ_BYTES);
  const tailBytes = new Uint8Array(await file.slice(tailStart, file.size).arrayBuffer());
  const eocdLookup = wasm.findEocd(tailBytes, file.size);
  let eocd: EocdInfo;
  if (eocdLookup.status === 'ready') {
    eocd = eocdLookup;
  } else {
    const z64Start = eocdLookup.zip64_eocd_offset;
    const z64End = Math.min(file.size, z64Start + 512);
    const z64Slice = new Uint8Array(await file.slice(z64Start, z64End).arrayBuffer());
    const eocdOffsetInTail = findEocdOffsetInTail(tailBytes);
    const eocdOffset = eocdOffsetInTail !== null ? tailStart + eocdOffsetInTail : file.size;
    eocd = wasm.parseZip64Eocd(z64Slice, file.size, eocdOffset);
  }

  const cdBytes = new Uint8Array(await file.slice(eocd.cd_offset, eocd.cd_offset + eocd.cd_size).arrayBuffer());
  const inspected = wasm.inspectZipCd(cdBytes, eocd.total_entries, file.size, maxBytes);
  if (inspected.too_large) throw new Error('too_large');
  if (inspected.dupes.length > 0) {
    throw new Error(`Duplicate zip entries: ${inspected.dupes.slice(0, 5).join(', ')}`);
  }
  if (inspected.conflicts.length > 0) {
    throw new Error(`Conflicting paths in zip: ${inspected.conflicts.slice(0, 5).join(', ')}`);
  }

  const candidates = inspected.entries
    .filter((e) => !e.is_dir)
    .map((entry) => ({
      path: entry.raw_name.replace(/\\/g, '/').replace(/^\.?\/+/, ''),
      entry,
    }))
    .filter((item) => item.path.length > 0 && !SKIP.test(item.path));

  const picked = rootFiles(candidates);
  if (!picked || !picked.files.length) throw new Error('NO_INDEX_HTML');

  const entries: ZipEntryCompactMeta[] = [];
  const total = picked.files.length;
  for (let i = 0; i < total; i++) {
    const item = picked.files[i];
    if (i === 0 || (i + 1) % 20 === 0 || i + 1 === total) {
      opts?.onProgress?.(i + 1, total);
    }
    const lhStart = item.entry.local_header_offset;
    const lhEnd = Math.min(file.size, lhStart + LOCAL_HEADER_READ_BYTES);
    const lhBytes = new Uint8Array(await file.slice(lhStart, lhEnd).arrayBuffer());
    const lh = wasm.parseLocalHeader(lhBytes);
    const dataOffset = lhStart + lh.data_offset_rel;
    if (dataOffset + item.entry.compressed_size > file.size) {
      throw new Error(`${item.path}: compressed data extends past end of zip`);
    }

    const handle = wasm.entryStreamNew(
      item.entry.method,
      item.entry.original_size,
      item.entry.crc32,
      true,
      item.path,
    );
    let finished = false;
    try {
      let pos = dataOffset;
      const end = dataOffset + item.entry.compressed_size;
      while (pos < end) {
        const next = Math.min(end, pos + chunkSize);
        const chunk = new Uint8Array(await file.slice(pos, next).arrayBuffer());
        wasm.entryStreamPush(handle, chunk);
        pos = next;
      }
      const res = wasm.entryStreamFinish(handle);
      finished = true;
      if (!res.ok) {
        throw new Error(`${item.path}: ${res.reason || 'not a web file'}`);
      }
      entries.push({
        path: item.path,
        rawName: item.entry.raw_name,
        localHeaderOffset: lhStart,
        dataOffset,
        compressedSize: item.entry.compressed_size,
        method: item.entry.method,
        uncompressedSize: item.entry.original_size,
        crc32: item.entry.crc32,
        sha: res.sha,
      });
    } finally {
      if (!finished) wasm.entryStreamFree(handle);
    }
  }

  return { root: picked.root, entries };
}

/**
 * Pass 2 for ZIP uploads: materializes a single entry from `plan.upload` into a `Blob` on demand.
 * Stored entries (`method === 0`) are sliced zero-copy; deflated entries (`method === 8`) stream <= 256 KB
 * chunks through Wasm `ag_inflate_entry_*` and release `chunks` immediately once `new Blob(chunks)` is built.
 */
export async function materializeZipEntryBlob(
  wasm: ArchiveGuardWasm,
  file: SliceableFile,
  entry: Pick<ZipEntryCompactMeta, 'path' | 'dataOffset' | 'compressedSize' | 'method' | 'uncompressedSize' | 'crc32'>,
  chunkSize: number = STREAM_CHUNK_BYTES,
): Promise<Blob> {
  if (entry.method === METHOD_STORE) {
    const slice = file.slice(entry.dataOffset, entry.dataOffset + entry.uncompressedSize);
    if (typeof Blob !== 'undefined' && slice instanceof Blob) return slice;
    return new Blob([await slice.arrayBuffer()]);
  }
  if (entry.method !== METHOD_DEFLATE) {
    throw new Error(`${entry.path}: unsupported zip compression method ${entry.method}`);
  }
  const handle = wasm.inflateEntryNew(entry.method, entry.uncompressedSize, entry.crc32);
  let finished = false;
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  try {
    let pos = entry.dataOffset;
    const end = entry.dataOffset + entry.compressedSize;
    while (pos < end) {
      const next = Math.min(end, pos + chunkSize);
      const slice = new Uint8Array(await file.slice(pos, next).arrayBuffer());
      const plain = wasm.inflateEntryChunked(handle, slice);
      if (plain.byteLength > 0) chunks.push(plain);
      pos = next;
    }
    const tail = wasm.inflateEntryFinish(handle);
    finished = true;
    if (tail.byteLength > 0) chunks.push(tail);
    const blob = new Blob(chunks);
    chunks.length = 0;
    return blob;
  } finally {
    if (!finished) wasm.inflateEntryFree(handle);
  }
}

/**
 * Folder upload Pass 1: streams each `File` in <= 256 KB `file.slice()` chunks into Wasm `ag_hash_stream_*`
 * for incremental SHA-256 + `nonWebContent` / `nonWebTail` preflight without whole-file `arrayBuffer()`.
 */
export async function hashFolderFiles(
  wasm: ArchiveGuardWasm,
  files: FolderHashInput[],
  opts?: {
    chunkSize?: number;
    maxHashBytes?: number;
    onProgress?: (done: number, total: number) => void;
  },
): Promise<FolderHashOutput[]> {
  const chunkSize = opts?.chunkSize ?? STREAM_CHUNK_BYTES;
  const maxHashBytes = opts?.maxHashBytes ?? ZIP_MAX_BYTES;
  const total = files.length;
  const out: FolderHashOutput[] = [];
  for (let i = 0; i < total; i++) {
    const f = files[i];
    if (i === 0 || (i + 1) % 20 === 0 || i + 1 === total) {
      opts?.onProgress?.(i + 1, total);
    }
    // Files far over anything a game can hold are not hashed (the server /plan refuses them by size).
    if (f.size > maxHashBytes) {
      out.push({ path: f.path, size: f.size, sha: '' });
      continue;
    }
    const handle = wasm.hashStreamNew(true, f.path);
    let finished = false;
    try {
      let pos = 0;
      while (pos < f.size) {
        const next = Math.min(f.size, pos + chunkSize);
        const chunk = new Uint8Array(await f.file.slice(pos, next).arrayBuffer());
        wasm.hashStreamPush(handle, chunk);
        pos = next;
      }
      const res = wasm.hashStreamFinish(handle);
      finished = true;
      if (!res.ok) {
        throw new Error(`${f.path}: ${res.reason || 'not a web file'}`);
      }
      out.push({ path: f.path, size: f.size, sha: res.sha });
    } finally {
      if (!finished) wasm.hashStreamFree(handle);
    }
  }
  return out;
}

export type WorkerPayload =
  | { op: 'inspectZip'; file: File; maxBytes?: number }
  | { op: 'hashFolder'; files: { path: string; size: number; file: File }[]; maxHashBytes?: number }
  | { op: 'extractEntry'; file: File; entry: ZipEntryCompactMeta };

export type WorkerRequest = WorkerPayload & { id: number };

export type WorkerResponse =
  | { id: number; type: 'progress'; done: number; total: number }
  | { id: number; type: 'result'; data: unknown }
  | { id: number; type: 'error'; message: string };

interface WorkerScopeLike {
  postMessage(message: WorkerResponse): void;
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
}

const workerGlobal: WorkerScopeLike | null =
  typeof self !== 'undefined' &&
  typeof (self as unknown as { WorkerGlobalScope?: unknown }).WorkerGlobalScope === 'function' &&
  self instanceof (self as unknown as { WorkerGlobalScope: new () => unknown }).WorkerGlobalScope
    ? (self as unknown as WorkerScopeLike)
    : null;

if (workerGlobal) {
  let wasmPromise: Promise<ArchiveGuardWasm> | null = null;
  const getWasm = () => (wasmPromise ??= loadArchiveGuardWasm(DEFAULT_WASM_URL));
  // Serialize Pass 2 deflated extractions so only one entry's Wasm inflate session sits in linear memory at a time.
  let extractTail: Promise<void> = Promise.resolve();
  const runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = extractTail.then(fn, fn);
    extractTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  workerGlobal.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
    const msg = ev.data;
    try {
      const wasm = await getWasm();
      const onProgress = (done: number, total: number) => {
        workerGlobal.postMessage({ id: msg.id, type: 'progress', done, total });
      };
      if (msg.op === 'inspectZip') {
        const data = await inspectAndHashZip(wasm, msg.file, { maxBytes: msg.maxBytes, onProgress });
        workerGlobal.postMessage({ id: msg.id, type: 'result', data });
      } else if (msg.op === 'hashFolder') {
        const data = await hashFolderFiles(wasm, msg.files, { maxHashBytes: msg.maxHashBytes, onProgress });
        workerGlobal.postMessage({ id: msg.id, type: 'result', data });
      } else if (msg.op === 'extractEntry') {
        const blob = await runExclusive(() => materializeZipEntryBlob(wasm, msg.file, msg.entry));
        workerGlobal.postMessage({ id: msg.id, type: 'result', data: blob });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      workerGlobal.postMessage({ id: msg.id, type: 'error', message });
    }
  };
}
