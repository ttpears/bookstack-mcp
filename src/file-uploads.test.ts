import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, ChildProcess } from 'node:child_process';
import { createServer, Server } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Black-box tests of upload slots over the real HTTP transport, against a mock
// BookStack that parses the multipart attachment upload.
const PORT = 8431;
const BASE = `http://127.0.0.1:${PORT}`;
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

interface Received { auth: string; name: string; uploaded_to: string; fileName: string; bytes: Buffer }
const received: Received[] = [];
let rejectNext429 = 0;
let api: Server;
let server: ChildProcess;
let uploadDir: string;

before(async () => {
  api = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && req.url === '/api/attachments') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type']! } }).formData();
      const file = form.get('file') as File;
      const name = String(form.get('name'));
      received.push({
        auth: String(req.headers.authorization), name, uploaded_to: String(form.get('uploaded_to')),
        fileName: file.name, bytes: Buffer.from(await file.arrayBuffer())
      });
      if (name === 'slow') await sleep(300);
      if (name === 'rate-limited' && rejectNext429-- > 0) {
        res.writeHead(429, { 'Retry-After': '0' }).end('{}');
        return;
      }
      if (name === 'server-error') {
        res.writeHead(500).end('{}');
        return;
      }
      res.end(JSON.stringify({ id: received.length, name, uploaded_to: Number(form.get('uploaded_to')), extension: 'txt' }));
      return;
    }
    res.end(JSON.stringify({ data: [], total: 0 }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  uploadDir = await mkdtemp(join(tmpdir(), 'bsmcp-uploads-http-'));
  server = spawn(process.execPath, ['--import', 'tsx', join(repoRoot, 'src', 'index.ts')], {
    cwd: repoRoot,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      MCP_TRANSPORT: 'http', MCP_HTTP_HOST: '127.0.0.1', MCP_HTTP_PORT: String(PORT), MCP_OAUTH_ENABLE: 'false',
      BOOKSTACK_BASE_URL: `http://127.0.0.1:${(api.address() as any).port}`,
      BOOKSTACK_TOKEN_ID: 'server-id', BOOKSTACK_TOKEN_SECRET: 'example-server-secret', BOOKSTACK_ENABLE_WRITE: 'true',
      BOOKSTACK_ALLOW_REQUEST_CREDENTIALS: 'true',
      MCP_UPLOAD_BASE_URL: BASE, BOOKSTACK_UPLOAD_DIR: uploadDir, BOOKSTACK_UPLOAD_MAX_BYTES: '4096'
    }
  });
  server.stderr?.resume();
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch {}
    await sleep(250);
  }
  throw new Error('server did not start');
});

after(async () => {
  server?.kill();
  await new Promise<void>(resolve => api.close(() => resolve()));
  await rm(uploadDir, { recursive: true, force: true });
});

/** An MCP session whose extra headers (per-request BookStack credentials) can change. */
async function session(headers: () => Record<string, string> = () => ({})) {
  const client = new Client({ name: 'upload-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    fetch: (url, init) => {
      const merged = new Headers(init?.headers);
      for (const [name, value] of Object.entries(headers())) merged.set(name, value);
      return fetch(url, { ...init, headers: merged });
    }
  }));
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as any[])[0].text as string;
  return { error: result.isError === true, text, json: result.isError ? undefined : JSON.parse(text) };
}

async function stage(client: Client, fileName: string, content: string) {
  const slot = await call(client, 'create_upload_slot', { file_name: fileName });
  assert.equal(slot.error, false, slot.text);
  const put = await fetch(slot.json.upload_url, { method: 'PUT', body: content });
  assert.equal(put.status, 201, await put.clone().text());
  return slot.json as { upload_id: string; upload_url: string };
}

test('upload tools are off unless configured', async () => {
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const client = new Client({ name: 'stdio', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', join(repoRoot, 'src', 'index.ts')],
    env: { ...env, MCP_TRANSPORT: 'stdio', BOOKSTACK_BASE_URL: 'http://127.0.0.1:9', BOOKSTACK_TOKEN_ID: 't', BOOKSTACK_TOKEN_SECRET: 't', BOOKSTACK_ENABLE_WRITE: 'true' },
    stderr: 'pipe'
  }));
  try {
    const names = (await client.listTools()).tools.map(tool => tool.name);
    assert.ok(names.includes('create_attachment'));
    assert.equal(names.includes('create_upload_slot'), false);
    assert.equal(names.includes('create_file_attachment'), false);
  } finally {
    await client.close();
  }
});

test('a staged file is attached once, with its bytes intact', async () => {
  const client = await session();
  try {
    const names = (await client.listTools()).tools.map(tool => tool.name);
    assert.ok(names.includes('create_upload_slot') && names.includes('create_file_attachment'));
    const content = 'line one\nline two\néè \u{1F44B}';
    const slot = await stage(client, 'notes.txt', content);
    assert.match(slot.upload_url, new RegExp(`^${BASE}/mcp-upload/[A-Za-z0-9_-]{43}$`));
    const before = received.length;
    const attached = await call(client, 'create_file_attachment', { uploaded_to: 7, upload_id: slot.upload_id });
    assert.equal(attached.error, false, attached.text);
    const sent = received.slice(before);
    assert.equal(sent.length, 1);
    assert.deepEqual([sent[0].name, sent[0].uploaded_to, sent[0].fileName], ['notes.txt', '7', 'notes.txt']);
    assert.equal(sent[0].bytes.toString(), content);
    assert.equal(sent[0].auth, 'Token server-id:example-server-secret');
    const again = await call(client, 'create_file_attachment', { uploaded_to: 7, upload_id: slot.upload_id });
    assert.equal(again.error, true);
    assert.match(again.text, /Upload slot not found/);
    // The slot is invalidated synchronously, but disk cleanup runs in the background.
    for (let i = 0; i < 100 && (await readdir(uploadDir)).length; i++) {
      await sleep(20);
    }
    assert.deepEqual(await readdir(uploadDir), []);
  } finally {
    await client.close();
  }
});

test('another writer session cannot attach the file', async () => {
  const owner = await session();
  const other = await session();
  try {
    const slot = await stage(owner, 'a.txt', 'mine');
    const before = received.length;
    const stolen = await call(other, 'create_file_attachment', { uploaded_to: 1, upload_id: slot.upload_id });
    assert.equal(stolen.error, true);
    assert.match(stolen.text, /Upload slot not found/);
    assert.equal(received.length, before, 'nothing sent to BookStack');
    const attached = await call(owner, 'create_file_attachment', { uploaded_to: 1, upload_id: slot.upload_id });
    assert.equal(attached.error, false, attached.text);
  } finally {
    await owner.close();
    await other.close();
  }
});

test('changing the request credentials on the same session cannot attach the file', async () => {
  let credentials = { 'X-Bookstack-Token-Id': 'alice', 'X-Bookstack-Token-Secret': 'example-alice-secret' };
  const client = await session(() => credentials);
  try {
    const slot = await stage(client, 'b.txt', 'alice only');
    credentials = { 'X-Bookstack-Token-Id': 'mallory', 'X-Bookstack-Token-Secret': 'example-mallory-secret' };
    const before = received.length;
    const refused = await call(client, 'create_file_attachment', { uploaded_to: 2, upload_id: slot.upload_id });
    assert.equal(refused.error, true);
    assert.match(refused.text, /Upload slot not found/);
    assert.equal(received.length, before);
    credentials = { 'X-Bookstack-Token-Id': 'alice', 'X-Bookstack-Token-Secret': 'example-alice-secret' };
    const attached = await call(client, 'create_file_attachment', { uploaded_to: 2, upload_id: slot.upload_id });
    assert.equal(attached.error, false, attached.text);
    assert.equal(received.at(-1)!.auth, 'Token alice:example-alice-secret');
  } finally {
    await client.close();
  }
});

test('competing attach calls send the file to BookStack once', async () => {
  const client = await session();
  try {
    const slot = await stage(client, 'c.txt', 'once');
    const before = received.length;
    const results = await Promise.all([1, 2, 3].map(() =>
      call(client, 'create_file_attachment', { uploaded_to: 3, upload_id: slot.upload_id, name: 'slow' })));
    assert.equal(results.filter(r => !r.error).length, 1);
    assert.equal(received.length - before, 1);
    for (const r of results.filter(r => r.error)) assert.match(r.text, /already being attached/);
  } finally {
    await client.close();
  }
});

test('a 429 from BookStack is not resent; the slot stays usable', async () => {
  const client = await session();
  try {
    const slot = await stage(client, 'd.txt', 'rate limited');
    const before = received.length;
    rejectNext429 = 1;
    const limited = await call(client, 'create_file_attachment', { uploaded_to: 4, upload_id: slot.upload_id, name: 'rate-limited' });
    assert.equal(limited.error, true);
    assert.match(limited.text, /HTTP 429.*can be used again/);
    assert.equal(received.length - before, 1, 'the adapter did not resend the POST');
    const retried = await call(client, 'create_file_attachment', { uploaded_to: 4, upload_id: slot.upload_id, name: 'rate-limited' });
    assert.equal(retried.error, false, retried.text);
    assert.equal(received.length - before, 2);
  } finally {
    await client.close();
  }
});

test('an uncertain BookStack failure discards the slot instead of risking a duplicate', async () => {
  const client = await session();
  try {
    const slot = await stage(client, 'e.txt', 'maybe');
    const failed = await call(client, 'create_file_attachment', { uploaded_to: 5, upload_id: slot.upload_id, name: 'server-error' });
    assert.equal(failed.error, true);
    assert.match(failed.text, /may or may not have created the attachment/);
    const again = await call(client, 'create_file_attachment', { uploaded_to: 5, upload_id: slot.upload_id });
    assert.match(again.text, /Upload slot not found/);
  } finally {
    await client.close();
  }
});

test('the upload route accepts one raw PUT per slot and refuses the rest', async () => {
  const client = await session();
  try {
    const slot = await call(client, 'create_upload_slot', { file_name: 'f.txt' });
    const url = slot.json.upload_url as string;
    assert.equal((await fetch(url)).status, 405);
    const form = new FormData();
    form.set('file', new Blob(['x']), 'f.txt');
    assert.equal((await fetch(url, { method: 'PUT', body: form })).status, 415);
    assert.equal((await fetch(url, { method: 'PUT', body: 'first' })).status, 201);
    assert.equal((await fetch(url, { method: 'PUT', body: 'second' })).status, 409);
    assert.equal((await fetch(`${BASE}/mcp-upload/${'A'.repeat(43)}`, { method: 'PUT', body: 'x' })).status, 404);

    const big = await call(client, 'create_upload_slot', { file_name: 'big.bin' });
    assert.equal((await fetch(big.json.upload_url, { method: 'PUT', body: 'x'.repeat(4097) })).status, 413);
    assert.equal((await fetch(big.json.upload_url, { method: 'PUT', body: 'x' })).status, 404, 'a refused upload discards the slot');
  } finally {
    await client.close();
  }
});
