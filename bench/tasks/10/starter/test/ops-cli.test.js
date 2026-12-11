import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDepotApp } from '../src/app.js';
import { runCli } from '../src/cli/main.js';

const now = () => new Date('2026-04-01T09:00:00.000Z');

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'depotflow-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'data');
}

async function cli(dataDir, ...argv) {
  let out = '', err = '';
  const code = await runCli(argv, { dataDir, now, stdout: { write: text => { out += text; } }, stderr: { write: text => { err += text; } } });
  return { code, out, err };
}

test('a fresh store checks clean and exports a version 2 snapshot', t => {
  const app = createDepotApp({ dataDir: tempDir(t), now });
  app.catalog.createSku({ sku: 'PEN-1', name: 'Pen', unitVolume: 3 });
  assert.equal(app.ops.verifyIntegrity().ok, true);
  const snapshot = app.ops.exportSnapshot();
  assert.equal(snapshot.schemaVersion, 2);
  assert.equal(snapshot.collections.skus.length, 1);
});

test('the command line adds a SKU and reports usage errors', async t => {
  const dir = tempDir(t);
  assert.deepEqual(await cli(dir, 'sku', 'add', 'PEN-1', '--name', 'Pen', '--volume', '3'), { code: 0, out: 'sku PEN-1 created\n', err: '' });
  assert.deepEqual(await cli(dir, 'sku', 'list'), { code: 0, out: 'PEN-1 active Pen\n', err: '' });
  assert.equal((await cli(dir, 'sku', 'add', 'PEN-2', '--name', 'Pen', '--volume', 'x')).code, 2);
  assert.equal((await cli(dir, 'sku', 'add', 'PEN-1', '--name', 'Again', '--volume', '3')).code, 1);
});
