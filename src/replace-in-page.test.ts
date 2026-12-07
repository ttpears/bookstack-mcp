import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// A mock BookStack that keeps pages in memory and behaves like PageRepo::update:
// markdown input regenerates html, html input clears markdown, and every update
// increments revision_count. Hooks simulate other clients saving concurrently.
type MockPage = Record<string, any>;

const RENDERED = '<p id="bkmrk-x">Rendered include</p>';
const LARGE = 'x'.repeat(150_000) + '\n## Status\n\nDraft\n' + 'y'.repeat(150_000);

function seedPages(): Record<number, MockPage> {
  const base = (id: number, extra: MockPage): MockPage => ({
    id, book_id: 2, slug: `page-${id}`, name: `Page ${id}`, revision_count: 3,
    updated_at: '2026-12-01T00:00:00.000000Z', html: '', markdown: '', text: '',
    tags: [{ name: 'Keep', value: 'me' }], ...extra
  });
  return {
    1: base(1, { editor: 'markdown', markdown: '# Title\n\nFirst step.\n\nSecond step.\n' }),
    // WYSIWYG: stored raw_html differs from the rendered html (includes, CRLF).
    2: base(2, { editor: 'wysiwyg', raw_html: '<p id="bkmrk-a">Alpha</p>\r\n<p>{{@7#bkmrk-x}}</p>\r\n<p id="bkmrk-b">Beta</p>', html: RENDERED }),
    3: base(3, { editor: 'wysiwyg2024', raw_html: '<p>Lexical one</p>', html: '<p>Lexical one</p>' }),
    4: base(4, { editor: 'markdown', markdown: 'aaa and $ signs' }),
    5: base(5, { editor: 'markdown', markdown: LARGE }),
    6: base(6, { editor: 'markdown', markdown: 'Café 👋🏽 — é done' }),
    7: base(7, { editor: 'markdown', markdown: 'Concurrent target' }),
    8: base(8, { editor: 'markdown', markdown: 'Jumpy target' }),
    9: base(9, { editor: 'markdown', markdown: 'Read-only for this token' }),
    10: base(10, { editor: '', markdown: 'Legacy markdown page' }),
    11: base(11, { editor: 'wysiwyg', html: '<p>Old BookStack</p>' }), // no raw_html
    12: base(12, { editor: 'markdown', markdown: 'one two' }),
    13: base(13, { editor: 'markdown', markdown: 'Zero' }),
    // Created through the API with markdown by an account that cannot change editors:
    // BookStack stores editor "wysiwyg" but keeps the Markdown source (seen live).
    14: base(14, { editor: 'wysiwyg', markdown: '## API page\n\nBody', raw_html: '<h2 id="bkmrk-api-page">API page</h2>\n<p id="bkmrk-body">Body</p>' }),
  };
}

test('replace_in_page edits one exact occurrence and preserves everything else', async (t) => {
  let pages = seedPages();
  const writes: { id: number; body: any }[] = [];
  let pageGets: Record<number, number> = {};

  const api = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const path = req.url!.split('?')[0];
    const match = path.match(/^\/api\/pages\/(\d+)$/);
    if (!match) {
      res.end(JSON.stringify({ data: [{ id: 2, slug: 'book' }], total: 1 }));
      return;
    }
    const id = Number(match[1]);
    const page = pages[id];
    if (!page) { res.writeHead(404).end('{}'); return; }
    if (req.method === 'GET') {
      pageGets[id] = (pageGets[id] ?? 0) + 1;
      // Page 7: another client saves between the first read and the pre-save check.
      if (id === 7 && pageGets[id] === 2) {
        page.markdown = 'Concurrent target, edited elsewhere';
        page.revision_count++;
        page.updated_at = '2026-12-02T00:00:00.000000Z';
      }
      res.end(JSON.stringify(page));
      return;
    }
    if (req.method === 'PUT') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      if (id === 9) { res.writeHead(403).end(JSON.stringify({ error: { message: 'No permission' } })); return; }
      writes.push({ id, body });
      if (typeof body.markdown === 'string') { page.markdown = body.markdown; page.html = `<rendered>${body.markdown}</rendered>`; }
      if (typeof body.html === 'string') { page.raw_html = body.html; page.html = body.html; page.markdown = ''; }
      if (body.name !== undefined) page.name = body.name;
      if (body.tags !== undefined) page.tags = body.tags;
      // Page 8: another save lands between the pre-save check and this one.
      page.revision_count += id === 8 ? 2 : 1;
      page.updated_at = `2026-12-03T00:00:0${page.revision_count % 10}.000000Z`;
      res.end(JSON.stringify(page));
      return;
    }
    res.writeHead(405).end('{}');
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as any).port;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const connect = async (enableWrite: boolean) => {
    const client = new Client({ name: 'bookstack-replace', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
      env: {
        ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false',
        BOOKSTACK_BASE_URL: `http://127.0.0.1:${port}`,
        BOOKSTACK_TOKEN_ID: 'test', BOOKSTACK_TOKEN_SECRET: 'test',
        BOOKSTACK_ENABLE_WRITE: String(enableWrite)
      },
      stderr: 'pipe'
    });
    await client.connect(transport);
    return client;
  };

  const client = await connect(true);
  const call = (args: Record<string, unknown>) => client.callTool({ name: 'replace_in_page', arguments: args });
  const ok = async (args: Record<string, unknown>) => {
    const result = await call(args);
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return JSON.parse((result.content as any[])[0].text);
  };
  const fails = async (args: Record<string, unknown>, pattern: RegExp) => {
    const before = writes.length;
    const result = await call(args);
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.match((result.content as any[])[0].text, pattern);
    assert.equal(writes.length, before, 'a failed edit must not write');
  };
  const lastWrite = () => writes[writes.length - 1];

  try {
    await t.test('is registered with a literal, non-empty old_text', async () => {
      const tool = (await client.listTools()).tools.find(entry => entry.name === 'replace_in_page');
      assert.ok(tool);
      // old_text/new_text or edits: the choice is checked by the server, so only id is required.
      assert.deepEqual([...(tool.inputSchema.required ?? [])].sort(), ['id']);
      for (const key of ['old_text', 'new_text', 'edits']) assert.ok(key in (tool.inputSchema.properties as object), key);
      assert.equal(tool.annotations?.readOnlyHint, false);
    });

    await t.test('Markdown page: saves markdown only, with changelog, and returns a compact result', async () => {
      const result = await ok({ id: 1, old_text: 'Second step.', new_text: 'Second step, then verify.', changelog: 'Clarify step two' });
      assert.deepEqual(lastWrite(), { id: 1, body: { markdown: '# Title\n\nFirst step.\n\nSecond step, then verify.\n', changelog: 'Clarify step two' } });
      assert.equal(result.replaced, true);
      assert.equal(result.format, 'markdown');
      assert.equal(result.revision_count, 4);
      assert.equal(result.url, `http://127.0.0.1:${port}/books/book/page/page-1`);
      assert.equal('warning' in result, false);
      for (const key of ['content', 'html', 'markdown', 'raw_html', 'text', 'tags']) assert.equal(key in result, false, key);
    });

    await t.test('WYSIWYG page: edits stored raw_html, never the rendered html, and keeps CRLF', async () => {
      await ok({ id: 2, old_text: '<p id="bkmrk-b">Beta</p>', new_text: '<p id="bkmrk-b">Beta, revised</p>' });
      assert.deepEqual(lastWrite(), { id: 2, body: { html: '<p id="bkmrk-a">Alpha</p>\r\n<p>{{@7#bkmrk-x}}</p>\r\n<p id="bkmrk-b">Beta, revised</p>' } });
      const result = await ok({ id: 3, old_text: 'one', new_text: 'two' });
      assert.equal(result.format, 'html');
      assert.deepEqual(lastWrite().body, { html: '<p>Lexical two</p>' });
    });

    await t.test('legacy page with no editor value but Markdown source saves as markdown', async () => {
      await ok({ id: 10, old_text: 'Legacy', new_text: 'Old' });
      assert.deepEqual(lastWrite().body, { markdown: 'Old markdown page' });
    });

    await t.test('Markdown source wins over a wysiwyg editor value, so it is never discarded', async () => {
      const result = await ok({ id: 14, old_text: 'Body', new_text: 'Body text' });
      assert.equal(result.format, 'markdown');
      assert.deepEqual(lastWrite().body, { markdown: '## API page\n\nBody text' });
    });

    await t.test('HTML page without raw_html is refused rather than saving rendered html', async () => {
      await fails({ id: 11, old_text: 'Old', new_text: 'New' }, /raw_html/);
    });

    await t.test('never sends name, tags or other metadata', async () => {
      for (const write of writes) {
        assert.deepEqual(Object.keys(write.body).filter(key => !['markdown', 'html', 'changelog'].includes(key)), []);
      }
      for (const id of [1, 2, 3]) {
        assert.deepEqual(pages[id].tags, [{ name: 'Keep', value: 'me' }]);
        assert.equal(pages[id].name, `Page ${id}`);
      }
    });

    await t.test('zero matches fail without writing, with a CRLF hint when relevant', async () => {
      await fails({ id: 1, old_text: 'Third step.', new_text: 'x' }, /not found/);
      await fails({ id: 1, old_text: 'first step.', new_text: 'x' }, /not found/); // case-sensitive
      await fails({ id: 2, old_text: '<p id="bkmrk-a">Alpha</p>\n<p>', new_text: 'x' }, /CRLF/);
    });

    await t.test('multiple matches, including overlapping ones, fail without writing', async () => {
      await fails({ id: 1, old_text: 'step', new_text: 'x' }, /matches 2 times/);
      await fails({ id: 4, old_text: 'aa', new_text: 'b' }, /matches 2 times/);
    });

    await t.test('empty old_text is rejected', async () => {
      await fails({ id: 1, old_text: '', new_text: 'x' }, /old_text|too_small|at least/i);
      await fails({ id: 1, old_text: 'First step.' }, /new_text must be a string/);
      await fails({ id: 1 }, /old_text must not be empty/);
    });

    await t.test('empty new_text deletes the match', async () => {
      await ok({ id: 12, old_text: ' two', new_text: '' });
      assert.deepEqual(lastWrite().body, { markdown: 'one' });
    });

    await t.test('identical old and new text is a no-op that still requires one match', async () => {
      const before = writes.length;
      const result = await ok({ id: 1, old_text: 'First step.', new_text: 'First step.' });
      assert.equal(result.replaced, false);
      assert.equal(writes.length, before);
      await fails({ id: 1, old_text: 'Missing', new_text: 'Missing' }, /not found/);
    });

    await t.test('replacement patterns in new_text are literal', async () => {
      await ok({ id: 4, old_text: '$ signs', new_text: "$& $1 $$ $` $' $<n>" });
      assert.deepEqual(lastWrite().body, { markdown: "aaa and $& $1 $$ $` $' $<n>" });
    });

    await t.test('Unicode is matched by exact code units, without normalization', async () => {
      await ok({ id: 6, old_text: '👋🏽', new_text: '🧗‍♀️' });
      assert.equal(lastWrite().body.markdown, 'Café 🧗‍♀️ — é done');
      // Precomposed é (NFC) must not match the decomposed e + U+0301 (NFD) in the source.
      await fails({ id: 6, old_text: 'é done', new_text: 'x' }, /not found/);
      await ok({ id: 6, old_text: 'é done', new_text: 'é fin' });
      assert.equal(lastWrite().body.markdown, 'Café 🧗‍♀️ — é fin');
    });

    await t.test('large pages are read and saved whole, not paginated', async () => {
      const result = await ok({ id: 5, old_text: '## Status\n\nDraft', new_text: '## Status\n\nPublished' });
      assert.equal(result.replaced, true);
      const saved = lastWrite().body.markdown;
      assert.equal(saved.length, LARGE.length + 'Published'.length - 'Draft'.length);
      assert.equal(saved, LARGE.replace('Draft', 'Published'));
    });

    await t.test('a save that would leave "0" is refused', async () => {
      await fails({ id: 13, old_text: 'Zero', new_text: '0' }, /"0"/);
    });

    await t.test('BookStack permission errors surface and change nothing', async () => {
      const result = await call({ id: 9, old_text: 'Read-only', new_text: 'Changed' });
      assert.equal(result.isError, true);
      assert.match((result.content as any[])[0].text, /403/);
      assert.equal(pages[9].markdown, 'Read-only for this token');
    });

    await t.test('a page changed by another client before saving is refused', async () => {
      await fails({ id: 7, old_text: 'Concurrent target', new_text: 'Mine' }, /changed while the edit was being prepared/);
      assert.equal(pages[7].markdown, 'Concurrent target, edited elsewhere');
    });

    await t.test('a concurrent save that lands during the update is reported', async () => {
      const result = await ok({ id: 8, old_text: 'Jumpy', new_text: 'Calm' });
      assert.match(result.warning, /another edit may have been saved concurrently/);
    });

    await t.test('parallel edits to one page through this server are serialized, not lost', async () => {
      pages = seedPages();
      const [a, b] = await Promise.all([
        ok({ id: 1, old_text: 'First step.', new_text: 'First step, A.' }),
        ok({ id: 1, old_text: 'Second step.', new_text: 'Second step, B.' }),
      ]);
      assert.equal(a.replaced && b.replaced, true);
      assert.equal(pages[1].markdown, '# Title\n\nFirst step, A.\n\nSecond step, B.\n');
      assert.equal(pages[1].revision_count, 5);
    });
  } finally {
    await client.close();
  }

  const readOnly = await connect(false);
  try {
    const names = (await readOnly.listTools()).tools.map(tool => tool.name);
    assert.equal(names.includes('replace_in_page'), false, 'write tool must not be registered in read-only mode');
    assert.ok(names.includes('get_page'));
  } finally {
    await readOnly.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
