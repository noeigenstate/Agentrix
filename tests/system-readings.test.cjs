const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryReader, createCpuReader } = require('../electron/features/resources/system-readings.cjs');

const KB = 1024;
const memory = (platform, info) => createMemoryReader({ platform, totalmem: () => 1000 * KB, freemem: () => 100 * KB, systemMemory: () => info })();

test('memory counts what each platform can give back', () => {
  assert.deepEqual(memory('linux', { free: 1 }), { total: 1000 * KB, free: 100 * KB });
  assert.deepEqual(memory('darwin', { free: 90, fileBacked: 300, purgeable: 10 }), { total: 1000 * KB, free: 400 * KB });
  assert.deepEqual(memory('win32', { swapTotal: 1500, swapFree: 200 }),
    { total: 1000 * KB, free: 100 * KB, commitTotal: 1500 * KB, commitFree: 200 * KB });
});

test('memory falls back to the plain reading where Electron reports nothing usable', () => {
  for (const [platform, info] of [['darwin', undefined], ['win32', undefined], ['win32', { swapTotal: 0, swapFree: 0 }]]) {
    assert.deepEqual(memory(platform, info), { total: 1000 * KB, free: 100 * KB });
  }
});

// Time passes only through the reader's own waits. busyUntil: the machine is fully busy before that time and idle after it.
async function cpu(t, busyUntil, cores = 1) {
  const waits = []; let at = 0;
  t.mock.method(globalThis, 'setTimeout', (run, ms) => { waits.push(ms); at += ms; queueMicrotask(run); });
  const cpus = () => Array.from({ length: cores }, () => {
    const busy = Math.min(at, busyUntil);
    return { times: { user: 1e6 + busy, nice: 0, sys: 0, idle: at - busy, irq: 0 } };
  });
  const value = await createCpuReader({ cpus })();
  t.mock.restoreAll();
  return { value, waits };
}

test('a free machine answers after the first short look, without its since-boot average', async t => {
  assert.deepEqual(await cpu(t, 0), { value: { free: 1, cores: 1 }, waits: [150] });
});

test('a short spike is averaged out and lasting load is not', async t => {
  assert.deepEqual(await cpu(t, 400), { value: { free: 0.6, cores: 1 }, waits: [150, 850] });
  assert.equal((await cpu(t, Infinity)).value.free, 0);
});

test('a machine that reports no cores has no reading', async t => {
  assert.equal((await cpu(t, 0, 0)).value, null);
});
