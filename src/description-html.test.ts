import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ENTITIES = [
  { entity: 'book', path: '/api/books', createArgs: {} },
  { entity: 'chapter', path: '/api/chapters', createArgs: { book_id: 2 } },
  { entity: 'shelf', path: '/api/shelves', createArgs: {} }
];

test('book, chapter and shelf writes pass description_html through unchanged', async () => {
  const writes: { method: string; path: string; body: any }[] = [];
  const api = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET') {
      res.end(JSON.stringify({ data: [{ id: 2, slug: 'parent-book' }], total: 1 }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    writes.push({ method: req.method!, path: req.url!, body: data });
    res.end(JSON.stringify({ id: 1, book_id: 2, slug: 'entity', ...data }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const client = new Client({ name: 'bookstack-description-html', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: {
      ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false',
      BOOKSTACK_BASE_URL: `http://127.0.0.1:${(api.address() as any).port}`,
      BOOKSTACK_TOKEN_ID: 'test', BOOKSTACK_TOKEN_SECRET: 'test',
      BOOKSTACK_ENABLE_WRITE: 'true'
    },
    stderr: 'pipe'
  }));
  try {
    const description_html = '<p><a href="https://example.com/docs">Docs</a></p>';
    for (const { entity, path, createArgs } of ENTITIES) {
      const created = await client.callTool({ name: `create_${entity}`, arguments: { name: 'New', ...createArgs, description_html } });
      assert.notEqual(created.isError, true, JSON.stringify(created));
      assert.deepEqual(writes.at(-1), { method: 'POST', path, body: { name: 'New', ...createArgs, description_html } });
      assert.equal(JSON.parse((created.content as any[])[0].text).description_html, description_html);

      const updated = await client.callTool({ name: `update_${entity}`, arguments: { id: 1, description_html } });
      assert.notEqual(updated.isError, true, JSON.stringify(updated));
      assert.deepEqual(writes.at(-1), { method: 'PUT', path: `${path}/1`, body: { description_html } });

      // A rename must not send either description field, so the stored HTML survives it.
      await client.callTool({ name: `update_${entity}`, arguments: { id: 1, name: 'Renamed' } });
      assert.deepEqual(writes.at(-1)?.body, { name: 'Renamed' });

      const writesBeforeInvalid = writes.length;
      const tooLong = await client.callTool({ name: `update_${entity}`, arguments: { id: 1, description_html: 'x'.repeat(2001) } });
      assert.equal(tooLong.isError, true);
      assert.equal(writes.length, writesBeforeInvalid, 'an over-long description must not reach BookStack');
    }
  } finally {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
