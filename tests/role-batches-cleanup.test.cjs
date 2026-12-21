const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createRoleBatches, runProjectCheck } = require('../electron/features/native-session/role-batches.cjs');

const project = { id: 'p', kind: 'local' };
const batch = { id: 'batch', members: [{ id: 'a', cwd: '/work' }] };
const deps = extra => ({ readBatch: async () => batch, told: () => false, bootstrapOf: () => 'boot', now: () => 0, every: () => () => {}, ...extra });
async function until(predicate) {
  for (let n = 0; n < 1000 && !predicate(); n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(predicate(), 'condition reached');
}

test('closing the pane stops its running batch check and sends nothing for the batch', async () => {
  let signal;
  const sent = [];
  const batches = createRoleBatches(deps({ runBatchCheck: (cwd, members, given) => new Promise(resolve => {
    signal = given;
    given.addEventListener('abort', () => resolve({ command: 'npm test', exitCode: null, ms: 1, tail: 'Stopped.' }));
  }) }), (id, notice) => sent.push(notice));
  const released = [];
  const end = { project, event: { type: 'dispatch-end', id: 'a', reason: 'exit', exitCode: 0, filesChangedCount: 1 }, release: replay => released.push(replay) };
  const held = batches.hold({ terminalId: 'pane', bootstrapFile: 'boot' }, end);
  await until(() => signal);
  assert.equal(signal.aborted, false);
  batches.discard('pane');
  assert.equal(signal.aborted, true);
  await held;
  // A pane restarted in place reuses the id: the old conversation's ends must not reach the new session.
  assert.deepEqual(sent, []);
  assert.deepEqual(released, [false]);
});

test('a closed pane discards batch lookups still reading its run list before the pane id is reused', async () => {
  const lookup = Promise.withResolvers(), sent = [], released = [];
  const batches = createRoleBatches(deps({ readBatch: () => lookup.promise, readReceipt: () => ({ settled: true }) }), (_, notice) => sent.push(notice));
  const watch = batches.watch('pane', project, 'a');
  const held = batches.hold({ terminalId: 'pane', bootstrapFile: 'boot' }, { project, event: { id: 'a' }, release: replay => released.push(replay) });
  batches.discard('pane');
  lookup.resolve(batch);
  await Promise.all([watch, held]);
  assert.deepEqual([sent, released], [[], [false]]);
});

test('reusing a pane before an unchecked notice goes out releases the old notice and sends only the new one', async () => {
  const sent = [], released = [];
  const batches = createRoleBatches(deps({ readBatch: async (_, id) => id === 'old' ? { id: 'unsealed' } : batch }), (_, notice) => sent.push(notice.event.id));
  const hold = id => batches.hold({ terminalId: 'pane', bootstrapFile: id }, { project, event: { id }, release: replay => released.push([id, replay]) });
  await hold('old');
  const sending = batches.flush('pane');
  batches.discard('pane');
  await Promise.all([sending, hold('a')]);
  assert.deepEqual([sent, released], [['a'], [['old', false]]]);
});

test('a slow receipt or handback never replaces a concurrent signed end and its completion callback', async () => {
  const members = ['a', 'b', 'c', 'd'].map(id => ({ id, cwd: '/work' }));
  for (const field of ['readReceipt', 'readResult']) {
    const reading = Promise.withResolvers(), resume = Promise.withResolvers(), sent = [], released = [];
    const receipt = { ended: { agent: 'claude', reason: 'exit', exitCode: 0 } };
    const batches = createRoleBatches(deps({ readBatch: async () => ({ ...batch, members }), readReceipt: (_, id) => id === 'b' ? receipt : null,
      [field]: (_, id) => { if (field === 'readReceipt' && id !== 'b') return null; reading.resolve(); return resume.promise; } }),
    (_, notice) => { sent.push(notice.members.map(member => member.event.filesChangedCount)); notice.release(false); });
    const hold = id => batches.hold({ terminalId: 'pane', bootstrapFile: 'boot' },
      { project, event: { id, reason: 'exit', filesChangedCount: 1 }, release: () => released.push(id) });
    const first = hold('a');
    await reading.promise;
    await hold('b');
    resume.resolve(field === 'readReceipt' ? receipt : null);
    await first;
    await Promise.all([hold('c'), hold('d')]);
    assert.deepEqual([sent, released], [[[1, 1, 1, 1]], ['a', 'b', 'c', 'd']]);
  }
});

test('looks of one wait never run at once: a call while one runs is one more look after it', async () => {
  let active = 0, most = 0, reads = 0;
  const waiting = [];
  const readReceipt = () => { active++; reads++; most = Math.max(most, active); return new Promise(resolve => waiting.push(() => { active--; resolve({}); })); };
  const batches = createRoleBatches(deps({ readReceipt }), () => {});
  const watched = batches.watch('pane', project, 'a');
  await until(() => waiting.length === 1);
  const again = [batches.sealed('pane', 'batch'), batches.sealed('pane', 'batch')];
  waiting.shift()();
  await until(() => waiting.length === 1);
  waiting.shift()();
  await Promise.all([watched, ...again]);
  assert.deepEqual([most, reads], [1, 2]);
});

test('a check stopped by its signal stops its own process tree, with taskkill found without PATH', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-batch-abort-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ name: 'fixture', private: true, scripts: { test: 'node hang.js' } }));
  fs.writeFileSync(path.join(folder, 'hang.js'), 'require("fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000);');
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await runProjectCheck(folder, { signal: aborted.signal }), null, 'a check aborted before it starts runs nothing');
  const controller = new AbortController(), pidFile = path.join(folder, 'pid');
  const running = runProjectCheck(folder, { signal: controller.signal, env: { ...process.env } });
  await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'));
  const PATH = process.env.PATH;
  process.env.PATH = '';
  let result;
  try { controller.abort(); result = await running; } finally { process.env.PATH = PATH; }
  assert.equal(result.exitCode, null);
  assert.match(result.tail, /Stopped\.$/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await until(() => {
    try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
  });
});
