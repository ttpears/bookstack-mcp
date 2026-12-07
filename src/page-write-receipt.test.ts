import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Existing callers retain the saved page response. include_content: false opts
// into a short receipt, and the option never reaches BookStack.
const BIG = '# Ledger\n\n' + '| row | value |\n'.repeat(5000);
const RECEIPT_KEYS = ['book_id', 'chapter_id', 'draft', 'editor', 'id', 'name', 'priority', 'revision_count', 'slug', 'tags', 'updated_at', 'url', 'word_count'];

test('page writes preserve content by default and support opt-in compact receipts', async () => {
  const writes: { method: string; body: any }[] = [];
  let page: Record<string, any> = {};
  const api = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const path = req.url!.split('?')[0];
    if ((req.method === 'POST' && path === '/api/pages') || (req.method === 'PUT' && path === '/api/pages/1')) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      writes.push({ method: req.method, body });
      page = {
        id: 1, book_id: 2, chapter_id: 0, slug: 'ledger', priority: 3, draft: false, template: false,
        editor: 'markdown', updated_at: '2026-12-04T00:00:00.000000Z',
        created_at: '2026-12-04T00:00:00.000000Z', created_by: { id: 8, name: 'claude', slug: 'claude' },
        tags: [{ name: 'type', value: 'ledger', order: 0 }], name: 'Ledger', ...page, ...body,
        revision_count: (page.revision_count ?? 0) + 1,
        html: `<p>${body.markdown ?? page.markdown}</p>`, text: body.markdown ?? page.markdown
      };
      res.end(JSON.stringify(page));
    } else {
      res.end(JSON.stringify({ data: [{ id: 2, slug: 'book' }], total: 1 }));
    }
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as any).port;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const client = new Client({ name: 'bookstack-receipt', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: {
      ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false',
      BOOKSTACK_BASE_URL: `http://127.0.0.1:${port}`,
      BOOKSTACK_TOKEN_ID: 'test', BOOKSTACK_TOKEN_SECRET: 'test', BOOKSTACK_ENABLE_WRITE: 'true'
    },
    stderr: 'pipe'
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result));
    const text = (result.content as any[])[0].text as string;
    return { text, json: JSON.parse(text) };
  };
  try {
    await client.connect(transport);
    const tools = (await client.listTools()).tools;
    for (const name of ['create_page', 'update_page']) {
      assert.equal((tools.find(tool => tool.name === name)?.inputSchema.properties as any)?.include_content?.type, 'boolean', name);
    }

    const created = await call('create_page', { name: 'Ledger', book_id: 2, markdown: BIG, changelog: 'Start ledger', include_content: false });
    assert.deepEqual(Object.keys(created.json).sort(), RECEIPT_KEYS);
    assert.equal(created.json.revision_count, 1);
    assert.equal(created.json.url, `http://127.0.0.1:${port}/books/book/page/ledger`);
    assert.ok(created.text.length < 600, `receipt is ${created.text.length} chars for a ${BIG.length}-char page`);
    assert.ok(created.json.word_count > 0);

    const updated = await call('update_page', { id: 1, markdown: BIG + 'tail\n', include_content: false });
    assert.deepEqual(Object.keys(updated.json).sort(), RECEIPT_KEYS);
    assert.equal(updated.json.revision_count, 2);
    assert.deepEqual(updated.json.tags, [{ name: 'type', value: 'ledger', order: 0 }]);
    assert.ok(updated.text.length < 600);

    // Omitting the option preserves the previous full response, with paging fields.
    const full = await call('update_page', { id: 1, markdown: BIG });
    assert.equal(full.json.content_format, 'markdown');
    assert.equal(full.json.content_total_chars, BIG.length);
    assert.equal(full.json.content, BIG.slice(0, 50000));
    assert.equal(full.json.content_truncated, true);
    const fullCreate = await call('create_page', { name: 'Small', book_id: 2, markdown: 'tiny' });
    assert.equal(fullCreate.json.content, 'tiny');

    for (const name of ['create_page', 'update_page']) {
      const explicit = await call(name, { id: 1, name: 'Small', book_id: 2, markdown: 'explicit', include_content: true });
      assert.equal(explicit.json.content, 'explicit');
    }

    // include_content is a server option, never part of the BookStack request.
    for (const write of writes) assert.equal('include_content' in write.body, false);
    assert.deepEqual(Object.keys(writes[2].body).sort(), ['markdown']);

    const invalid = await client.callTool({ name: 'update_page', arguments: { id: 1, name: 'x', include_content: 'yes' } });
    assert.equal(invalid.isError, true);
  } finally {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
