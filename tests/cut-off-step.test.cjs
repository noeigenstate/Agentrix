const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { validDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { appendRunSteps, createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { foldSteps, progressOf } = require('../electron/features/run-steps/run-steps.mjs');

const T = Date.now() + 60_000, options = { redact: value => value };
const up = (itemId, at, status, content, kind = 'command') => ({ type: 'item.upsert', itemId, at: T + at, kind, status, content });
const check = (id, at, status, extra) => up(id, at, status, { command: `node --test ${id}.test.cjs`, phrase: '运行测试', ...extra });
const read = (id, at, status) => up(id, at, status, { name: 'Read', path: `src/app/${id}.ts` }, 'tool');
const end = at => ({ type: 'run.end', at: T + at });
const statuses = events => foldSteps(events, options).steps.map(step => step.status);
const checksOf = (steps, live = false) => progressOf(steps, { live, failed: false }).counts.find(count => count.key === 'checks');
const step = (id, at, status, patch = {}) => ({ id, at: T + at, endedAt: status === 'running' ? null : T + at, act: 'read', phase: 'learn', status, count: 1, area: null,
  phrase: null, check: null, items: [], said: null, detail: null, ...patch });

function memory(t, runId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-off-step-'));
  initMemoryTestGit(dir);
  const db = openMemoryDb(path.join(dir, 'memory.db')), writer = createMemoryWriter(db, { spoolDir: null });
  t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  writer.createRun({ run_id: runId, title: 'Task', description: 'Brief', agent: 'claude', seat: 'frontend', requested_model: 'm', started_at: T });
  writer.confirmRun(runId, { at: T + 1, model: 'm' });
  return { db, view: () => createMemoryReader(db).runView(runId), finish: at => writer.finalizeRun({ run_id: runId, reason: 'exit', answer_text: 'Done.', ended_at: T + at }) };
}

test("a step cut off is interrupted, one its run's end cut off too, and its own end wins whenever it arrives", () => {
  assert.deepEqual(statuses([check('a', 1, 'interrupted', { exitCode: null }), check('b', 2, 'interrupted', { exitCode: 137 }), check('c', 3, 'failed', { exitCode: 1 }),
    check('d', 4, 'interrupted', { exitCode: 1, output: 'ℹ pass 1\nℹ fail 1' }), up('e', 5, 'interrupted', { changes: [] }, 'file-change')]),
  ['interrupted', 'interrupted', 'failed', 'failed', 'interrupted'], 'a real failure stays one');
  assert.deepEqual(statuses([read('a', 1, 'completed'), read('b', 2, 'interrupted')]), ['interrupted']);
  assert.deepEqual(statuses([read('a', 1, 'interrupted'), read('b', 2, 'failed')]), ['failed']);
  const bare = { ...up('h', 1, 'interrupted', {}), received: T + 9 }, filled = { ...check('h', 1, 'in-progress'), received: T + 1 };
  assert.deepEqual(statuses([bare, filled]), ['interrupted'], 'words that come late keep the cut');
  const running = check('z', 1, 'in-progress'), late = { ...check('z', 1, 'completed', { exitCode: 0 }), received: T + 9 };
  assert.deepEqual([statuses([running, end(5)]), statuses([running, end(5), late])], [['interrupted'], ['ok']]);
});

test("a check cut off earlier counts as not passed, one its run's end cut off as one with no result, as before", () => {
  const events = [check('a', 1, 'interrupted'), check('b', 2, 'in-progress'), check('c', 3, 'completed', { exitCode: 0 }), end(5)];
  assert.deepEqual(checksOf(foldSteps(events, options).steps), { key: 'checks', value: 3, failed: 1 });
});

test('a frame may name an interrupted step; an unknown state or a misplaced mark refuses it', () => {
  const frame = patch => ({ type: 'dispatch-steps', id: randomUUID(), at: T, steps: [step('s', 1, 'done'), step('x', 2, 'interrupted', patch)] });
  const checked = (patch, status = 'interrupted') => frame({ act: 'check', phase: 'check', status, check: { key: 'k', passed: null, failed: null, ...patch } });
  for (const good of [frame(), checked(), checked({ atEnd: true })]) assert.equal(validDispatch(good), true);
  for (const bad of [frame({ status: 'cancelled' }), frame({ endedAt: null }), checked({ atEnd: false }), checked({ atEnd: true }, 'ok'), checked({ other: true })]) {
    assert.equal(validDispatch(bad), false);
  }
});

test("storage keeps the state and its mark, reads a step left running at the run's end as interrupted until its end arrives, and refuses an unknown state", t => {
  const { db, view, finish } = memory(t, 'run-cut'), key = id => ({ act: 'check', phase: 'check', check: { key: id, passed: null, failed: null } });
  const old = [step('o1', 1, 'failed', key('o1')), step('o2', 2, 'done', key('o2'))], open = step('last', 9, 'running', key('last'));
  appendRunSteps(db, 'run-cut', [...old, step('cut', 3, 'interrupted', key('cut')), open]);
  assert.throws(() => appendRunSteps(db, 'run-cut', [step('bad', 4, 'cancelled')]), { code: 'memory.invalid_input' });
  finish(10);
  let shown = view();
  assert.deepEqual(shown.steps.slice(0, 2), old, 'steps saved earlier read as before');
  assert.deepEqual(shown.steps.slice(2).map(item => [item.status, item.check.atEnd, item.endedAt]), [['interrupted', undefined, T + 3], ['interrupted', true, T + 10]]);
  assert.deepEqual(shown.progress.counts, [{ key: 'checks', value: 4, failed: 2 }]);
  appendRunSteps(db, 'run-cut', [shown.steps[3]]);
  assert.deepEqual(view().steps[3], shown.steps[3], "the helper's own mark is stored");
  appendRunSteps(db, 'run-cut', [{ ...open, status: 'ok', endedAt: T + 9 }]);
  shown = view();
  assert.deepEqual([shown.state, shown.steps[3].status, shown.steps[3].endedAt], ['done', 'ok', T + 9]);
});

test('steps merged past the limit stay interrupted when one of them was', t => {
  const { db, view } = memory(t, 'run-merge');
  appendRunSteps(db, 'run-merge', [step('l0', 0, 'done'), step('l1', 1, 'interrupted'),
    ...Array.from({ length: 299 }, (_, index) => step(`c${index}`, 10 + index, 'ok', { act: 'run', phase: 'command' }))]);
  const { steps } = view();
  assert.deepEqual([steps.length, steps[0].count, steps[0].status], [300, 2, 'interrupted']);
});
