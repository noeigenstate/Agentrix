// A long conversation read back to its first message after a restart or a window reload: Claude's transcript with the Agent SDK's own
// decoder, here and on a server, and a Codex thread, both through the router and the window's own model.
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { encodeClaudeCwd } = require('../electron/claude-sessions.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createOlderPages } = require('../electron/features/claude-sdk/history.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

const count = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => `Question ${from + index}`);
function scratch(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-long-pages-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  return { root, cwd };
}
// A transcript as Claude Code writes it. Before each round named in `compactAt` the conversation is compacted, and the last round is
// kept word for word: only the boundary names it, so it stands in the file once, before that boundary.
function transcript(id, cwd, { rounds, tools = 0, bytes = 20, compactAt = [] }) {
  const entries = [];
  let parent = null, at = Date.parse('2026-12-01T00:00:00Z');
  const add = entry => {
    entries.push({ parentUuid: parent, isSidechain: false, cwd, sessionId: id, uuid: randomUUID(), timestamp: new Date(at += 1000).toISOString(), ...entry });
    return parent = entries.at(-1).uuid;
  };
  const says = (message, content) => add({ type: 'assistant', message: { id: message, role: 'assistant', model: 'claude-opus-5-6', content: [content], stop_reason: null } });
  let round = [];
  for (let n = 1; n <= rounds; n++) {
    if (compactAt.includes(n)) {
      const logicalParentUuid = parent;
      parent = null;
      add({ type: 'system', subtype: 'compact_boundary', logicalParentUuid, compactMetadata: { trigger: 'auto', preTokens: 1 } });
      const { compactMetadata } = entries.at(-1), anchorUuid = add({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'Summary' } });
      compactMetadata.preservedMessages = { anchorUuid, uuids: round };
    }
    round = [add({ type: 'user', message: { role: 'user', content: `Question ${n}` } })];
    const message = `msg_${randomUUID()}`, calls = Array.from({ length: tools }, () => `toolu_${randomUUID()}`);
    round.push(says(message, { type: 'text', text: `Working ${n}` }));
    for (const call of calls) round.push(says(message, { type: 'tool_use', id: call, name: 'Read', input: { file_path: 'a.txt' } }));
    for (const call of calls) round.push(add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call, content: 'x'.repeat(bytes) }] } }));
    round.push(says(`msg_${randomUUID()}`, { type: 'text', text: `Answer ${n}` }));
  }
  return entries;
}
const jsonl = entries => entries.map(entry => JSON.stringify(entry)).join('\n') + '\n';

// The window opens, then scrolls to the top.
async function readAll(router) {
  const { fromSnapshot, prependHistoryEvents } = await import('../src/features/native-session/native-model.ts');
  const snapshot = router.snapshot('t');
  let model = fromSnapshot(snapshot), pages = 0;
  const { runtimeSessionId } = snapshot;
  while (model.history.hasEarlier) {
    assert.ok(++pages < 200, 'paging ends');
    model = prependHistoryEvents(model, await router.historyPage('t', runtimeSessionId, { cursor: model.history.cursor }));
  }
  const items = model.order.map(id => model.items[id]), texts = kind => items.filter(item => item.kind === kind).map(item => item.content.text);
  return { questions: texts('user-message'), replies: texts('agent-message'), tools: items.filter(item => item.kind === 'tool'), pages, hasEarlier: snapshot.hasEarlier };
}
async function openClaude(t, entries, { id, root, cwd, ssh = null }) {
  const config = path.join(root, 'claude'), folder = path.join(config, 'projects', encodeClaudeCwd(cwd));
  if (!ssh) { fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(path.join(folder, `${id}.jsonl`), jsonl(entries)); }
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  t.after(() => { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before; });
  const sdk = { ...await import('@anthropic-ai/claude-agent-sdk'), query: fakeSdk({ sessionId: id }).sdk.query };
  const claude = createClaudeRuntime({ directory: root, loadSdk: async () => sdk, resolveExecutable: async () => 'synthetic-only',
    safeStorage: { isEncryptionAvailable: () => true, encryptString: Buffer.from, decryptString: String },
    ...(ssh && { launchRemote: async () => ({ cwd, connection: ssh }) }) });
  const router = createRouter({ claude, settings: { get: () => ({}) }, emit() {}, resolveSpec: (terminalId, agent) => ({ owner: 'gui',
    kind: ssh ? 'ssh' : 'local', agent, projectId: 'p', terminalId, cwd, providerSessionId: id, env: { PATH: '', HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config } }) });
  t.after(async () => { await router.close(); await claude.close(); });
  await router.start('t', { agent: 'claude', resume: true });
  return router;
}

for (const [name, shape] of Object.entries({
  'compacted twice, each keeping the last round': { rounds: 90, tools: 1, compactAt: [40, 80] },
  'of more than 1000 records': { rounds: 600 },
  'whose rounds use many tools': { rounds: 60, tools: 20 },
  'whose tools say more than the stream keeps': { rounds: 100, tools: 1, bytes: 60000 },
})) test(`a reopened Claude conversation ${name} pages back to its first message, nothing twice or out of order`, async t => {
  const id = randomUUID(), place = scratch(t), router = await openClaude(t, transcript(id, place.cwd, shape), { id, ...place });
  const all = await readAll(router);
  assert.deepEqual(all.questions, count(1, shape.rounds));
  assert.deepEqual(all.replies, all.questions.flatMap(text => [text.replace('Question', 'Working'), text.replace('Question', 'Answer')]));
  assert.equal(all.tools.length, shape.rounds * (shape.tools ?? 0));
  assert.ok(all.tools.every(item => item.content.name === 'Read' && item.status === 'completed'));
});

test('a short Claude conversation says at once that nothing is earlier', async t => {
  const id = randomUUID(), place = scratch(t), router = await openClaude(t, transcript(id, place.cwd, { rounds: 5 }), { id, ...place });
  assert.deepEqual(await readAll(router), { questions: count(1, 5), replies: count(1, 5).flatMap(text => [text.replace('Question', 'Working'), text.replace('Question', 'Answer')]),
    tools: [], pages: 0, hasEarlier: false });
});

test('an SSH conversation pages back on its server’s transcript, and says where the server gave no more', async t => {
  const id = randomUUID(), place = scratch(t);
  for (const skipped of [0, 7000]) {
    const data = Buffer.from((skipped ? '"cut line"}\n' : '') + jsonl(transcript(id, '/srv/p', { rounds: 80, compactAt: [70] })));
    const connection = { close() {}, async request(op, { offset }) {
      if (op !== 'claude-transcript') return { version: '2.1.332' };
      return { size: data.length, skipped, data: data.subarray(offset, offset + 50000).toString('base64') };
    } };
    const all = await readAll(await openClaude(t, null, { id, root: place.root, cwd: '/srv/p', ssh: connection }));
    assert.deepEqual(all.questions, count(1, 80));
    assert.equal(all.replies[0], skipped ? '（更早的消息没有读取；完整内容仍保存在服务器的对话记录里）' : 'Working 1');
  }
});

test('Claude pages end before the first held item its transcript knows, are read once for a scroll, and let go', async () => {
  const items = Array.from({ length: 12 }, (_, n) => ({ type: 'item.upsert', itemId: `m${n}:0`, turnId: null, payload: { kind: 'agent-message', status: 'completed', content: { text: `${n}` } } }));
  const timers = { setTimeout: run => { timers.run = run; return 1; }, clearTimeout() {} };
  let reads = 0, fail = true;
  const pages = createOlderPages(async () => { reads++; if (fail) throw new Error('offline'); return { items, skipped: 0 }; }, timers);
  const cursor = pages.cursor([{ itemId: 'shell:1' }, { itemId: 'not-sent-yet' }, { itemId: 'm8:1' }, { itemId: 'm9:0' }]);
  await assert.rejects(pages.page({ cursor }), /offline/);
  fail = false;
  const first = await pages.page({ cursor, limit: 5 }), second = await pages.page({ cursor: first.nextCursor, limit: 5 });
  assert.deepEqual([first, second].map(page => page.events.map(event => event.payload.content.text).join()), ['3,4,5,6,7', '0,1,2']);
  assert.deepEqual([second.nextCursor, reads], [null, 2]);
  timers.run();
  await pages.page({ cursor: first.nextCursor });
  assert.equal(reads, 3);
  assert.deepEqual(await pages.page({ cursor: 'before:gone' }), { events: [], nextCursor: null });
});

// A Codex thread server: `turns` newest first; whole pages, as the real one gives them.
async function openCodex(t, turns, resume) {
  const { root, cwd } = scratch(t), child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  const answers = {
    initialize: () => ({ userAgent: 'codex/0.180.0', platformFamily: 'unix' }),
    'thread/turns/list': ({ cursor, limit }) => { const from = Number(cursor ?? 0), data = turns.slice(from, from + limit);
      return { data, nextCursor: from + data.length < turns.length ? String(from + data.length) : null }; },
  };
  for (const method of ['thread/start', 'thread/resume']) answers[method] = () => ({ thread: { id: 'thread', status: { type: 'idle' } }, cwd,
    sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' });
  child.stdin = new Writable({ write(chunk, _encoding, done) {
    for (const { id, method, params } of String(chunk).split('\n').filter(Boolean).map(JSON.parse)) if (id !== undefined) {
      // The start asks each method without a thread, to learn whether this Codex has it.
      if (/^(?:thread|turn)\//.test(method) && method !== 'thread/start' && !params?.threadId) send({ id, error: { code: -32602, message: 'missing threadId' } });
      else send({ id, result: answers[method]?.(params) ?? {} });
    }
    done();
  } });
  const codex = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} });
  const router = createRouter({ codex, claude: { usage: { summary: () => ({}) } }, settings: { get: () => ({}) }, emit() {},
    resolveSpec: (terminalId, agent) => ({ owner: 'gui', agent, projectId: 'p', terminalId, cwd, providerSessionId: resume ? 'thread' : null, env: { CODEX_HOME: root } }) });
  t.after(() => router.close());
  await router.start('t', { agent: 'codex', resume });
  return { router, notify: (method, params) => send({ method, params: { threadId: 'thread', ...params } }) };
}
const codexTurn = (n, steps) => ({ id: `turn-${n}`, status: 'completed', items: [{ id: `u${n}`, type: 'userMessage', content: [{ type: 'text', text: `Question ${n}` }] },
  ...Array.from({ length: steps }, (_, step) => ({ id: `a${n}-${step}`, type: 'agentMessage', text: `Answer ${n}.${step}` }))] });

for (const [name, before] of [['reopened', 60], ['begun in this sitting', 0]]) test(`a Codex conversation ${name} has no hole after a long run and a window reload`, async t => {
  const turns = Array.from({ length: before }, (_, n) => codexTurn(n + 1, 2)).reverse(), { router, notify } = await openCodex(t, turns, before > 0);
  for (let n = before + 1; n <= before + 45; n++) {
    const turn = codexTurn(n, 30);
    notify('turn/started', { turn: { ...turn, status: 'inProgress', items: [] } });
    for (const item of turn.items) notify('item/completed', { turnId: turn.id, item });
    turns.unshift(turn);
    notify('turn/completed', { turn: { ...turn, items: [] } });
  }
  const { waitFor } = await import('../scripts/wait.mjs');
  await waitFor(() => router.snapshot('t').events.some(event => event.itemId === `a${before + 45}-29`), 'the last live item');
  const all = await readAll(router);
  assert.deepEqual(all.questions, count(1, before + 45));
  assert.deepEqual(all.replies, [...turns].reverse().flatMap(turn => turn.items.slice(1).map(item => item.text)));
});

test('the list of earlier conversations tells when the last message was, not when the file was last written', async t => {
  const { root, cwd } = scratch(t), config = path.join(root, 'claude'), folder = path.join(config, 'projects', encodeClaudeCwd(cwd));
  fs.mkdirSync(folder, { recursive: true });
  const save = (rounds, written, last = '') => {
    const id = randomUUID(), file = path.join(folder, `${id}.jsonl`);
    fs.writeFileSync(file, jsonl(transcript(id, cwd, { rounds })) + last);
    fs.utimesSync(file, written, written);
    return id;
  };
  const start = Date.parse('2026-12-01T00:00:00Z'), day = start / 1000 + 86400;
  const renamed = save(1, day + 9, `${JSON.stringify({ type: 'custom-title', customTitle: 'Named later' })}\n`), newer = save(3, day), long = save(1, day - 9, `${JSON.stringify({ type: 'x', data: 'x'.repeat(70000) })}\n`);
  const claude = createClaudeRuntime({ directory: root, env: {} });
  t.after(() => claude.close());
  const { sessions } = await claude.listHistory({ agent: 'claude', kind: 'local', cwd, env: { CLAUDE_CONFIG_DIR: config, HOME: root, USERPROFILE: root } });
  assert.deepEqual(sessions.map(row => [row.id, row.at]), [[long, (day - 9) * 1000], [newer, start + 9000], [renamed, start + 3000]]);
});
