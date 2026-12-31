const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { assertLatency } = require('./helpers/latency-budget.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { appendRunSteps, createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { createMainMemory, registerMemoryIpc } = require('../electron/features/memory/ipc.cjs');
const { foldSteps, progressOf } = require('../electron/features/run-steps/run-steps.mjs');
const { stepRedactor } = require('../electron/features/run-steps/redact.cjs');

function location(t) {
  const base = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(base, 'agentrix-run-steps-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(dir)), base);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  initMemoryTestGit(dir);
  return { dir, filename: path.join(dir, 'memory.db') };
}

const T = Date.now() + 60_000;
const options = { redact: stepRedactor({ homes: ['/home/someone'], users: ['someone'] }) };
const upsert = (itemId, at, kind, status, content) => ({ type: 'item.upsert', itemId, at, kind, status, content });
const events = [
  upsert('r1', T + 1, 'tool', 'completed', { name: 'Read', input: { file_path: 'src/app/a.ts' } }),
  upsert('r2', T + 2, 'tool', 'completed', { name: 'Read', input: { file_path: 'src/app/b.ts' } }),
  upsert('e1', T + 3, 'file-change', 'completed', { changes: [{ path: 'src/app/a.ts' }] }),
  upsert('c1', T + 4, 'command', 'completed', { command: 'node --test tests/a.test.cjs', phrase: '运行测试', exitCode: 0, output: '# pass 3\n# fail 0\n' }),
];
const step = (id, at, act, phase, extra = {}) => ({ id, at, endedAt: at, act, phase, status: 'done', count: 1, area: null, phrase: null, check: null,
  items: [], said: null, detail: null, ...extra });

function startRun(db, runId, { started = T, confirm = true, agent = 'codex' } = {}) {
  const writer = createMemoryWriter(db, { spoolDir: null });
  writer.createRun({ run_id: runId, title: 'Add the member window', description: 'Brief', agent, seat: 'frontend', requested_model: 'model-a', started_at: started });
  if (confirm) writer.confirmRun(runId, { at: started + 1, model: 'model-b' });
  return writer;
}

test('steps written then read after reopening give the same steps and progress, and a replay is an update, not a new row', t => {
  const { filename } = location(t);
  const { steps } = foldSteps(events, options);
  const edited = { ...steps.at(-1), status: 'failed', check: { ...steps.at(-1).check, passed: 2, failed: 1 } }, expected = [...steps.slice(0, -1), edited];
  let db = openMemoryDb(filename);
  try {
    startRun(db, 'run-a');
    assert.deepEqual(appendRunSteps(db, 'run-a', steps), { revision: 1, current: 'check' });
    assert.deepEqual(appendRunSteps(db, 'run-a', steps), { revision: 1, current: 'check' }, 'an unchanged replay keeps the revision');
    assert.deepEqual(createMemoryWriter(db, { spoolDir: null }).appendRunSteps('run-a', [edited]), { revision: 2, current: 'check' });
    assert.equal(db.prepare("SELECT count(*) AS n FROM run_steps WHERE run_id='run-a'").get().n, steps.length);
  } finally { db.close(); }
  db = openMemoryDb(filename, { readOnly: true });
  try {
    const view = createMemoryReader(db).runView('run-a');
    assert.deepEqual(view.steps, expected);
    assert.deepEqual(view.progress, progressOf(expected, { live: true, failed: false, result: null }));
    assert.deepEqual([view.runId, view.seat, view.title, view.agent, view.model, view.state, view.revision, view.missing, view.result],
      ['run-a', 'frontend', 'Add the member window', 'codex', 'model-b', 'running', 2, null, null]);
    assert.deepEqual(view.steps.map(item => [item.id, item.act, item.count]), [['r1', 'read', 2], ['e1', 'edit', 1], ['c1', 'check', 1]]);
  } finally { db.close(); }
});

test('removed ids leave the run, and a database that cannot take a batch returns null while the role keeps going', t => {
  const { filename } = location(t);
  const db = openMemoryDb(filename);
  try {
    startRun(db, 'run-b');
    appendRunSteps(db, 'run-b', [step('a', T + 1, 'read', 'learn'), step('b', T + 2, 'say', null, { said: 'Starting' })]);
    assert.deepEqual(appendRunSteps(db, 'run-b', [], ['b']), { revision: 2, current: 'learn' });
    assert.deepEqual(createMemoryReader(db).runView('run-b').steps.map(item => item.id), ['a']);
    assert.throws(() => appendRunSteps(db, 'run-b', [{ ...step('c', T + 3, 'read', 'learn'), act: 'unknown' }]), { code: 'memory.invalid_input' });
  } finally { db.close(); }
  assert.equal(appendRunSteps(db, 'run-b', [step('d', T + 4, 'read', 'learn')]), null, 'a closed database');
  assert.equal(createMemoryWriter(null, { spoolDir: null }).appendRunSteps('run-b', [step('d', T + 4, 'read', 'learn')]), null);
});

test('past 300 steps the earliest neighbouring learn steps merge into one; with none left the earliest go and are counted', t => {
  const { filename } = location(t);
  const db = openMemoryDb(filename);
  try {
    startRun(db, 'run-c');
    const learn = Array.from({ length: 20 }, (_, index) => step('l' + index, T + index, 'read', 'learn', { area: 'area' + index, items: ['f' + index + '.ts'] }));
    const runs = Array.from({ length: 285 }, (_, index) => step('c' + index, T + 100 + index, 'run', 'command', { status: 'ok', phrase: '运行命令' }));
    appendRunSteps(db, 'run-c', [...learn, ...runs]);
    let view = createMemoryReader(db).runView('run-c');
    assert.equal(view.steps.length, 300);
    assert.deepEqual([view.steps[0].id, view.steps[0].count, view.steps[0].area, view.steps[0].items.length, view.steps[1].id], ['l0', 6, null, 6, 'l6']);
    appendRunSteps(db, 'run-c', [step('c285', T + 900, 'run', 'command', { status: 'ok' })]);
    view = createMemoryReader(db).runView('run-c');
    assert.deepEqual([view.steps.length, view.steps[0].count, view.steps[1].id, view.omitted], [300, 7, 'l7', 0]);

    startRun(db, 'run-d');
    appendRunSteps(db, 'run-d', Array.from({ length: 302 }, (_, index) => step('x' + index, T + index, 'run', 'command', { status: 'ok' })));
    view = createMemoryReader(db).runView('run-d');
    assert.deepEqual([view.steps.length, view.steps[0].id, view.omitted], [300, 'x2', 2]);
  } finally { db.close(); }
});

test('boundRunSteps skips running steps when merging learn steps and evicting, while still capping total steps at 300', t => {
  const { filename } = location(t);
  const db = openMemoryDb(filename);
  try {
    startRun(db, 'run-skip-merge');
    const learn = [
      step('l0', T, 'read', 'learn', { area: 'a', items: ['0.ts'] }),
      step('l1', T + 1, 'read', 'learn', { status: 'running', endedAt: null, area: 'a', items: ['1.ts'] }),
      step('l2', T + 2, 'read', 'learn', { area: 'b', items: ['2.ts'] }),
      step('l3', T + 3, 'read', 'learn', { area: 'c', items: ['3.ts'] }),
    ];
    const runs = Array.from({ length: 298 }, (_, i) => step('c' + i, T + 10 + i, 'run', 'command', { status: 'ok' }));
    appendRunSteps(db, 'run-skip-merge', [...learn, ...runs]);
    let view = createMemoryReader(db).runView('run-skip-merge');
    assert.equal(view.steps.length, 300);
    assert.deepEqual(view.steps.slice(0, 3).map(item => [item.id, item.status, item.count]), [['l1', 'running', 1], ['l2', 'done', 2], ['c0', 'ok', 1]]);
    assert.equal(view.omitted, 1, 'l2+l3 merged by 1 and earliest finished l0 evicted, leaving running l1 intact');

    startRun(db, 'run-skip-evict');
    const active = step('cmd-live', T, 'run', 'command', { status: 'running', endedAt: null });
    const finished = Array.from({ length: 305 }, (_, i) => step('f' + i, T + 1 + i, 'run', 'command', { status: 'ok' }));
    appendRunSteps(db, 'run-skip-evict', [active, ...finished]);
    view = createMemoryReader(db).runView('run-skip-evict');
    assert.equal(view.steps.length, 300);
    assert.equal(view.steps[0].id, 'cmd-live');
    assert.equal(view.steps[0].status, 'running');
    assert.equal(view.steps[1].id, 'f6');
    assert.equal(view.omitted, 6);

    // Even when running steps alone exceed 300, total stored steps never exceed 300.
    startRun(db, 'run-all-running');
    const allRunning = Array.from({ length: 303 }, (_, i) => step('r' + i, T + i, 'run', 'command', { status: 'running', endedAt: null }));
    const first = appendRunSteps(db, 'run-all-running', allRunning);
    view = createMemoryReader(db).runView('run-all-running');
    assert.equal(view.steps.length, 300);
    assert.equal(view.omitted, 3);
    // Re-updating an already evicted step does not churn writes, bump revision or recount omitted.
    const repeat = appendRunSteps(db, 'run-all-running', [{ ...allRunning[0], detail: 'updated after eviction' }]);
    const viewAfter = createMemoryReader(db).runView('run-all-running');
    assert.deepEqual([repeat.revision, viewAfter.omitted, viewAfter.steps.some(item => item.id === 'r0')], [first.revision, 3, false]);

    // Finished eviction follows earliest endedAt, matching run-steps.mjs.
    startRun(db, 'run-evict-order');
    const slowEarly = step('slow', T, 'run', 'command', { status: 'ok', endedAt: T + 9000 });
    const fastLater = Array.from({ length: 300 }, (_, i) => step('fast' + i, T + 10 + i, 'run', 'command', { status: 'ok', endedAt: T + 10 + i }));
    appendRunSteps(db, 'run-evict-order', [slowEarly, ...fastLater]);
    view = createMemoryReader(db).runView('run-evict-order');
    assert.deepEqual([view.steps.length, view.steps[0].id, view.steps[1].id, view.omitted], [300, 'slow', 'fast1', 1]);
  } finally { db.close(); }
});

test('runView shows leftover running steps as interrupted at the run end time once the run has ended', t => {
  const { filename } = location(t);
  const db = openMemoryDb(filename);
  try {
    const writer = startRun(db, 'run-settle');
    const doneStep = step('s1', T + 1, 'read', 'learn', { endedAt: T + 2 });
    const runningCmd = step('s2', T + 3, 'run', 'command', { status: 'running', endedAt: null });
    const skewedCmd = step('s3', T + 100, 'run', 'command', { status: 'running', endedAt: null });
    appendRunSteps(db, 'run-settle', [doneStep, runningCmd, skewedCmd]);
    const liveView = createMemoryReader(db).runView('run-settle');
    assert.deepEqual(liveView.steps.map(item => [item.id, item.status, item.endedAt]), [
      ['s1', 'done', T + 2], ['s2', 'running', null], ['s3', 'running', null],
    ]);

    writer.finalizeRun({ run_id: 'run-settle', reason: 'exit', answer_text: 'Done.', ended_at: T + 50 });
    const endedView = createMemoryReader(db).runView('run-settle');
    assert.deepEqual(endedView.steps.map(item => [item.id, item.status, item.endedAt]), [
      ['s1', 'done', T + 2], ['s2', 'interrupted', T + 50], ['s3', 'interrupted', T + 100],
    ]);
  } finally { db.close(); }
});

test('the narrow read gives the state runView gives for starting, running, waiting, ask-step and ended runs, without its steps', t => {
  const { filename } = location(t);
  let db = openMemoryDb(filename);
  const ask = step('ask', T + 5, 'ask', null, { status: 'running', endedAt: null });
  const runs = { starting: 'starting', running: 'running', waiting: 'waiting', asking: 'waiting', asked: 'running', done: 'done', stopped: 'stopped', failed: 'failed' };
  const compare = expected => {
    const reader = createMemoryReader(db);
    for (const [id, state] of Object.entries(expected)) assert.deepEqual([reader.runState(id), reader.runView(id).state], [{ state }, state], id);
    assert.deepEqual([reader.runState('no-such-run'), reader.runState(null)], [null, null]);
  };
  try {
    for (const id of Object.keys(runs)) startRun(db, id, { confirm: id !== 'starting' });
    for (const id of ['starting', 'waiting', 'done']) db.prepare("UPDATE tasks SET status='waiting' WHERE id=(SELECT task_id FROM runs WHERE id=?)").run(id);
    for (const id of ['asking', 'stopped']) appendRunSteps(db, id, [ask]);
    appendRunSteps(db, 'asked', [{ ...ask, status: 'done', endedAt: T + 6 }]);
    const writer = createMemoryWriter(db, { spoolDir: null });
    for (const [id, reason] of [['done', 'exit'], ['stopped', 'killed'], ['failed', 'error']]) {
      writer.finalizeRun({ run_id: id, reason, answer_text: 'Done.', ended_at: T + 10 });
    }
    compare(runs);
    db.exec('DROP TABLE run_steps; DROP TABLE run_step_heads; DROP TABLE run_steps_since');
  } finally { db.close(); }
  db = openMemoryDb(filename, { readOnly: true });
  try { compare({ ...runs, asking: 'running' }); } finally { db.close(); }
});

test('a finished run counts edits and checks from its handback records; old, unstarted and unknown runs say why they have no steps', t => {
  const { filename } = location(t);
  const db = openMemoryDb(filename);
  try {
    const writer = startRun(db, 'run-e');
    appendRunSteps(db, 'run-e', foldSteps(events, options).steps);
    writer.finalizeRun({ run_id: 'run-e', reason: 'exit', answer_text: 'Done: the window opens.', ended_at: T + 10,
      change: { change_kind: 'worker_diff', attribution_confidence: 'proven', files: [{ file_path: 'src/app/a.ts', op: 'M' }, { file_path: 'src/app/c.ts', op: 'A' }] },
      checks: [{ command: 'node --test tests/a.test.cjs', status: 'pass' }, { command: 'npx tsc --noEmit', status: 'fail' }] });
    const done = createMemoryReader(db).runView('run-e');
    assert.deepEqual([done.state, done.report, done.endedAt, done.missing, done.progress.current], ['done', 'Done: the window opens.', T + 10, null, null]);
    assert.deepEqual(done.result, { edited: 2, checks: { passed: 1, failed: 1 } });
    assert.deepEqual(done.progress.counts.slice(0, 2), [{ key: 'edited', value: 2, failed: 0 }, { key: 'checks', value: 2, failed: 1 }]);
    assert.ok(done.progress.phases.every(mark => mark.state === 'passed'));

    const since = db.prepare('SELECT at FROM run_steps_since').get().at;
    startRun(db, 'run-old', { started: since - 60_000 });
    startRun(db, 'run-waiting', { confirm: false });
    const failed = startRun(db, 'run-failed');
    failed.finalizeRun({ run_id: 'run-failed', reason: 'error', end_detail: 'credits_required', exit_code: 1, ended_at: T + 20 });
    const reader = createMemoryReader(db);
    assert.equal(reader.runView('run-old').missing, 'not-kept');
    assert.deepEqual([reader.runView('run-waiting').missing, reader.runView('run-waiting').state], ['not-started', 'starting']);
    assert.deepEqual([reader.runView('run-failed').state, reader.runView('run-failed').failure, reader.runView('run-failed').missing],
      ['failed', { reason: 'error', detail: 'credits_required', exitCode: 1 }, null]);
    assert.equal(reader.runView('no-such-run'), null);
  } finally { db.close(); }
});

test('a database from before steps were kept reads as not kept, then gains the tables in place on the next writable open', t => {
  const { filename } = location(t);
  let db = openMemoryDb(filename);
  startRun(db, 'run-before', { started: Date.now() - 1000 });
  db.exec('DROP TABLE run_steps; DROP TABLE run_step_heads; DROP TABLE run_steps_since');
  db.close();
  db = openMemoryDb(filename, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='run_steps'").get(), undefined);
    assert.deepEqual([createMemoryReader(db).runView('run-before').missing, createMemoryReader(db).runView('run-before').steps], ['not-kept', []]);
  } finally { db.close(); }
  db = openMemoryDb(filename);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
    assert.equal(createMemoryReader(db).runView('run-before').missing, 'not-kept');
    startRun(db, 'run-after', { started: Date.now() + 1000 });
    assert.deepEqual(appendRunSteps(db, 'run-after', [step('a', T, 'read', 'learn')]), { revision: 1, current: 'learn' });
    assert.equal(createMemoryReader(db).runView('run-after').steps.length, 1);
  } finally { db.close(); }
});

test('existing steps stay readable and gain a nullable memory column on the next writable open', t => {
  const { filename } = location(t);
  const old = step('old', T, 'tool', 'command');
  const next = step('next', T + 1, 'tool', 'command', { memory: { call: 'recall', key: 'release-notes' } });
  let db = openMemoryDb(filename);
  try {
    startRun(db, 'run-upgrade');
    appendRunSteps(db, 'run-upgrade', [old]);
    db.exec('ALTER TABLE run_steps DROP COLUMN memory_json');
  } finally { db.close(); }
  const column = db => db.prepare("SELECT name, [notnull] FROM pragma_table_info('run_steps') WHERE name='memory_json'").get();
  db = openMemoryDb(filename, { readOnly: true });
  try {
    assert.equal(column(db), undefined);
    assert.deepEqual(createMemoryReader(db).runView('run-upgrade').steps, [old]);
  } finally { db.close(); }
  db = openMemoryDb(filename);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
    assert.equal(column(db)?.notnull, 0);
    assert.deepEqual(appendRunSteps(db, 'run-upgrade', [next]), { revision: 2, current: 'command' });
  } finally { db.close(); }
  db = openMemoryDb(filename);
  try {
    assert.deepEqual(createMemoryReader(db).runView('run-upgrade').steps, [old, next]);
    assert.equal(db.prepare("SELECT memory_json FROM run_steps WHERE id='old'").get().memory_json, null);
  } finally { db.close(); }
});

test('step batches stay within the measured write budget', t => {
  const { filename } = location(t);
  const db = openMemoryDb(filename, { waitForLock: false });
  try {
    startRun(db, 'run-f');
    const durations = [];
    for (let batch = 0; batch < 40; batch++) {
      const steps = Array.from({ length: 10 }, (_, index) => {
        const at = T + batch * 10 + index;
        return index % 3 ? step('s' + at, at, 'read', 'learn', { area: 'a' + index, items: ['f' + at + '.ts'] })
          : step('s' + at, at, 'check', 'check', { status: 'ok', phrase: '运行测试', check: { key: '运行测试 a.test.cjs', passed: 3, failed: 0 } });
      });
      const before = performance.now();
      assert.ok(appendRunSteps(db, 'run-f', steps));
      durations.push(performance.now() - before);
    }
    const p95 = durations.sort((a, b) => a - b)[Math.ceil(durations.length * 0.95) - 1];
    assertLatency(t, '40 batches of 10 steps up to and past the 300-step limit, P95', p95, 25);
    assert.equal(db.prepare("SELECT count(*) AS n FROM run_steps WHERE run_id='run-f'").get().n, 300);
  } finally { db.close(); }
});

test('the window reads a run through the main memory host; an SSH project answers that its steps stay remote', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-run-view-')), cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  const memory = createMainMemory({ userData: root, report: () => {} });
  t.after(async () => { await memory.flush(); fs.rmSync(root, { recursive: true, force: true }); });
  const db = openMemoryDb(path.join(cwd, '.git', 'agentrix', 'memory.db'));
  try {
    startRun(db, 'run-g');
    appendRunSteps(db, 'run-g', [step('a', T, 'read', 'learn')]);
  } finally { db.close(); }
  const projects = { local: { id: 'local', kind: 'local', path: cwd }, remote: { id: 'remote', kind: 'ssh', path: '/work', ssh: { host: 'host' } } };
  const handlers = {};
  registerMemoryIpc({ handle: (channel, fn) => { handlers[channel] = fn; }, findProject: id => projects[id], openProjectMemory: memory.openProjectMemory });
  const read = handlers['memory:run-view'];
  assert.deepEqual((await read('local', 'run-g')).steps.map(item => item.id), ['a']);
  assert.equal(await read('local', 'no-such-run'), null);
  assert.equal(await read('local', '../bad id'), null);
  assert.deepEqual(await read('remote', 'run-h'), { runId: 'run-h', missing: 'remote' });

  // Main memory forwards optional removed ids to the worker thread, including removed-only batches.
  assert.ok(await memory.appendRunSteps('run-g', [step('b', T + 1, 'run', 'command', { status: 'running', endedAt: null })], { project: projects.local, cwd }));
  assert.deepEqual((await read('local', 'run-g')).steps.map(item => item.id), ['a', 'b']);
  assert.ok(await memory.appendRunSteps('run-g', [], { project: projects.local, cwd, removed: ['b'] }));
  assert.deepEqual((await read('local', 'run-g')).steps.map(item => item.id), ['a']);
});
