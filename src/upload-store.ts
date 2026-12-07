import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { Transform, TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PublicError } from './util/safe-errors.js';

/** Who may attach a staged file: the MCP session that created the slot, using the
 * same effective BookStack credentials (a hash, never the secret itself). */
export interface UploadOwner {
  sessionId: string;
  identity: string;
}

export interface UploadStoreOptions {
  dir: string;
  maxBytes: number;
  ttlMs: number;
  maxSlots: number;
  /** Longest a single upload request may take; capped by the slot's expiry. */
  uploadTimeoutMs: number;
  sweepIntervalMs?: number;
}

export interface StagedFile {
  bytes: Buffer;
  fileName: string;
  size: number;
}

/** An upload or claim failure with the HTTP status the upload route should send. */
export class UploadError extends PublicError {
  constructor(readonly httpStatus: number, message: string) {
    super(message);
    this.name = 'UploadError';
  }
}

type SlotState = 'empty' | 'receiving' | 'ready' | 'claimed';

interface Slot {
  owner: UploadOwner;
  fileName: string;
  state: SlotState;
  expiresAt: number;
  size?: number;
  sha256?: string;
  abort?: AbortController;
}

// Slot ids are 32 random bytes, base64url. Staged files are named after them, which
// lets startup cleanup remove only files this store could have written.
const SLOT_ID = /^[A-Za-z0-9_-]{43}$/;
const STAGED_FILE = /^[A-Za-z0-9_-]{43}\.(part|upload)$/;
const NOT_FOUND = 'Upload slot not found. It may have expired, been used, or belong to another session or BookStack identity; create a new one.';

/** Logs identify a slot by a prefix only: the full id is the upload credential. */
export const shortSlotId = (id: string): string => `${id.slice(0, 6)}...`;

export function sanitizeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255);
  return clean && clean !== '.' && clean !== '..' ? clean : 'upload';
}

class SizeLimit extends Transform {
  private seen = 0;
  readonly hash = createHash('sha256');
  constructor(private readonly limit: number) { super(); }
  _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    this.seen += chunk.length;
    if (this.seen > this.limit) {
      done(new UploadError(413, `The file is larger than the ${this.limit}-byte upload limit.`));
      return;
    }
    this.hash.update(chunk);
    done(null, chunk);
  }
  get size(): number { return this.seen; }
}

/**
 * Short-lived, single-use upload slots. Claude's sandbox can't send a file through an
 * MCP tool call, so a writer session creates a slot, the sandbox PUTs the bytes to the
 * slot's URL, and the same session then attaches the staged file to a page.
 *
 * Every state change happens synchronously, with no await between the check and the
 * update, so concurrent requests can't both reserve the last slot, both upload into
 * one slot or both attach one file. Slots live in memory; files left on disk by a
 * previous process are removed by init().
 */
export class UploadStore {
  private readonly slots = new Map<string, Slot>();
  private readonly sweeper: NodeJS.Timeout;
  private ready: Promise<void> | undefined;
  private closed = false;
  private readonly operations = new Set<Promise<unknown>>();

  constructor(readonly options: UploadStoreOptions) {
    const interval = options.sweepIntervalMs ?? Math.min(30_000, Math.max(250, options.ttlMs / 2));
    this.sweeper = setInterval(() => this.sweep(), interval);
    this.sweeper.unref();
  }

  /** Creates the staging directory and removes files orphaned by an earlier process. */
  init(): Promise<void> {
    this.ready ??= (async () => {
      await mkdir(this.options.dir, { recursive: true, mode: 0o700 });
      const removed = await this.removeOrphans();
      if (removed) console.error(`[uploads] removed ${removed} staged file(s) left by a previous process`);
    })();
    return this.ready;
  }

  private async removeOrphans(): Promise<number> {
    let removed = 0;
    for (const entry of await readdir(this.options.dir)) {
      if (!STAGED_FILE.test(entry) || this.slots.has(entry.slice(0, 43))) continue;
      await rm(join(this.options.dir, entry), { force: true });
      removed++;
    }
    return removed;
  }

  get pending(): number {
    return this.slots.size;
  }

  async create(owner: UploadOwner, fileName: string): Promise<{ id: string; expiresAt: Date }> {
    this.ensureOpen();
    // Reserve capacity before any await, so concurrent calls can't exceed maxSlots.
    if (this.slots.size >= this.options.maxSlots) {
      throw new UploadError(429, `Too many pending upload slots (limit ${this.options.maxSlots}). Use or let some expire first.`);
    }
    const id = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + this.options.ttlMs;
    this.slots.set(id, { owner, fileName: sanitizeFileName(fileName), state: 'empty', expiresAt });
    try {
      await this.init();
      this.ensureOpen();
    } catch (error) {
      this.slots.delete(id);
      throw error;
    }
    return { id, expiresAt: new Date(expiresAt) };
  }

  /** Streams a PUT body into the slot. Any failure discards the slot and its file. */
  async receive(id: string, req: IncomingMessage): Promise<{ size: number; sha256: string }> {
    this.ensureOpen();
    return this.track(this.receiveFile(id, req));
  }

  private async receiveFile(id: string, req: IncomingMessage): Promise<{ size: number; sha256: string }> {
    const slot = SLOT_ID.test(id) ? this.slots.get(id) : undefined;
    if (!slot || this.expired(slot)) {
      if (slot) this.discard(id);
      throw new UploadError(404, NOT_FOUND);
    }
    if (slot.state !== 'empty') {
      throw new UploadError(409, 'A file was already sent to this upload slot.');
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > this.options.maxBytes) {
      this.discard(id);
      throw new UploadError(413, `The file is larger than the ${this.options.maxBytes}-byte upload limit.`);
    }

    slot.state = 'receiving';
    const abort = new AbortController();
    slot.abort = abort;
    const deadline = Math.max(1, Math.min(this.options.uploadTimeoutMs, slot.expiresAt - Date.now()));
    const timer = setTimeout(() => abort.abort(new UploadError(408, 'The upload took too long and was cancelled.')), deadline);
    const partPath = this.path(id, 'part');
    const limit = new SizeLimit(this.options.maxBytes);
    try {
      // pipeline() destroys the request, the limiter and the file stream on any
      // error or abort before it rejects, so the file is closed before it's removed.
      await pipeline(req, limit, createWriteStream(partPath, { flags: 'wx', mode: 0o600 }), { signal: abort.signal });
      await rename(partPath, this.path(id, 'upload'));
    } catch (error) {
      clearTimeout(timer);
      this.slots.delete(id);
      await rm(partPath, { force: true });
      await rm(this.path(id, 'upload'), { force: true });
      if (error instanceof UploadError) throw error;
      const reason = abort.signal.reason;
      if (reason instanceof UploadError) throw reason;
      throw new UploadError(400, 'The upload was interrupted; create a new upload slot and send the file again.');
    }
    clearTimeout(timer);
    slot.abort = undefined;
    slot.size = limit.size;
    slot.sha256 = limit.hash.digest('hex');
    slot.state = 'ready';
    return { size: slot.size, sha256: slot.sha256 };
  }

  /**
   * Attaches a staged file exactly once. The slot is claimed before anything is
   * awaited, so a competing call fails instead of sending the file a second time.
   *
   * After use() fails, isRejected(error) decides what happens to the slot. A definite
   * rejection (BookStack answered and created nothing) returns the slot to ready, so
   * the same session can try again before it expires. Anything else may have created
   * the attachment, so the slot is discarded rather than risk a duplicate, and the
   * error says so. Nothing is retried here.
   */
  async finalize<T>(
    id: string,
    owner: UploadOwner,
    use: (file: StagedFile) => Promise<T>,
    isRejected: (error: unknown) => boolean
  ): Promise<T> {
    this.ensureOpen();
    return this.track(this.finalizeFile(id, owner, use, isRejected));
  }

  private async finalizeFile<T>(
    id: string,
    owner: UploadOwner,
    use: (file: StagedFile) => Promise<T>,
    isRejected: (error: unknown) => boolean
  ): Promise<T> {
    const slot = this.claim(id, owner);
    let bytes: Buffer;
    try {
      bytes = await readFile(this.path(id, 'upload'));
    } catch {
      this.discard(id);
      throw new UploadError(410, 'The staged file is no longer available; create a new upload slot and send the file again.');
    }
    try {
      const result = await use({ bytes, fileName: slot.fileName, size: bytes.length });
      this.discard(id);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'BookStack request failed';
      if (isRejected(error)) {
        if (this.expired(slot)) {
          this.discard(id);
          throw Object.assign(new PublicError(`${message} Nothing was attached; the upload slot has expired.`), statusOf(error));
        }
        slot.state = 'ready';
        throw Object.assign(new PublicError(`${message} Nothing was attached; the upload slot can be used again until it expires.`), statusOf(error));
      }
      this.discard(id);
      throw Object.assign(new PublicError(
        `${message} BookStack may or may not have created the attachment. Check the page's attachments before uploading the file again.`
      ), statusOf(error));
    }
  }

  private claim(id: string, owner: UploadOwner): Slot {
    const slot = SLOT_ID.test(id) ? this.slots.get(id) : undefined;
    // Unknown, expired and other-owner slots all get the same answer, so the
    // response doesn't reveal whether a slot id exists.
    if (!slot || this.expired(slot) || !sameOwner(slot.owner, owner)) {
      if (slot && this.expired(slot) && slot.state !== 'receiving' && slot.state !== 'claimed') this.discard(id);
      throw new UploadError(404, NOT_FOUND);
    }
    if (slot.state === 'empty' || slot.state === 'receiving') {
      throw new UploadError(409, 'No file has finished uploading to this slot yet. PUT the file to upload_url first.');
    }
    if (slot.state === 'claimed') {
      throw new UploadError(409, 'This upload is already being attached by another request.');
    }
    slot.state = 'claimed';
    return slot;
  }

  /** Expired slots are removed; uploads still arriving into one are aborted, and
   * their own failure path removes them once the streams are closed. */
  sweep(): void {
    for (const [id, slot] of this.slots) {
      if (!this.expired(slot) || slot.state === 'claimed') continue;
      if (slot.state === 'receiving') {
        slot.abort?.abort(new UploadError(408, 'The upload slot expired before the file finished arriving.'));
        continue;
      }
      this.discard(id);
    }
  }

  /** Stops the sweeper and removes every staged file (for shutdown). */
  async dispose(): Promise<void> {
    this.closed = true;
    clearInterval(this.sweeper);
    for (const slot of this.slots.values()) slot.abort?.abort(new UploadError(503, 'The server is shutting down.'));
    // Wait for stream teardown and any already-issued BookStack request before
    // deleting files. A closed store cannot start another operation meanwhile.
    await Promise.allSettled([...this.operations, ...(this.ready ? [this.ready] : [])]);
    // Finalization can enqueue file removal while the first group is draining.
    while (this.operations.size) await Promise.allSettled([...this.operations]);
    const ids = [...this.slots.keys()];
    this.slots.clear();
    await Promise.all(ids.flatMap(id => [rm(this.path(id, 'part'), { force: true }), rm(this.path(id, 'upload'), { force: true })]));
  }

  private ensureOpen(): void {
    if (this.closed) throw new UploadError(503, 'The server is shutting down.');
  }

  private async track<T>(operation: Promise<T>): Promise<T> {
    this.operations.add(operation);
    try { return await operation; }
    finally { this.operations.delete(operation); }
  }

  private discard(id: string): void {
    this.slots.delete(id);
    void this.track(rm(this.path(id, 'upload'), { force: true }).catch(() => undefined));
  }

  private expired(slot: Slot): boolean {
    return Date.now() >= slot.expiresAt;
  }

  private path(id: string, kind: 'part' | 'upload'): string {
    return join(this.options.dir, `${id}.${kind}`);
  }
}

function sameOwner(a: UploadOwner, b: UploadOwner): boolean {
  return a.sessionId === b.sessionId && a.identity === b.identity;
}

function statusOf(error: unknown): { status?: number } {
  const status = (error as { status?: unknown })?.status;
  return typeof status === 'number' ? { status } : {};
}
