import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { IncomingMessage } from 'node:http';
import { UploadError, UploadStore, UploadStoreOptions, sanitizeFileName } from './upload-store.js';

const OWNER = { sessionId: 'session-a', identity: 'identity-a' };

async function withStore(options: Partial<UploadStoreOptions>, fn: (store: UploadStore, dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'bsmcp-upload-test-'));
  const store = new UploadStore({ dir, maxBytes: 1024, ttlMs: 60_000, maxSlots: 20, uploadTimeoutMs: 60_000, ...options });
  try {
    await store.init();
    await fn(store, dir);
  } finally {
    await store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

/** A request body the test controls: write chunks, end it, or fail it. */
function body(headers: Record<string, string> = {}): PassThrough & IncomingMessage {
  const stream = new PassThrough() as PassThrough & IncomingMessage;
  (stream as any).headers = headers;
  return stream;
}

async function upload(store: UploadStore, id: string, bytes: string) {
  const req = body();
  const done = store.receive(id, req);
  req.end(bytes);
  return done;
}

const status = (code: number) => (error: unknown) => error instanceof UploadError && error.httpStatus === code;

test('concurrent slot creation never exceeds the limit', async () => {
  await withStore({ maxSlots: 3 }, async (store) => {
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => store.create(OWNER, 'f.txt')));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 3);
    for (const result of results.filter(r => r.status === 'rejected')) {
      assert.ok(status(429)((result as PromiseRejectedResult).reason));
    }
    assert.equal(store.pending, 3);
  });
});

test('capacity is reserved before the staging directory exists', async () => {
  const dir = join(await mkdtemp(join(tmpdir(), 'bsmcp-upload-test-')), 'not-yet-created');
  const store = new UploadStore({ dir, maxBytes: 1024, ttlMs: 60_000, maxSlots: 2, uploadTimeoutMs: 60_000 });
  try {
    // No init() first: every create() awaits the directory work after reserving.
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => store.create(OWNER, 'f.txt')));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 2);
  } finally {
    await store.dispose();
    await rm(join(dir, '..'), { recursive: true, force: true });
  }
});

test('competing finalizations send the file once', async () => {
  await withStore({}, async (store) => {
    const { id } = await store.create(OWNER, 'f.txt');
    await upload(store, id, 'hello');
    let calls = 0;
    const use = async () => { calls++; await sleep(50); return 'attached'; };
    const results = await Promise.allSettled([
      store.finalize(id, OWNER, use, () => true),
      store.finalize(id, OWNER, use, () => true),
      store.finalize(id, OWNER, use, () => true),
    ]);
    assert.equal(calls, 1);
    assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected', 'rejected']);
    for (const r of results) if (r.status === 'rejected') assert.ok(status(409)(r.reason));
    await assert.rejects(store.finalize(id, OWNER, use, () => true), status(404), 'used slot is gone');
  });
});

test('only the creating session and BookStack identity can attach', async () => {
  await withStore({}, async (store) => {
    const { id } = await store.create(OWNER, 'f.txt');
    await upload(store, id, 'hello');
    const use = async (file: { bytes: Buffer }) => file.bytes.toString();
    await assert.rejects(store.finalize(id, { ...OWNER, sessionId: 'session-b' }, use, () => true), status(404));
    await assert.rejects(store.finalize(id, { ...OWNER, identity: 'identity-b' }, use, () => true), status(404));
    // A refused attempt doesn't consume the slot.
    assert.equal(await store.finalize(id, OWNER, use, () => true), 'hello');
  });
});

test('a slot takes one upload, and attaching before it arrives is refused', async () => {
  await withStore({}, async (store) => {
    const { id } = await store.create(OWNER, 'f.txt');
    await assert.rejects(store.finalize(id, OWNER, async () => 'x', () => true), status(409));
    await upload(store, id, 'one');
    await assert.rejects(upload(store, id, 'two'), status(409));
    await assert.rejects(upload(store, 'A'.repeat(43), 'x'), status(404));
    await assert.rejects(upload(store, '../../etc/passwd', 'x'), status(404));
  });
});

test('an interrupted upload closes its streams, removes the partial file and the slot', async () => {
  await withStore({}, async (store, dir) => {
    const { id } = await store.create(OWNER, 'f.txt');
    const req = body();
    const done = store.receive(id, req);
    req.write('partial');
    await sleep(20);
    req.destroy(new Error('client went away'));
    await assert.rejects(done, status(400));
    assert.deepEqual(await readdir(dir), []);
    assert.equal(store.pending, 0);
  });
});

test('an upload that stalls past its deadline is aborted and cleaned up', async () => {
  await withStore({ uploadTimeoutMs: 100 }, async (store, dir) => {
    const { id } = await store.create(OWNER, 'f.txt');
    const req = body();
    const done = store.receive(id, req);
    req.write('started but never finished');
    await assert.rejects(done, status(408));
    assert.ok(req.destroyed, 'request stream torn down');
    assert.deepEqual(await readdir(dir), []);
    assert.equal(store.pending, 0);
  });
});

test('shutdown waits for active uploads to close and rejects new slots', async () => {
  await withStore({}, async (store, dir) => {
    const { id } = await store.create(OWNER, 'f.txt');
    const req = body();
    const done = store.receive(id, req);
    const rejected = assert.rejects(done, status(503));
    req.write('partial');
    await sleep(20);
    await store.dispose();
    await rejected;
    assert.ok(req.destroyed);
    assert.deepEqual(await readdir(dir), []);
    assert.equal(store.pending, 0);
    await assert.rejects(store.create(OWNER, 'late.txt'), status(503));
  });
});

test('an upload still arriving when its slot expires is aborted', async () => {
  await withStore({ ttlMs: 150, uploadTimeoutMs: 60_000, sweepIntervalMs: 20 }, async (store, dir) => {
    const { id } = await store.create(OWNER, 'f.txt');
    const req = body();
    const done = store.receive(id, req);
    req.write('slow');
    await assert.rejects(done, status(408));
    assert.deepEqual(await readdir(dir), []);
    assert.equal(store.pending, 0);
  });
});

test('shutdown waits for an attachment already in progress before removing its file', async () => {
  await withStore({}, async (store, dir) => {
    const { id } = await store.create(OWNER, 'f.txt');
    await upload(store, id, 'attachment');
    let started!: () => void;
    const inUse = new Promise<void>(resolve => { started = resolve; });
    let finish!: () => void;
    const release = new Promise<void>(resolve => { finish = resolve; });
    const attaching = store.finalize(id, OWNER, async file => {
      started();
      await release;
      return file.bytes.toString();
    }, () => false);
    await inUse;
    let disposed = false;
    const disposing = store.dispose().then(() => { disposed = true; });
    await sleep(20);
    assert.equal(disposed, false);
    assert.equal((await readdir(dir)).length, 1);
    finish();
    assert.equal(await attaching, 'attachment');
    await disposing;
    assert.deepEqual(await readdir(dir), []);
  });
});

test('expired slots are swept with their files, and a late upload or attach is refused', async () => {
  await withStore({ ttlMs: 150, sweepIntervalMs: 20 }, async (store, dir) => {
    const empty = await store.create(OWNER, 'a.txt');
    const ready = await store.create(OWNER, 'b.txt');
    await upload(store, ready.id, 'staged');
    assert.equal((await readdir(dir)).length, 1);
    await sleep(250);
    assert.equal(store.pending, 0);
    assert.deepEqual(await readdir(dir), []);
    await assert.rejects(upload(store, empty.id, 'late'), status(404));
    await assert.rejects(store.finalize(ready.id, OWNER, async () => 'x', () => true), status(404));
  });
});

test('oversized uploads are refused, declared or not, and leave nothing behind', async () => {
  await withStore({ maxBytes: 10 }, async (store, dir) => {
    const declared = await store.create(OWNER, 'f.txt');
    const req = body({ 'content-length': '11' });
    await assert.rejects(store.receive(declared.id, req), status(413));
    const streamed = await store.create(OWNER, 'f.txt');
    await assert.rejects(upload(store, streamed.id, 'x'.repeat(11)), status(413));
    assert.deepEqual(await readdir(dir), []);
    assert.equal(store.pending, 0);
  });
});

test('a definite rejection keeps the slot; an uncertain outcome discards it', async () => {
  await withStore({}, async (store, dir) => {
    const rejected = Object.assign(new Error('BookStack request failed (HTTP 422)'), { status: 422 });
    const uncertain = Object.assign(new Error('BookStack request failed (HTTP 502)'), { status: 502 });
    const isRejected = (error: any) => error.status < 500;

    const keep = await store.create(OWNER, 'f.txt');
    await upload(store, keep.id, 'retry me');
    await assert.rejects(store.finalize(keep.id, OWNER, async () => { throw rejected; }, isRejected),
      /Nothing was attached; the upload slot can be used again/);
    assert.equal(await store.finalize(keep.id, OWNER, async file => file.bytes.toString(), isRejected), 'retry me');

    const lose = await store.create(OWNER, 'f.txt');
    await upload(store, lose.id, 'maybe attached');
    await assert.rejects(store.finalize(lose.id, OWNER, async () => { throw uncertain; }, isRejected),
      /may or may not have created the attachment/);
    await assert.rejects(store.finalize(lose.id, OWNER, async () => 'x', isRejected), status(404));
    await sleep(20);
    assert.deepEqual(await readdir(dir), []);
  });
});

test('startup removes staged files left by an earlier process, and nothing else', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bsmcp-upload-test-'));
  const orphanReady = `${'a'.repeat(43)}.upload`;
  const orphanPart = `${'b'.repeat(43)}.part`;
  await writeFile(join(dir, orphanReady), 'old');
  await writeFile(join(dir, orphanPart), 'old');
  await writeFile(join(dir, 'unrelated.txt'), 'keep');
  await writeFile(join(dir, `${'c'.repeat(42)}.upload`), 'keep: not a slot id');
  const store = new UploadStore({ dir, maxBytes: 1024, ttlMs: 60_000, maxSlots: 20, uploadTimeoutMs: 60_000 });
  try {
    await store.init();
    assert.deepEqual((await readdir(dir)).sort(), [`${'c'.repeat(42)}.upload`, 'unrelated.txt']);
  } finally {
    await store.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('file names cannot point outside the slot', () => {
  assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFileName('C:\\temp\\report.pdf'), 'report.pdf');
  assert.equal(sanitizeFileName('..'), 'upload');
  assert.equal(sanitizeFileName('bad\u0000name\n.txt'), 'badname.txt');
});
