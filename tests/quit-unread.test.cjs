// A CLI may say it was given a message (`delivered`) long before it reads it (`consumed`). Until then the message waits, and a session that closes has its CLI drop it first.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { createTypedDrafts, createHeldMessages } = require('../electron/app/typed-drafts.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const UNSURE = '上次投递中断，无法确认是否送达。';
function folder(t) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-quit-unread-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
// What waits for the next start, as its row says it, and what that start shows: the words, and why nobody can tell whether they were sent.
function disk(directory) {
  const file = path.join(directory, 'held-messages.json'), report = assert.fail;
  const held = createHeldMessages({ file, threadOf: () => 'thread', has: () => true, report, setTimer() {} });
  const drafts = createTypedDrafts({ file: path.join(directory, 'typed-drafts.json'), has: () => true, report });
  held.returnUnopened(() => true, drafts.giveBack); held.readStanding(drafts.stands);
  return { held, drafts,
    rows: () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).map(({ unsent = false, unsure = false, message }) => [message.text, unsent, unsure]) : [],
    shown: () => drafts.all().kept.flatMap(([, { returned = [] }]) => returned.map(({ text, doubt }) => [text, doubt?.[''] ?? null])) };
}
// A conversation whose turn runs, with a second message its CLI was given and has not read.
async function busy(t, agent, create, directory = folder(t)) {
  const app = { ...disk(directory), directory, events: [] }, provider = { facts: () => [], usage: { summary: () => ({}) }, create };
  app.router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, emit: event => app.events.push(event), heldMessages: app.held,
    resolveSpec: id => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent, cwd: directory, env: { CLAUDE_CONFIG_DIR: directory, CODEX_HOME: directory } }) });
  t.after(() => app.router.close());
  await app.router.start('p', { agent });
  app.said = id => app.events.filter(({ type, payload }) => type === 'input.receipt' && payload.clientMessageId === id).at(-1)?.payload.status;
  app.say = async text => {
    const clientMessageId = randomUUID();
    await app.router.send('p', app.router.snapshot('p').runtimeSessionId, { clientMessageId, text, images: [] }, 'owner');
    await waitFor(() => app.said(clientMessageId) !== 'queued', `${text} is given`);
    return clientMessageId;
  };
  await app.say('work');
  app.waiting = await app.say('stop');
  assert.equal(app.said(app.waiting), 'delivered');
  return app;
}
// onInterrupt: what Claude Code does as it is asked to stop.
async function claude(t, { recalls = true, onInterrupt = () => {} } = {}) {
  const fake = fakeSdk({ auto: false, recalls, interruptResult: { terminal_reason: 'aborted_streaming' } }), asked = [];
  const sdk = { query(spec) {
    const query = fake.sdk.query(spec);
    return { ...query, interrupt(options) { asked.push(options); onInterrupt(fake); return query.interrupt(options); } };
  } };
  const app = await busy(t, 'claude', (spec, emit) => createClaudeSession(spec, emit, { loadSdk: async () => sdk, resolveExecutable: async () => process.execPath,
    credentials: { read: () => 'sk-ant-offline-unread-not-real' }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } }));
  fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: fake.inputs[0].uuid, message: { id: randomUUID(), content: [{ type: 'text', text: 'on it' }] } });
  await waitFor(() => app.router.waitingCount() === 1, 'the first message is read');
  return Object.assign(app, { fake, asked });
}

test('a message Claude Code was given and has not read waits: it is counted, named, dropped from its queue as the app quits, and not sent at the next start', async t => {
  const app = await claude(t);
  assert.deepEqual([app.held.unsent('p').map(({ text }) => text), app.router.leaveWaiting().count, app.rows()], [['stop'], 1, [['stop', true, true]]]);
  await app.router.close();
  assert.deepEqual([app.asked, app.rows()], [[{ cancelQueued: true }], [['stop', true, false]]]);
  assert.deepEqual(disk(app.directory).shown(), [['stop', null]]);
});

test('an app ended without a close, or an older Claude Code that keeps its queue, leaves it as possibly sent, over any number of starts', async t => {
  const ended = await claude(t), old = await claude(t, { recalls: false });
  ended.router.leaveWaiting();
  await old.router.close();
  assert.deepEqual([old.asked, old.rows()], [[undefined], [['stop', true, true]]]);
  for (const { directory } of [ended, old]) for (let again = 0; again < 2; again++) {
    const { drafts, shown } = disk(directory);
    assert.deepEqual(shown(), [['stop', UNSURE]]);
    // The page hands back what it was given, without the reason.
    const [[, { revision, text, quote, returned }]] = drafts.all().kept;
    drafts.keep('p', { revision, text, quote, returned: returned.map(({ doubt, ...draft }) => draft) });
  }
});

test('what the model answers while Claude Code closes was sent, and is not listed', async t => {
  const answers = [{ type: 'stream_event', event: { type: 'message_start', message: { id: 'reply' } } },
    { type: 'assistant', message: { id: 'reply', content: [{ type: 'text', text: 'on it' }] } }];
  for (const answer of answers) {
    const app = await claude(t, { recalls: false, onInterrupt: fake => fake.emit({ ...answer, uuid: randomUUID(), user_message_uuid: fake.inputs[1].uuid }) });
    await app.router.close();
    assert.deepEqual(app.rows(), [], answer.type);
  }
});

// Claude Code 2.1.332, asked to stop as it picks a message up: it drops nothing, names the message in its init and in the result of the turn it cut off,
// and may have written it nowhere.
const picksUp = (fake, { uuid } = fake.inputs.at(-1)) => fake.emit({ type: 'system', subtype: 'init', uuid: randomUUID(), session_id: fake.sessionId, user_message_uuid: uuid,
  apiKeySource: 'ANTHROPIC_API_KEY', model: 'fake-model', capabilities: ['interrupt_cancel_queued_v1'] });
const ends = (fake, { uuid }) => fake.emit({ type: 'result', uuid: randomUUID(), subtype: 'success', terminal_reason: 'completed', queued_turn_count: 0, user_message_uuid: uuid,
  user_message_uuids: [uuid], total_cost_usd: 0, modelUsage: {} });

test('a message Claude Code picks up as the app quits, without a word of the model, is left as possibly sent', async t => {
  const idle = async app => {
    ends(app.fake, app.fake.inputs[1]);
    await waitFor(() => app.router.waitingCount() === 0 && app.events.filter(({ type }) => type === 'session.state').at(-1).payload.state === 'idle', 'both are done');
    app.waiting = await app.say('later');
  };
  const turnEnded = async app => {
    ends(app.fake, app.fake.inputs[0]);
    await waitFor(() => app.events.some(({ type }) => type === 'turn.completed'), 'the first turn ends');
  };
  const pickedUp = async app => {
    await turnEnded(app);
    picksUp(app.fake);
    app.fake.emit({ type: 'system', subtype: 'status', status: 'compacting', uuid: randomUUID(), session_id: app.fake.sessionId });
    await waitFor(() => app.events.some(({ type, payload }) => type === 'context.compacting' && payload.active), 'its init is seen');
  };
  for (const [before, text, onInterrupt] of [[idle, 'later', picksUp], [turnEnded, 'stop', picksUp], [pickedUp, 'stop']]) {
    const app = await claude(t, { onInterrupt });
    await before(app);
    assert.equal(app.said(app.waiting), 'delivered', before.name);
    await app.router.close();
    assert.deepEqual([app.rows(), disk(app.directory).shown()], [[[text, true, true]], [[text, UNSURE]]], before.name);
  }
});

test('a stop already under way that left the queue does not keep the close from dropping it', async t => {
  const app = await claude(t);
  void app.router.interrupt('p', app.router.snapshot('p').runtimeSessionId, { keepQueue: true });
  await app.router.close();
  assert.deepEqual([app.asked.at(-1), app.rows()], [{ cancelQueued: true }, [['stop', true, false]]]);
});

test('after an automatic update it stands as not sent too, and is not sent by itself', async t => {
  const app = await claude(t);
  app.router.pauseTurns();
  await app.router.close();
  const next = disk(app.directory);
  assert.deepEqual([next.shown(), next.rows()], [[['stop', null]], []]);
});

// Codex 0.180: turn/steer is answered at once, and the message's own item follows once the turn has it, by which it is in the saved conversation; a process
// ended between the two leaves no trace of it. takes: it comes while the session closes.
async function codex(t, takes) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() }), given = [];
  const write = value => child.stdout.write(`${JSON.stringify(value)}\n`);
  const take = ({ clientUserMessageId: clientId, input: content }) => write({ method: 'item/completed', params: { threadId: 'thread', turnId: 'turn',
    item: { type: 'userMessage', id: `item-${clientId}`, clientId, content } } });
  const answers = { initialize: { userAgent: 'codex/0.180.0' }, 'turn/start': { turn: { id: 'turn', status: 'inProgress', items: [] } }, 'turn/steer': { turnId: 'turn' },
    'thread/start': { thread: { id: 'thread', status: { type: 'idle' } }, model: 'model-a', reasoningEffort: 'medium',
      sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } };
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const { id, method, params } of String(bytes).trim().split('\n').map(JSON.parse)) if (id !== undefined) {
      // The probe of what this Codex can do asks without a thread.
      const probed = /^(?:thread|turn)\//.test(method) && method !== 'thread/start' && !params.threadId;
      if (!probed && method === 'turn/interrupt' && takes) take(given[1]);
      write(probed ? { id, error: { code: -32602, message: 'missing threadId' } } : { id, result: answers[method] ?? {} });
      if (!probed && ['turn/start', 'turn/steer'].includes(method)) given.push(params);
      if (!probed && method === 'turn/start') take(params);
    }
    done();
  } });
  const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} });
  return Object.assign(await busy(t, 'codex', (spec, emit) => runtime.create(spec, emit)), { take: () => take(given[1]) });
}

test('a message steered into a Codex turn waits until its own item comes, also while the session closes', async t => {
  const read = await codex(t);
  assert.equal(read.router.waitingCount(), 1);
  read.take();
  await waitFor(() => read.router.waitingCount() === 0, 'Codex has it');
  for (const takes of [true, false]) {
    const app = await codex(t, takes);
    await app.router.close();
    assert.deepEqual(app.rows(), takes ? [] : [['stop', true, true]]);
  }
});

test('a CLI that says delivered as it begins on a message has it', async t => {
  const app = await busy(t, 'agy', (spec, emit) => {
    const stream = createEventStream(spec, emit, Date.now), open = async () => { stream.publish('session.state', { state: 'running', reason: null }); return { providerSessionId: 'thread' }; };
    return { start: open, resume: open, status: () => ({ state: 'running', requests: [] }), snapshot: () => stream.snapshot(), async close() {},
      async send({ clientMessageId }) { stream.publish('input.receipt', { clientMessageId, status: 'delivered' }); return { clientMessageId, status: 'delivered' }; } };
  });
  assert.equal(app.router.waitingCount(), 0);
});

test('a message that comes back while the pictures of other terminals fill the room is shown without those that do not fit, and says how many', t => {
  const directory = folder(t), large = `data:image/png;base64,${'A'.repeat(9_000_000)}`, small = 'data:image/png;base64,iVBORw0KGgo=', { held, drafts } = disk(directory);
  drafts.keep('other', { text: '', quote: null, revision: 1, pictures: [1, 2, 3].map(() => ({ name: randomUUID(), data: large })) });
  held.leaveUnsent([{ terminalId: 'p', command: false, message: { clientMessageId: 'm', text: 'stop', images: [large, small], missing: 1 } }], true);
  const next = disk(directory), { returned: [{ text, pictures, missing }] } = next.drafts.all().kept.find(([id]) => id === 'p')[1];
  assert.deepEqual([text, pictures.map(({ data }) => data), missing, next.rows()], ['stop', [small], 2, []]);
  next.drafts.keep('p', null);
  assert.equal(next.held.stands('p'), false, 'the conversation can go on once the owner has seen to it');
});
