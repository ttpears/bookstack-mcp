import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('revision tools list, read, diff and restore page history', async () => {
  const requests: { method: string; url: string }[] = [];
  const revision = {
    id: 7, page_id: 42, name: 'Page', revision_number: 3, text: 'stored',
    html: '<p>rendered</p>', raw_html: '<p>stored source</p>', markdown: ''
  };
  const api = createServer((req, res) => {
    requests.push({ method: req.method!, url: decodeURIComponent(req.url!) });
    res.setHeader('Content-Type', 'application/json');
    const path = req.url!.split('?')[0];
    if (req.method === 'PUT' && path === '/api/revisions/7') res.writeHead(204).end();
    else if (path === '/api/revisions') res.end(JSON.stringify({ data: [{ id: 7, page_id: 42 }], total: 1 }));
    else if (path === '/api/revisions/7') res.end(JSON.stringify(revision));
    else if (path === '/api/revisions/7/changes') res.end(JSON.stringify({ html_diff: '<p><ins>stored</ins></p>', previous_revision_id: 6 }));
    else res.writeHead(404).end('{}');
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const connect = async (enableWrite: boolean) => {
    const client = new Client({ name: 'bookstack-revisions', version: '1' });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
      env: {
        ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false',
        BOOKSTACK_BASE_URL: `http://127.0.0.1:${(api.address() as any).port}`,
        BOOKSTACK_TOKEN_ID: 'test', BOOKSTACK_TOKEN_SECRET: 'test',
        BOOKSTACK_ENABLE_WRITE: String(enableWrite)
      },
      stderr: 'pipe'
    }));
    return client;
  };
  const client = await connect(true);
  try {
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      return JSON.parse((result.content as any[])[0].text);
    };

    const listed = await call('get_revisions', { page_id: 42, sort: '-id' });
    assert.equal(listed.total, 1);
    const listUrl = new URL(requests.at(-1)!.url, 'http://localhost');
    assert.equal(listUrl.searchParams.get('filter[page_id]'), '42');
    assert.equal(listUrl.searchParams.get('sort'), '-id');

    const raw = await call('get_revision', { id: 7 });
    assert.equal(raw.content_format, 'raw');
    assert.equal(raw.content, '<p>stored source</p>');
    assert.equal(raw.page_id, 42);
    for (const field of ['html', 'raw_html', 'markdown', 'text']) {
      assert.equal(raw[field], undefined, `${field} must not be returned beside content`);
    }
    assert.equal((await call('get_revision', { id: 7, format: 'html' })).content, '<p>rendered</p>');
    const part = await call('get_revision', { id: 7, offset: 3, limit: 6 });
    assert.equal(part.content, 'stored');
    assert.equal(part.content_next_offset, 9);

    const changes = await call('get_revision_changes', { id: 7 });
    assert.equal(changes.previous_revision_id, 6);
    assert.equal(changes.content, '<p><ins>stored</ins></p>');
    assert.equal(changes.html_diff, undefined);

    assert.deepEqual(await call('restore_revision', { id: 7 }), { restored: true, revision_id: 7, page_id: 42 });
    assert.deepEqual(requests.at(-1), { method: 'PUT', url: '/api/revisions/7' });

    const readOnly = await connect(false);
    try {
      const names = (await readOnly.listTools()).tools.map(tool => tool.name);
      assert.ok(names.includes('get_revisions'));
      assert.ok(!names.includes('restore_revision'));
    } finally {
      await readOnly.close();
    }
  } finally {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
