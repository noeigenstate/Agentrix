import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createEntryRepo } from '../src/data/entryRepo.js';

test('the repo stores an entry and lists it', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timelog-data-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = createEntryRepo(path.join(dir, 'timelog.json'));
  const entry = repo.add({ project: 'web', minutes: 30, date: '2024-03-01', note: '' });
  assert.deepEqual(entry, { id: 1, project: 'web', minutes: 30, date: '2024-03-01', note: '' });
  assert.deepEqual(repo.list(), [entry]);
});
