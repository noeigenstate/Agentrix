const { registerQuit } = require('../electron/app/process-lifecycle.cjs');
const { test } = require('node:test');

test('native run records retain billing provenance without SDK payloads or credentials', () => {
  const { runRecord } = require('../electron/features/dashboard/records-values.cjs');
  const record = runRecord({ id: 'p', path: '/fake/project' }, { source: 'native', sourceAgent: 'claude' },
    { id: 'result', source: 'native', model: 'fake', billingPath: 'api', usageRecordId: 'session:result', costIncludedIn: 'root',
      costCompleteness: 'estimated', reportedCostUsd: 0.1, secret: 'fake-hidden', input: 'not evaluation data' });
  assert.equal(record.source, 'native'); assert.equal(record.billingPath, 'api'); assert.equal(record.usageRecordId, 'session:result');
  assert.equal(record.costIncludedIn, 'root'); assert.equal(record.costCompleteness, 'estimated');
  assert.equal(record.secret, undefined); assert.equal(record.input, undefined);
});
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { DashboardRecords, quotaScope, FILE_LIMIT, LINE_LIMIT, READ_LIMIT, QUOTA_INTERVAL, QUIT_DRAIN_MS } = require('../electron/features/dashboard/records.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { acceptDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { registerAgentsIpc } = require('../electron/features/agents/ipc.cjs');
const { UsageMeter } = require('../electron/features/agents/agent-usage.cjs');

async function lab(t, options) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-dashboard-')));
  const records = new DashboardRecords(directory, options);
  t.after(async () => { await records.flush(); await fs.rm(directory, { recursive: true, force: true }); });
  return { directory, records };
}

test('record subscribers observe successful persisted writes and unsubscribe without affecting recording', async t => {
  const { records } = await lab(t), changes = [];
  const stop = records.subscribe(kind => changes.push(kind));
  records.subscribe(() => { throw new Error('a subscriber cannot reject a write'); });
  assert.equal(await records.append('runs', { one: 1 }), true);
  assert.equal(await records.append('grades', { one: 1 }), true);
  assert.equal(await records.append('quota', { one: 1 }), true);
  assert.equal(await records.append('runs', { oversized: 'x'.repeat(LINE_LIMIT) }), false);
  stop(); await records.append('runs', { two: 2 });
  assert.deepEqual(changes, ['runs', 'grades', 'quota']);
});

test('append queues valid lines and rotates one generation', async t => {
  let now = 100;
  const { records } = await lab(t, { now: () => now++ });
  await Promise.all(Array.from({ length: 20 }, (_, index) => records.append('runs', { index })));
  assert.deepEqual((await records.read('runs')).map(record => record.index), Array.from({ length: 20 }, (_, i) => i));
  await fs.writeFile(records.file('runs'), ' '.repeat(FILE_LIMIT - 1));
  assert.equal(await records.append('runs', { marker: 'first rotation' }), true);
  assert.equal((await fs.stat(records.file('runs', true))).size, FILE_LIMIT - 1);
  assert.equal((await records.read('runs')).at(-1).marker, 'first rotation');
  await fs.writeFile(records.file('runs'), ' '.repeat(FILE_LIMIT + 1));
  await records.append('runs', { marker: 'second rotation' });
  assert.equal((await fs.stat(records.file('runs', true))).size, FILE_LIMIT + 1);
  assert.deepEqual((await fs.readdir(records.directory)).sort(), ['runs.1.jsonl', 'runs.jsonl']);
  const before = await fs.readFile(records.file('runs'), 'utf8');
  assert.equal(await records.append('runs', { oversized: '中'.repeat(LINE_LIMIT) }), false);
  assert.equal(await fs.readFile(records.file('runs'), 'utf8'), before);
  assert.equal((await records.read('runs', { since: 121 }))[0].marker, 'second rotation');
});

test('queued appends after a torn line preserve both the prior and new complete records', async t => {
  const { records } = await lab(t);
  await records.append('runs', { index: 0 });
  await fs.appendFile(records.file('runs'), '{"index":');
  await Promise.all([1, 2].map(index => records.append('runs', { index })));
  assert.deepEqual((await records.read('runs')).map(row => row.index), [0, 1, 2]);
});

test('a missing newline counts toward the file limit before rotation', async t => {
  const { records } = await lab(t, { now: () => 0 });
  const line = '{"v":1,"at":0}\n', file = records.file('runs');
  await fs.mkdir(records.directory);
  await fs.writeFile(file, 'x'.repeat(FILE_LIMIT - line.length));
  await records.append('runs', {});
  assert.equal((await fs.stat(file)).size, line.length);
  assert.equal((await fs.stat(records.file('runs', true))).size, FILE_LIMIT - line.length);
});

test('unwritable stores never reject and log once', async t => {
  const warnings = [], { records } = await lab(t, { log: message => warnings.push(message) });
  await fs.writeFile(records.directory, 'This file prevents directory creation on every platform.');
  assert.deepEqual(await Promise.all([records.append('runs', {}), records.append('grades', {}), records.append('runs', {})]), [false, false, false]);
  assert.equal(warnings.length, 1);
  assert.deepEqual(await records.read('runs'), []);
  await fs.rm(records.directory);
  assert.equal(await records.append('runs', { recovered: true }), true);
  assert.equal((await records.read('runs'))[0].recovered, true);
});

test('reads bound history and skip malformed oversized and torn records', async t => {
  const { records } = await lab(t);
  await fs.mkdir(records.directory);
  const lines = Array.from({ length: READ_LIMIT + 5 }, (_, index) => JSON.stringify({ v: 1, at: index, index }) + '\n').join('');
  await fs.writeFile(records.file('runs', true), JSON.stringify({ v: 1, at: 0, previous: true }) + '\n');
  await fs.writeFile(records.file('runs'), lines + '{bad json}\n' + JSON.stringify({ v: 2, at: 100 }) + '\n' +
    JSON.stringify({ v: 1, at: 100, oversized: 'x'.repeat(LINE_LIMIT) }) + '\n' + JSON.stringify({ v: 1, at: 99999 }));
  const read = await records.read('runs');
  assert.equal(read.length, READ_LIMIT); assert.equal(read[0].index, 5); assert.equal(read.at(-1).index, READ_LIMIT + 4);
  assert.deepEqual((await records.read('runs', { since: READ_LIMIT + 4 })).map(record => record.index), [READ_LIMIT + 4]);
  assert.deepEqual(await records.read('runs', { since: NaN }), []);
});

test('reading a large run log yields between parse batches and keeps the latest complete records in order', async t => {
  const { records } = await lab(t);
  await fs.mkdir(records.directory);
  const count = 42700, title = '测'.repeat(135);
  const log = Array.from({ length: count }, (_, at) => JSON.stringify({ v: 1, at, title }) + '\n').join('');
  await fs.writeFile(records.file('runs'), log);
  const parse = JSON.parse;
  let batches = 0, longest = 0, parsing = false, turn;
  JSON.parse = (...args) => {
    if (!parsing) {
      parsing = true;
      batches++;
      const started = performance.now();
      // Another file request is answered only when the read gives the event loop a turn.
      turn = fs.access(records.directory).then(() => { parsing = false; longest = Math.max(longest, performance.now() - started); });
    }
    return parse(...args);
  };
  const start = performance.now();
  let rows;
  try { rows = await records.read('runs'); }
  finally { JSON.parse = parse; }
  const total = performance.now() - start;
  await turn;
  t.diagnostic(`${Buffer.byteLength(log)} bytes: ${total.toFixed(2)} ms, ${batches} parse batches, longest ${longest.toFixed(2)} ms`);
  assert.deepEqual([rows.length, rows[0].at, rows.at(-1).at, rows.at(-1).title], [READ_LIMIT, count - READ_LIMIT, count - 1, title]);
  assert.ok(batches > 1);
});

test('run and grade hooks retain only local evaluation metadata', async t => {
  const { records } = await lab(t, { now: () => 10000 });
  const project = { id: 'owner', kind: 'ssh', path: '/remote/private/project' };
  const session = { terminalId: 'terminal', projectId: project.id, sessionKey: 'secret', sessionId: 'terminal-session', agent: 'codex',
    reportedThreadId: 'actual-thread', agentSettings: { model: 'gpt-6.1-sol', effort: 'max', prompt: 'never recorded' } };
  const calls = new AgentCalls({ local: false, finished: (call, event) => records.run(project, call, event) });
  t.after(() => calls.reset());
  const id = randomUUID();
  const start = { type: 'dispatch-start', id, projectId: session.terminalId, sessionKey: session.sessionKey, agent: 'codex', model: 'gpt-6.1-sol', effort: 'max', fast: true,
    role: '执行', kind: 'core', title: 't'.repeat(400), meeting: 'dash-r1', skipMeeting: null, cwd: '/secret/cwd', brief: '/secret/brief', out: '/secret/out', sessionId: randomUUID(), startedAt: 1 };
  const end = { type: 'dispatch-end', id, projectId: session.terminalId, sessionKey: session.sessionKey, model: 'gpt-6.1-sol', effort: 'max', fast: true,
    endedAt: 9999, outputTokens: 20, totalOutputTokens: 30, inputTokens: 40, cachedTokens: 60, reportedCostUsd: 0.02, activeMs: 500, reason: 'exit', exitCode: 0,
    verdict: 'ok', outOfScope: ['/secret/file'], outOfScopeCount: 75, answer: 'never recorded' };
  assert.equal(acceptDispatch(session, start, calls), true);
  const usage = new UsageMeter('codex', { calls, rates: false });
  usage.apply({ type: 'session_meta', payload: { id: 'new-parent-conversation', source: 'cli' } });
  assert.equal(acceptDispatch(session, end, calls), true);
  assert.equal(acceptDispatch(session, end, calls), false);
  const run = (await records.read('runs'))[0];
  assert.equal(run.projectId, 'owner'); assert.equal(run.project, 'project'); assert.equal(run.agent, 'codex');
  assert.equal(run.title.length, 240); assert.equal(run.kind, 'core'); assert.equal(run.outOfScope, 75); assert.equal(run.inputTokens, 40);
  assert.equal(run.outputTokens, 20); assert.equal(run.totalOutputTokens, 30);
  for (const secret of ['secret', 'never recorded', '/remote']) assert.ok(!JSON.stringify(run).includes(secret));
  const handlers = {};
  registerAgentsIpc({ handle: (name, fn) => { handlers[name] = fn; }, findProject: id => { assert.equal(id, 'terminal'); return project; },
    getSession: () => session, gradeDelivery: (...args) => records.grade(...args) });
  const grade = { projectId: 'owner', terminalId: 'terminal', outcome: 'sent-back', submission: 2, note: 'n'.repeat(3000) };
  assert.equal(handlers['dashboard:grade'](grade), undefined);
  handlers['dashboard:grade']({ ...grade, outcome: 'passed', submission: 3 });
  for (const bad of [{ ...grade, projectId: 'other' }, { ...grade, model: 'forged' }, { ...grade, submission: 0 }, { ...grade, submission: 1.2 },
    { ...grade, outcome: 'unknown' }, { ...grade, note: {} }]) assert.throws(() => handlers['dashboard:grade'](bad));
  const grades = await records.read('grades');
  assert.equal(grades.length, 2); assert.equal(grades[0].model, session.agentSettings.model); assert.equal(grades[0].sessionId, 'actual-thread');
  assert.equal(grades[0].note.length, 2000); assert.equal(grades[1].note, undefined); assert.equal(grades[1].submission, 3);
});

test('a role’s reported checks reach its run record by result; malformed counts are refused and older records read as untested', async t => {
  const { roleChecks } = require('../integration/role-artifacts.cjs');
  const { summarize } = require('../electron/features/dashboard/summary.cjs');
  const ran = (...results) => ({ source: 'finish-role', verification: { ran: results.map(result => ({ command: 'node --test', result, note: '' })), unverified: [] } });
  assert.deepEqual(roleChecks(ran('pass', 'pass', 'fail', 'skipped')), { passed: 2, failed: 1, skipped: 1 });
  for (const none of [ran(), { source: 'finish-role' }, { ...ran('pass'), source: 'final-text' }]) assert.equal(roleChecks(none), null);
  const { records } = await lab(t, { now: () => 10000 });
  const session = { terminalId: 'terminal', projectId: 'owner', sessionKey: 'key', agent: 'claude' };
  const calls = new AgentCalls({ local: false, finished: (call, event) => records.run({ id: 'owner', path: '/fake/project' }, call, event) });
  t.after(() => calls.reset());
  const start = id => ({ type: 'dispatch-start', id, projectId: 'terminal', sessionKey: 'key', agent: 'claude', model: 'claude-sonnet-5-5', effort: 'high', fast: false,
    role: '执行', kind: 'test', title: 'Checks', cwd: '/fake', brief: '/fake/brief', out: '/fake/out', sessionId: randomUUID(), startedAt: 1 });
  const end = (id, extra) => ({ type: 'dispatch-end', id, projectId: 'terminal', sessionKey: 'key', model: 'claude-sonnet-5-5', effort: 'high', fast: false,
    endedAt: 9999, outputTokens: null, activeMs: null, reason: 'exit', exitCode: 0, ...extra });
  const [reported, legacy, forged] = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of [reported, legacy, forged]) assert.equal(acceptDispatch(session, start(id), calls), true);
  assert.equal(acceptDispatch(session, end(reported, { checks: { passed: 3, failed: 0, skipped: 1 } }), calls), true);
  assert.equal(acceptDispatch(session, end(legacy), calls), true);
  for (const checks of [{ passed: 1 }, { passed: -1, failed: 0, skipped: 0 }, { passed: 1, failed: 0, skipped: 0, extra: 1 }, [1, 0, 0]]) {
    assert.equal(acceptDispatch(session, end(forged, { checks }), calls), false, JSON.stringify(checks));
  }
  const runs = await records.read('runs');
  assert.deepEqual(runs.map(run => run.checks ?? null), [{ passed: 3, failed: 0, skipped: 1 }, null]);
  const [row] = summarize({ runs, now: 20000, query: { projectId: null, range: 'all' } }).models;
  assert.deepEqual([row.tasks, row.passed, row.untested], [2, 1, 1]);
});

test('unconfirmed runs retain declarations without inventing an actual route', async t => {
  const { records } = await lab(t);
  records.run({ id: 'p', path: path.join(os.tmpdir(), 'project') }, { sourceAgent: 'codex', role: '执行', unconfirmed: true,
    declared: { model: 'gpt-6.1-sol', effort: 'max', fast: true }, startedAt: 10 },
  { id: randomUUID(), model: 'gpt-6.1-sol', effort: 'max', fast: true, reason: 'unconfirmed', exitCode: 1, endedAt: 20 });
  const run = (await records.read('runs'))[0];
  assert.equal(run.model, 'unreported'); assert.equal(run.effort, null); assert.equal(run.fast, null); assert.equal(run.verdict, 'unverified');
  assert.equal(run.declared.model, 'gpt-6.1-sol'); assert.equal(run.inputTokens, null); assert.equal(run.activeMs, null);
  records.run({ id: 'p', path: path.join(os.tmpdir(), 'project') }, { sourceAgent: 'codex', role: '执行', unconfirmed: true,
    model: 'legacy-model', effort: 'high', fast: false, startedAt: 10 },
  { id: randomUUID(), model: 'legacy-model', reason: 'unconfirmed', exitCode: 1, endedAt: 20 });
  const legacy = (await records.read('runs'))[1];
  assert.equal(legacy.model, 'unreported'); assert.equal(legacy.declared.model, 'legacy-model'); assert.equal(legacy.verdict, 'unverified');
});

test('subagent run records retain their source and observed metrics without retaining private input', async t => {
  const { records } = await lab(t, { now: () => 10000 });
  records.run({ id: 'p', path: path.join(os.tmpdir(), 'synthetic-project') },
    { sourceAgent: 'claude', source: 'subagent', role: '搜索', title: 'Synthetic child', startedAt: 100, kind: 'investigate' },
    { source: 'subagent', id: 'agent:synthetic-tool-use', model: 'claude-sonnet-5-5', effort: 'high', fast: null,
      endedAt: 9000, reason: 'exit', exitCode: 0, outputTokens: 20, totalOutputTokens: 30, activeMs: 1000,
      inputTokens: null, cachedTokens: null, cwd: 'private-fixture-path', entries: ['private-fixture-body'] });
  const [run] = await records.read('runs');
  assert.equal(run.source, 'subagent'); assert.equal(run.agent, 'claude'); assert.equal(run.id, 'agent:synthetic-tool-use');
  assert.equal(run.activeMs, 1000); assert.equal(run.inputTokens, null); assert.equal(run.outputTokens, 20);
  assert.equal(run.outOfScope, null, 'missing subagent scope evidence stays unknown');
  assert.equal(run.reason, 'exit'); assert.equal(run.exitCode, 0); assert.doesNotMatch(JSON.stringify(run), /private-fixture/);
});

test('quota snapshots throttle each provider and preserve zero', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 1000;
  const { records } = await lab(t, { now: () => now });
  const limits = [{ minutes: 300, percent: 0, resetsAt: null, accountId: 'never recorded' }];
  records.quota('codex', limits); records.quota('claude', limits); records.quota('codex', limits);
  now += QUOTA_INTERVAL - 1; records.quota('codex', [{ ...limits[0], percent: 1 }]);
  assert.equal((await records.read('quota')).length, 2);
  now++; records.quota('codex', [{ ...limits[0], percent: 1 }]);
  now += QUOTA_INTERVAL; records.quota('codex', [{ ...limits[0], percent: 1 }]);
  records.quota('other', limits); records.quota('claude', []); records.quota('claude', [{ percent: NaN }]);
  const quota = await records.read('quota');
  assert.equal(quota.length, 3); assert.equal(quota[0].windows[0].percent, 0);
  assert.equal(quota.at(-1).windows[0].percent, 1); assert.ok(!JSON.stringify(quota).includes('accountId'));
});

test('a failed quota write allows the same sample to be recorded once after recovery', async t => {
  const { records } = await lab(t, { log() {} }), report = () => records.quota('codex', [{ percent: 10 }]);
  await fs.writeFile(records.directory, 'blocked');
  report(); await records.flush();
  await fs.rm(records.directory);
  report(); report(); await records.flush(); report();
  assert.deepEqual((await records.read('quota')).map(row => row.windows[0].percent), [10]);
});

test('an older quota failure preserves the latest pending sample and its throttle', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { records } = await lab(t), report = percent => records.quota('codex', [{ percent }]);
  const first = Promise.withResolvers();
  t.mock.method(records, 'append', () => first.promise, { times: 1 });
  report(10); t.mock.timers.tick(QUOTA_INTERVAL); report(20);
  first.resolve(false); await first.promise; report(30);
  assert.deepEqual((await records.read('quota')).map(row => row.windows[0].percent), [20]);
  t.mock.timers.tick(QUOTA_INTERVAL);
  assert.deepEqual((await records.read('quota')).map(row => row.windows[0].percent), [20, 30]);
});

test('a quit after a failed write does not repeat the saved quota sample', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { records } = await lab(t, { log() {} }), report = percent => records.quota('codex', [{ percent }]);
  report(10); await records.flush();
  t.mock.timers.tick(QUOTA_INTERVAL);
  t.mock.method(fs, 'appendFile', async () => { throw new Error('disk full'); }, { times: 1 });
  report(20); report(10);
  await records.waitForQuit();
  assert.deepEqual((await records.read('quota')).map(row => row.windows[0].percent), [10]);
});

test('a failed write of a value reported again still persists the latest quota sample', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { records } = await lab(t, { log() {} }), report = percent => records.quota('codex', [{ percent }]);
  report(10); await records.flush();
  t.mock.timers.tick(QUOTA_INTERVAL);
  const held = Promise.withResolvers();
  t.mock.method(fs, 'appendFile', async () => { await held.promise; throw new Error('disk full'); }, { times: 1 });
  report(20); report(30); report(20);
  held.resolve(); await records.flush();
  t.mock.timers.tick(QUOTA_INTERVAL);
  assert.deepEqual((await records.read('quota')).map(row => row.windows[0].percent), [10, 20]);
});

test('agy quota writes safe group identifiers in its own scope', async t => {
  const { records } = await lab(t);
  const scope = quotaScope('agy', { kind: 'local' }, { usageEnv: { HOME: path.resolve('fixture-agy-home') } });
  records.quota('agy', [{ id: 'gemini', minutes: 300, percent: 12, accountId: 'private-fixture' },
    { id: '3p', minutes: 10080, percent: 31 }, { id: 'private-fixture', minutes: 10080, percent: 26 }], scope);
  const [saved] = await records.read('quota');
  assert.deepEqual(saved, { at: saved.at, v: 1, scope, provider: 'agy', windows: [
    { id: 'gemini', minutes: 300, percent: 12, resetsAt: null }, { id: '3p', minutes: 10080, percent: 31, resetsAt: null },
    { minutes: 10080, percent: 26, resetsAt: null },
  ] });
});

test('grades use only agent conversation ids and keep unknown identities null', async t => {
  const { records } = await lab(t), project = { id: 'p', path: path.join(os.tmpdir(), 'project') };
  const grade = { projectId: 'p', terminalId: 'terminal', outcome: 'passed', submission: 1 };
  const base = { terminalId: 'terminal', projectId: 'p', sessionId: 'agentrix-internal-session' };
  for (const [session, expected] of [
    [{ agent: 'codex', rootThreadId: 'root', reportedThreadId: 'reported' }, 'root'],
    [{ agent: 'codex', reportedThreadId: 'reported' }, 'reported'], [{ agent: 'codex' }, null],
    [{ agent: 'claude', claudeSessionId: 'conversation' }, 'conversation'], [{ agent: 'claude' }, null], [{ agent: 'other' }, null],
  ]) {
    records.grade(grade, project, { ...base, ...session });
    assert.equal((await records.read('grades')).at(-1).sessionId, expected);
  }
  assert.ok(!JSON.stringify(await records.read('grades')).includes(base.sessionId));
});

test('quota series isolate providers, SSH hosts and CLI homes without recording their names', async t => {
  const { records } = await lab(t);
  const local = { kind: 'local' }, remote = host => ({ kind: 'ssh', ssh: { host, configFile: '/private/ssh/config' } });
  const session = { codexHome: path.join(os.tmpdir(), 'private-codex-home'), usageEnv: { CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), 'private-claude-home') } };
  const inputs = [['codex', local, session], ['claude', local, session],
    ['codex', remote('private-host-one'), session], ['codex', remote('private-host-two'), session],
    ['codex', local, { ...session, codexHome: session.codexHome + '-two' }]];
  const scopes = inputs.map(args => quotaScope(...args));
  assert.equal(new Set(scopes).size, inputs.length);
  assert.equal(quotaScope('codex', remote('private-host-one'), { ...session, terminalId: 'different-terminal' }), scopes[2]);
  assert.equal(quotaScope('codex', { ...local, path: 'another-project' }, session), scopes[0]);
  assert.equal(quotaScope('codex', local, { usageEnv: { CODEX_HOME: session.codexHome } }), scopes[0]);
  assert.equal(quotaScope('codex', remote('private-host-one'), { ...session, usageEnv: { CODEX_HOME: 'ignored-local-home' } }), scopes[2]);
  for (const [index, [provider]] of inputs.entries()) {
    assert.match(scopes[index], /^[a-f0-9]{24}$/);
    records.quota(provider, [{ minutes: 300, percent: index }], scopes[index]);
    records.quota(provider, [{ minutes: 300, percent: index }], scopes[index]);
  }
  const quota = await records.read('quota');
  assert.equal(quota.length, 5);
  assert.equal(new Set(quota.map(record => record.scope)).size, 5);
  assert.doesNotMatch(JSON.stringify(quota), /private|host-one|host-two|config|CODEX_HOME|terminal/);
});

test('quota bursts persist the trailing value when the ten-minute window ends', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const { records } = await lab(t), limits = percent => [{ minutes: 300, percent }];
  records.quota('codex', limits(0));
  t.mock.timers.tick(100); records.quota('codex', limits(10));
  t.mock.timers.tick(100); records.quota('codex', limits(20));
  t.mock.timers.tick(QUOTA_INTERVAL - 201);
  assert.deepEqual((await records.read('quota')).map(record => record.windows[0].percent), [0]);
  t.mock.timers.tick(1);
  assert.deepEqual((await records.read('quota')).map(record => record.windows[0].percent), [0, 20]);
  records.quota('codex', limits(30)); records.quota('codex', limits(20));
  t.mock.timers.tick(QUOTA_INTERVAL);
  assert.equal((await records.read('quota')).length, 2, 'a return to the recorded value cancels the trailing write');
});

test('quit drains once within the cap even with a stalled write and a late append', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const records = new DashboardRecords(os.tmpdir());
  let finish;
  records.pending.set('runs', new Promise(resolve => { finish = resolve; }));
  assert.equal(records.busy, true);
  const wait = records.waitForQuit();
  assert.ok(wait instanceof Promise); assert.equal(records.waitForQuit(), null);
  t.mock.timers.tick(QUIT_DRAIN_MS);
  await wait;
  assert.equal(records.quitDrain, null); assert.equal(records.busy, true);
  records.pending.set('grades', Promise.resolve());
  assert.equal(records.waitForQuit(), null, 'late work cannot prevent a second quit');
  finish(); await records.flush();
});

test('quit returns promptly for flushed and empty stores and preserves trailing quota changes', async t => {
  const { records } = await lab(t);
  records.quota('codex', [{ percent: 10 }]); records.quota('codex', [{ percent: 20 }]);
  const wait = records.waitForQuit();
  assert.ok(wait instanceof Promise); await wait;
  assert.equal(records.quitDrain, null); assert.equal(records.busy, false); assert.equal(records.waitForQuit(), null);
  assert.deepEqual((await records.read('quota')).map(record => record.windows[0].percent), [10, 20]);
  const empty = new DashboardRecords(os.tmpdir());
  assert.equal(empty.waitForQuit(), null);
});

test('main quit cleanup runs once and a late dashboard append cannot prevent the next quit', { timeout: 5000 }, async t => {
  const syncFs = require('node:fs'), { records, directory } = await lab(t);
  const runtimeDir = await fs.mkdtemp(path.join(directory, 'runtime-')), neighbour = path.join(directory, 'kept');
  await fs.mkdir(path.join(runtimeDir, 'dispatch-outbox', 'terminal'), { recursive: true });
  await fs.writeFile(path.join(runtimeDir, 'dispatch-outbox', 'terminal', 'frame.json'), '{}');
  await fs.writeFile(neighbour, 'synthetic neighbour');
  let handler, cleanups = 0, quits = 0, prevented = 0, labDisposals = 0, labWaits = 0, inboxDisposals = 0, releaseLab, notifyQuit;
  const labDrain = new Promise(resolve => { releaseLab = resolve; }), quit = new Promise(resolve => { notifyQuit = resolve; });
  const labWindow = { dispose: () => labDisposals++, waitForQuit: () => labWaits++ === 0 ? labDrain : null };
  registerQuit({
    app: { on: (_, listener) => { handler = listener; }, quit: () => { quits++; notifyQuit(); }, getPath: () => directory },
    fs: syncFs, path, platform: 'win32', dashboard: records, labWindow,
    retryFileOperation: require('../electron/file-retry.cjs').retryFileOperation, report: error => assert.fail(error),
    clearTimeout, attentionTimer: null, voiceManager: null, fileOperations: null, routing: { close: () => cleanups++ },
    updateManager: null, projectAccounts: { close() {} }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} }, disposeClaudeAccounts() {},
    usageRolloverTimer: null, stateTimer: null, sessions: new Map(), sshAuth: null, eventServer: null, hookServer: null, dispatchControl: null,
    nativeSessions: { close: () => { cleanups++; } }, claudeRuntime: null, tray: null, cleanupAskpass() {}, runtimeDir,
    disposeDispatchInbox: () => inboxDisposals++, workerTerminals: { closeAll() {} },
  });
  const first = records.append('runs', { index: 1 });
  handler({ preventDefault: () => prevented++ });
  const drain = records.quitDrain;
  assert.equal(prevented, 1); assert.equal(cleanups, 2); assert.equal(labDisposals, 1); assert.equal(labWaits, 1);
  assert.equal(inboxDisposals, 1);
  assert.equal(syncFs.existsSync(runtimeDir), false);
  assert.equal(await fs.readFile(neighbour, 'utf8'), 'synthetic neighbour');
  await drain; await first;
  assert.equal(quits, 0, 'the lab still has a worker to stop');
  releaseLab(); await quit;
  assert.equal(quits, 1);
  const late = records.append('grades', { index: 2 });
  handler({ preventDefault: () => prevented++ });
  assert.equal(prevented, 1); assert.equal(cleanups, 2); assert.equal(labDisposals, 1); assert.equal(labWaits, 1);
  assert.equal(inboxDisposals, 1);
  await late;
});

test('routingVerdict treats Codex fast downgrade as non-mismatch while keeping unexpected fast-on and model/effort errors as mismatch', () => {
  const { routingVerdict, fastDowngraded } = require('../electron/features/dashboard/records-routing.cjs');
  const declaredFast = { model: 'gpt-6.2-sol', effort: 'high', fast: true };
  const downgraded = { model: 'gpt-6.2-sol', effort: 'high', fast: false };
  assert.equal(fastDowngraded(downgraded, declaredFast), true);
  assert.equal(routingVerdict(downgraded, declaredFast, { allowFastDowngrade: true }), 'ok');
  assert.equal(routingVerdict(downgraded, declaredFast), 'mismatch');
  assert.equal(routingVerdict({ ...downgraded, model: 'gpt-6.1-terra' }, declaredFast, { allowFastDowngrade: true }), 'mismatch');
  assert.equal(routingVerdict({ ...downgraded, effort: 'medium' }, declaredFast, { allowFastDowngrade: true }), 'mismatch');
  const declaredOff = { model: 'gpt-6.2-sol', effort: 'high', fast: false };
  assert.equal(fastDowngraded({ ...declaredOff, fast: true }, declaredOff), false);
  assert.equal(routingVerdict({ ...declaredOff, fast: true }, declaredOff, { allowFastDowngrade: true }), 'mismatch');
});
