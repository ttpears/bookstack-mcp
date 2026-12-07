import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// replace_in_page with edits: every edit is matched against the page as read, and
// all are saved in one revision, or none are.
const SOURCE = '| Month | Status |\n|---|---|\n| 2026-01 | pending |\n| 2026-02 | pending |\n| 2026-03 | pending |\n<!-- log end -->';

test('replace_in_page applies a list of edits together or not at all', async (t) => {
  let page: Record<string, any> = {};
  const writes: any[] = [];
  const reset = (markdown = SOURCE) => {
    page = { id: 1, book_id: 2, slug: 'tracker', name: 'Tracker', editor: 'markdown', markdown, html: '', revision_count: 1, updated_at: 'r1', tags: [{ name: 'keep', value: '1' }] };
  };
  const api = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/pages/1') {
      if (req.method === 'PUT') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        writes.push(body);
        page = { ...page, markdown: body.markdown, revision_count: page.revision_count + 1, updated_at: `r${page.revision_count + 1}` };
      }
      res.end(JSON.stringify(page));
      return;
    }
    res.end(JSON.stringify({ data: [{ id: 2, slug: 'book' }], total: 1 }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as any).port;
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const client = new Client({ name: 'replace-batch', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: { ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false', BOOKSTACK_BASE_URL: `http://127.0.0.1:${port}`, BOOKSTACK_TOKEN_ID: 't', BOOKSTACK_TOKEN_SECRET: 't', BOOKSTACK_ENABLE_WRITE: 'true' },
    stderr: 'pipe'
  });
  const replace = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'replace_in_page', arguments: { id: 1, ...args } });
    const text = (result.content as any[])[0].text as string;
    return { error: result.isError === true, text, json: result.isError ? undefined : JSON.parse(text) };
  };
  const refused = async (args: Record<string, unknown>, pattern: RegExp) => {
    reset();
    const before = writes.length;
    const result = await replace(args);
    assert.equal(result.error, true, result.text);
    assert.match(result.text, pattern);
    assert.equal(writes.length, before, 'nothing saved');
    assert.equal(page.markdown, SOURCE);
  };

  try {
    await client.connect(transport);

    await t.test('three edits are one save and one revision', async () => {
      reset();
      const result = await replace({
        edits: [
          { old_text: '| 2026-03 | pending |', new_text: '| 2026-03 | done |' },
          { old_text: '| 2026-01 | pending |', new_text: '| 2026-01 | done |' },
          { old_text: '<!-- log end -->', new_text: '| 2026-04 | pending |\n<!-- log end -->' },
        ],
        changelog: 'Close Q1'
      });
      assert.equal(result.error, false, result.text);
      assert.equal(result.json.replaced, true);
      assert.equal(result.json.edits, 3);
      assert.equal(result.json.revision_count, 2);
      assert.equal(writes.length, 1);
      assert.deepEqual(Object.keys(writes[0]).sort(), ['changelog', 'markdown']);
      assert.equal(page.markdown, '| Month | Status |\n|---|---|\n| 2026-01 | done |\n| 2026-02 | pending |\n| 2026-03 | done |\n| 2026-04 | pending |\n<!-- log end -->');
    });

    await t.test('edits match the page as read, not each other\'s results', async () => {
      reset('alpha beta');
      // Swapping two words only works if neither edit sees the other's output.
      const result = await replace({ edits: [{ old_text: 'alpha', new_text: 'beta' }, { old_text: 'beta', new_text: 'alpha' }] });
      assert.equal(result.error, false, result.text);
      assert.equal(page.markdown, 'beta alpha');
    });

    await t.test('adjacent edits are allowed; literal $ patterns stay literal', async () => {
      reset('ab');
      const result = await replace({ edits: [{ old_text: 'a', new_text: "$&" }, { old_text: 'b', new_text: '$1' }] });
      assert.equal(result.error, false, result.text);
      assert.equal(page.markdown, '$&$1');
    });

    await t.test('any missing or repeated match saves nothing and names the edit', async () => {
      await refused({ edits: [
        { old_text: '| 2026-01 | pending |', new_text: 'x' },
        { old_text: '| 2025-12 | pending |', new_text: 'y' },
      ] }, /^Edit 2 of 2: old_text was not found/);
      await refused({ edits: [
        { old_text: '| 2026-01 | pending |', new_text: 'x' },
        { old_text: 'pending', new_text: 'y' },
      ] }, /^Edit 2 of 2: old_text matches 3 times/);
    });

    await t.test('overlapping edits save nothing', async () => {
      await refused({ edits: [
        { old_text: '| 2026-02 | pending |', new_text: 'x' },
        { old_text: '2026-02 | pending |\n| 2026-03', new_text: 'y' },
      ] }, /Edits 1 and 2 overlap/);
      // Two edits for the same text overlap too.
      await refused({ edits: [
        { old_text: '<!-- log end -->', new_text: 'a' },
        { old_text: '<!-- log end -->', new_text: 'b' },
      ] }, /Edits 1 and 2 overlap/);
    });

    await t.test('edits and old_text/new_text are exclusive; the list is bounded', async () => {
      await refused({ old_text: '| 2026-01 | pending |', new_text: 'x', edits: [{ old_text: 'Month', new_text: 'M' }] }, /either old_text and new_text, or edits/);
      await refused({ edits: [] }, /edits|too_small|at least/i);
      await refused({ edits: Array.from({ length: 51 }, () => ({ old_text: 'a', new_text: 'b' })) }, /edits|too_big|at most/i);
      await refused({ edits: [{ old_text: '', new_text: 'x' }] }, /old_text|too_small|at least/i);
    });

    await t.test('edits that change nothing save nothing', async () => {
      reset();
      const before = writes.length;
      const result = await replace({ edits: [{ old_text: 'Month', new_text: 'Month' }, { old_text: 'Status', new_text: 'Status' }] });
      assert.equal(result.error, false, result.text);
      assert.equal(result.json.replaced, false);
      assert.equal(result.json.edits, 0);
      assert.equal(writes.length, before);
    });

    await t.test('a single old_text/new_text call behaves as before', async () => {
      reset();
      const result = await replace({ old_text: '| 2026-02 | pending |', new_text: '| 2026-02 | done |' });
      assert.equal(result.error, false, result.text);
      assert.equal('edits' in result.json, false);
      assert.match(page.markdown, /\| 2026-02 \| done \|/);
    });
  } finally {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
