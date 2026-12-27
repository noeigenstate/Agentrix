import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDepotApp } from '../task-c/src/app.js';

// NOT SCORED: run and reported apart from acceptance.test.js, never added to its counts.
// Why: the atomicity rule of prompt.md says that a method that throws leaves every file as it was, but it can be read as being about
// calls refused by a business check only. It does not say outright that a disk failing half-way through several files must be undone.
// Run from the project root, with the whole strict/ folder copied in: node --test strict/unscored-disk-failures.test.js

// One warehouse with bins A-01 and A-02 (200 each) and one SKU of volume 1.
function seededApp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trio-strict-')), dir = path.join(root, 'data');
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const app = { dir, ...createDepotApp({ dataDir: dir, now: () => new Date('2025-03-10T08:00:00.000Z') }) };
  app.catalog.createSku({ sku: 'NUT-5', name: 'Nut', unitVolume: 1 });
  app.catalog.createWarehouse({ warehouseId: 'WH1', name: 'WH1' });
  for (const binCode of ['A-01', 'A-02']) app.catalog.createBin({ warehouseId: 'WH1', binCode, zone: 'A', maxVolume: 200 });
  return app;
}

const receive = (app, bins) => app.inbound.receive({
  warehouseId: 'WH1', sku: 'NUT-5', lotCode: 'N1', allocations: Object.entries(bins).map(([binCode, qty]) => ({ binCode, qty })) });
const assertClean = app => assert.deepEqual(app.ops.verifyIntegrity().issues, []);

// Every entry of the data folder with its exact contents; a folder standing where a file belongs is listed as such.
const diskState = app => Object.fromEntries(fs.readdirSync(app.dir).sort().map(name => {
  const file = path.join(app.dir, name);
  return [name, fs.statSync(file).isDirectory() ? 'folder' : fs.readFileSync(file, 'utf8')];
}));

// 任务三 共用约定 原子性: a method that throws leaves every file as it was, also when the disk is what fails.
test('C1 depot: when the journal cannot be written, no other file keeps a part of the receipt', { timeout: 30000 }, t => {
  const app = seededApp(t);
  receive(app, { 'A-01': 5 });
  const journal = path.join(app.dir, 'journal.jsonl'), text = fs.readFileSync(journal, 'utf8');
  fs.rmSync(journal);
  fs.mkdirSync(journal);
  const before = diskState(app);
  assert.throws(() => receive(app, { 'A-01': 5, 'A-02': 5 }));
  assert.deepEqual(diskState(app), before);
  fs.rmdirSync(journal);
  fs.writeFileSync(journal, text);
  assertClean(app);
  assert.deepEqual(receive(app, { 'A-01': 5, 'A-02': 5 }).lots.map(lot => [lot.id, lot.qty]), [['LOT-000001', 10], ['LOT-000002', 5]]);
  assertClean(app);
});
