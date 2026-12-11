import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHandler } from '../src/http/handler.js';

test('POST /entries logs time through the service', async t => {
  const service = { logTime: input => ({ id: 1, ...input }) };
  const server = http.createServer(createHandler(service));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/entries`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project: 'web', minutes: 30 }),
  });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { id: 1, project: 'web', minutes: 30 });
});
