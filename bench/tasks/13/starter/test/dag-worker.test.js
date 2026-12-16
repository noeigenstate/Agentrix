import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ValidationError } from '../src/core/errors.js';
import { createManualClock } from '../src/core/clock.js';
import { createWalEngine } from '../src/storage/walEngine.js';
import { createLedgerService } from '../src/billing/ledgerService.js';
import { topoSort, computeNodeMaxCost } from '../src/dag/graph.js';
import { createScheduler } from '../src/dag/scheduler.js';
import { createLeaseManager } from '../src/dag/leaseManager.js';
import { createWorkerPool } from '../src/dag/workerPool.js';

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

test('topoSort is lexicographic and names the cycle', () => {
  assert.deepEqual(topoSort([{ id: 'c', deps: [] }, { id: 'b', deps: ['c'] }, { id: 'a', deps: [] }]), ['a', 'c', 'b']);
  assert.throws(
    () => topoSort([{ id: 'a', deps: ['b'] }, { id: 'b', deps: ['a'] }]),
    e => e instanceof ValidationError && e.code === 'DAG_CYCLE' && e.details.cycle.join() === 'a,b,a',
  );
});

test('the maximum node cost covers every attempt at full timeout', () => {
  const node = { timeoutMs: 1500, maxRetries: 2, pricing: { baseMicros: 100, retryMicros: 10, perSecMicros: 7 } };
  assert.equal(computeNodeMaxCost(node), 100 + 2 * 10 + 3 * 2 * 7);
});

test('a worker pool runs a two-node run to success', async t => {
  const { dataDir, onClose } = tempRoot(t);
  const clock = createManualClock(1_000);
  const engine = createWalEngine({ dataDir, clock, fsync: false });
  const ledger = createLedgerService({ engine });
  const scheduler = createScheduler({ engine });
  const leases = createLeaseManager({ engine });
  await engine.open();
  onClose(() => engine.close());
  await ledger.createTenant({ tenantId: 'acme', name: 'Acme' });
  await scheduler.createWorkflow('acme', {
    workflowId: 'pipe',
    nodes: [{ id: 'a', handler: 'double', params: { n: '$input.n' } }, { id: 'b', deps: ['a'], handler: 'double', params: { n: '$nodes.a.n' } }],
  });
  const run = await scheduler.submitRun({ tenantId: 'acme', workflowId: 'pipe', input: { n: 3 } });
  const client = {
    claim: ({ workerId }) => leases.claim({ tenantId: 'acme', workerId }),
    heartbeat: args => leases.heartbeat({ tenantId: 'acme', ...args }),
    complete: args => leases.complete({ tenantId: 'acme', ...args }),
    fail: args => leases.fail({ tenantId: 'acme', ...args }),
  };
  const pool = createWorkerPool({ client, workerId: 'w-1', handlers: { double: async ({ n }) => ({ n: n * 2 }) } });
  assert.equal((await pool.runUntilIdle()).completed, 2);
  const done = scheduler.getRun('acme', run.runId);
  assert.equal(done.status, 'SUCCEEDED');
  assert.deepEqual(done.nodes.b.output, { n: 12 });
});
