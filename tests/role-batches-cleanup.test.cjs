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
  assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0), { code: 'ESRCH' });
});
