// Whether an owner's message arrived is read from the agent's own saved conversation, by the id it was sent with. Without that nothing is claimed: it stays possibly sent.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createTypedDrafts, createHeldMessages } = require('../electron/app/typed-drafts.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { encodeClaudeCwd } = require('../electron/claude-sessions.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const SESSION = randomUUID();
const settle = async () => { for (let step = 0; step < 100; step++) await Promise.resolve(); };
function folder(t) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-delivered-proof-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
// The transcript as Claude Code writes it, each record after the one before.
function transcript(directory) {
  const file = path.join(directory, 'projects', encodeClaudeCwd(directory), `${SESSION}.jsonl`);
  let parentUuid = null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = record => {
    const entry = { parentUuid, isSidechain: false, uuid: randomUUID(), sessionId: SESSION, cwd: directory, timestamp: new Date().toISOString(), ...record };
    if (entry.uuid) parentUuid = entry.uuid;
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  };
  return { write,
    user: (content, uuid = randomUUID(), more) => write({ type: 'user', uuid, message: { role: 'user', content }, ...more }),
    reply: text => write({ type: 'assistant', message: { id: randomUUID(), role: 'assistant', model: 'fake-model', content: [{ type: 'text', text }] } }),
    compact() {
      write({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', parentUuid: null, compactMetadata: { trigger: 'manual', preTokens: 1 } });
      this.user('what was said before', undefined, { isCompactSummary: true });
    } };
}
const unsureRow = (id, text = 'did it arrive') => ({ terminalId: 'p', command: false, unsure: true, message: { clientMessageId: id, text, images: [] } });

// One start of the app with a Claude conversation in pane p. rows: what the last start left there as possibly sent.
async function start(t, directory, { rows = [], resume = true } = {}) {
  const { getSessionMessages } = await import('@anthropic-ai/claude-agent-sdk');
  const fake = fakeSdk({ auto: false, sessionId: SESSION, interruptResult: { terminal_reason: 'aborted_streaming' } }), events = [], pages = [], report = assert.fail;
  const app = { fake, events, held: createHeldMessages({ file: path.join(directory, 'held.json'), threadOf: () => SESSION, has: () => true, report, setTimer() {} }),
    drafts: createTypedDrafts({ file: path.join(directory, 'typed.json'), has: () => true, report }) };
  if (rows.length) app.held.leaveUnsent(rows, false);
  app.held.returnUnopened(() => true, app.drafts.giveBack); app.held.readStanding(app.drafts.stands); app.held.readGiven?.(app.drafts);
  const provider = { facts: () => [], usage: { summary: () => ({}) }, create(spec, emit) {
    const session = createClaudeSession(spec, emit, { loadSdk: async () => ({ ...fake.sdk, getSessionMessages }), resolveExecutable: async () => process.execPath,
      credentials: { read: () => 'sk-ant-offline-proof-not-real' }, usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) } }), { loadOlderHistory } = session;
    return Object.defineProperty(session, 'loadOlderHistory', { value: async options => { const page = await loadOlderHistory(options); pages.push(page); return page; } });
  } };
  // The saved conversation was read to its beginning.
  app.read = async () => { await waitFor(() => pages.at(-1)?.nextCursor === null, 'the conversation is read'); await settle(); };
  app.router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, emit: event => events.push(event), heldMessages: app.held,
    resolveSpec: id => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent: 'claude', cwd: directory, env: { CLAUDE_CONFIG_DIR: directory },
      ...(resume && { providerSessionId: SESSION }) }) });
  t.after(() => app.router.close());
  await app.router.start('p', { agent: 'claude', resume });
  app.said = id => events.filter(({ type, payload }) => type === 'input.receipt' && payload.clientMessageId === id).at(-1)?.payload.status;
  app.shown = () => app.drafts.all().kept.flatMap(([, { returned = [] }]) => returned.map(({ text }) => text));
  app.say = async text => {
    const clientMessageId = randomUUID();
    await app.router.send('p', app.router.snapshot('p').runtimeSessionId, { clientMessageId, text, images: [] }, 'owner');
    await waitFor(() => app.said(clientMessageId) === 'delivered', `${text} is given`);
    return clientMessageId;
  };
  return app;
}

test('a message left as possibly sent is unsent no more once the reopened conversation has it, also where a compaction or a running turn took it', async t => {
  const cases = {
    'as a message': (log, id) => log.user('did it arrive', id),
    'before a compaction': (log, id) => { log.user('did it arrive', id); log.reply('yes'); log.compact(); },
    'into a running turn': (log, id) => log.write({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'did it arrive', source_uuid: id } }),
  };
  for (const [name, write] of Object.entries(cases)) {
    const directory = folder(t), id = randomUUID(), log = transcript(directory);
    log.user('work'); log.reply('on it'); write(log, id); log.reply('done');
    const app = await start(t, directory, { rows: [unsureRow(id)] });
    await waitFor(() => app.said(id) === 'consumed', name);
    assert.deepEqual([app.shown(), app.router.standsUnsent('p'), app.fake.inputs], [[], false, []], name);
    const told = app.router.snapshot('p').events.filter(({ type, payload }) => type === 'input.receipt' && payload.clientMessageId === id);
    assert.deepEqual(told.map(({ payload }) => payload.status), ['consumed'], 'a window loaded later hears it');
    await app.router.close();
    assert.deepEqual((await start(t, directory)).shown(), [], 'nor at the next start');
  }
});

test('one the conversation does not have stays possibly sent: the same words under another id, or a note that it was queued, prove nothing', async t => {
  const directory = folder(t), id = randomUUID(), log = transcript(directory);
  log.user('did it arrive'); log.write({ type: 'queue-operation', uuid: undefined, operation: 'enqueue', content: 'did it arrive', source_uuid: id }); log.reply('done');
  const app = await start(t, directory, { rows: [unsureRow(id)] });
  await app.read();
  assert.deepEqual([app.said(id), app.shown(), app.router.standsUnsent('p')], [undefined, ['did it arrive'], true]);
});

test('a message whose delivery is unknown after a stop is settled from the saved conversation, and stays unknown without it', async t => {
  for (const written of [true, false]) {
    const directory = folder(t), log = transcript(directory);
    log.user('work'); log.reply('on it');
    const app = await start(t, directory), id = await app.say('go on');
    if (written) { log.user('go on', id); log.reply('going'); log.compact(); }
    void app.router.interrupt('p', app.router.snapshot('p').runtimeSessionId, {});
    await waitFor(() => app.events.some(({ type, payload }) => type === 'input.receipt' && payload.clientMessageId === id && payload.status === 'unknown'), 'nobody can tell');
    if (written) await waitFor(() => app.said(id) === 'consumed', 'it is there'); else await app.read();
    assert.equal(app.said(id), written ? 'consumed' : 'unknown');
  }
});

test('the question before the app quits counts no message Claude Code has written in its conversation, and still counts one it has not', async t => {
  // A new conversation has no transcript before its first message is written.
  for (const resume of [true, false]) {
    const directory = folder(t), log = transcript(directory);
    if (resume) { log.user('work'); log.reply('on it'); }
    const app = await start(t, directory, { resume }), id = await app.say('one more');
    assert.equal(app.router.waitingCount(), 1, 'given, and written nowhere');
    log.user('one more', id);
    await waitFor(() => app.router.waitingCount() === 0, 'it is written');
    assert.deepEqual([app.router.leaveWaiting().count, app.held.unsent('p')], [0, []]);
    const next = await app.say('and this');
    log.write({ type: 'queue-operation', uuid: undefined, operation: 'enqueue', source_uuid: next });
    assert.deepEqual([app.router.leaveWaiting().count, app.held.unsent('p').every(row => row.id === next)], [1, true], 'only queued');
    await app.router.close();
    assert.deepEqual((await start(t, directory)).shown(), ['and this']);
  }
});

test('a window loaded while a message waits for a change is told that main still has it, and it goes out once', async t => {
  const sent = [], gate = Promise.withResolvers();
  const provider = { facts: () => [], apiState: () => ({ status: 'ready', reason: null }), route: () => ({ billing: 'api', refusal: null }), usage: { summary: () => ({}) }, create(spec, emit) {
    const stream = createEventStream(spec, emit, Date.now);
    const open = async () => { stream.provider('thread'); stream.publish('session.state', { state: 'idle', reason: null }); return { providerSessionId: 'thread' }; };
    return { start: open, resume: open, status: () => ({ state: 'idle', requests: [] }), snapshot: () => stream.snapshot(), async close() {}, applyMode: () => gate.promise,
      async send({ clientMessageId, text }) { sent.push(text); stream.publish('input.receipt', { clientMessageId, status: 'consumed' }); return { clientMessageId, status: 'consumed' }; } };
  } };
  const router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, emit() {},
    resolveSpec: id => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent: 'codex', cwd: '/repo' }) });
  t.after(() => router.close());
  await router.start('p', { agent: 'codex' });
  void router.applyMode('p'); await settle();
  const id = randomUUID(), answer = router.send('p', router.snapshot('p').runtimeSessionId, { clientMessageId: id, text: 'held', images: [] }, 'owner');
  await settle();
  assert.deepEqual([router.snapshot('p').waiting, sent], [[id], []]);
  gate.resolve(); await answer;
  assert.deepEqual([router.snapshot('p').waiting, sent], [undefined, ['held']]);
});

test('a notice is looked for in the saved conversation by the id it was written with, also where a running turn took it', async t => {
  const directory = folder(t), log = transcript(directory), [asked, joined, queued] = [randomUUID(), randomUUID(), randomUUID()], notice = '[Agentrix] Role ended.';
  log.user('work'); log.user(notice, asked); log.reply('on it');
  log.write({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: notice, source_uuid: joined } });
  log.write({ type: 'queue-operation', uuid: undefined, operation: 'enqueue', content: notice, source_uuid: queued }); log.reply('done');
  const app = await start(t, directory);
  assert.deepEqual(await app.router.savedInputs('p', [asked, joined, queued]), new Set([asked, joined]));
  assert.deepEqual(await app.router.savedInputs('none', [asked]), new Set());
});
