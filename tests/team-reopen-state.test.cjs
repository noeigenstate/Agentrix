require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { randomUUID } = require('node:crypto');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');

const compiled = new Map();
const stubs = { './useRunView.ts': { useRunView: () => ({ view: null }) }, './SeatsHost': { SeatsHost: () => null },
  '@phosphor-icons/react': new Proxy({}, { get: () => () => null }) };
const resolveFrom = (from, name) => [name, `${name}.ts`, `${name}.tsx`].map(candidate => path.resolve(path.dirname(from), candidate))
  .find(file => fs.existsSync(file) && fs.statSync(file).isFile());
function load(filename) {
  if (compiled.has(filename)) return compiled.get(filename).exports;
  const mod = new Module(filename, module), original = mod.require.bind(mod);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename)); compiled.set(filename, mod);
  mod.require = name => stubs[name] ?? (name.endsWith('.css') ? {}
    : name.startsWith('.') && !/\.(?:json|mjs|cjs)$/.test(name) ? load(resolveFrom(filename, name)) : original(name));
  const compilerOptions = { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true };
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions }).outputText, filename);
  return mod.exports;
}
const source = relative => load(path.join(__dirname, '../src/features/agents', relative));

const MINUTE = 60_000, DAY = 86_400_000, NOW = Date.now(), model = { model: 'claude-opus-5', effort: 'high', fast: false };
const role = (id, name) => ({ id, name, source: 'custom', kind: 'member', enabled: true, duty: '', detail: '', outputs: '' });
const roles = [role('lead', '总指挥'), role('frontend', '前端'), role('qa', '测试')];
const info = { conductor: true, lead: 'lead', currentRoles: null, roles, current: null, routing: { state: 'trusted' },
  effective: { frontend: model, qa: model }, catalog: [{ model: model.model, label: 'Opus 5', family: 'claude', efforts: ['high'], fast: false, rank: 3, available: true }] };

// The records one pane keeps on disk, and the app started again on them: `at` is when that start began.
function pane(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-reopen-')), key = randomUUID(), receipts = new Map();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function run(seat, startedAt, endedAt, end = { reason: 'error', exitCode: 1 }) {
    const id = randomUUID(), outbox = new DispatchOutbox({ projectId: 'pane', directory: path.join(root, 'events'), sessionKey: key, recover: true, id });
    outbox.append({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '执行', title: `${seat} task`, seat,
      cwd: root, worktree: root, requested: model, source: 'dispatch', at: startedAt });
    if (endedAt) outbox.append({ type: 'dispatch-end', id, ...model, ...end, endedAt, outputTokens: null, activeMs: null });
    return id;
  }
  async function start(at) {
    const told = [], sessions = new Map(), session = { terminalId: 'pane', agent: 'claude', bootstrapFile: path.join(root, 'pane.json'), sessionKey: randomUUID() };
    sessions.set('pane', session);
    const host = { AgentCalls, sessions, os, directory: root, appStartedAt: at, scheduleState() {}, broadcast() {}, send() {}, report: assert.ifError,
      routing: { sessionRoles: () => roles, seatsInfo: () => ({ conductor: true }) }, bindRoleConversation: () => ({ root, key }),
      loadTeamLocator: () => ({ locateTeam: async () => ({ status: 'outside_git' }) }), readRoleReceipt: async (_cwd, id) => receipts.get(id),
      roleEnded: (_session, _project, event) => { told.push(event.id); } };
    Object.assign(host, createDispatchIntake(host), createRoleNotices(host));
    host.bindRoleDelivery(session, { id: 'project', kind: 'local', path: root }, 'thread');
    await session.calls.dispatchReplay();
    return { calls: session.calls, told, async stop() { await Promise.all([...sessions.values()].map(item => item.calls.dispose())); } };
  }
  return { run, start, receipts };
}

function draw(calls) {
  const directory = source('team-directory.ts');
  directory.useDirectorySeats = () => info;
  load(path.join(__dirname, '../src/shared/i18n.ts')).applyLanguage?.('zh');
  const terminal = { id: 'pane', title: '终端 1', agent: 'claude', cliActive: true, prompts: [], agentUsage: { calls: calls.snapshot(null) } };
  const html = renderToStaticMarkup(React.createElement(source('TeamDirectory.tsx').TeamDirectory,
    { project: { id: 'project', name: 'P', terminals: [terminal] }, lead: terminal, previewOpen: false, onShowRoom: async () => true }));
  // A name’s card, or the card of a member off the team.
  return name => html.split('<li ').find(part => part.includes(name === '临时' ? 'team-member-tag' : `${name}</b>`));
}
const documentStub = t => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: { dataset: {}, lang: '' }, addEventListener() {}, removeEventListener() {} } });
  t.after(() => { if (before) Object.defineProperty(globalThis, 'document', before); else delete globalThis.document; });
};

test('after a reopen members whose failures ended before it rest, and one off the team is not listed; each end is still told once', async t => {
  documentStub(t);
  const saved = pane(t), old = NOW - 8 * DAY, ids = [];
  for (let index = 0; index < 6; index++) ids.push(saved.run('frontend', old, old + (index + 1) * MINUTE));
  // The second is minutes old, so it is still among the last finished: it names no date either.
  ids.push(saved.run('qa', old, old + MINUTE), saved.run('qa', NOW - 9 * MINUTE, NOW - 5 * MINUTE), saved.run('backend', old, old + MINUTE));
  const app = await saved.start(NOW - MINUTE); t.after(app.stop);
  const card = draw(app.calls);
  for (const name of ['前端', '测试']) {
    assert.match(card(name), /^class="team-member is-idle"/);
    assert.match(card(name), /team-member-indicator"><\/span>[^]*team-member-preview">待命 · Opus 5</, 'no date, no old error');
    assert.doesNotMatch(card(name), /team-member-count|出错/);
  }
  assert.equal(card('临时'), undefined);
  assert.deepEqual(app.told.toSorted(), ids.toSorted(), 'the lead is told of each end as before');
  const items = app.calls.snapshot(null).flatMap(group => group.items);
  assert.deepEqual([items.length, items.every(item => item.failure.exitCode === 1)], [9, true], 'every failure stays readable by its run');
});

test('a failure while the app is open shows as before, also one of a run from before this start', async t => {
  documentStub(t);
  const saved = pane(t);
  saved.run('frontend', NOW - 10 * MINUTE, NOW - 1000); saved.run('backend', NOW - 2000, NOW - 1000);
  const app = await saved.start(NOW - MINUTE); t.after(app.stop);
  const card = draw(app.calls);
  assert.match(card('前端'), /^class="team-member is-failed/);
  assert.match(card('前端'), /出错退出（代码 1） · frontend task/);
  assert.match(card('临时'), /^class="team-member is-failed/);
});

test('a run a restart cut off works until its end is known, tells it at that start and rests at the next', async t => {
  documentStub(t);
  const saved = pane(t), id = saved.run('frontend', NOW - 10 * MINUTE), found = NOW - 1000;
  for (const ended of [{ reason: 'restart-interrupted', detail: '应用重启时中断' }, { reason: 'lost', detail: 'The registered worker is gone.' }]) {
    saved.receipts.clear();
    const first = await saved.start(NOW - MINUTE); t.after(first.stop);
    assert.match(draw(first.calls)('前端'), /^class="team-member is-working"/);
    saved.receipts.set(id, { id, settled: true, exitCode: 1, endedAt: found, ended: { agent: null, exitCode: 1, ...ended } });
    await first.calls.endLostDispatch(id, first.calls.calls.get(id), false);
    assert.match(draw(first.calls)('前端'), /^class="team-member is-failed/, ended.reason);
    const next = await saved.start(NOW + 1); t.after(next.stop);
    await next.calls.endLostDispatch(id, next.calls.calls.get(id), false);
    assert.match(draw(next.calls)('前端'), /^class="team-member is-idle"[^]*待命 · Opus 5</, `${ended.reason}: it ended when its receipt says`);
  }
});

test('a finished run begun after a failure speaks for the member; one that ran beside it does not', () => {
  const { directoryMembers } = source('team-directory.ts');
  const row = (id, startedAt, endedAt, failure = null) => ({ terminalId: 'pane', number: 1, call: { model: model.model },
    item: { id, state: failure ? 'reviewing' : 'done', seat: 'frontend', title: id, startedAt, endedAt, failure } });
  const failed = row('failed', 10, 20, { reason: 'error', exitCode: 1 });
  const member = done => directoryMembers({ roles: roles.slice(1), active: [failed], finished: [done], unread: () => false, t: key => key })[0];
  assert.deepEqual([member(row('newer', 20, 30))].map(({ status, active }) => [status, active.length]), [['idle', 0]]);
  assert.equal(member(row('beside', 15, 30)).status, 'failed');
});

test('a helper’s failure read again from the resumed conversation is history too, and working again makes it current', t => {
  const calls = new AgentCalls({ local: false, appStartedAt: 5000 }); t.after(() => calls.dispose());
  calls.subagent({ kind: 'start', agentId: 'a1', agentType: 'Explore', toolUseId: 'toolu_1', at: 1000 });
  calls.subagent({ kind: 'stop', agentId: 'a1', toolUseId: 'toolu_1', outcome: 'killed', at: 2000 });
  const call = calls.byId('agent:toolu_1');
  assert.deepEqual([call.hidden, call.earlier], [true, true]);
  // An end whose time is not known is not taken for an old one.
  const timeless = { failure: { reason: 'error' }, finishedAt: null }; calls.retireAfterEnd(timeless); clearTimeout(timeless.expiry);
  assert.deepEqual([!!timeless.hidden, timeless.earlier], [false, false]);
  calls.subagent({ kind: 'continue', agentId: 'a1', toolUseId: 'toolu_2', at: 6000 });
  assert.deepEqual([call.hidden, call.earlier, call.done], [false, false, false]);
});
