// Every question of an agent to the owner, one entry each: what of a message is one, how long it stays, and that it outlasts the app.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { ownerQuestions } = require('../electron/app/owner-question-list.cjs');
const { createOwnerDecisions, ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { removeProject } = require('../electron/app/application-ipc.cjs');

const HOUR = 3600_000, LEAD = { kind: 'agent', role: 'lead' }, MEMBER = { kind: 'agent', role: 'role', seatId: 'qa', seatName: 'QA', runId: 'run' };
const texts = text => ownerQuestions(text).map(question => question.text);

function folder(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-owner-list-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { file: path.join(directory, 'owner-questions.json'), listFile: path.join(directory, 'owner-question-list.json') };
}
// One start of the app: panes p (its split p2) and q.
function start(files, { now = () => 1000, ...more } = {}) {
  const app = { quitting: false, reports: [], flashes: 0, projects: [{ id: 'p', terminals: [{ id: 'p2' }] }, { id: 'q' }] };
  const decisions = createOwnerDecisions({ window: { isDestroyed: () => false, isFocused: () => false, flashFrame: on => { app.flashes += on ? 1 : 0; } }, broadcast() {} }, now);
  if (files) decisions.keepIn({ ...files, has: id => id !== 'gone', closing: () => app.quitting, report: error => app.reports.push(error.code ?? error.message), ...more });
  const said = (key, text, { pane = 'p', at = 1, speaker = LEAD } = {}) => {
    decisions.questions.hear(pane, { key, at, text, speaker });
    if (/^@/m.test(text)) decisions.observe({}, pane, { key, at, text, speaker });
  };
  return Object.assign(app, { decisions, said, list: () => decisions.questions.of(app.projects), shown: () => app.list().map(({ text, written }) => written ? `(${text})` : text) });
}

test('each paragraph that calls the owner or holds an open mark is one entry, with the list under it and without the @ word', () => {
  assert.deepEqual(ownerQuestions('Done.\n\n@主人：Which colour?\n- red\n- blue\n\nAlso ??the name?? is open.\n\n1. one\n   more\n2. two\n\nThe end.'), [
    { text: 'Which colour?\n- red\n- blue', calls: true }, { text: 'Also ??the name?? is open.\n\n1. one\n   more\n2. two', calls: false }]);
  assert.deepEqual(texts('@Owner A?\n\n- x\n\n- y\n\nplain\n@Owner B?\n@Owner C?'), ['A?\n\n- x\n\n- y', 'B?', 'C?']);
  assert.deepEqual(texts('Open:\n- **Colour**: ??red or blue??\n  - red\n- settled\n- ??Name??'), ['**Colour**: ??red or blue??\n- red', '??Name??'], 'marked items of a plain list');
  assert.deepEqual(texts('@主人\n\nWhich one?'), ['Which one?']);
});

test('code, quotes and what is no mark ask nothing, and a long question is cut', () => {
  for (const text of ['```\n@主人 x\n??y??\n```', '> @主人 x', '> ??y??', '    ??y??', 'a ?? b ?? c', '`??y??`', 'what??really??', '??', 'mail @主人 x', '', null]) assert.deepEqual(texts(text), [], String(text));
  assert.equal(texts(`@主人 ${'字'.repeat(5000)}`)[0].length, 4000);
});

test('the state lists the questions of all projects, newest first, and an open mark neither flashes nor marks nor holds', () => {
  const app = start();
  app.said('m1', 'Is ??this?? right?', { at: 5 });
  assert.deepEqual([app.flashes, app.decisions.get('p'), app.decisions.hasForProject({ id: 'p' })], [0, null, false]);
  app.said('m2', '@主人 One?\n\n@主人 Two?', { pane: 'p2', at: 9, speaker: MEMBER });
  app.said('m3', '@主人 Three?', { pane: 'q', at: 7 });
  app.said('m3', '@主人 Three?', { pane: 'q', at: 7 });
  const sessions = new Map(), host = { sessions, store: { projects: app.projects, settings: {} }, app: { getVersion: () => '1' }, localShell: () => ({ kind: 'bash' }),
    getBranch: () => '', t: text => text, startupErrors: new Map(), dispatchedOnly: () => null };
  ownerDecisionsOf(sessions).questions.hear('q', { key: 'k', at: 2, text: '??Q??', speaker: null });
  assert.deepEqual(createPublicState(host).publicState().ownerQuestions, [{ id: 'k#0', projectId: 'q', terminalId: 'q', at: 2, text: '??Q??', messageId: 'k', written: false }]);
  assert.deepEqual(app.shown(), ['One?', 'Two?', 'Three?', 'Is ??this?? right?']);
  const [{ id, ...first }] = app.list();
  assert.deepEqual(first, { projectId: 'p', terminalId: 'p2', at: 9, text: 'One?', messageId: 'm2', speaker: MEMBER, written: false });
});

test('what the owner writes by hand marks the questions of that conversation for a day; members alone leave the lead\'s', () => {
  let now = 1000;
  const own = createOwnerDecisions(null, () => now), list = () => own.questions.of([{ id: 'p' }]).map(({ messageId, written }) => [messageId, written]);
  own.questions.hear('p', { key: 'lead', at: 2, text: '??A??', speaker: LEAD });
  own.questions.hear('p', { key: 'member', at: 1, text: '??B??', speaker: MEMBER });
  own.clear('p', { rolesOnly: true });
  assert.deepEqual(list(), [['lead', false], ['member', true]]);
  now += 23 * HOUR; own.clear('p');
  assert.deepEqual(list(), [['lead', true], ['member', true]]);
  now += 2 * HOUR;
  assert.deepEqual(list(), [['lead', true]]);
});

test('a pane keeps 50: the oldest written ones leave first, then the oldest', () => {
  const app = start();
  for (let i = 0; i < 49; i++) app.said(`old${i}`, `??q${i}??`, { at: i });
  app.said('member', '??written??', { at: 50, speaker: MEMBER });
  app.decisions.clear('p', { rolesOnly: true });
  app.said('new1', '??new1??', { at: 51 });
  assert.deepEqual([app.shown().length, app.shown().includes('(??written??)'), app.shown().includes('??q0??')], [50, false, true]);
  app.said('new2', '??new2??', { at: 52 });
  assert.deepEqual([app.shown().length, app.shown().includes('??q0??')], [50, false]);
});

test('settling one entry leaves the others, and the mark goes with the last call of its message', () => {
  const app = start(), id = n => app.list().find(item => item.text === n)?.id;
  app.said('m', '@主人 One?\n\n@主人 Two?\n\n??Three??');
  app.said('role', '@主人 Four?', { speaker: MEMBER });
  app.decisions.settleQuestion(id('One?'));
  assert.equal(app.decisions.hasForProject({ id: 'p' }), true);
  app.decisions.settleQuestion(id('Four?'));
  assert.equal(app.decisions.get('p').id, 'm');
  app.decisions.settleQuestion(id('Two?'));
  assert.equal(app.decisions.get('p'), null);
  assert.deepEqual(app.shown(), ['??Three??']);
});

test('the mark goes on to the question that still waits on the same side, and holds an update only for one of this run', t => {
  const files = folder(t), app = start(files), id = (from, n) => from.list().find(item => item.text === n).id;
  const mark = from => from.decisions.get('p')?.excerpt, holds = from => from.decisions.hasForProject({ id: 'p' });
  app.said('role', '@主人 Role?', { speaker: MEMBER });
  app.said('m1', '@主人 First?', { at: 2 });
  app.said('m2', '@主人 Second?\n\n@主人 Third?', { at: 3 });
  app.decisions.settleQuestion(id(app, 'Second?'));
  assert.equal(mark(app), 'Third?');
  app.decisions.settleQuestion(id(app, 'Third?'));
  assert.deepEqual([mark(app), holds(app)], ['First?', true]);
  const next = start(files);
  assert.equal(mark(next), 'First?', 'the moved mark is on the disk');
  next.said('m4', '@主人 Fourth?', { at: 4 });
  next.decisions.settleQuestion(id(next, 'Role?'));
  assert.deepEqual([mark(next), holds(next)], ['@主人 Fourth?', true]);
  next.decisions.settleQuestion(id(next, 'Fourth?'));
  assert.deepEqual([mark(next), holds(next)], ['First?', false], 'a question of an earlier run holds nothing');
  next.decisions.settleQuestion(id(next, 'First?'));
  assert.equal(next.decisions.get('p'), null);
});

test('questions outlast a quit and a crash in a file of their own; panes closing at a quit clear nothing', t => {
  const files = folder(t), app = start(files);
  app.said('m', '@主人 One?\n\n??Two??', { speaker: MEMBER });
  const old = fs.readFileSync(files.file, 'utf8');
  assert.deepEqual(JSON.parse(old).map(([id, items]) => [id, items.map(item => Object.keys(item))]), [['p', [['id', 'at', 'excerpt', 'speaker']]]], 'the older version\'s record is as it was');
  app.quitting = true; app.decisions.clear('p', { forget: true });
  const next = start(files);
  assert.deepEqual([next.shown(), next.flashes, next.list()[0].speaker], [['One?', '??Two??'], 0, MEMBER]);
  next.said('m', '@主人 One?\n\n??Two??');
  assert.equal(next.list().length, 2, 'the same message told again adds nothing');
  next.decisions.settleQuestion(next.list()[0].id);
  assert.deepEqual(start(files).shown(), ['??Two??']);
});

test('a closed pane, a new conversation and a removed project drop theirs for good; a change of the lead does not', t => {
  const files = folder(t), app = start(files);
  for (const pane of ['p', 'p2', 'q']) app.said(pane, `??${pane}??`, { pane });
  app.decisions.clear('p', { leadOnly: true, questions: 'keep' });
  assert.equal(app.list().some(item => item.written), false);
  app.decisions.clear('p2', { questions: 'drop' });
  app.decisions.clear('q', { forget: true });
  assert.deepEqual(start(files).shown(), ['??p??']);
  const sessions = new Map(), of = ownerDecisionsOf(sessions), project = { id: 'p' };
  of.questions.hear('p', { key: 'k', at: 1, text: '??x??' });
  removeProject({ store: { projects: [project], remove() {} }, sessions, projectAccounts: { close() {} }, codexAccounts: { closeProject() {} }, clearDispatchAccount() {} }, 'p');
  assert.deepEqual(of.questions.of([project]), []);
});

test('a record that cannot be read is tried again, never written over, and what was settled meanwhile stays so', t => {
  const files = folder(t), before = start(files), { readFileSync } = fs, timers = [];
  for (const pane of ['p', 'p2', 'q']) before.said(pane, `??${pane}??`, { pane });
  const text = readFileSync(files.listFile, 'utf8');
  let held = true;
  t.mock.method(fs, 'readFileSync', (name, ...how) => {
    if (held && name === files.listFile) throw Object.assign(new Error('held'), { code: 'EBUSY' });
    return readFileSync(name, ...how);
  });
  const app = start(files, { later: run => timers.push(run) });
  app.said('new', '??new??', { at: 2 });
  app.decisions.clear('p2'); app.decisions.clear('q', { forget: true }); timers.shift()();
  assert.equal(readFileSync(files.listFile, 'utf8'), text);
  assert.deepEqual([app.shown(), app.reports], [['??new??'], ['EBUSY']]);
  held = false; timers.shift()();
  assert.deepEqual(app.shown(), ['??new??', '??p??', '(??p2??)']);
  assert.deepEqual(JSON.parse(readFileSync(files.listFile, 'utf8')).map(([id]) => id).sort(), ['p', 'p2']);
});

test('a damaged record costs only what cannot be read', t => {
  const files = folder(t);
  start(files).said('m', '??kept??');
  const [[, [entry]]] = JSON.parse(fs.readFileSync(files.listFile, 'utf8'));
  fs.writeFileSync(files.listFile, JSON.stringify([['p', [null, { ...entry, id: 7 }, { ...entry, later: 1 }]], ['gone', [entry]], 'x']));
  assert.deepEqual(start(files).shown(), ['??kept??']);
  fs.writeFileSync(files.listFile, '{"cut');
  const app = start(files);
  app.said('n', '??again??');
  assert.deepEqual([app.reports.length, start(files).shown()], [1, ['??again??']]);
});

test('a handback the room did not take is listed by its excerpt, one it took only as the room has it', async t => {
  for (const taken of [false, true]) {
    const sessions = new Map(), calls = new AgentCalls({ local: false }), project = { id: 'p', kind: 'local', path: os.tmpdir() }, { questions, bindHost } = ownerDecisionsOf(sessions), listed = Promise.withResolvers();
    bindHost({ broadcast: () => { if (questions.of([project]).length) listed.resolve(); } });
    const session = { terminalId: 'p', sessionKey: 'key', projectId: 'p', nativeSpec: { leadScope: 'scope' } }, id = randomUUID(), base = { projectId: 'p', sessionKey: 'key', id };
    sessions.set('p', session);
    const intake = createDispatchIntake({ sessions, callsOf: () => calls, broadcast() {}, scheduleState() {}, rememberClaudeSource() {}, send() {}, report: assert.ifError,
      roomHost: { isOwnerRun: () => true, async observe(_project, _session, call) { if (taken && call.done) questions.hear('p', { key: `role:handback:${id}`, at: 1, text: '@主人 A?\n- x\n\n@主人 B?' }); } } });
    t.after(() => { intake.disposeDispatchInbox(); calls.dispose(); });
    const model = { model: 'opus', effort: 'high', fast: false };
    await intake.acceptDispatchEvent(session, project, { ...base, type: 'dispatch-declared', helperPid: 1, agent: 'claude', role: '执行', title: 'Task', cwd: project.path, worktree: project.path, requested: model, source: 'dispatch', at: 1 });
    await intake.acceptDispatchEvent(session, project, { ...base, type: 'dispatch-end', ...model, reason: 'exit', exitCode: 0, outputTokens: null, activeMs: null, endedAt: 2, mentionsOwner: true, ownerMentionExcerpt: '@主人 A? - x' });
    await listed.promise;
    assert.deepEqual(questions.of([project]).map(({ text }) => text), taken ? ['A?\n- x', 'B?'] : ['A? - x']);
  }
});
