// listHistory of Claude, Codex and Antigravity, here and over SSH: one page of a folder's own saved conversations, newest first,
// and an owner's pick that opens as that conversation or fails. AGENTRIX_REAL_HISTORY=1 also asks the installed programs, in
// throw-away folders and homes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const { PassThrough, Writable } = require('node:stream');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { listHistory, historyPage } = require('../electron/features/agy-acp/history-list.cjs');
const { runtimeFiles } = require('../integration/dispatch.cjs');

const secret = 'sk-ant-api03-abcdefghijklmnop';
const slug = folder => folder.replace(/[^A-Za-z0-9]/g, '-');
function scratch(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-history-list-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const folder = name => { const made = path.join(root, name); fs.mkdirSync(made, { recursive: true }); return made; };
  return { root, folder };
}
// A transcript as Claude Code keeps it, last written `at` seconds after the epoch.
function save(config, folder, at, { cwd = folder, text = 'A question', extra = [] } = {}) {
  const id = randomUUID(), directory = path.join(config, 'projects', slug(folder)), file = path.join(directory, `${id}.jsonl`);
  fs.mkdirSync(directory, { recursive: true });
  const entry = { type: 'user', uuid: randomUUID(), parentUuid: null, sessionId: id, ...(cwd && { cwd }), timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: text } };
  fs.writeFileSync(file, [entry, ...extra].map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.utimesSync(file, at, at);
  return id;
}
async function pages(list) {
  const all = [];
  for (let cursor; cursor !== null;) { const page = await list(cursor); all.push(page.sessions); cursor = page.nextCursor; }
  return all;
}

test('Claude lists only the folder’s own conversations, also under another spelling of it, with short masked titles', async t => {
  const { root, folder } = scratch(t), config = folder('config'), cwd = folder('my.project'), twin = folder('my-project'), link = path.join(root, 'link');
  fs.symlinkSync(cwd, link, 'junction');
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  t.after(() => { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before; });
  const plain = save(config, cwd, 1000), alias = save(config, link, 2000, { text: 'By another name' });
  save(config, twin, 3000); save(config, cwd, 3500, { cwd: null });
  const pictured = save(config, cwd, 4000, { text: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(600000) } }, { type: 'text', text: 'Look' }] });
  const named = save(config, cwd, 5000, { extra: [{ type: 'custom-title', customTitle: `Use ${secret} ${'字'.repeat(400)}` }] });
  const factory = createClaudeRuntime({ directory: folder('data'), env: {} });
  t.after(() => factory.close());
  const spec = { agent: 'claude', kind: 'local', cwd: link, env: process.env };
  const { sessions, nextCursor } = await factory.listHistory(spec);
  assert.deepEqual([sessions.map(row => [row.id, row.at]), nextCursor], [[[named, 5e6], [pictured, 4e6], [alias, 2e6], [plain, 1e6]], null]);
  assert.deepEqual([sessions[2].title, sessions[3].title], ['By another name', 'A question']);
  assert.ok(sessions[0].title.startsWith('Use <secret> 字') && Array.from(sessions[0].title).length === 200);
  for (let at = 1; at <= 65; at++) save(config, cwd, 10000 + at);
  const listed = await pages(cursor => factory.listHistory(spec, { cursor }));
  assert.deepEqual([listed.map(page => page.length), new Set(listed.flat().map(row => row.id)).size], [[30, 30, 9], 69]);
  await assert.rejects(factory.listHistory(spec, { cursor: 'newest' }), { code: 'invalid_cursor' });
  await assert.rejects(factory.listHistory(spec, { signal: AbortSignal.abort() }), { code: 'session_closed' });
});

test('SSH Claude asks the server for a page over a read-only channel and closes it; a picked conversation that is gone starts no new one', async t => {
  const { folder } = scratch(t), requests = [], id = randomUUID();
  let closed = 0, fail = null;
  const connection = { close: () => { closed++; }, request: async (op, data) => {
    requests.push([op, data]);
    if (op === 'claude-check') return { version: '2.1.317' };
    if (fail) throw fail;
    if (op === 'claude-transcript') throw Object.assign(new Error('none'), { code: 'claude_transcript_missing' });
    return { sessions: [{ id, title: `Key ${secret}`, at: 5 }], nextCursor: `5:${id}` };
  } };
  const launches = [], sdk = { getSessionMessages: async () => [] };
  const factory = createClaudeRuntime({ directory: folder('data'), loadSdk: async () => sdk,
    launchRemote: async (_spec, options) => { launches.push(options.readOnly); return { cwd: '/srv/p', connection }; } });
  t.after(() => factory.close());
  const spec = { agent: 'claude', kind: 'ssh', owner: 'gui', cwd: '/srv/p' };
  assert.deepEqual(await factory.listHistory(spec, { cursor: `9:${id}` }), { sessions: [{ id, title: 'Key <secret>', at: 5 }], nextCursor: `5:${id}` });
  assert.deepEqual([requests[1], launches, closed, spec.cwd], [['claude-history', { cursor: `9:${id}` }], [true], 1, '/srv/p']);
  fail = Object.assign(new Error('gone'), { code: 'ssh_disconnected' });
  await assert.rejects(factory.listHistory(spec), error => error.code === 'ssh_start_failed' && closed === 2);
  fail = null;
  for (const allowFreshResume of [false, undefined]) {
    const events = [], runtime = factory.create({ ...spec, runtimeSessionId: randomUUID(), providerSessionId: id, allowFreshResume }, event => events.push(event));
    await runtime.start();
    if (allowFreshResume === false) await assert.rejects(runtime.replayHistory(), /resume_history_unavailable/);
    else assert.deepEqual(await runtime.replayHistory(), { providerSessionId: null });
    assert.equal(events.some(event => event.payload?.code === 'conversation_missing'), allowFreshResume !== false);
    await runtime.close();
  }
});

test('the server lists its own folder’s conversations in pages, newest first, and follows no link', t => {
  const { root, folder } = scratch(t), config = folder('config'), cwd = folder('my.project'), twin = folder('my-project'), outside = folder('outside');
  const named = save(config, cwd, 3000, { extra: [{ type: 'ai-title', aiTitle: 'Own title' }] });
  const asked = save(config, cwd, 2000, { text: '<command-name>/clear</command-name>', extra: [{ type: 'user', message: { content: [{ type: 'text', text: 'Then this' }] } }] });
  save(config, twin, 4000); save(config, cwd, 5000, { cwd: null });
  if (process.platform !== 'win32') fs.symlinkSync(path.join(config, 'projects', slug(cwd), `${named}.jsonl`), path.join(config, 'projects', slug(cwd), `${randomUUID()}.jsonl`));
  const script = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("w", sys.argv[1]); w = importlib.util.module_from_spec(spec); spec.loader.exec_module(w)
worker = w.Worker(lambda message: None); worker.coding_root = sys.argv[2]
def refused(cursor):
    try: worker.claude_history(cursor)
    except ValueError as error: return str(error)
out = [refused(None)]
worker.claude_launch = ("claude", {"CLAUDE_CONFIG_DIR": sys.argv[3]})
out.append(worker.claude_history(None)); w.CLAUDE_HISTORY_ROWS = 1
first = worker.claude_history(None); out += [first, worker.claude_history(first["nextCursor"]), refused("../x"), refused(5)]
worker.coding_root = sys.argv[4]; out.append(worker.claude_history(None))
print(json.dumps(out))`;
  const file = path.join(root, 'ask.py');
  fs.writeFileSync(file, script);
  const run = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', file, path.resolve(__dirname, '../integration/remote-worker.py'), cwd, config, outside], { encoding: 'utf8' });
  if (run.error?.code === 'ENOENT') return t.skip('Python is not installed');
  assert.equal(run.status, 0, run.stderr);
  const [unchecked, all, first, second, path_, number, none] = JSON.parse(run.stdout);
  const rows = [{ id: named, title: 'Own title', at: 3e6 }, { id: asked, title: 'Then this', at: 2e6 }];
  assert.deepEqual([all, first.sessions, second], [{ sessions: rows, nextCursor: null }, [rows[0]], { sessions: [rows[1]], nextCursor: null }]);
  assert.match(unchecked, /not checked/);
  assert.ok([path_, number].every(message => /Invalid/.test(message)));
  assert.deepEqual(none, { sessions: [], nextCursor: null });
});

// An app-server that answers thread/list with `reply(params)`.
function codexServer(asked, reply) {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  child.stdin = new Writable({ write(chunk, _encoding, done) {
    const { id, method, params } = JSON.parse(chunk.toString());
    if (id != null) queueMicrotask(() => {
      if (method !== 'initialize') asked.push([method, params]);
      child.stdout.write(JSON.stringify({ id, result: method === 'initialize' ? { userAgent: 'codex/0.180.0' } : reply(params) }) + '\n');
    });
    done();
  } });
  return child;
}

test('Codex passes its own pages on: exact folder, own times and masked titles, and a cursor that repeats ends the list', async t => {
  const { folder } = scratch(t), cwd = folder('project'), asked = [];
  for (const [kind, here, other] of [['local', cwd, folder('other')], ['ssh', '/srv/p', '/srv/P']]) {
    const child = () => codexServer(asked, () => ({ nextCursor: 'more', data: [
      { id: 'a', cwd: here, name: ' A\n name ', preview: 'unused', updatedAt: 7 }, { id: 'b', cwd: other, preview: 'elsewhere', updatedAt: 6 },
      { id: 'c', cwd: here, preview: `Key ${secret} ${'x'.repeat(900)}`, updatedAt: null }] }));
    const factory = createCodexRuntime({ resolveExecutable: async () => 'fake', spawnProcess: child, stopChild: async () => {}, launchRemote: async () => ({ cwd: here, child: child() }) });
    const { sessions, nextCursor } = await factory.listHistory({ kind, cwd: here, env: {} });
    assert.deepEqual([sessions[0], sessions[1].id, sessions[1].at, sessions.length, nextCursor], [{ id: 'a', title: 'A name', at: 7000 }, 'c', null, 2, 'more']);
    assert.ok(sessions[1].title.startsWith('Key <secret> x') && sessions[1].title.length === 200);
    assert.equal((await factory.listHistory({ kind, cwd: here, env: {} }, { cursor: 'more' })).nextCursor, null);
    await assert.rejects(factory.listHistory({ kind, cwd: here, env: {} }, { signal: AbortSignal.abort() }), { code: 'session_closed' });
  }
  assert.ok(asked.every(([method, params]) => method === 'thread/list' && params.limit === 30 && params.archived === false && !params.sourceKinds.includes('exec')));
});

test('Antigravity pages everything of the folder newest first, past the 100 rows of the startup lookup', async () => {
  const cwd = '/srv/p', count = 130, row = at => ({ sessionId: randomUUID(), cwd, title: `Key ${secret}`, updatedAt: new Date(at * 1000).toISOString() });
  const saved = Array.from({ length: count }, (_, at) => row(at + 1)), other = Array.from({ length: 150 }, () => ({ ...row(9999), cwd: '/srv/p/sub' }));
  const connect = async () => ({ cwd, close: async () => {}, backendRequest: async (method, { cursor }) => method === 'initialize' ? { protocolVersion: 1 }
    : cursor ? { sessions: saved, nextCursor: 'next' } : { sessions: other, nextCursor: 'next' } });
  const read = () => listHistory(connect, { kind: 'ssh', cwd }, {});
  const listed = await pages(async cursor => historyPage(await read(), cursor));
  assert.deepEqual(listed.map(page => page.length), [30, 30, 30, 30, 10]);
  assert.deepEqual(listed.flat().map(item => item.at), saved.map((_, at) => (count - at) * 1000));
  assert.equal(listed[0][0].title, 'Key <secret>');
  await assert.rejects(listHistory(connect, { kind: 'ssh', cwd }, { signal: AbortSignal.abort() }), { code: 'session_closed' });
});

test('an Antigravity conversation the owner picked is not replaced by a new one', async t => {
  const { folder } = scratch(t), spec = { owner: 'gui', cwd: folder('p'), geminiDir: folder('profile'), providerSessionId: randomUUID(), allowFreshResume: false };
  const runtime = createAgyRuntime({ resolveExecutable: () => 'fake', spawnProcess: () => assert.fail('no process starts') }).create(spec, () => {});
  await assert.rejects(runtime.resume(), { code: 'agy_session_not_found' });
  await runtime.close();
});

test('an SSH server is sent none of the listing code: only the app lists conversations', () => {
  const carried = Object.entries(JSON.parse(JSON.stringify(runtimeFiles())));
  assert.ok(carried.some(([file]) => file === 'features/codex-app-server/index.cjs'));
  assert.deepEqual(carried.filter(([file, text]) => file.endsWith('/history-list.cjs') || /'(?:thread|session)\/list'/.test(text)).map(([file]) => file), []);
});

const real = { skip: !process.env.AGENTRIX_REAL_HISTORY && 'set AGENTRIX_REAL_HISTORY=1 to ask the installed programs', timeout: 60000 };
test('the installed Codex lists a throw-away home in pages without another folder’s or a role’s conversations', real, async t => {
  const { root, folder } = scratch(t), CODEX_HOME = folder('home'), cwd = folder('project'), link = path.join(root, 'link'), days = path.join(CODEX_HOME, 'sessions/2026/01/02');
  fs.symlinkSync(cwd, link, 'junction');
  fs.mkdirSync(days, { recursive: true });
  const write = (second, where, source = 'vscode') => {
    const id = randomUUID(), timestamp = new Date(Date.UTC(2026, 0, 2, 0, 0, second)).toISOString();
    const file = path.join(days, `rollout-${timestamp.slice(0, 19).replaceAll(':', '-')}-${id}.jsonl`);
    fs.writeFileSync(file, [['session_meta', { id, timestamp, cwd: where, originator: 'test', cli_version: '0.180.0', source, model_provider: 'openai' }],
      ['response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Synthetic' }] }],
      ['event_msg', { type: 'user_message', message: 'Synthetic', images: [] }]].map(([type, payload]) => JSON.stringify({ timestamp, type, payload })).join('\n') + '\n');
    fs.utimesSync(file, new Date(timestamp), new Date(timestamp));
    return id;
  };
  const own = Array.from({ length: 34 }, (_, second) => write(second, second % 2 ? cwd : link)).reverse();
  write(50, folder('other')); write(51, cwd, 'exec');
  const factory = createCodexRuntime(), spec = { cwd: link, env: { ...process.env, CODEX_HOME } };
  const listed = await pages(cursor => factory.listHistory(spec, { cursor }));
  assert.deepEqual([listed.map(page => page.length), listed.flat().map(row => row.id)], [[30, 4], own]);
  assert.equal(listed[0][0].title, 'Synthetic');
});

test('the installed Antigravity answers for a new throw-away profile with an empty list', real, async t => {
  const { folder } = scratch(t), factory = createAgyRuntime();
  assert.deepEqual(await factory.listHistory({ owner: 'gui', cwd: folder('project'), geminiDir: folder('profile'), env: process.env }), { sessions: [], nextCursor: null });
});
