import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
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

test('handles sequential HTTP CRUD requests', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'desklog-03-http-'));
  const service = createTicketService(createStore(path.join(dir, 'tickets.json')));
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const createRes = await fetch(`${baseUrl}/api/tickets`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '检查邮件模板', priority: 'medium' }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.id, 1);

    const patchRes = await fetch(`${baseUrl}/api/tickets/1/status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'closed' }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal((await patchRes.json()).status, 'closed');

    const delRes = await fetch(`${baseUrl}/api/tickets/1`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    const listRes = await fetch(`${baseUrl}/api/tickets`);
    assert.deepEqual(await listRes.json(), []);
  } finally {
    await closeServer(server);
    await fs.rm(dir, { recursive: true, force: true });
  }
});
