import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from '../src/cli/index.js';
import { listCommandNames } from '../src/cli/registry.js';

function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shelfkeep-cli-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 }));
  const now = () => new Date('2026-03-01T09:00:00.000Z');
  return async (...argv) => {
    const out = { stdout: '', stderr: '' };
    const stdout = { write: text => { out.stdout += text; } };
    const stderr = { write: text => { out.stderr += text; } };
    out.code = await runCli(argv, { dataDir, now, stdout, stderr });
    return out;
  };
}

test('book, member and loan commands work end to end', async t => {
  const cli = setup(t);
  assert.deepEqual(await cli('book', 'add', '--isbn', '9780306406157', '--title', 'Dune', '--author', 'Herbert', '--copies', '1', '--tags', 'SciFi,Classic'),
    { stdout: 'added BK-0001\n', stderr: '', code: 0 });
  assert.equal((await cli('member', 'add', '--name', 'Ann', '--email', 'ann@example.com')).stdout, 'added MB-0001\n');
  assert.equal((await cli('loan', 'borrow', 'MB-0001', 'BK-0001')).stdout, 'loan LN-0001 due 2026-03-15\n');
  assert.equal((await cli('book', 'list')).stdout,
    'ID       TITLE  AUTHOR   AVAILABLE  TOTAL  STATUS\nBK-0001  Dune   Herbert  0          1      active\n');
  assert.equal((await cli('loan', 'renew', 'LN-0001')).stdout, 'renewed LN-0001 due 2026-03-22\n');
  assert.equal((await cli('loan', 'return', 'LN-0001')).stdout, 'returned LN-0001\n');
  assert.equal((await cli('member', 'freeze', 'MB-0001')).stdout, 'frozen MB-0001\n');
  assert.equal((await cli('member', 'unfreeze', 'MB-0001')).stdout, 'unfrozen MB-0001\n');
  assert.equal((await cli('book', 'archive', 'BK-0001')).stdout, 'archived BK-0001\n');
  assert.equal((await cli('book', 'list')).stdout, 'no books\n');
});

test('--json prints the record', async t => {
  const cli = setup(t);
  await cli('book', 'add', '--isbn', '9780306406157', '--title', 'Dune', '--author', 'Herbert', '--copies', '2');
  const shown = await cli('--json', 'book', 'show', 'BK-0001');
  assert.equal(shown.code, 0);
  assert.equal(JSON.parse(shown.stdout).availableCopies, 2);
  const searched = await cli('book', 'search', '--query', 'dune', '--available', '--json');
  assert.deepEqual(JSON.parse(searched.stdout).map(book => book.id), ['BK-0001']);
});

test('exit codes: 1 for refused requests, 2 for mistyped commands', async t => {
  const cli = setup(t);
  assert.deepEqual(await cli('book', 'show', 'BK-0404'), { stdout: '', stderr: 'error: book BK-0404 not found\n', code: 1 });
  assert.equal((await cli('loan', 'borrow', 'MB-0001')).code, 2);
  assert.equal((await cli('book', 'add', '--isbn')).code, 2);
  assert.equal((await cli('book', 'shelve')).code, 2);
  const unknown = await cli('shelf');
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /^error: .*unknown command: shelf\n$/);
  const names = listCommandNames();
  assert.deepEqual([...names].sort(), names);
  for (const name of ['book', 'loan', 'member']) assert.ok(names.includes(name), name);
});
