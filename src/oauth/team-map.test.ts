import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadTeamMap, resolveTeam } from './team-map.js';

const rows = [
  { team: 'IT', role: 'IT.Read', access: 'read' },
  { team: 'IT', role: 'IT.Write', access: 'write' },
  { team: 'HR', role: 'HR.Read', access: 'read' },
  { team: 'HR', role: 'HR.Write', access: 'write' },
];

test('mapping is explicit, validated and independent of global tokens', t => {
  assert.equal(loadTeamMap({}, false, false), undefined);
  const dir = mkdtempSync(join(tmpdir(), 'team-policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'policy.json');
  const env: NodeJS.ProcessEnv = { BOOKSTACK_TEAM_MAP_FILE: path };
  for (const { team, access } of rows) {
    const prefix = 'BOOKSTACK_TEAM_' + team + '_' + access.toUpperCase();
    env[prefix + '_TOKEN_ID'] = prefix;
    env[prefix + '_TOKEN_SECRET'] = 'secret';
  }
  const load = (extra = {}) => loadTeamMap({ ...env, ...extra }, true, true);
  assert.throws(() => loadTeamMap(env, false, true));
  assert.throws(() => loadTeamMap(env, true, false));
  assert.throws(() => load());
  for (const invalid of ['broken', '[]', JSON.stringify([{ ...rows[0], typo: true }]),
    JSON.stringify([...rows, { ...rows[0], role: 'Other' }]),
    JSON.stringify([{ ...rows[0], role: 'HR.Read' }, rows[2]])]) {
    writeFileSync(path, invalid);
    assert.throws(() => load());
  }
  writeFileSync(path, JSON.stringify(rows));
  assert.throws(() => load({ BOOKSTACK_ALLOW_REQUEST_CREDENTIALS: 'true' }));
  assert.throws(() => load({ BOOKSTACK_TEAM_HR_READ_TOKEN_SECRET: '' }));
  assert.throws(() => load({ BOOKSTACK_TEAM_HR_READ_TOKEN_ID: env.BOOKSTACK_TEAM_IT_READ_TOKEN_ID }));
  const map = load()!;
  assert.equal(resolveTeam(map, ['IT.Read', 'Writer'])?.enableWrite, false);
  for (const roles of [['IT.Write', 'IT.Read'], ['IT.Read', 'IT.Write']]) {
    assert.equal(resolveTeam(map, roles)?.enableWrite, true);
  }
  assert.equal(resolveTeam(map, ['IT.Write'], true), undefined);
  assert.equal(resolveTeam(map, ['IT.Write', 'HR.Read']), undefined);
  assert.equal(resolveTeam(map, ['Unknown']), undefined);
});

test('signed HTTP requests isolate team clients and invalidate stale sessions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'team-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'teams.json');
  writeFileSync(path, JSON.stringify(rows));
  const api = createServer((req, res) => {
    const identity = req.headers.authorization?.split(' ')[1].split(':')[0];
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url!.startsWith('/api/books')
      ? { data: [{ id: 2, slug: identity }], total: 1 }
      : { id: 1, book_id: 2, slug: 'page', markdown: identity }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => { api.close(); });
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(publicKey), kid: 'k', alg: 'RS256' };
  // Serve only the test tenant's signing keys. Production still verifies the signed JWT.
  const preload = join(dir, 'keys.mjs');
  writeFileSync(preload, 'globalThis.fetch = async url => { if (String(url) !== "https://login.microsoftonline.com/tenant/discovery/v2.0/keys") throw Error("Unexpected request"); return Response.json(' + JSON.stringify({ keys: [jwk] }) + '); };');
  const port = 8469;
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(preload).href,
    fileURLToPath(new URL('../index.ts', import.meta.url))], {
    stdio: 'ignore',
    env: {
      ...process.env, MCP_TRANSPORT: 'http', MCP_HTTP_HOST: '127.0.0.1', MCP_HTTP_PORT: String(port),
      MCP_OAUTH_ENABLE: 'true', MCP_SERVER_URL: base, OAUTH_TENANT_ID: 'tenant',
      OAUTH_CLIENT_ID: 'app', OAUTH_CLIENT_SECRET: 'unused', REDIS_URL: '',
      BOOKSTACK_ALLOW_REQUEST_CREDENTIALS: 'false', BOOKSTACK_TEAM_MAP_FILE: path,
      BOOKSTACK_BASE_URL: 'http://127.0.0.1:' + (api.address() as any).port,
      BOOKSTACK_TOKEN_ID: '', BOOKSTACK_TOKEN_SECRET: '',
      BOOKSTACK_TEAM_IT_READ_TOKEN_ID: 'it', BOOKSTACK_TEAM_IT_READ_TOKEN_SECRET: 'a',
      BOOKSTACK_TEAM_IT_WRITE_TOKEN_ID: 'writer', BOOKSTACK_TEAM_IT_WRITE_TOKEN_SECRET: 'b',
      MCP_UPLOAD_BASE_URL: base, BOOKSTACK_UPLOAD_DIR: join(dir, 'uploads'),
      BOOKSTACK_TEAM_HR_WRITE_TOKEN_ID: 'hr-writer', BOOKSTACK_TEAM_HR_WRITE_TOKEN_SECRET: 'd',
      BOOKSTACK_TEAM_HR_READ_TOKEN_ID: 'hr', BOOKSTACK_TEAM_HR_READ_TOKEN_SECRET: 'c',
    }
  });
  t.after(() => { child.kill(); });
  for (const deadline = Date.now() + 60_000; ; ) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    assert.ok(Date.now() < deadline && child.exitCode === null, 'server startup failed');
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  const sign = (roles: string[], sub = 'user') => new SignJWT({ scp: 'access', roles })
    .setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer('https://login.microsoftonline.com/tenant/v2.0')
    .setAudience('app').setSubject(sub).setExpirationTime('5m').sign(privateKey);
  let id = 0;
  async function post(token: string, session?: string, method = 'tools/list', params = {}, headers = {}) {
    const res = await fetch(base + '/mcp', { method: 'POST', headers: {
      Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      ...(session ? { 'mcp-session-id': session } : {}), ...headers
    }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const body = await res.text();
    const data = body.split('\n').find(line => line.startsWith('data: '));
    return { status: res.status, session: res.headers.get('mcp-session-id'), result: data && JSON.parse(data.slice(6)).result };
  }
  async function init(token: string) {
    const r = await post(token, undefined, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.ok(r.session, String(r.status));
    return r.session;
  }
  const it = await sign(['IT.Read', 'Writer']);
  const hr = await sign(['HR.Read']);
  const writer = await sign(['IT.Write']);
  const a = await init(it), b = await init(hr), w = await init(writer);
  const pages = await Promise.all([[it,a], [hr,b], [writer,w]].map(async ([token, session]) => {
    const r = await post(token, session, 'tools/call', { name: 'get_page', arguments: { id: 1 } });
    return JSON.parse(r.result.content[0].text);
  }));
  assert.deepEqual(pages.map(p => p.content), ['it', 'hr', 'writer']);
  for (const p of pages) assert.ok(p.url.includes('/books/' + p.content + '/page/page'));
  const resource = await post(hr, b, 'resources/read', { uri: 'bookstack://page/1' });
  assert.match(resource.result.contents[0].text, /hr/);
  const canWrite = async (token: string, session: string) =>
    (await post(token, session)).result.tools.some(tool => tool.name === 'update_page');
  assert.equal(await canWrite(it, a), false);
  assert.equal(await canWrite(writer, w), true);
  const slot = await post(writer, w, 'tools/call', { name: 'create_upload_slot', arguments: { file_name: 'file.txt' } });
  const { upload_id, upload_url } = JSON.parse(slot.result.content[0].text);
  const put = await fetch(upload_url, { method: 'PUT', body: 'test' });
  assert.ok(put.ok);
  await put.text();
  const other = await sign(['HR.Write'], 'other');
  const denied = await post(other, await init(other), 'tools/call', {
    name: 'create_file_attachment', arguments: { upload_id, uploaded_to: 1 }
  });
  assert.equal(denied.result.isError, true);
  assert.match(denied.result.content[0].text, /not found/i);
  assert.equal((await post(it, a, 'tools/list', {}, { 'X-Bookstack-Token-Id': 'other' })).status, 403);
  assert.equal((await post(await sign(['IT.Read'], 'other'), a)).status, 403);
  assert.equal((await post(hr, a)).status, 404);
  assert.equal((await post(it, a)).status, 404);
  assert.equal((await post(it, w)).status, 404);
  assert.equal((await post(await sign(['HR.Read', 'IT.Write']), b)).status, 403);
  assert.equal((await post(hr, b)).status, 404);
  const unmapped = await sign([]);
  assert.equal((await post(unmapped)).status, 403);

  // Losing all team roles revokes only the authenticated caller's own session.
  const active = await init(it);
  assert.equal((await post(await sign([], 'other'), active)).status, 403);
  assert.equal((await post(it, active)).status, 200);
  assert.equal((await post(unmapped, active)).status, 403);
  assert.equal((await post(it, active)).status, 404);
});
