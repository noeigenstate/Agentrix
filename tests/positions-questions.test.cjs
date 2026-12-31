// The Engineering Manager of a split lead asks the owner nothing by a card: its question is answered at once with the way over the Researcher.
// The Researcher and a single lead ask as ever, and what a CLI asks permission for reaches the owner from every position.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { session: agySession } = require('./helpers/agy-runtime.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const WAY = /report .*status "question".*options.*Researcher/, SWITCH = 'features.default_mode_request_user_input';
const ASKING = [null, 'researcher'];
function folder(t, close) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-questions-'));
  t.after(async () => { await close(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return root;
}
const cardsOf = events => events.filter(event => event.type === 'request.opened').map(event => event.payload);

// A CLI on stdio, with no process ID: a stop would end the real program of that number. `answer` gives the result of each request it is sent, `replies` what it was told on its own requests.
function peer(answer) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null }), sent = {}, replies = {};
  const say = message => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  child.kill = () => { if (child.exitCode === null) { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); } };
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const message of String(bytes).trim().split('\n').map(line => JSON.parse(line))) {
      if (!message.method) { replies[message.id] = message.result ?? message.error; continue; }
      sent[message.method] = message.params;
      const reply = message.id != null && answer(message);
      if (reply) queueMicrotask(() => say({ id: message.id, ...reply }));
    }
    done();
  } });
  return { child, say, sent, replies };
}

async function claude(t, position) {
  const fake = fakeSdk({ auto: false, preflightSource: 'none', source: 'none', tokenSource: 'claude.ai' }), events = [];
  const root = folder(t, () => session.close());
  const session = createClaudeSession({ owner: 'gui', kind: 'local', position, permissions: 'ask', cwd: root, runtimeSessionId: 'r', env: { CLAUDE_CONFIG_DIR: root } }, event => events.push(event),
    { loadSdk: async () => fake.sdk, resolveExecutable: async () => process.execPath, credentials: { read: () => null }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } });
  await session.start(); await session.send({ clientMessageId: 'm', text: 'work', images: [] });
  const { options } = fake.calls[0], input = { questions: [{ question: 'Which colour?', header: 'h', options: [{ label: 'a' }, { label: 'b' }] }] };
  const hook = async name => (await options.hooks.PreToolUse[0].hooks[0]({ tool_name: name, tool_input: input })).hookSpecificOutput;
  return { options, events, session, hook, use: (name, given = input) => options.canUseTool(name, given, { signal: new AbortController().signal, toolUseID: name }) };
}

test('Claude: the manager has no question tool, and a call of it is told the way', async t => {
  const { options, events, session, hook, use } = await claude(t, 'manager');
  assert.deepEqual(options.disallowedTools, ['AskUserQuestion']);
  const { permissionDecision, permissionDecisionReason } = await hook('AskUserQuestion'), answer = await use('AskUserQuestion');
  assert.deepEqual([permissionDecision, answer.behavior, cardsOf(events), session.snapshot().state], ['deny', 'deny', [], 'running']);
  assert.match(permissionDecisionReason, WAY); assert.match(answer.message, WAY);
  const allowed = use('Bash', { command: 'npm test' });
  await session.answer(cardsOf(events)[0].requestId, { decision: 'allow' });
  assert.equal((await allowed).behavior, 'allow');
});

async function codex(t, position) {
  const played = peer(({ method, params }) => method === 'thread/resume' || method.startsWith('turn/') && !params.threadId ? { error: { code: -32602, message: 'missing threadId' } }
      : { result: method === 'initialize' ? { userAgent: 'codex/0.167.0' } : method === 'turn/start' ? { turn: { id: 'turn', status: 'inProgress', items: [] } }
        : method === 'thread/start' ? { thread: { id: 'thread', turns: [], status: { type: 'idle' } }, cwd: params.cwd, model: 'm', approvalPolicy: params.approvalPolicy,
          approvalsReviewer: 'user', sandbox: { type: params.sandbox === 'read-only' ? 'readOnly' : 'dangerFullAccess' } } : {} });
  const events = [], root = folder(t, () => session.close());
  const session = createCodexRuntime({ platform: 'linux', optionsHome: root, resolveExecutable: async () => 'fake-only', spawnProcess: () => played.child, stopChild: async child => child.kill() }).create({ owner: 'gui', position,
    readOnly: position === 'researcher', permissions: 'full', projectId: 'p', terminalId: 't', cwd: root, env: { CODEX_HOME: root, PATH: '' } }, event => events.push(event));
  await session.start(); await session.send({ clientMessageId: 'm', text: 'work' });
  const ask = (id, method, params) => played.say({ id, method, params: { threadId: 'thread', turnId: 'turn', itemId: id, ...params } });
  return { ...played, events, session, ask, question: id => ask(id, 'item/tool/requestUserInput', { questions: ['one', 'two'].map(name => ({ id: name, header: 'h', question: 'Which?', options: [{ label: 'a' }] })) }) };
}

test('Codex: the manager is offered no question tool, and each question is answered with the way', async t => {
  const { sent, replies, events, session, ask, question } = await codex(t, 'manager');
  assert.equal(sent['thread/start'].config[SWITCH], false);
  question('q');
  await waitFor(() => replies.q, 'the answer');
  assert.deepEqual([Object.keys(replies.q.answers), cardsOf(events), session.snapshot().state], [['one', 'two'], [], 'running']);
  for (const { answers } of Object.values(replies.q.answers)) assert.match(answers.join(), WAY);
  ask('c', 'item/commandExecution/requestApproval', { command: 'npm test' });
  await waitFor(() => cardsOf(events).length, 'the approval card');
  await session.answer(cardsOf(events)[0].requestId, { decision: 'allow' });
  assert.deepEqual(replies.c, { decision: 'accept' });
});

const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387';
async function agy(t, position) {
  const played = peer(({ method }) => ({ initialize: { result: { protocolVersion: 1 } }, 'session/new': { result: { sessionId: SESSION, configOptions: [] } } })[method]);
  const root = folder(t, () => runtime.close());
  const { runtime, events: { all: events } } = agySession(root, { owner: 'gui', position, permissions: 'ask', geminiDir: root },
    { resolveExecutable: () => 'agy', spawnProcess: () => played.child, stopChild: async () => {} });
  await runtime.start(); await runtime.send({ text: 'work', clientMessageId: 'm' });
  const ask = (id, method, params) => played.say({ id, method, params: { sessionId: SESSION, ...params } });
  return { ...played, events, runtime, ask, question: id => ask(id, 'elicitation/create', { mode: 'form', message: 'Which?', requestedSchema: { type: 'object', properties: { pick: { enum: ['a', 'b'] } } } }) };
}

test('Antigravity: the manager is offered no form, and one that comes is refused with the way', async t => {
  const { sent, replies, events, runtime, ask, question } = await agy(t, 'manager');
  assert.deepEqual(sent.initialize.clientCapabilities, {});
  question('q');
  await waitFor(() => replies.q, 'the refusal');
  assert.match(replies.q.message, WAY);
  assert.deepEqual([cardsOf(events), runtime.snapshot().state], [[], 'running']);
  ask('c', 'session/request_permission', { options: [{ optionId: 'yes', kind: 'allow_once' }], toolCall: { toolCallId: 'c', name: 'run_command', rawInput: { CommandLine: 'npm test' } } });
  await waitFor(() => cardsOf(events).length, 'the approval card');
  await runtime.answer(cardsOf(events)[0].requestId, { decision: 'allow' });
  assert.deepEqual(replies.c, { outcome: { outcome: 'selected', optionId: 'yes' } });
});

test('a single lead and the Researcher ask the owner in every CLI as before', async t => {
  for (const position of ASKING) {
    const one = await claude(t, position), two = await codex(t, position), three = await agy(t, position);
    assert.ok(!one.options.disallowedTools?.includes('AskUserQuestion'));
    assert.deepEqual([await one.hook('AskUserQuestion'), two.sent['thread/start'].config[SWITCH], three.sent.initialize.clientCapabilities], [undefined, true, { elicitation: { form: {} } }]);
    const answered = one.use('AskUserQuestion');
    two.question('q'); three.question('q');
    for (const { events } of [one, two, three]) await waitFor(() => cardsOf(events).length === 1, 'the question card');
    await one.session.answer(cardsOf(one.events)[0].requestId, { answers: { 0: 'a' } });
    await two.session.answer(cardsOf(two.events)[0].requestId, { answers: { one: 'a', two: 'a' } });
    await three.runtime.answer(cardsOf(three.events)[0].requestId, { answers: { pick: 'b' } });
    assert.deepEqual([(await answered).updatedInput.answers, two.replies.q.answers.one, three.replies.q.content], [{ 'Which colour?': 'a' }, { answers: ['a'] }, { pick: 'b' }]);
  }
});
