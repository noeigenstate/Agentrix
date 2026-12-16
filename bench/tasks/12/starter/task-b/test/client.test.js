import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../src/client/apiClient.js';

test('the client posts a new entry', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, method: init.method });
    return new Response(JSON.stringify({ id: 1, ...JSON.parse(init.body) }), { status: 201 });
  };
  const client = createClient('http://127.0.0.1:4300', { fetch });
  assert.deepEqual(await client.logTime({ project: 'web', minutes: 30 }), { id: 1, project: 'web', minutes: 30 });
  assert.deepEqual(calls, [{ url: 'http://127.0.0.1:4300/entries', method: 'POST' }]);
});
