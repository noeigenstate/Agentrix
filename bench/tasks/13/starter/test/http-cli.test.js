import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChronoMeshApp } from '../src/app.js';
import { createHttpServer } from '../src/http/server.js';
import { runCli } from '../src/cli/main.js';

const KEYS = { k1: 'k1-secret-0123456789' };

// Cleanups run newest first, so servers and engines close before their data folder is removed.
function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chronomesh-test-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { dataDir: path.join(root, 'data'), onClose: close => closers.push(close) };
}

function sink() {
  let text = '';
  return { write: chunk => { text += chunk; return true; }, text: () => text };
}

test('the HTTP server reports health and rejects unknown routes and methods', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const app = await createChronoMeshApp({ dataDir, masterKeys: KEYS, activeKid: 'k1', defaults: { fsync: false } });
  onClose(() => app.close());
  const http = createHttpServer(app);
  const { url } = await http.listen();
  onClose(() => http.close());
  const health = await fetch(`${url}/v1/health`);
  assert.deepEqual(await health.json(), { ok: true, lastLsn: 0, lastEventId: 0 });
  assert.equal((await fetch(`${url}/v1/nope`)).status, 404);
  const wrong = await fetch(`${url}/v1/health`, { method: 'DELETE' });
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'GET');
});

test('the command line creates a tenant and reports usage errors', async t => {
  const { dataDir } = tempRoot(t);
  const out = sink();
  const err = sink();
  const io = { dataDir, masterKeys: KEYS, activeKid: 'k1', stdout: out, stderr: err };
  assert.equal(await runCli(['tenant', 'create', 'acme', '--name', 'Acme'], io), 0);
  assert.equal(out.text(), 'tenant acme created\n');
  assert.equal(await runCli(['tenant', 'explode'], io), 2);
  assert.match(err.text(), /^usage:/);
});
