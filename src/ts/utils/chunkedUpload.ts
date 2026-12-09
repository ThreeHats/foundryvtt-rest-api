import { ModuleLogger } from "./logger";

/**
 * The receive side of a chunked upload. The relay sends `upload-file` with
 * `transfer: "chunked"`, then `upload-file-chunk` messages in index order. It
 * can send `upload-file-abort` to stop the upload. The WebSocket runs over
 * TCP, thus a size check is enough to find a lost, repeated or cut chunk. Each
 * chunk is decoded at once and kept as one Blob part, so no string holds the
 * whole file.
 */

export const MAX_OPEN_UPLOADS = 2;
export const CHUNK_IDLE_TIMEOUT_MS = 60_000;

export const INCOMPLETE_ERROR = "Upload data is incomplete or out of order.";
export const IDLE_ERROR = "Upload timed out while it waited for data.";

interface Sender {
  send(data: any): boolean | void;
}

export interface UploadTarget {
  uploadSource: string;
  targetPath: string;
  filename: string;
  mimeType: string;
  overwrite: boolean;
  skipIfExists: boolean;
}

export interface ChunkedUploadStart extends UploadTarget {
  uploadId: string;
  size: number;
  chunkCount: number;
  chunkBytes: number;
}

interface OpenUpload extends ChunkedUploadStart {
  sender: Sender | undefined;
  parts: Blob[];
  nextIndex: number;
  receivedBytes: number;
  timer?: ReturnType<typeof setTimeout>;
}

export type ChunkOutcome =
  | { status: "ignored" }
  | { status: "pending" }
  | { status: "failed"; uploadId: string }
  | { status: "complete"; uploadId: string; target: UploadTarget; blob: Blob };

const openUploads = new Map<string, OpenUpload>();

function isCount(value: unknown, min: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min;
}

/** Throws when the start fields of the contract do not agree with each other. */
export function assertChunkedStartFields(data: any): void {
  const { uploadId, requestId, size, chunkCount, chunkBytes } = data;
  if (typeof uploadId !== "string" || uploadId === "" || uploadId !== requestId) {
    throw new Error("'uploadId' must be the request ID");
  }
  if (!isCount(size, 1)) {
    throw new Error("'size' must be a positive integer");
  }
  if (!isCount(chunkBytes, 1)) {
    throw new Error("'chunkBytes' must be a positive integer");
  }
  if (!isCount(chunkCount, 1) || chunkCount !== Math.ceil(size / chunkBytes)) {
    throw new Error("'chunkCount' does not agree with 'size' and 'chunkBytes'");
  }
}

function fail(entry: OpenUpload, error: string): void {
  dropEntry(entry);
  entry.sender?.send({
    type: "upload-file-result",
    requestId: entry.uploadId,
    success: false,
    error,
  });
}

function dropEntry(entry: OpenUpload): void {
  clearTimeout(entry.timer);
  entry.parts = [];
  openUploads.delete(entry.uploadId);
}

function armTimer(entry: OpenUpload): ReturnType<typeof setTimeout> {
  return setTimeout(() => {
    if (openUploads.get(entry.uploadId) !== entry) return;
    ModuleLogger.warn(`Upload ${entry.uploadId} received no data for ${CHUNK_IDLE_TIMEOUT_MS / 1000}s`);
    fail(entry, IDLE_ERROR);
  }, CHUNK_IDLE_TIMEOUT_MS);
}

/** Opens an entry for a checked start message. Throws when no entry can open. */
export function openChunkedUpload(start: ChunkedUploadStart, sender: Sender | undefined): void {
  const open = openUploads.get(start.uploadId);
  if (open) {
    // The failed result ends this upload at the relay, thus the entry must go.
    dropEntry(open);
    throw new Error(`Upload ${start.uploadId} is already open`);
  }
  if (openUploads.size >= MAX_OPEN_UPLOADS) {
    throw new Error("Too many uploads to this world. Try again later.");
  }
  const entry: OpenUpload = { ...start, sender, parts: [], nextIndex: 0, receivedBytes: 0 };
  entry.timer = armTimer(entry);
  openUploads.set(start.uploadId, entry);
}

function decodeChunk(data: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof data !== "string") return null;
  let binary: string;
  try {
    binary = atob(data);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Takes one `upload-file-chunk` message. It runs synchronously, thus chunks
 * stay in the order that they arrive. A failed check sends the failed result
 * and drops the entry, so later chunks of that upload are ignored.
 */
export function receiveChunk(data: any): ChunkOutcome {
  const entry = typeof data?.uploadId === "string" ? openUploads.get(data.uploadId) : undefined;
  if (!entry) {
    ModuleLogger.debug(`Ignored a chunk for an upload that is not open: ${data?.uploadId}`);
    return { status: "ignored" };
  }

  const { index, total, final, bytes } = data;
  const isLast = entry.nextIndex === entry.chunkCount - 1;
  const remaining = entry.size - entry.receivedBytes;
  if (
    index !== entry.nextIndex ||
    total !== entry.chunkCount ||
    final !== isLast ||
    !isCount(bytes, 0) ||
    bytes > entry.chunkBytes ||
    bytes > remaining
  ) {
    fail(entry, INCOMPLETE_ERROR);
    return { status: "failed", uploadId: entry.uploadId };
  }

  const decoded = decodeChunk(data.data);
  if (!decoded || decoded.length !== bytes) {
    fail(entry, INCOMPLETE_ERROR);
    return { status: "failed", uploadId: entry.uploadId };
  }

  entry.parts.push(new Blob([decoded]));
  entry.receivedBytes += bytes;
  entry.nextIndex++;
  clearTimeout(entry.timer);

  if (!isLast) {
    entry.timer = armTimer(entry);
    return { status: "pending" };
  }

  if (entry.receivedBytes !== entry.size) {
    fail(entry, INCOMPLETE_ERROR);
    return { status: "failed", uploadId: entry.uploadId };
  }

  const blob = new Blob(entry.parts, { type: entry.mimeType });
  dropEntry(entry);
  const { uploadSource, targetPath, filename, mimeType, overwrite, skipIfExists } = entry;
  return {
    status: "complete",
    uploadId: entry.uploadId,
    target: { uploadSource, targetPath, filename, mimeType, overwrite, skipIfExists },
    blob,
  };
}

/** `upload-file-abort`: the relay stopped the upload. No reply goes back. */
export function abortChunkedUpload(uploadId: unknown): void {
  const entry = typeof uploadId === "string" ? openUploads.get(uploadId) : undefined;
  if (!entry) return;
  ModuleLogger.info(`Relay aborted upload ${uploadId}`);
  dropEntry(entry);
}

/** The socket closed: no later chunk can arrive for any open upload. */
export function dropChunkedUploads(): void {
  for (const entry of [...openUploads.values()]) {
    dropEntry(entry);
  }
}

export function openChunkedUploadCount(): number {
  return openUploads.size;
}
