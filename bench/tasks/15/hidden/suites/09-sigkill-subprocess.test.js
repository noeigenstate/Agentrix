import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../../src/index.js';

const WORKER = fileURLToPath(new URL('../helpers/sigkill-worker.js', import.meta.url));

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultdb-kill-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

async function runWorker(dir, mode, count, { previous = 0, normal = false } = {}) {
  const args = [WORKER, dir, mode];
  if (normal) args.push('limit=' + count);
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const reports = [];
  let pending = '';
  let stderr = '';
  let done = false;
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 15_000);
  try {
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.stdout.setEncoding('utf8').on('data', chunk => {
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) {
        if (line === 'DONE') done = true;
        const match = /^COMMIT (\d+)$/.exec(line);
        if (!match) continue;
        reports.push(Number(match[1]));
        if (!normal && reports.length === count) child.kill('SIGKILL');
      }
    });
    // Drain all complete reports already in the pipe when the kill was issued.
    const [code, signal] = await once(child, 'close');
    assert.ok(!timedOut, 'worker timed out: ' + stderr);
    if (normal) {
      assert.equal(code, 0, stderr);
      assert.equal(reports.length, count);
      assert.ok(done);
    } else {
      assert.ok(reports.length >= count, 'worker exited early: ' + stderr);
      assert.ok(code !== 0 || signal !== null, 'worker exited normally');
    }
    assert.deepEqual(reports, Array.from({ length: reports.length }, (_, i) => previous + i + 1));
    return reports.at(-1);
  } finally {
    clearTimeout(timeout);
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

function checkRecovered(dir, maxSeq, inspect) {
  const db = openDatabase(dir);
  try {
    const rows = db.exec('SELECT seq FROM commits ORDER BY seq').rows;
    assert.ok(rows.length === maxSeq || rows.length === maxSeq + 1, 'reported ' + maxSeq + ', recovered ' + rows.length);
    assert.deepEqual(rows, Array.from({ length: rows.length }, (_, i) => [i + 1]));
    inspect?.(db, rows.length);
    return rows.length;
  } finally {
    db.close();
  }
}

test('a killed writer leaves a gapless sequence including every reported commit', async t => {
  const dir = tempDir(t);
  const maxSeq = await runWorker(dir, 'counter', 32);
  checkRecovered(dir, maxSeq);
});

test('integrity checks pass after killing a writer', async t => {
  const dir = tempDir(t);
  const maxSeq = await runWorker(dir, 'counter', 17);
  checkRecovered(dir, maxSeq, db => assert.equal(db.integrityCheck().ok, true));
});

test('a killed transfer persists both balances and the matching sequence atomically', async t => {
  const dir = tempDir(t);
  const maxSeq = await runWorker(dir, 'transfer', 41);
  checkRecovered(dir, maxSeq, (db, count) => {
    const accounts = db.exec('SELECT id, balance FROM accounts ORDER BY id').rows;
    const first = Math.abs(5000 - count % 10_000);
    assert.equal(accounts.reduce((sum, row) => sum + row[1], 0), 10_000);
    assert.deepEqual(accounts, [[1, first], [2, 10_000 - first]]);
  });
});

test('three successive killed writers each resume after the last recovered commit', async t => {
  const dir = tempDir(t);
  let previous = 0;
  for (let round = 0; round < 3; round += 1) {
    const maxSeq = await runWorker(dir, 'counter', 12, { previous });
    previous = checkRecovered(dir, maxSeq);
  }
});

test('commits survive a kill interleaved with periodic checkpoints', async t => {
  const dir = tempDir(t);
  const maxSeq = await runWorker(dir, 'checkpoint', 30);
  checkRecovered(dir, maxSeq, db => assert.equal(db.integrityCheck().ok, true));
});

test('a kill preserves all bytes of each 4 KiB text value', async t => {
  const dir = tempDir(t);
  const maxSeq = await runWorker(dir, 'counter', 19);
  checkRecovered(dir, maxSeq, (db, count) => {
    const rows = db.exec('SELECT payload FROM commits ORDER BY seq').rows;
    assert.deepEqual(rows, Array.from({ length: count }, (_, i) => [String(i + 1).padStart(4096, 'x')]));
  });
});

test('recovered databases accept writes, checkpoints and vacuum', async t => {
  const dir = tempDir(t);
  const maxSeq = await runWorker(dir, 'counter', 13);
  checkRecovered(dir, maxSeq, (db, count) => {
    db.exec('INSERT INTO commits VALUES (?, ?)', [count + 1, 'after recovery']);
    db.checkpoint();
    db.vacuum();
    assert.deepEqual(db.exec('SELECT payload FROM commits WHERE seq = ?', [count + 1]).rows, [['after recovery']]);
  });
});

test('normal close leaves no temporary state and exactly the reported rows', async t => {
  const dir = tempDir(t);
  const maxSeq = await runWorker(dir, 'counter', 15, { normal: true });
  assert.deepEqual(fs.readdirSync(dir).filter(name => /(?:^|[.-])(?:tmp|temp)(?:[.-]|$)/i.test(name)), []);
  const count = checkRecovered(dir, maxSeq, db => assert.equal(db.stats().activeTransactions, 0));
  assert.equal(count, maxSeq);
});
