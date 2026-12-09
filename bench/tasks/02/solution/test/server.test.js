import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createTicketService } from '../src/tickets.js';
import { createServer } from '../src/server.js';

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  });
}

test('serves REST API, comments API, and HTML pages', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desklog-02-http-'));
  const service = createTicketService(createStore(path.join(dir, 'tickets.json')));
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const createRes = await fetch(`${baseUrl}/api/tickets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '首页加载慢', description: '首屏超过 3 秒', priority: 'high' }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.id, 1);

    const commentRes = await fetch(`${baseUrl}/api/tickets/1/comments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ author: '李四', body: '已抓取火焰图' }),
    });
    assert.equal(commentRes.status, 201);

    const listHtml = await (await fetch(`${baseUrl}/`)).text();
    assert.match(listHtml, /首页加载慢/);
    assert.match(listHtml, /评论数/);

    const detailHtml = await (await fetch(`${baseUrl}/tickets/1`)).text();
    assert.match(detailHtml, /首屏超过 3 秒/);
    assert.match(detailHtml, /已抓取火焰图/);
  } finally {
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
