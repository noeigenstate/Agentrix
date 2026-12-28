require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const seats = require('../electron/features/agents/call-seat.cjs');
const { isNoticeText, leadRunRegistry, roleEndText } = require('../electron/features/agents/lead-runs.cjs');
const { projectTeam } = require('../electron/features/team/team.cjs');
const { argumentsOf, detachedRuns, run: dispatch } = require('../integration/dispatch.cjs');
const { bindRoleArtifacts, createRoleArtifacts } = require('../integration/role-artifacts.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { started, running, ended } = require('./helpers/dispatch-events.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');

// One lead conversation per name; lead() again reopens it. A started role runs until its id is in `finished`; with `real`, until its receipt says so.
function fixture(t, { git = true, real = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-overlap-'))), cwd = path.join(root, 'project');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(cwd, { mode: 0o700 });
  if (git) initMemoryTestGit(cwd);
  const launches = [], finished = new Set(), waits = [], bootstraps = {}, stores = new Map();
  const lead = (name, { legacy = false } = {}) => {
    const bootstrap = path.join(root, name + '.json');
    const write = (suffix, text) => fs.existsSync(bootstrap + suffix) || fs.writeFileSync(bootstrap + suffix, text, { mode: 0o600 });
    write('', JSON.stringify({ projectId: name, projectPath: cwd, sessionKey: randomUUID() }));
    write('.mode', 'conductor\n');
    bootstraps[name] = bootstrap;
    write('.seats', seats.writeSeatMap(Object.fromEntries(['developer', 'frontend', 'reviewer'].map(id => [id, { model: 'sonnet', effort: 'low' }]))));
    const env = { AGENTRIX_BOOTSTRAP: bootstrap };
    return createRoleTools({ cwd, env, tempRoot: root, projectFacts: () => '', engine: async (args, deps) => {
      const { onEvent, beforeLaunch } = deps;
      if (args[0] === 'wait') {
        if (real) return dispatch(args, { ...deps, stdout: null });
        await waits.shift();
        // As the engine: without the folder or the store there is no way to the receipts.
        if (!deps.store && !fs.existsSync(args[args.indexOf('--cwd') + 1])) return;
        return args.slice(1, args.indexOf('--cwd')).forEach(id => onEvent(finished.has(id) ? ended(id) : running(id)));
      }
      if (args[0] === 'stop') return;
      const options = argumentsOf(args, env);
      launches.push(options.title);
      const id = randomUUID(), store = detachedRuns(options.cwd, true);
      stores.set(id, store);
      if (!git) t.after(() => fs.rmSync(path.dirname(store.directory), { recursive: true, force: true }));
      if (real) store.create({ id, argv: args, cwd: options.cwd, out: options.out, createdAt: Date.now() });
      if (!legacy) await beforeLaunch(id, options, store);
      onEvent({ ...started(id, options.agent), ...(options.taskId && { taskId: options.taskId }) });
    } }).tools;
  };
  return { root, cwd, lead, launches, finished, waits, bootstraps, stores };
}
const task = (seat, title, allow, extra) => ({ seat, title, brief: title, ...(allow ? { allow: [allow] } : { readOnly: true }), ...extra });

test('a writer whose files overlap a running writer of any seat is refused until that one ends; a reader never is', async t => {
  const f = fixture(t), tools = f.lead('pane');
  const first = await tools.start_role(task('developer', 'First', 'src/**'));
  await assert.rejects(tools.start_role(task('frontend', 'Second', 'src/a.js')), error => {
    assert.ok(error.message.includes(`developer "First" (run ${first.id}, paths: src/a.js)`), error.message);
    assert.match(error.message, /Wait .*split the files/);
    assert.doesNotMatch(error.message, /seat/i);
    return true;
  });
  await tools.start_role(task('reviewer', 'Read', null));
  await tools.start_role(task('frontend', 'Apart', 'docs/a.md'));
  f.finished.add(first.id);
  await tools.start_role(task('frontend', 'Again', 'src/a.js'));
  assert.deepEqual(f.launches, ['First', 'Read', 'Apart', 'Again']);
});

test('a pattern of a role in a subfolder counts from that folder and from the repository root', async t => {
  for (const [first, second] of [[['', 'src/a.js'], ['src', 'src/a.js']], [['src', 'src/a.js'], ['', 'src/*.js']], [['src', 'a.js'], ['', 'src/a.js']]]) {
    const f = fixture(t), tools = f.lead('pane'), at = ([folder, allow], seat) => task(seat, allow, allow, { cwd: path.join(f.cwd, folder) });
    fs.mkdirSync(path.join(f.cwd, 'src'));
    await tools.start_role(at(first, 'developer'));
    await assert.rejects(tools.start_role(at(second, 'frontend')), /paths: .*src\/(a|\*)\.js/, `${first} vs ${second}`);
    await tools.start_role(at(['src', 'b.js'], 'frontend'));
  }
});

test('a finished role whose folder was deleted is read as ended and no longer blocks its files', async t => {
  const f = fixture(t), tools = f.lead('pane'), folder = path.join(f.cwd, 'part');
  fs.mkdirSync(folder);
  const first = await tools.start_role(task('developer', 'First', 'x.js', { cwd: folder }));
  f.finished.add(first.id);
  fs.rmSync(folder, { recursive: true });
  await tools.start_role(task('frontend', 'Second', 'part/**'));
  assert.equal((await tools.roles_status()).roles.find(run => run.id === first.id).state, 'ended');
});

test('outside Git a role whose folder is removed while it runs is read from its own receipt, also after the conversation is reopened', async t => {
  const f = fixture(t, { git: false, real: true }), link = path.join(f.cwd, 'link'), state = async (tools, id) => {
    const { state, reason } = (await tools.roles_status()).roles.find(run => run.id === id);
    return [state, reason];
  };
  fs.mkdirSync(path.join(f.cwd, 'real'));
  const start = async (seat, title, options) => {
    fs.symlinkSync(path.join(f.cwd, 'real'), link, 'junction');
    const { id } = await f.lead('pane', options).start_role(task(seat, title, title + '.js', { cwd: link }));
    fs.unlinkSync(link);
    return id;
  };
  const first = await start('developer', 'first'), second = await start('frontend', 'second');
  const tools = f.lead('pane');
  assert.deepEqual([await state(tools, first), await state(tools, second)], [['running', undefined], ['running', undefined]]);
  await assert.rejects(tools.start_role(task('reviewer', 'Same file', 'real/first.js')), /developer "first" .*paths: real\/first\.js/);
  const at = Date.now();
  await f.stores.get(first).update(first, { settled: true, exitCode: 0, endedAt: at, ended: ended(first) });
  fs.rmSync(f.stores.get(second).file(second));
  const reopened = f.lead('pane');
  assert.deepEqual([await state(reopened, first), await state(reopened, second)], [['ended', 'exit'], ['ended', 'lost']]);
  const legacy = await start('developer', 'legacy', { legacy: true });
  assert.deepEqual(await state(f.lead('pane'), legacy), ['running', undefined], 'a run saved without its receipt folder is not lost with its own folder');
});

test('roles_status lists a role that started and ended while it was still reading', async t => {
  const f = fixture(t), tools = f.lead('pane'), slow = Promise.withResolvers();
  await tools.start_role(task('developer', 'Long', 'a.js'));
  f.waits.push(slow.promise);
  const reading = tools.roles_status();
  const quick = await tools.start_role(task('reviewer', 'Quick', null));
  f.finished.add(quick.id);
  await tools.wait_roles({ ids: [quick.id] });
  slow.resolve();
  const { roles, earlierEnded } = await reading;
  assert.deepEqual([roles.map(run => run.title), earlierEnded], [['Long', 'Quick'], 0]);
});

test('a run the owner called directly only adds a warning, though it declares every file', async t => {
  const f = fixture(t), tools = f.lead('pane'), id = randomUUID();
  const artifacts = await createRoleArtifacts(f.root), at = Date.now();
  await bindRoleArtifacts(artifacts, { runId: id, project: f.cwd, cwd: f.cwd });
  await leadRunRegistry(f.bootstraps.pane, f.root, new Map(), Date.now).save([{ id, seat: 'frontend', title: 'Owner asks', agent: 'claude', allow: ['**'], readOnly: false,
    cwd: f.cwd, artifacts, out: path.join(artifacts.folder, 'answer.md'), origin: 'owner', ownerMessageId: randomUUID(), calledAt: at, observedStartAt: at }]);
  const started = await tools.start_role(task('developer', 'Writer', 'a.js'));
  assert.ok(started.warning.includes(`frontend "Owner asks" (run ${id}, paths: a.js)`), started.warning);
  await assert.rejects(tools.start_role(task('reviewer', 'Third', 'a.js')), error => error.message.includes('"Writer"') && !error.message.includes('Owner asks'));
});

test('writers started in one call are checked against each other', async t => {
  const { started: ran, failed } = await fixture(t).lead('pane').start_roles({ roles: [task('developer', 'One', 'a.js'), task('frontend', 'Two', '*.js'), task('frontend', 'Three', 'b.md')] });
  assert.deepEqual([ran.map(run => run.title), failed.map(run => run.title)], [['One', 'Three'], ['Two']]);
  assert.match(failed[0].error, /developer "One".*paths: a\.js/);
});

test('a role of another conversation is only named in a warning, by the files its lead declared', async t => {
  const f = fixture(t), team = projectTeam(f.cwd, true), id = randomUUID(), tools = f.lead('two');
  team.register({ cwd: f.cwd, seat: 'developer', title: 'Theirs', role: '执行', agent: 'claude', model: 'sonnet', allow: ['src/a.js', 'tests/a.test.js'] }, id);
  const early = await tools.start_role(task('frontend', 'No receipt', 'tests/*.test.js'));
  assert.match(early.warning, /tests\/a\.test\.js/);
  f.finished.add(early.id);
  detachedRuns(f.cwd, true).create({ id, argv: ['claude', '--cwd', f.cwd, '--allow', 'src/a.js'], cwd: f.cwd, createdAt: Date.now() });
  const run = await tools.start_role(task('developer', 'Ours', 'src/*.js'));
  assert.ok(run.warning.includes(`developer "Theirs" (run ${id}, paths: src/a.js)`) && !run.warning.includes('\n'), run.warning);
  assert.equal((await tools.start_role(task('developer', 'Test', 'tests/a.test.js'))).warning, undefined);
  assert.equal((await tools.start_role(task('reviewer', 'Reader', null))).warning, undefined);
});

test('a task whose role still runs or stops refuses the next role at once and takes it after the end', async t => {
  const f = fixture(t), tools = f.lead('pane'), task_id = randomUUID();
  const first = await tools.start_role(task('developer', 'First', 'a.js', { task_id }));
  assert.equal((await tools.stop_role({ id: first.id })).state, 'running');
  const retry = task('frontend', 'Retry', 'b.js', { task_id });
  await assert.rejects(tools.start_role(retry), error => error.message.includes(`developer "First" (run ${first.id})`) && /task .*(running|stopping)/.test(error.message));
  f.finished.add(first.id);
  assert.equal((await tools.start_role(retry)).task_id, task_id);
  assert.deepEqual(f.launches, ['First', 'Retry']);
});

test('the wake-up for a start that failed gives its reason on the same line and still reads as a notice', () => {
  const end = { id: randomUUID(), reason: 'unconfirmed', exitCode: 1 }, plain = roleEndText(end);
  const text = roleEndText({ ...end, detail: 'helper ended (exit 1) · helper.log: This task already has a running role.' });
  assert.equal(text, plain + ' Reason: helper ended (exit 1) · helper.log: This task already has a running role.');
  assert.deepEqual([text, `${text}\n\n${plain}`, `${text}\n\nand the owner's words`].map(isNoticeText), [true, true, false]);
  assert.doesNotMatch(roleEndText({ ...end, reason: 'error', detail: 'x' }), /Reason/);
});
