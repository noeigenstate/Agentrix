require('./fixtures/team-isolation.cjs');
// What a start lowered is told: to the owner once in the conversation, to the lead in the role's start line, and in the team window.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { translate } = require('../electron/i18n.cjs');
const { applyEvents, emptyModel, fromSnapshot } = require('../src/features/native-session/native-model.ts');
const { argumentsOf, renderDispatchStart, run } = require('../integration/dispatch.cjs');

const EFFORT_LOST = '已调整：这个模型不支持所存的强度，实际使用 low', FAST_LOST = '已调整：这个模型不支持快速，已自动关闭';
const report = { effective: { model: 'm', effort: null, fast: null }, observed: { model: null, effort: null, fast: null }, reason: null };
function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'team-models-told-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
// The app between a CLI's reports and the window; `start` is one process of the app, over the same saved records.
function app(t, directory, seat, language = 'zh') {
  const errors = [], sent = [], sessions = new Map(), nativeSpecs = new Map([['pane', { agent: 'claude' }]]);
  const { nativeRouterOptions } = createNativeHost({ directory, sessions, nativeSpecs, report: error => errors.push(error), send: (_channel, value) => sent.push(...[value].flat()),
    routing: { leadOptions: () => seat.now }, adapterOf: () => null, structuredEvent() {}, t: (text, values) => translate(language, text, values),
    store: { findTerminal: () => null } });
  const { emit, changed } = nativeRouterOptions(directory);
  t.after(() => { emit.close(); assert.deepEqual(errors, []); });
  return (runtimeSessionId, thread = null) => {
    sessions.set('pane', { nativeStructured: true, nativeRuntimeSessionId: runtimeSessionId, nativeSpec: {} });
    const stream = createEventStream({ agent: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId: 'pane', runtimeSessionId, providerSessionId: thread },
      event => { emit(event); changed('pane', event); });
    const tell = (declared = seat.now, more) => stream.publish('routing.updated', { ...report, declared: { model: declared.model, effort: declared.effort, fast: declared.fast }, ...more });
    const heard = () => { emit.flush(); return applyEvents(emptyModel(), sent.filter(event => event.runtimeSessionId === runtimeSessionId)).model.routingNotice?.text ?? null; };
    return { stream, tell, heard };
  };
}
const lost = { model: 'm', effort: 'low', fast: false, lowered: { effort: { from: 'max', to: 'low' }, fast: { from: true, to: false } } };

test('a start tells what it lowered once, whatever the CLI, and stands through its later reports and a new snapshot', t => {
  const seat = { now: lost }, open = app(t, tempDir(t), seat), first = open('one');
  first.tell();
  assert.equal(first.heard(), `${EFFORT_LOST}；${FAST_LOST}`);
  first.stream.provider('thread'); first.stream.publish('turn.started', { origin: 'user', clientMessageId: null }); first.tell();
  assert.equal(first.heard(), `${EFFORT_LOST}；${FAST_LOST}`, 'the first message does not take it away');
  assert.equal(fromSnapshot(first.stream.snapshot()).routingNotice.text, first.heard());
  const resumed = open('two', 'thread'); resumed.tell();
  assert.equal(resumed.heard(), null, 'a resume or a reconnect with the same values is silent');
  const next = open('three'); next.tell();
  assert.equal(next.heard(), `${EFFORT_LOST}；${FAST_LOST}`, 'a new conversation is a start of its own');
});

test('a restart of the app is silent for the same values, and other values are told', t => {
  const directory = tempDir(t), seat = { now: lost };
  const first = app(t, directory, seat)('one', 'thread'); first.tell(); assert.ok(first.heard());
  const again = app(t, directory, seat), same = again('two', 'thread'); same.tell();
  assert.equal(same.heard(), null);
  seat.now = { ...lost, fast: true, lowered: { fast: { from: 'ultrafast', to: true } } };
  same.tell(lost); assert.equal(same.heard(), null, 'a report about the seat before the change says nothing of this one');
  same.tell(); assert.equal(same.heard(), '已调整：这个模型不支持极速，实际使用快速');
  seat.now = { model: 'm', effort: 'low', fast: false };
  same.tell(); assert.equal(same.heard(), null, 'nothing is lowered any more');
  seat.now = lost; same.tell(); assert.ok(same.heard(), 'and a later loss is news again');
});

test('a CLI’s own words of a difference stay, a sentence of its own is kept beside, and English reads in English', t => {
  const seat = { now: { model: 'm', effort: 'default', fast: false, lowered: { effort: { from: 'max', to: 'default' } } } };
  const pane = app(t, tempDir(t), seat, 'en')('one');
  pane.tell({ ...seat.now, effort: null });
  assert.equal(pane.heard(), 'Adjusted: this model does not support the saved effort; it runs default', 'a CLI without a word for the default depth');
  pane.tell(seat.now, { reason: 'model_fallback', notice: FAST_LOST });
  assert.equal(pane.heard(), 'Adjusted: this model does not support the saved effort; it runs default; Adjusted: this model does not support fast mode, so it was turned off');
  pane.tell(seat.now, { reason: 'model_mismatch', notice: 'its own words' });
  assert.equal(pane.heard(), 'its own words');
});

test('a role’s start line tells the lead what was lowered, and a refusal names what the settings hold', () => {
  const parse = choice => argumentsOf(['codex', '--role', 'review', '--title', 'T', '--seat', 'developer', '--cwd', os.tmpdir(), '--brief', 'b.md', '--out', 'o.md', '--read-only'],
    { AGENTRIX_SEATS: JSON.stringify({ developer: { model: 'gpt-6.1-sol', effort: 'high', ...choice } }) });
  assert.deepEqual(parse({ fast: true, lowered: { fast: { from: 'ultrafast', to: true } } }).lowered, { from: 'ultrafast', to: true });
  assert.equal(Object.hasOwn(parse({ fast: true }), 'lowered'), false);
  const line = lowered => renderDispatchStart({ agent: 'codex', model: 'gpt-6.1-sol', effort: 'high', fast: true, pid: 1, session: 's', modelSource: 'observed',
    routing: { verdict: 'ok', unverified: [], fallback: false, ...(lowered && { lowered }) } });
  assert.match(line({ from: 'ultrafast', to: true }), /fast on · routing ok · fast lowered from ultrafast to on · pid 1/);
  assert.doesNotMatch(line(), /lowered/);
  assert.throws(() => parse({ effort: 'unreadable', written: { effort: 'very high' }, unavailable: 'no depth' }), { message: 'Seat developer cannot start with gpt-6.1-sol at very high: no depth' });
  assert.throws(() => parse({ written: { model: 'bad model' }, unavailable: 'no model' }), /cannot start with bad model at high: no model/);
});

test('a missing Codex keeps its reason in the start failure', async t => {
  const directory = tempDir(t), brief = path.join(directory, 'brief.md');
  fs.writeFileSync(brief, 'Look.');
  let stdout = '';
  const code = await run(['codex', '--role', 'review', '--title', 'T', '--model', 'gpt-6.1-sol', '--effort', 'high', '--cwd', directory, '--brief', brief,
    '--out', path.join(directory, 'answer.md'), '--read-only'], { env: { AGENTRIX_DATA_DIR: path.join(directory, 'profile') }, stdout: { write: text => { stdout += text; } },
    locate: async () => null, launch: () => assert.fail('a bare codex was launched') });
  assert.notEqual(code, 0);
  assert.match(stdout, /failed to start .*\(resolve_executable\/ENOENT\)：Codex was not found outside the Agentrix shim folder/);
});
