const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const codexEvents = require('../electron/features/codex-app-server/events.cjs');
const { createHistoryPages } = require('../electron/features/codex-app-server/history-pages.cjs');
const agyEvents = require('../electron/features/agy-acp/events.cjs');
const { validEvent } = require('../electron/features/native-session/validate.cjs');

// The last turn of a conversation, read back after the app was closed under a running command. The saved records are made up; each provider's own reader makes the events.
const load = rendererLoader({ './feed-parts': {}, '@phosphor-icons/react': new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) }) },
  /^\.(?!.*\.(?:json|css|mjs)$)/);
const { fromSnapshot } = load('src/features/native-session/native-model.ts'), { nativeEntries } = load('src/features/native-session/native-entries.ts');
const { latestResult, resultActions, roundFacts } = load('src/features/reading/result-round.ts');
const SCRIPT = ['cd /work/app', ...Array.from({ length: 20 }, (_, line) => `echo step ${line}`)].join('\n'), SAID = 'I will count the lines first.';
const SPEC = { agent: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' };
stubGlobals({ after }, { document: { documentElement: { dataset: {}, lang: '' } }, navigator: { language: 'zh-CN', userAgent: 'Windows' } });
load('src/shared/i18n.ts').applyLanguage('zh');

function claude(records) {
  const events = [], stream = createEventStream(SPEC, event => events.push(event), () => 1000), normalize = createNormalizer(stream.publish);
  records.forEach(([type, content, extra], index) => normalize({ type, uuid: `m${index}`, isReplay: true, message: { id: `m${index}`, content, ...extra } }));
  normalize.settleReplay();
  return events;
}
const call = ['assistant', [{ type: 'tool_use', id: 'k', name: 'Bash', input: { command: SCRIPT } }]];
const result = (content, extra = {}) => ['user', [{ type: 'tool_result', tool_use_id: 'k', content, ...extra }]];
const opening = [['user', 'Count the lines'], ['assistant', [{ type: 'text', text: SAID }]]];

async function codex(turn, { live = {}, isWorking } = {}) {
  const events = [], stream = codexEvents.createEvents({ projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => events.push(event), () => 1000);
  stream.binding.providerSessionId = 'thread';
  const pages = createHistoryPages({ spec: {}, events: stream, render: () => null, translate: text => text, live, isAvailable: () => true, isClosed: () => false, isRpcClosed: () => false,
    failure: error => error.message, isWorking, request: async () => ({ data: [turn, { id: 'older', status: 'completed', items: [] }], nextCursor: null }) });
  await pages.replayHistory();
  return events;
}
const codexTurn = (status, command, extra = {}) => ({ id: 'cut', status, ...extra, items: [{ id: 'u', type: 'userMessage', content: [{ type: 'text', text: 'Count the lines' }] },
  { id: 'a', type: 'agentMessage', text: SAID }, { id: 'k', type: 'commandExecution', command: SCRIPT, ...command }] });

function agy(updates) {
  const events = [], stream = agyEvents.createEvents({ ...SPEC, agent: 'agy' }, event => events.push(event), () => 1000), items = agyEvents.turnItems(stream, 'h', true);
  stream.turn('h');
  for (const update of updates) items.update(update);
  items.finish('completed', { nowMs: 1000 });
  return events;
}
const words = (sessionUpdate, text) => ({ sessionUpdate, content: { type: 'text', text } });
const agyStep = status => ({ sessionUpdate: 'tool_call', toolCallId: 'k', title: 'run', kind: 'execute', status, rawInput: { CommandLine: SCRIPT } });
const agyOpening = [words('user_message_chunk', 'Count the lines'), words('agent_message_chunk', SAID)];

// What the view reads of them: the entries, and the result as the session's view asks for it (NativeSessionView).
function reopened(events) {
  const model = fromSnapshot({ lastSequence: events.at(-1).sequence, events }), entries = nativeEntries({ ...model, session: { state: 'idle', reason: null } });
  const { status, end } = model.turn, failed = status === 'failed', stopped = status === 'interrupted';
  const round = latestResult(entries, { idle: true, interrupted: stopped, stopped, failure: failed ? end.message : undefined, facts: status ? { message: end.message } : undefined });
  const { ResultStatus } = load('src/features/reading/ResultCard.tsx'), { ResultLead } = load('src/features/reading/ReplyQuote.tsx');
  return { entries, status, round, html: round && renderToStaticMarkup(React.createElement(React.Fragment, null, React.createElement(ResultStatus, { result: round }), React.createElement(ResultLead, { result: round }))) };
}
function assertInterrupted(events, name) {
  const { entries, status, round, html } = reopened(events), ends = events.filter(event => event.type === 'turn.completed');
  assert.equal(status, 'interrupted', name);
  assert.ok(ends.length === 1 && events.every(event => event.replay) && ends.every(validEvent), `${name}: told once, as history, which sets off no completion alert`);
  assert.match(html, /is-stopped" role="status" aria-label="已中断"/, name);
  assert.doesNotMatch(html, /失败|XCircle|result-failure|echo step/, `${name}: no failure and no command in sight`);
  assert.ok(entries.some(entry => entry.role === 'assistant' && entry.text === SAID), `${name}: what was said before the cut stays`);
  assert.deepEqual(resultActions(round, { canSend: true }), [{ id: 'retry', disabled: false }, { id: 'continue', disabled: false }], `${name}: the actions work`);
}

test('a turn the app was closed under reads as interrupted after a reopen, for each assistant and however its record stops', async () => {
  assertInterrupted(claude([...opening, call]), 'Claude: a call with no result');
  assertInterrupted(claude([...opening, call, result('Exit code 137', { is_error: true })]), 'Claude: a command killed with the app');
  assertInterrupted(claude([...opening, call, result('ok'), ['assistant', [{ type: 'thinking', thinking: 'next' }]]]), 'Claude: before the next words');
  assertInterrupted(claude([...opening, ['user', [{ type: 'text', text: '[Request interrupted by user]' }]]]), 'Claude: stopped by the owner while it wrote');
  assertInterrupted(await codex(codexTurn('interrupted', { status: 'inProgress' })), 'Codex: recorded as interrupted');
  assertInterrupted(await codex(codexTurn('inProgress', { status: 'inProgress' })), 'Codex: still recorded as running');
  assertInterrupted(await codex(codexTurn('interrupted', { status: 'failed', exitCode: 1 })), 'Codex: a command killed with the app');
  for (const status of ['in_progress', 'failed']) assertInterrupted(agy([...agyOpening, agyStep(status)]), `Antigravity: ${status}`);
});

test('a turn that ended on its answer is told as before, and one that runs in this process is not ended by its history', async () => {
  const done = [...opening, call, result('ok'), ['assistant', [{ type: 'text', text: 'Twenty.' }]]];
  for (const events of [claude(done), claude([...opening, call, result('ok'), ['assistant', [], { stop_reason: 'end_turn' }]]), claude([...opening, call, ['user', 'Another question']]),
    await codex(codexTurn('completed', { status: 'completed', exitCode: 0 })), agy([...agyOpening, agyStep('completed'), words('agent_message_chunk', 'Twenty.')]),
    await codex(codexTurn('inProgress', { status: 'inProgress' }), { isWorking: () => true }), await codex(codexTurn('inProgress', { status: 'inProgress' }), { live: { turnsById: () => [{}] } })])
    assert.equal(events.filter(event => event.type === 'turn.completed').length, 0);
  assert.equal(reopened(claude(done)).round.kind, 'text');
});

test('a turn that really failed stays red and keeps its reason after a reopen, with its last command cut off or failed', async () => {
  const error = { message: 'The model is at capacity.' };
  const cut = reopened(await codex(codexTurn('failed', { status: 'inProgress' }, { error })));
  assert.match(cut.html, /aria-label="失败"/); assert.match(cut.html, /The model is at capacity\./); assert.doesNotMatch(cut.html, /echo step|result-failure/, 'the step it cut off is not the failure');
  const { html } = reopened(await codex(codexTurn('failed', { status: 'failed', exitCode: 1, aggregatedOutput: 'no such file' }, { error })));
  assert.match(html, /The model is at capacity\./);
  assert.doesNotMatch(html.split('</summary>')[0], /echo step/, 'its one line names the command only'); assert.match(html.split('</summary>')[0], /no such file/);
  assert.match(html.split('</summary>')[1], /echo step 19/, 'opened, it shows the whole command');
});

test('a step cut off is a grey square in its folded group, never a cross or a failed count, and its check proves nothing', () => {
  const { entries } = reopened(claude([...opening, call, result('', { interrupted: true })])), step = entries.at(-1);
  assert.deepEqual([step.tool.failed, step.tool.interrupted, step.tool.detail], [true, true, '已中断']);
  const { StepState } = load('src/features/reading/ResultCard.tsx'), { wentWrong, cutOff } = load('src/features/reading/step-end.ts');
  assert.deepEqual([wentWrong(step.tool), cutOff(step.tool)], [false, true]);
  assert.match(renderToStaticMarkup(React.createElement(StepState, { running: false, failed: false, stopped: true })), /data-icon="Stop"/);
  const { passed, failed, checks } = roundFacts([{ ...step, tool: { ...step.tool, phrase: '运行测试' } }]);
  assert.deepEqual([passed, failed, checks[0].unconfirmed], [0, 0, true]);
});
