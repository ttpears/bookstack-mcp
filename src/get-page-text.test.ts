import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// BookStack's page read hides the `text` column, so a real API response has no
// text field. format "text" must still return the page's text.
test('get_page format "text" returns text even though BookStack never sends it', async () => {
  const requests: string[] = [];
  let exportFails = false;
  const api = createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === '/api/pages/1') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        id: 1, book_id: 2, slug: 'page', name: 'Runbook', editor: 'wysiwyg',
        html: '<h2 id="bkmrk-a">Steps</h2>\n<p id="bkmrk-b">Restart the <strong>service</strong> &amp; check it.</p>',
        raw_html: '<h2 id="bkmrk-a">Steps</h2>', markdown: ''
      }));
    } else if (req.url === '/api/pages/1/export/plaintext') {
      if (exportFails) { res.writeHead(500).end('{}'); return; }
      res.setHeader('Content-Type', 'text/plain');
      res.end('Runbook\n\nSteps\nRestart the service & check it.');
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 2, slug: 'book' }], total: 1 }));
    }
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  const port = (api.address() as any).port;
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const client = new Client({ name: 'get-page-text', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', fileURLToPath(new URL('./index.ts', import.meta.url))],
    env: { ...env, MCP_TRANSPORT: 'stdio', MCP_OAUTH_ENABLE: 'false', BOOKSTACK_BASE_URL: `http://127.0.0.1:${port}`, BOOKSTACK_TOKEN_ID: 't', BOOKSTACK_TOKEN_SECRET: 't' },
    stderr: 'pipe'
  });
  const getPage = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'get_page', arguments: { id: 1, ...args } });
    assert.notEqual(result.isError, true);
    return JSON.parse((result.content as any)[0].text);
  };
  try {
    await client.connect(transport);
    const page = await getPage({ format: 'text' });
    assert.equal(page.content_format, 'text');
    assert.equal(page.content, 'Runbook\n\nSteps\nRestart the service & check it.');
    assert.equal(page.content_total_chars, page.content.length);
    assert.equal('text' in page, false, 'the body is returned once, as content');

    // Paging works on the text too.
    const first = await getPage({ format: 'text', limit: 7 });
    assert.equal(first.content, 'Runbook');
    assert.equal(first.content_truncated, true);

    // Other formats don't call the export.
    requests.length = 0;
    await getPage({ format: 'raw' });
    await getPage({ format: 'html' });
    assert.deepEqual(requests.filter(url => url.includes('/export/')), []);

    // If the export fails, the rendered HTML is stripped instead of returning nothing.
    exportFails = true;
    const fallback = await getPage({ format: 'text' });
    assert.match(fallback.content, /^Steps\s+Restart the service & check it\.$/);
  } finally {
    await client.close();
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
