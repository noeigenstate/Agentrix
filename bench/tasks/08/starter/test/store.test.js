import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCollection, readCollection, writeCollection } from '../src/store/jsonFile.js';
import { createStores } from '../src/store/index.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfkeep-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('jsonFile writes atomically and reads copies', t => {
  const file = path.join(tempDir(t), 'nested', 'things.json');
  assert.deepEqual(readCollection(file), { nextId: 1, items: [] });
  writeCollection(file, { nextId: 2, items: [{ id: 'TH-0001' }] });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['things.json']);
  const first = readCollection(file);
  first.items[0].id = 'changed';
  assert.equal(readCollection(file).items[0].id, 'TH-0001');
});

test('collections number records, update, remove and never reuse ids', t => {
  const file = path.join(tempDir(t), 'things.json');
  const things = createCollection(file, 'TH');
  assert.equal(things.create({ name: 'a' }).id, 'TH-0001');
  assert.equal(things.create({ name: 'b' }).id, 'TH-0002');
  assert.equal(things.update('TH-0001', { name: 'a2' }).name, 'a2');
  assert.equal(things.update('TH-0009', { name: 'x' }), null);
  assert.equal(things.remove('TH-0002'), true);
  assert.equal(things.remove('TH-0002'), false);
  assert.equal(createCollection(file, 'TH').create({ name: 'c' }).id, 'TH-0003');
  assert.deepEqual(things.list().map(thing => thing.name), ['a2', 'c']);
});

test('the three stores persist across instances', t => {
  const dir = tempDir(t);
  const first = createStores(dir);
  first.books.create({ isbn: '9780306406157', title: 'A', archived: false });
  first.members.create({ email: 'ann@example.com', status: 'active' });
  first.loans.create({ bookId: 'BK-0001', memberId: 'MB-0001', status: 'active' });
  const second = createStores(dir);
  assert.equal(second.books.getByIsbn('9780306406157').id, 'BK-0001');
  assert.equal(second.members.getByEmail('ann@example.com').id, 'MB-0001');
  assert.equal(second.loans.listActive().length, 1);
  assert.equal(second.books.create({ isbn: '9781861972712', title: 'B' }).id, 'BK-0002');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['books.json', 'loans.json', 'members.json']);
});
