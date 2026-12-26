require('./fixtures/lab-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { LabEngine } = require('../electron/features/lab/engine.cjs');
const { spawn } = require('node:child_process');
const { text } = require('node:stream/consumers');
const { probeCodex, probeClaude } = require('../electron/features/routing/model-probe.cjs');

const task = { id: 'oss-task', source: 'oss', title: 'task', text: 'text', kind: 'core', why: '' };
const provider = { id: 'oss', review: 'none', defaults: { sonnet: { costUsd: 0.5, minutes: 1 }, opus: { costUsd: 0.5, minutes: 1 } },
  describe: async () => ({ id: 'oss', available: true, reason: null, metric: 'resolved', review: false, size: { min: 1, max: 1, standard: 1 },
    options: [], manifest: null, published: null, downloadBytes: null, keyStored: null }),
  sample: async () => [task], canonical: async () => ({ scope: {}, scopeKey: 'scope', scopeLabel: 'fixture', tasks: [{ ...task }] }),
  guard: async () => ({ protectedPaths: [], check: async () => {} }),
  prepare: async () => {}, reference: async () => ({ diffFiles: [] }), grade: async () => {} };

// Every acquire waits until the test lets it in. asked(n) resolves when the nth one has come.
function fakeBudget() {
  const calls = [], waiters = [];
  const settle = () => { for (const waiter of waiters) if (calls.length >= waiter.n) waiter.resolve(calls[waiter.n - 1]); };
  return { calls, asked: n => new Promise(resolve => { waiters.push({ n, resolve }); settle(); }),
    acquire(kind, { owner = false, signal, onWait } = {}) {
      const { promise, resolve, reject } = Promise.withResolvers(), call = { kind, owner, released: 0 };
      call.wait = reason => onWait({ reason, freePercent: 6 });
      call.enter = () => resolve(() => { call.released++; });
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('interrupted'), { code: 'interrupted' })), { once: true });
      calls.push(call); settle(); return promise;
    } };
}
async function fixture(t, options) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lab-resource-')));
  const budget = fakeBudget(), started = [];
  const engine = new LabEngine({ userData: root, providers: [provider], prices: { models: {} }, processBudget: budget, recovery: async () => [],
    sourceTools: { docker: { async sweep() {}, async remove() {} } }, referenceRunner: async () => { started.push('reference'); return { diffFiles: [] }; },
    runner: async ({ run }) => { started.push(run.arm); return { state: 'passed', testsPassed: 1, testsTotal: 1, score: 1, costUsd: 0.1 }; }, ...options });
  t.after(async () => { engine.close(); await engine.waitForQuit(); await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 }); });
  await engine.ready; await engine.cleanupTail;
  const start = () => engine.start({ selections: [{ source: 'oss', repos: ['fixture'], tasks: [{ id: task.id }] }],
    arms: ['sonnet', 'opus'], repeats: 1, budgetUsd: 10 });
  const runs = async () => (await engine.list())[0].runs.map(run => [run.state, run.activeModel]);
  return { engine, budget, started, start, runs };
}

test('a reference and each run wait visibly, hold one lease and give it back', async t => {
  const f = await fixture(t), id = f.start();
  const reference = await f.budget.asked(1);
  assert.equal(reference.kind, 'lab'); reference.wait('memory');
  assert.deepEqual(await f.runs(), [['running', '等待系统资源（内存）'], ['queued', null]]);
  assert.deepEqual(f.started, []); reference.enter(); await id;
  const first = await f.budget.asked(2);
  assert.equal(reference.released, 1); first.wait('cpu');
  assert.deepEqual((await f.runs())[0], ['running', '等待系统资源（CPU）']); assert.deepEqual(f.started, ['reference']);
  first.enter();
  const second = await f.budget.asked(3); assert.equal(first.released, 1); second.enter();
  await f.engine.active.done;
  assert.deepEqual(await f.runs(), [['passed', null], ['passed', null]]);
  assert.deepEqual(f.budget.calls.map(call => call.released), [1, 1, 1]);
});

test('stop ends a waiting run without starting it or charging for it', async t => {
  const f = await fixture(t), id = f.start();
  (await f.budget.asked(1)).enter(); const experiment = await id;
  (await f.budget.asked(2)).wait('memory'); await f.engine.stop(experiment);
  const [record] = await f.engine.list();
  assert.equal(record.state, 'stopped'); assert.equal(record.spentUsd, 0); assert.deepEqual(f.started, ['reference']);
  assert.deepEqual(await f.runs(), [['stopped', null], ['stopped', null]]);
});

test('stop ends a waiting reference and does not blame its task', async t => {
  const f = await fixture(t), start = assert.rejects(f.start(), /实验已停止/);
  (await f.budget.asked(1)).wait('memory');
  await f.engine.stop((await f.engine.list())[0].id); await start;
  assert.equal((await f.engine.list())[0].state, 'stopped'); assert.equal(f.engine.referenceFailures.size, 0); assert.deepEqual(f.started, []);
});

test('a failed run gives its lease back', async t => {
  const f = await fixture(t, { runner: async () => { throw new Error('broken'); } }), id = f.start();
  for (const n of [1, 2, 3]) (await f.budget.asked(n)).enter();
  await id; await f.engine.active?.done;
  assert.deepEqual(f.budget.calls.map(call => call.released), [1, 1, 1]);
});

test('what a Lab guardian starts runs below normal priority', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'lab-priority-')), config = path.join(cwd, 'config.json');
  t.after(() => fs.rm(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 75 }));
  // The guardian starts its launcher as "<executable> run", which Node reads as this file.
  await fs.writeFile(path.join(cwd, 'run.js'), 'process.stdin.resume(); console.log(require("node:os").getPriority()); process.exit(0);');
  await fs.writeFile(config, JSON.stringify({ cwd, executor: 'unused', windows: { executable: process.execPath } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('AGENTRIX_')));
  const guardian = spawn(process.execPath, [path.join(__dirname, '../electron/features/lab/sandbox-win32-host.cjs'), config],
    { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const priority = await text(guardian.stdout);
  assert.ok(Number(priority) >= os.constants.priority.PRIORITY_BELOW_NORMAL, priority);
});

test('model probes start nothing before there is room and release when they end, also on failure', async () => {
  const processBudget = fakeBudget(); let loaded = 0;
  const loadSdk = async () => { loaded++; return { query: () => ({ supportedModels: async () => [{ value: 'opus' }], interrupt() {}, close() {} }) }; };
  const claude = probeClaude({ loadSdk, processBudget }), first = await processBudget.asked(1);
  assert.equal(first.kind, 'probe'); assert.equal(loaded, 0);
  assert.equal(first.owner, true, 'nobody sees a probe wait, so its wait has an end'); first.enter();
  assert.equal((await claude).length, 1); assert.equal(first.released, 1);
  const codex = probeCodex({ executable: async () => { throw new Error('missing'); }, processBudget });
  const second = await processBudget.asked(2); second.enter();
  await assert.rejects(codex, /missing/); assert.equal(second.released, 1);
});
