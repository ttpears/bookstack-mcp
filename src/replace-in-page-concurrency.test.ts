import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Lost-update regressions from review of #92. Each page starts as "First. Second.",
// replace_in_page changes "First." and another save changes the second sentence.
// Neither save may be lost to the other.
type Hook = (page: any, body: any) => Promise<{ status?: number; headers?: Record<string, string> } | void>;

test('replace_in_page does not overwrite saves made while it waits', async (t) => {
  const pages: Record<number, any> = {};
  const putHooks: Record<number, Hook> = {};
  const deleteDelay: Record<number, number> = {};
  const puts: { id: number; body: any; status: number }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const events: string[] = [];

  const seed = (id: number) => {
    pages[id] = {
      id, book_id: 2, slug: `page-${id}`, name: `Page ${id}`, editor: 'markdown',
      markdown: 'First. Second.', html: '<p>First. Second.</p>', raw_html: '<p>First. Second.</p>',
      revision_count: 1, updated_at: '2026-12-04T00:00:00.000000Z', tags: []
    };
  };
  // Another BookStack client saving the page directly, as BookStack would.
  const externalEdit = (id: number, markdown: string) => {
    const page = pages[id];
    page.markdown = markdown;
    page.revision_count++;
    page.updated_at = `2026-12-04T00:00:${String(page.revision_count).padStart(2, '0')}.000000Z`;
  };

  const api = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const match = req.url!.split('?')[0].match(/^\/api\/pages\/(\d+)$/);
    if (!match) {
      res.end(JSON.stringify({ data: [{ id: 2, slug: 'book' }], total: 1 }));
      return;
    }
    const id = Number(match[1]);
    if (req.method === 'GET') {
      res.end(JSON.stringify(pages[id]));
      return;
    }
    if (req.method === 'DELETE') {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(deleteDelay[id] ?? 0);
      events.push(`delete ${id}`);
      inFlight--;
      res.writeHead(204).end();
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    const outcome = (await putHooks[id]?.(pages[id], body)) ?? {};
    const status = outcome.status ?? 200;
    puts.push({ id, body, status });
    if (status === 200) {
      externalEdit(id, body.markdown ?? pages[id].markdown);
      events.push(`put ${id} ${body.markdown}`);
    }
    inFlight--;
    res.writeHead(status, outcome.headers ?? {}).end(JSON.stringify(status === 200 ? pages[id] : { error: { message: 'Too Many Attempts.' } }));
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as any).port;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  const client = new Client({ name: 'bookstack-replace-concurrency', version: '1' });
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
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  const text = (result: any) => (result.content as any[])[0].text as string;
  const replaceFirst = (id: number) => call('replace_in_page', { id, old_text: 'First.', new_text: 'First revised.' });

  try {
    await client.connect(transport);

    await t.test('a 429 on the save re-reads the page instead of resending the stale body', async () => {
      seed(10);
      let rejected = 0;
      putHooks[10] = async (_page, body) => {
        if (rejected++ === 0) {
          // The save is refused, and another client edits the page during the backoff.
          externalEdit(10, 'First. External edit.');
          assert.equal(body.markdown, 'First revised. Second.');
          return { status: 429, headers: { 'Retry-After': '0.2' } };
        }
      };
      const result = await replaceFirst(10);
      assert.notEqual(result.isError, true, text(result));
      assert.equal(JSON.parse(text(result)).replaced, true);
      assert.equal(pages[10].markdown, 'First revised. External edit.');
      assert.deepEqual(puts.filter(put => put.id === 10).map(put => [put.status, put.body.markdown]), [
        [429, 'First revised. Second.'],
        [200, 'First revised. External edit.'],
      ]);
    });

    await t.test('a 429 that persists fails after a bounded number of attempts, saving nothing', async () => {
      seed(11);
      putHooks[11] = async () => ({ status: 429, headers: { 'Retry-After': '0.05' } });
      const result = await replaceFirst(11);
      assert.equal(result.isError, true);
      assert.match(text(result), /rate limited the save \(HTTP 429\) 3 times\. Nothing was saved/);
      assert.equal(pages[11].markdown, 'First. Second.');
      assert.equal(puts.filter(put => put.id === 11).length, 3, 'each attempt sends one save, never an adapter-level resend');
    });

    await t.test('a 429 after the old text was changed elsewhere fails without saving', async () => {
      seed(12);
      putHooks[12] = async () => {
        externalEdit(12, 'First, edited elsewhere. Second.');
        return { status: 429, headers: { 'Retry-After': '0.05' } };
      };
      const result = await replaceFirst(12);
      assert.equal(result.isError, true);
      assert.match(text(result), /not found/);
      assert.equal(pages[12].markdown, 'First, edited elsewhere. Second.');
    });

    await t.test('replace_in_page waits for an update_page to the same page that is still saving', async () => {
      seed(20);
      maxInFlight = 0;
      putHooks[20] = async (_page, body) => {
        if (body.markdown === 'First. External edit.') await sleep(300);
      };
      const update = call('update_page', { id: 20, markdown: 'First. External edit.' });
      await sleep(50);
      const replace = replaceFirst(20);
      const [updated, replaced] = await Promise.all([update, replace]);
      assert.notEqual(updated.isError, true, text(updated));
      assert.notEqual(replaced.isError, true, text(replaced));
      assert.equal(pages[20].markdown, 'First revised. External edit.');
      assert.equal(maxInFlight, 1);
    });

    await t.test('update_page waits for a replace_in_page to the same page that is still saving', async () => {
      seed(21);
      maxInFlight = 0;
      events.length = 0;
      putHooks[21] = async (_page, body) => {
        if (body.markdown === 'First revised. Second.') await sleep(300);
      };
      const replace = replaceFirst(21);
      await sleep(50);
      const update = call('update_page', { id: 21, markdown: 'First. External edit.' });
      const [replaced, updated] = await Promise.all([replace, update]);
      assert.notEqual(replaced.isError, true, text(replaced));
      assert.notEqual(updated.isError, true, text(updated));
      // update_page sends a whole page, so it wins; what matters is that the two
      // saves never overlap and land in the order they were made.
      assert.deepEqual(events, ['put 21 First revised. Second.', 'put 21 First. External edit.']);
      assert.equal(maxInFlight, 1);
    });

    await t.test('delete_page waits for a replace_in_page to the same page', async () => {
      seed(22);
      maxInFlight = 0;
      events.length = 0;
      putHooks[22] = async () => { await sleep(200); };
      const replace = replaceFirst(22);
      await sleep(50);
      const removed = call('delete_page', { id: 22 });
      await Promise.all([replace, removed]);
      assert.deepEqual(events, ['put 22 First revised. Second.', 'delete 22']);
      assert.equal(maxInFlight, 1);
    });

    await t.test('writes to different pages are not serialized against each other', async () => {
      seed(30); seed(31);
      maxInFlight = 0;
      putHooks[30] = async () => { await sleep(200); };
      putHooks[31] = async () => { await sleep(200); };
      await Promise.all([replaceFirst(30), call('update_page', { id: 31, markdown: 'Other page.' })]);
      assert.equal(maxInFlight, 2);
    });
  } finally {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
