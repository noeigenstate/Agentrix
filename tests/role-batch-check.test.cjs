// A local batch whose roles all ended cleanly and changed files runs the project's test script once before its last notice wakes the
// lead, and the notice ends with the result (native-session/role-batches.cjs): an early wake runs none, and none runs while the pane
// has another role running or a role of any conversation may change files in that folder: the notice says so instead. A check that
// fails, hangs or has no script wakes the lead as well.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { waitFor } = require('../scripts/wait.mjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isNoticeText, leadRunRegistry, roleEndText, writeLeadTurn } = require('../electron/features/agents/lead-runs.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { COALESCE_MS, runProjectCheck } = require('../electron/features/native-session/role-batches.cjs');

const end = (id, fields) => ({ type: 'dispatch-end', id, reason: 'exit', exitCode: 0, ...fields });
const wrote = { filesChangedCount: 1, filesChanged: ['src/a.js'] };

function tempFolder(t, prefix) {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return folder;
}

// A native lead on the real host, as tests/lead-batch-wake.test.cjs builds it, with the batch check injected.
function nativeLead(t, { kind = 'local', runBatchCheck, autoCheckMs } = {}) {
  const folder = tempFolder(t, 'agentrix-batch-check-');
  const projectPath = fs.mkdtempSync(path.join(folder, 'project-')), runtime = fs.mkdtempSync(path.join(folder, 'runtime-'));
  const project = { id: 'project', kind, path: projectPath }, sent = [], marked = new Set(), checks = [], looks = new Set(), state = { clock: 1000 };
  const s = { agent: 'claude', terminalId: 'pane', nativeRuntimeSessionId: 'runtime', nativeStructured: true, sessionKey: randomUUID(),
    bootstrapFile: path.join(runtime, 'pane.json') };
  fs.writeFileSync(s.bootstrapFile, JSON.stringify({ projectId: s.terminalId, projectPath, sessionKey: s.sessionKey }), { mode: 0o600 });
  const key = (id, notice) => `${id}:${notice.kind}:${notice.id}`;
  const deps = { sessions: new Map([[s.terminalId, s]]), randomUUID, report: () => {}, now: () => state.clock,
    routing: { seatsInfo: () => ({ conductor: true }) }, hasRoleNotice: (id, notice) => marked.has(key(id, notice)),
    markRoleNotice: (id, notice) => marked.add(key(id, notice)), readRoleReceipt: async () => null,
    everyRoleBatch: look => { looks.add(look); return () => looks.delete(look); },
    runBatchCheck: runBatchCheck && ((cwd, members, signal) => { checks.push({ cwd, members: members.map(member => member.id) }); return runBatchCheck(cwd, signal); }),
    autoCheckMs,
    nativeSessions: { switchState: () => ({ phase: 'stable' }), async send(_id, _runtime, message) { sent.push(message.text); return { status: 'consumed' }; } } };
  Object.assign(deps, createNativeHost(deps));
  t.after(() => deps.discardRoleEnds(s.terminalId));
  const registry = leadRunRegistry(s.bootstrapFile, folder, new Map(), () => 1000);
  return { s, projectPath, sent, checks, state,
    close() { deps.sessions.delete(s.terminalId); deps.discardRoleEnds(s.terminalId); },
    async look() { for (const look of [...looks]) await look(); },
    // The pane's own calls hold role `id` running, as agent-calls.cjs keeps a dispatch call.
    running(id, call) { s.calls = { calls: new Map([[`dispatch:${id}`, { id: `dispatch:${id}`, key: id, dispatch: true, ...call }]]) }; },
    // Another conversation with one role, by default a writer in this project's folder.
    beside(id, call, local = true) {
      const row = { key: id, dispatch: true, declaredSpelling: 'qa', role: '执行', cwd: projectPath, ...call };
      deps.sessions.set('other', { terminalId: 'other', calls: { local, calls: new Map([[id, row]]) } });
      return row;
    },
    async batch(ids, cwd = () => projectPath) {
      const turn = randomUUID(), record = { spec: { sessionKey: s.sessionKey }, ownerInputs: new Map(), leadTurn: { id: turn, state: 'automatic', inputs: [] } };
      writeLeadTurn(s.bootstrapFile, record);
      await registry.save(ids.map((id, index) => ({ id, cwd: cwd(index), calledAt: index + 1, batch: { id: turn } })));
      writeLeadTurn(s.bootstrapFile, { ...record, leadTurn: null });
      await deps.leadTurnEnded({ terminalId: s.terminalId, bootstrapFile: s.bootstrapFile, kind }, turn);
    },
    ended: (id, fields) => deps.roleEnded(s, project, end(id, fields)) };
}

const told = (...ends) => ends.map(([id, fields]) => roleEndText(end(id, fields))).join('\n\n');
const notRun = reason => `\n\n[Agentrix] Auto-check (npm test, no result: ${reason}, 0ms): exit none (stopped)`;
const STILL = '\nRun the tests yourself once they have ended.';
const legacy = id => `[Agentrix] Role run ${id} has ended (exit, exit 0). Read it with role_result and report to the owner.`;
const passing = async () => ({ command: 'npm test', exitCode: 0, ms: 1234, tail: '\u001b[32m✔ 12 tests pass\u001b[0m' });

test('a batch whose roles all ended cleanly and changed files runs one check and ends its one notice with the result', async t => {
  const h = nativeLead(t, { runBatchCheck: passing }), [a, b] = [randomUUID(), randomUUID()];
  await h.batch([a, b]);
  await h.ended(a, {});
  await h.ended(b, wrote);
  assert.deepEqual(h.checks, [{ cwd: h.projectPath, members: [b] }], 'the check runs where the changed files are, once');
  assert.deepEqual(h.sent, [told([a, {}], [b, wrote]) + '\n\n[Agentrix] Auto-check (npm test, 1234ms): exit 0\n✔ 12 tests pass']);
  // A failing check is told the same way, with its exit code and the end of its output, cut to 600 bytes.
  const failing = nativeLead(t, { runBatchCheck: async () => ({ command: 'npm test', exitCode: 1, ms: 9, tail: 'x'.repeat(700) + 'not ok 3' }) });
  const c = randomUUID();
  await failing.batch([c]);
  await failing.ended(c, wrote);
  const [, line] = failing.sent[0].split('\n\n[Agentrix] Auto-check ');
  assert.match(line, /^\(npm test, 9ms\): exit 1\nx+not ok 3$/);
  assert.equal(Buffer.byteLength(line.split('\n')[1]), 600);
});

test('an early wake runs no check; the batch\'s last end runs one for the ends of all its notices, unless the pane runs another role', async t => {
  for (const busy of [false, true]) {
    const h = nativeLead(t, { runBatchCheck: passing }), [a, b] = [randomUUID(), randomUUID()];
    await h.batch([a, b]);
    await h.ended(a, wrote);
    h.state.clock += COALESCE_MS;
    await h.look();
    assert.equal(h.sent.length, 1, 'the lead hears the idle role at once');
    assert.doesNotMatch(h.sent[0], /Auto-check/, 'with no check while a member runs');
    // The lead gave the idle role's seat a new task, still running when the rest of the batch ends.
    if (busy) h.running(randomUUID());
    await h.ended(b, {});
    assert.deepEqual(h.checks, busy ? [] : [{ cwd: h.projectPath, members: [a] }], `busy ${busy}: the check runs once only when nothing else runs`);
    assert.equal(h.sent[1], told([b, {}]) + (busy ? '' : '\n\n[Agentrix] Auto-check (npm test, 1234ms): exit 0\n✔ 12 tests pass'));
  }
});

test('an unclean end told early keeps the batch\'s last notice from a check', async t => {
  const h = nativeLead(t, { runBatchCheck: passing }), [a, b] = [randomUUID(), randomUUID()];
  await h.batch([a, b]);
  await h.ended(a, { reason: 'killed', exitCode: null });
  h.state.clock += COALESCE_MS;
  await h.look();
  await h.ended(b, wrote);
  assert.deepEqual([h.checks, h.sent.length], [[], 2]);
});

test('no check runs for a read-only batch, an unclean end, a decision, files out of scope, two folders or an SSH project', async t => {
  const cases = {
    'read-only': [{}, {}],
    killed: [wrote, { reason: 'killed', exitCode: null }],
    'failed exit': [wrote, { reason: 'error', exitCode: 1 }],
    decision: [wrote, { needsDecision: true }],
    refused: [wrote, { refused: [{ action: 'Write', reason: 'scope' }] }],
    'out of scope': [wrote, { ...wrote, outOfScopeCount: 1, outOfScope: ['secrets.json'] }],
  };
  for (const [name, [first, second]] of Object.entries(cases)) {
    const h = nativeLead(t, { runBatchCheck: passing }), [a, b] = [randomUUID(), randomUUID()];
    await h.batch([a, b]);
    await h.ended(a, first);
    await h.ended(b, second);
    assert.deepEqual(h.checks, [], `${name}: no check`);
    assert.doesNotMatch(h.sent.join('\n'), /Auto-check/, `${name}: no check line`);
  }
  const split = nativeLead(t, { runBatchCheck: passing }), [a, b] = [randomUUID(), randomUUID()];
  await split.batch([a, b], index => path.join(split.projectPath, String(index)));
  await split.ended(a, wrote);
  await split.ended(b, wrote);
  assert.deepEqual(split.checks, [], 'changes in two folders: no check');
  const ssh = nativeLead(t, { kind: 'ssh', runBatchCheck: passing }), c = randomUUID();
  await ssh.ended(c, wrote);
  assert.deepEqual([ssh.checks, ssh.sent], [[], [told([c, wrote])]], 'an SSH lead hears its end as before');
});

test('a check that throws, returns nothing or outlives its limit still wakes the lead, and one that was due says why it gave nothing', async t => {
  const checks = { throws: [async () => { throw new Error('spawn failed'); }, notRun('it could not run')], nothing: [async () => null, ''],
    hangs: [() => new Promise(() => {}), notRun('it did not end in time')] };
  for (const [name, [runBatchCheck, line]] of Object.entries(checks)) {
    const h = nativeLead(t, { runBatchCheck, autoCheckMs: 20 }), a = randomUUID();
    await h.batch([a]);
    await h.ended(a, wrote);
    assert.equal(h.checks.length, 1, `${name}: asked once`);
    assert.deepEqual(h.sent, [told([a, wrote]) + line], `${name}: the lead is woken all the same`);
  }
});

// The default check: npm's test script in the project, its own process tree stopped at its limit.
function project(t, script, files = {}) {
  const folder = tempFolder(t, 'agentrix-batch-check-project-');
  if (script !== undefined) fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ name: 'fixture', private: true, scripts: { test: script } }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), text);
  return folder;
}

test('the default check runs npm test once and reports its exit code and the end of its output; without a real script it runs nothing', async t => {
  const env = { ...process.env, npm_config_loglevel: 'silent' };
  const pass = await runProjectCheck(project(t, 'node pass.js', { 'pass.js': 'console.log("all 3 pass")' }), { env });
  assert.deepEqual([pass.command, pass.exitCode], ['npm test', 0]);
  assert.match(pass.tail, /all 3 pass$/);
  const fail = await runProjectCheck(project(t, 'node fail.js', { 'fail.js': 'console.error("not ok 2"); process.exit(3)' }), { env });
  assert.notEqual(fail.exitCode, 0);
  assert.match(fail.tail, /not ok 2/);
  assert.equal(await runProjectCheck(project(t, 'echo "Error: no test specified" && exit 1')), null);
  assert.equal(await runProjectCheck(project(t)), null, 'no package.json');
  assert.equal(await runProjectCheck(project(t, '  ')), null);
});

test('the default check stops its own process tree at its limit and reports no exit code', async t => {
  const folder = project(t, 'node hang.js', { 'hang.js': 'require("fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000);' });
  const result = await runProjectCheck(folder, { timeoutMs: 4000 });
  assert.equal(result.exitCode, null);
  assert.match(result.tail, /Stopped after 4 s\.$/);
  const pid = Number(fs.readFileSync(path.join(folder, 'pid'), 'utf8'));
  // Killed at once; the system clears an orphan away a moment later (seen on a busy macOS runner).
  const gone = () => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };
  await waitFor(gone, 'the test script\'s own process is gone');
});

test('one folder runs one test at a time for all panes', async t => {
  const gates = [], runBatchCheck = () => { const gate = Promise.withResolvers(); gates.push(gate); return gate.promise; };
  const h = nativeLead(t, { runBatchCheck }), [a, b] = [randomUUID(), randomUUID()];
  await h.batch([a]); await h.batch([b]);
  const one = h.ended(a, wrote);
  await waitFor(() => gates.length === 1, 'the first run starts');
  const two = h.ended(b, wrote);
  for (let n = 0; n < 25 && gates.length === 1; n++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(gates.length, 1, 'the second waits for the first');
  gates[0].resolve({ command: 'npm test', exitCode: 1, ms: 1 });
  await one;
  await waitFor(() => gates.length === 2, 'the second run starts');
  gates[1].resolve({ command: 'npm test', exitCode: 0, ms: 1 });
  await two;
  assert.deepEqual(h.sent.map(text => /Auto-check .*: exit (\d)/.exec(text)?.[1]), ['1', '0']);
});

test('closing the pane while its tests run leaves no process behind and tells nothing', async t => {
  const h = nativeLead(t, { runBatchCheck: (cwd, signal) => runProjectCheck(cwd, { signal }) }), id = randomUUID(), file = path.join(h.projectPath, 'pid');
  fs.writeFileSync(path.join(h.projectPath, 'package.json'), JSON.stringify({ name: 'fixture', private: true, scripts: { test: 'node hang.js' } }));
  fs.writeFileSync(path.join(h.projectPath, 'hang.js'), 'require("fs").writeFileSync("pid", String(process.pid)); setInterval(() => {}, 1000);');
  await h.batch([id]);
  const running = h.ended(id, wrote);
  await waitFor(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8'), 'the test script runs');
  h.close();
  await running;
  const pid = Number(fs.readFileSync(file, 'utf8'));
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } }, 'the test script is gone');
  assert.deepEqual(h.sent, []);
});

test('no check runs while a role of another conversation may change files in the project folder, and the notice says so at once', async t => {
  const inside = h => path.join(h.projectPath, 'packages', 'b');
  const cases = { writer: [{}, true], 'writer in a subfolder': [h => ({ cwd: inside(h) }), true], ended: [{ done: true }, false],
    'read-only role': [{ role: '审查' }, false], 'own worktree': [h => ({ cwd: h.projectPath + '-worktree' }), false], 'on a server': [{}, false, false] };
  for (const [name, [call, busy, local]] of Object.entries(cases)) {
    const h = nativeLead(t, { runBatchCheck: passing }), a = randomUUID();
    h.beside(randomUUID(), typeof call === 'function' ? call(h) : call, local);
    await h.batch([a]);
    await h.ended(a, wrote);
    assert.equal(h.checks.length, busy ? 0 : 1, name);
    assert.equal(h.sent[0].endsWith(notRun('still at work here: qa of another conversation') + STILL), busy, name);
    assert.ok(isNoticeText(h.sent[0]) && isNoticeText(h.sent[0].slice(h.sent[0].indexOf('[Agentrix] Auto')).replace(/^/, legacy(a) + '\n\n')), name);
  }
});

test('a role that began changing files during the run, ended or not, is named with a result that is not this round\'s', async t => {
  for (const done of [false, true]) for (const own of [false, true]) {
    const gate = Promise.withResolvers(), h = nativeLead(t, { runBatchCheck: () => gate.promise }), a = randomUUID();
    await h.batch([a]);
    const ending = h.ended(a, wrote);
    await waitFor(() => h.checks.length, 'the run starts');
    if (own) h.running(randomUUID(), { declaredSpelling: 'qa', role: '执行', cwd: h.projectPath, done }); else h.beside(randomUUID(), { done });
    gate.resolve({ command: 'npm test', exitCode: 0, ms: 5, tail: '' });
    await ending;
    assert.ok(h.sent[0].endsWith("\n\n[Agentrix] Auto-check (npm test, not this round's result: files here were being changed meanwhile by qa"
      + `${own ? '' : ' of another conversation'}, 5ms): exit 0`), h.sent[0]);
  }
});

test('a run left out for a role at work does not let the next one start beside the run before it', async t => {
  const gates = [], h = nativeLead(t, { runBatchCheck: () => { const gate = Promise.withResolvers(); gates.push(gate); return gate.promise; } });
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()], result = { command: 'npm test', exitCode: 0, ms: 1 };
  for (const id of [a, b, c]) await h.batch([id]);
  const one = h.ended(a, wrote);
  await waitFor(() => gates.length === 1, 'the first run starts');
  const writer = h.beside(randomUUID());
  await h.ended(b, wrote);
  assert.match(h.sent[0], /no result: still at work here/, 'told at once, while the first run goes on');
  writer.done = true;
  const three = h.ended(c, wrote);
  for (let n = 0; n < 25 && gates.length === 1; n++) await new Promise(resolve => setTimeout(resolve, 2));
  assert.equal(gates.length, 1);
  gates[0].resolve(result);
  await one;
  await waitFor(() => gates.length === 2, 'the next run starts');
  gates[1].resolve(result);
  await three;
});

test('a project without a test script hears nothing of the roles beside it', async t => {
  const h = nativeLead(t), [a, b] = [randomUUID(), randomUUID()], script = test => fs.writeFileSync(path.join(h.projectPath, 'package.json'), JSON.stringify({ scripts: { test } }));
  h.beside(randomUUID());
  await h.batch([a]);
  await h.ended(a, wrote);
  script('node pass.js');
  await h.batch([b]);
  await h.ended(b, wrote);
  assert.deepEqual(h.sent, [told([a, wrote]), told([b, wrote]) + notRun('still at work here: qa of another conversation') + STILL]);
});
