const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');

const runId = '9eaf2aae-3cb6-4149-b9c8-a071df424bd7';

test('mail waiting for a role is kept while that role is stopped and resumed, then reaches it once', async t => {
  const pendingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'room-hunt-'));
  t.after(() => fs.rmSync(pendingDirectory, { recursive: true, force: true }));
  const stopping = Promise.withResolvers(), confirmed = Promise.withResolvers(), sent = [], launched = [], states = [];
  const review = { id: 'review', name: '审查', agent: 'claude', model: 'claude-review', access: 'scoped', presence: { state: 'offline', reason: 'not_logged_in' } };
  const room = { project: { id: 'p' }, terminalId: 't', segmentId: 's', runs: [], roles: [{ id: 'lead', agent: 'codex' }, review], leadSeat: 'lead', conductor: true };
  const api = createRoomSend({
    scope: () => room, pendingDirectory, scheduleTimer: () => ({}), report: assert.fail, record: async () => true,
    completeTargets: (_room, _entry, [item]) => { states.push(item.status); },
    intervene: async (...args) => { sent.push(args[2]); return { status: 'delivered' }; },
    launch: async (_room, _role, options) => { launched.push(options); return { runId: 'resumed-run' }; },
    stop: async () => { stopping.resolve(); return { status: 'delivered' }; }, confirmStop: () => confirmed.promise,
  });
  t.after(() => api.dispose());
  const { deliveries: [first] } = await api.send('p', 't', { text: '顺便看下日志', targets: [{ seat: 'review' }] });
  assert.equal(first.status, 'waiting');
  // The role comes back with a run of its own, which gets stuck before the next look at the waiting mail.
  delete review.presence;
  room.runs = [{ id: runId, cwd: '/project', title: '复查', seat: 'review', agent: 'claude', state: 'running', startedAt: 1, session: 'old' }];
  const resumed = api.stopAndResume('p', 't', runId);
  await stopping.promise;
  await api.refreshRoom('p', 't');
  assert.deepEqual([states, api.hasWaitingMail('t')], [['waiting'], true]);
  room.runs[0].state = 'stopped';
  confirmed.resolve({ started: { session: 'old' } });
  await resumed;
  room.runs.push({ ...room.runs[0], id: 'resumed-run', state: 'running', startedAt: 2 });
  await api.refreshRoom('p', 't');
  assert.equal(launched.length, 1);
  assert.deepEqual(sent.map(text => text.includes('顺便看下日志')), [true]);
  assert.equal(api.hasWaitingMail('t'), false);
});

for (const [text, waits] of [['# 登录页\n按这个改', true], ['/home/app/log 里有报错', true], ['!important\n先改这个', true], ['/model', false], ['!ls', false]]) {
  test(`a message sent during a round ${waits ? 'holds' : 'never holds'} its completion: ${JSON.stringify(text)}`, () => {
    const project = { id: 'project', unread: 0 }, alerts = [];
    const spec = { owner: 'gui', agent: 'codex', terminalId: 'pane', runtimeSessionId: 'runtime' };
    const s = { terminalId: 'pane', projectId: 'project', agent: 'codex', nativeStructured: true, nativeRuntimeSessionId: 'runtime', cliActive: true,
      nativeMessages: new Map(), nativeUsage: { apply() {} }, promptQueue: new PromptQueue(), completionWork: new CompletionWork() };
    const deps = { sessions: new Map([['pane', s]]), nativeSpecs: new Map([['pane', spec]]), now: () => 1000, scheduleState() {}, broadcast() {},
      store: { findTerminal: () => ({ project }), expectCompletion() {}, setRestore() {}, complete: () => true },
      summarizeTask: () => '', scrubProjectSkills: async () => {}, notifyCompletion: () => alerts.push('complete') };
    Object.assign(deps, createTurnActivity(deps));
    const host = createShellEvents(deps);
    const event = (type, receivedAtMs, payload, turnId) => host.structuredEvent('pane', { runtimeSessionId: 'runtime', type, receivedAtMs, payload, turnId });
    event('turn.started', 2000, { origin: 'user' }, 't1');
    host.rememberNativeInput(spec, { clientMessageId: 'next', text }, 'owner');
    event('input.receipt', 2100, { clientMessageId: 'next', status: 'queued' });
    event('turn.completed', 2200, { status: 'completed' }, 't1');
    assert.deepEqual(alerts, waits ? [] : ['complete']);
    if (!waits) return;
    event('input.receipt', 2300, { clientMessageId: 'next', status: 'consumed' });
    event('turn.started', 2300, { origin: 'user' }, 't2');
    event('turn.completed', 2400, { status: 'completed' }, 't2');
    assert.deepEqual(alerts, ['complete']);
  });
}

test('a message sent while Claude works waits in the conversation exactly when it holds the round', () => {
  for (const [text, waits] of [['!important\n先改这个', true], ['/model 换一个\n再继续', true], ['!important\n[Image #1]', true], ['/model 看图\r\n[Image #1]', true],
    ['!ls', false], ['/model opus', false], [' /usage\n', false]]) {
    const log = new ConversationLog(() => {}), queue = new PromptQueue(() => {}, { now: () => 1000 });
    claudeConversation(log, { type: 'queue-operation', operation: 'enqueue', content: text, timestamp: new Date(1000).toISOString(), uuid: 'u' });
    queue.enqueue(text, 1000, 'u');
    assert.deepEqual([log.queue.length, queue.items.length], waits ? [1, 1] : [0, 0], JSON.stringify(text));
  }
});
