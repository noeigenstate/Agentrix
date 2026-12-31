const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { ended, running } = require('./helpers/dispatch-events.cjs');
const { openDispatchMemory, startMemoryRun, settleDetachedMemory } = require('../electron/features/agents/dispatch-memory.cjs');
const { bindRoleConversation, leadRunRegistry } = require('../electron/features/agents/lead-runs.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { createRoleArtifacts } = require('../integration/role-artifacts.cjs');

const SECRET = 'hunter2-do-not-show';
const LAST_LINE = 'Look at these files first, trust nothing unproven, go on instead of starting over.';
const step = (n, act, extra = {}) => ({ id: 's' + n, at: Date.now() + n, endedAt: Date.now() + n, act, phase: act === 'edit' ? 'edit' : 'command',
  status: 'done', count: 1, area: null, phrase: null, check: null, items: [], said: null, detail: null, ...extra });
const STEPS = [step(0, 'edit', { items: ['first.js'] }), step(1, 'edit', { items: ['a.js'] }), step(2, 'run', { status: 'ok', detail: 'npm ci' }),
  step(3, 'run', { status: 'failed', detail: `deploy --password ${SECRET} ` + 'x'.repeat(200) }),
  step(4, 'edit', { items: ['gone.js'] }), step(5, 'run', { status: 'running', endedAt: null, detail: 'node build.js' })];

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-handover-'))), cwd = path.join(root, 'project');
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  initMemoryTestGit(cwd);
  const env = dispatchEnvironment();
  // Every use opens the records again, as each helper and each app start does.
  const use = work => { const memory = openDispatchMemory(cwd, { env }); try { return work(memory); } finally { memory.close(); } };
  const start = (taskId, options = {}) => {
    const id = randomUUID(), run = startMemoryRun({ id, env, head: null, brief: Buffer.from('Build it'), fingerprint: () => null, openMemory: openDispatchMemory,
      options: { cwd, title: 'Build it', role: 'exec', agent: 'claude', allow: ['src/**'], taskId, ...options } });
    run.memory.close();
    return { id, taskId: run.taskId, context: run.memoryContext, section: run.memoryContext.split(/\n\n/).find(part => part.startsWith('## Prior attempt')) ?? '' };
  };
  const write = (file, at = Date.now()) => { fs.writeFileSync(path.join(cwd, file), 'x'); fs.utimesSync(path.join(cwd, file), new Date(at), new Date(at)); };
  const work = run => use(({ writer }) => {
    writer.confirmRun(run.id, { model: 'fixture' });
    writer.appendRunSteps(run.id, STEPS);
    writer.updateMyTask({ run_id: run.id, task_id: run.taskId }, { status: 'running', note: `Half done, token=${SECRET}` });
  });
  const finish = (run, input) => use(({ writer }) => writer.finalizeRun({ run_id: run.id, ...input }));
  return { root, cwd, env, use, start, write, work, finish };
}

test('a run cut off by a restart is told to the next run on its task, in at most 500 bytes and without its secrets', t => {
  for (const small of [false, true]) {
    const f = fixture(t);
    f.write('src/old.js', Date.now() - 60_000);
    const first = f.start(undefined, { small });
    assert.equal(first.section, '');
    f.work(first);
    f.write('src/a.js');
    f.write('outside.js');
    settleDetachedMemory({ id: first.id, cwd: f.cwd }, 'restart-interrupted', f.env, assert.fail);
    // A start that never came up did nothing, so it does not hide the run before it.
    f.finish(f.start(first.taskId), { reason: 'unconfirmed' });
    const next = f.start(first.taskId, { small });
    assert.ok(Buffer.byteLength(next.section) <= 500, next.section);
    assert.ok(Buffer.byteLength(next.context) <= (small ? 1536 : 4096));
    assert.match(next.section, /cut off by a restart/);
    assert.match(next.section, /node build\.js \(interrupted\)$/m);
    assert.match(next.section, /^- It may have changed: src\/a\.js$/m);
    assert.ok(next.section.endsWith(LAST_LINE));
    assert.doesNotMatch(next.context, new RegExp(SECRET));
  }
});

test('files the records prove are named without doubt, only while they exist, and long lists stay in the 500 bytes', t => {
  const f = fixture(t), run = f.start(), names = Array.from({ length: 30 }, (_, n) => `src/part-${String(n).padStart(2, '0')}.js`);
  f.work(run);
  names.forEach(name => f.write(name));
  f.finish(run, { reason: 'killed', stopped_by: 'owner', end_detail: `password: ${SECRET} ` + '长'.repeat(200), run_changed_files: [names[0], 'src/shared.js'],
    change: { change_kind: 'worker_diff', attribution_confidence: 'proven', files: [...names, 'src/gone.js'].map(file_path => ({ file_path, op: 'M', in_scope: true })) } });
  const { section } = f.start(run.taskId);
  assert.ok(Buffer.byteLength(section) <= 500, section);
  assert.match(section, /stopped by the owner/);
  assert.match(section, /^- It changed: src\/part-00\.js, .*\(\+\d+ more\)$/m);
  assert.doesNotMatch(section, new RegExp(`gone\\.js,|shared\\.js|may have|${SECRET}`));
  assert.ok(section.endsWith(LAST_LINE));
});

test('nothing is added after a normal handback, nor after a run the records know nothing of', t => {
  const f = fixture(t), run = f.start();
  f.work(run);
  f.write('src/a.js');
  f.finish(run, { reason: 'killed' });
  const second = f.start(run.taskId);
  assert.match(second.section, /: stopped$/m);
  f.work(second);
  f.finish(second, { reason: 'exit', answer: 'Done', answer_source: 'finish-role' });
  const third = f.start(run.taskId, { allow: ['docs/**'] });
  assert.equal(third.section, '');
  f.use(({ writer }) => writer.confirmRun(third.id, { model: 'fixture' }));
  f.finish(third, { reason: 'error' });
  assert.equal(f.start(run.taskId).section, '');
});

test('a tight brief keeps the owner’s rules and every locked entry, and the section is whole or absent', t => {
  const f = fixture(t), owner = (action, nonce) => ({ kind: 'owner', evidence: `ipc:memory:${action}:${nonce}` });
  const lock = nonce => f.use(({ writer }) => {
    const { entry_id } = writer.proposeEntry({ kind: 'orchestrator', agent: 'claude', model: 'opus' }, { kind: 'constraint', title: 'Red line ' + nonce,
      key: 'red-' + nonce, rule: 'Keep it pure. '.repeat(20), paths: ['src/**'] });
    writer.confirmEntry(owner('entry-confirm', nonce), { entry_id });
    writer.lockEntry(owner('entry-lock', nonce), { entry_id });
  });
  f.use(({ writer }) => writer.confirmRule(owner('rule-confirm', 'r'), { title: 'Keep rules', body: 'Never drop this. '.repeat(35), scope: 'project' }));
  const run = f.start();
  f.work(run);
  f.write('src/a.js');
  f.finish(run, { reason: 'killed' });
  const again = small => { const next = f.start(run.taskId, { small }); f.finish(next, { reason: 'unconfirmed' }); return next; };
  const tight = again(true);
  assert.match(tight.context, /Never drop this/);
  assert.ok(Buffer.byteLength(tight.context) <= 1536, `${Buffer.byteLength(tight.context)}`);
  assert.ok(!tight.section || tight.section.endsWith('instead of starting over.'));
  assert.ok(again(false).section.endsWith(LAST_LINE));
  for (let n = 0; n < 14; n++) lock('n' + n);
  const locked = again(false);
  assert.equal(locked.context.match(/^- LOCKED 已锁定 /gm).length, 14);
  assert.ok(!locked.section || Buffer.byteLength(locked.context) <= 4096);
});

// The lead's pane and its tools, opened anew for every call as after a restart. A run is in the signed manifest unless only the records hold it.
async function leadOf(f) {
  const bootstrap = path.join(fs.mkdtempSync(path.join(f.root, 'runtime-')), 'pane.json'), ends = new Map();
  fs.writeFileSync(bootstrap, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath: f.cwd, sessionKey: randomUUID(),
    pipeName: 'x' }), { mode: 0o600 });
  const channel = bindRoleConversation(bootstrap, 'claude', randomUUID());
  const engine = async (args, { onEvent, onTiming }) => {
    for (const id of args.slice(1, args.indexOf('--cwd'))) {
      onTiming({ id, startedAt: Date.now() - 1000, ...(ends.has(id) && { endedAt: Date.now() }) });
      onEvent(ends.has(id) ? ended(id, ends.get(id)) : running(id));
    }
  };
  return { channel, end: (id, reason) => ends.set(id, reason),
    read: id => createRoleTools({ cwd: f.cwd, env: { ...f.env, AGENTRIX_BOOTSTRAP: bootstrap }, tempRoot: f.root, engine }).tools.role_result({ id }),
    async list(run) {
      const artifacts = await createRoleArtifacts(f.root), out = path.join(artifacts.folder, 'answer.md');
      await leadRunRegistry(bootstrap, f.root, new Map(), Date.now).save([{ id: run.id, seat: 'developer', title: 'Build it', cwd: f.cwd, out, artifacts,
        agent: 'claude', allow: ['src/**'], readOnly: false, calledAt: Date.now(), observedStartAt: Date.now() }]);
      return (source, answer) => fs.writeFileSync(path.join(artifacts.folder, 'result.json'), JSON.stringify({ format: 'agentrix.role-result', version: 1,
        runId: run.id, source, answer, needsDecision: null, needsApproval: [], findings: [], calls: source === 'finish-role' ? 1 : 0, at: Date.now() }), { mode: 0o600 });
    } };
}

test('role_result shows the lead what a running and a stopped run did, and adds nothing to a handback', async t => {
  const f = fixture(t), lead = await leadOf(f), run = f.start(), result = await lead.list(run);
  f.work(run);
  f.write('src/a.js');
  const live = await lead.read(run.id);
  assert.deepEqual([live.state, live.answer], ['running', null]);
  assert.deepEqual(live.trail.steps.map(row => row.state), ['done', 'ok', 'failed', 'done', 'running']);
  assert.deepEqual([live.trail.steps[0].what, live.trail.steps[4].what], ['edit a.js', 'run node build.js']);
  assert.match(live.trail.progress, /^Half done/);
  assert.deepEqual([live.trail.changedFiles, live.trail.mayHaveChanged], [undefined, ['src/a.js']]);
  assert.doesNotMatch(JSON.stringify(live), new RegExp(SECRET));

  lead.end(run.id, 'killed');
  result('final-text', '');
  f.finish(run, { reason: 'killed' });
  const stopped = await lead.read(run.id);
  assert.deepEqual([stopped.reason, stopped.trail.steps.at(-1).state], ['killed', 'interrupted']);

  // The records may close after the handback: the handback alone decides.
  const handed = f.start(), answer = await lead.list(handed);
  f.work(handed);
  lead.end(handed.id, 'exit');
  answer('finish-role', 'Done');
  const done = await lead.read(handed.id);
  assert.deepEqual([done.answer, 'trail' in done], ['Done', false]);
});

test('role_result shows it for a run only the project records still hold after a restart', async t => {
  const f = fixture(t), lead = await leadOf(f), run = f.start();
  f.work(run);
  f.use(({ db }) => db.prepare('UPDATE runs SET lead_id=? WHERE id=?').run(lead.channel.id, run.id));
  assert.equal((await lead.read(run.id)).trail.steps.at(-1).state, 'running');
  settleDetachedMemory({ id: run.id, cwd: f.cwd }, 'lost', f.env, assert.fail);
  const lost = await lead.read(run.id);
  assert.deepEqual([lost.reason, lost.trail.steps.length, lost.trail.steps.at(-1).state], ['lost', 5, 'interrupted']);
});
