import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { BookStackClient } from './bookstack-client.js';

test('a comment reply reaches BookStack as reply_to', async () => {
  const bodies: any[] = [];
  const api = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    bodies.push(JSON.parse(body));
    res.setHeader('Content-Type', 'application/json');
    res.end('{"id":1}');
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  try {
    const client = new BookStackClient({
      baseUrl: `http://127.0.0.1:${(api.address() as any).port}`,
      tokenId: 'test', tokenSecret: 'test', enableWrite: true
    });
    await client.createComment({ page_id: 42, html: '<p>Reply</p>', parent_id: 3 });
    assert.deepEqual(bodies[0], { page_id: 42, html: '<p>Reply</p>', reply_to: 3 });
    await client.createComment({ page_id: 42, html: '<p>Top level</p>' });
    assert.deepEqual(bodies[1], { page_id: 42, html: '<p>Top level</p>' });
  } finally {
    await new Promise<void>(resolve => api.close(() => resolve()));
  }
});
