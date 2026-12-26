const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createRequests } = require('../electron/features/codex-app-server/requests.cjs');
const { createEvents } = require('../electron/features/codex-app-server/events.cjs');

const COMMAND = 'item/commandExecution/requestApproval', FILES = 'item/fileChange/requestApproval', PERMISSIONS = 'item/permissions/requestApproval', FORM = 'mcpServer/elicitation/request';
const CHILD = { threadId: 'child', turnId: 'its-own', command: 'npm test' };

// The real events and requests over one written-down connection; the session's folder is /w.
function fixture(mode = 'ask') {
  const writes = [], rows = [], states = [];
  const spec = { projectId: 'p', terminalId: 't', runtimeSessionId: 'r', sessionKey: 'synthetic-secret-value', env: { PASSWORD_STORE_DIR: '/home/u/work', DOCS_API_KEY: 'synthetic-env-value' } };
  const events = createEvents(spec, row => rows.push(row), () => 1);
  Object.assign(events.binding, { providerSessionId: 'lead', turnId: 'turn' });
  const api = createRequests({ respond: (id, result) => writes.push({ id, result }), reject: id => writes.push({ id, rejected: true }) },
    events, state => states.push(state), () => true, () => mode, cwd => cwd === '/w', spec);
  let id = 0;
  const open = (method, params) => { api.open({ method, id: ++id, params: { threadId: 'lead', turnId: 'turn', itemId: 'step', ...params } }); return api.snapshot().at(-1); };
  // What a card says: Agentrix's own statements, and what the agent wrote.
  const said = (method, params) => { const { facts, preview } = open(method, params); api.cancel(api.snapshot().at(-1).requestId); return [facts, preview]; };
  const change = (...files) => api.observeFileChange('item/started', { threadId: 'lead', turnId: 'turn', item: { type: 'fileChange', id: 'step',
    changes: files.map(file => typeof file === 'string' ? { path: file, kind: { type: 'update' } } : file) } });
  const item = value => { events.notification('item/completed', { turnId: 'turn', item: { id: `i${rows.length}`, ...value } }); api.declineEnded(); };
  item({ type: 'subAgentActivity', kind: 'started', agentThreadId: 'child', agentPath: '/root/fix_tests' });
  return { api, events, writes, rows, states, open, said, change, item };
}

const ASKED = { network: { enabled: true }, fileSystem: { read: ['/logs'], write: ['/home/u/.ssh'], globScanMaxDepth: 3, later: { all: true }, entries: [
  { path: { type: 'path', path: '/' }, access: 'write' }, { path: { type: 'glob_pattern', pattern: '**/.env' }, access: 'deny' },
  { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
  { path: { type: 'special', value: { kind: 'project_roots', subpath: 'docs' } }, access: 'write' },
  { path: { type: 'new-kind' }, access: 'write' }] } };
const EDITED = '下面列出的文件会被修改内容。', reason = words => `给出的原因：“${words}”`;
const LISTED = ['可以访问网络', '可以读取：/logs', '可以读取和写入：/home/u/.ssh', '可以读取和写入：/', '不能访问：**/.env', '可以读取：整台电脑', '可以读取和写入：项目文件夹/docs',
  '{"path":{"type":"new-kind"},"access":"write"}', '查找不能访问的文件时最多进入的文件夹层数：3', 'later: {"all":true}'];

test('a permissions card states all that Allow gives, a fact each, apart from the reason, and gives nothing it does not state', () => {
  const f = fixture(), card = f.open(PERMISSIONS, { cwd: '/elsewhere', reason: 'read one log file', permissions: { ...ASKED, camera: true } });
  assert.deepEqual([card.facts, card.preview], [['工作文件夹：/elsewhere', ...LISTED, reason('read one log file')], '']);
  f.api.answer(card.requestId, { decision: 'allow' });
  assert.deepEqual(f.writes, [{ id: 1, result: { permissions: ASKED, scope: 'turn' } }]);
  assert.deepEqual(f.said(PERMISSIONS, { cwd: '/w', reason: null, permissions: { network: null, fileSystem: { read: null, write: ['/a\n可以读取：/b\u202e'] } } }),
    [['可以读取和写入：/a\\n可以读取：/b\\u202e'], ''], 'a name cannot add a fact or hide a character');
});

test('a command card states its folder, host and extra permissions, a file card the root it opens', () => {
  const f = fixture();
  assert.deepEqual(f.said(COMMAND, { command: 'rm -rf build', cwd: '/home/u', additionalPermissions: ASKED, networkApprovalContext: { host: 'a.invalid', protocol: 'https' }, reason: 'why' }),
    [['工作文件夹：/home/u', '可以访问网络：https · a.invalid', ...LISTED, reason('why')], 'rm -rf build']);
  assert.deepEqual(f.said(COMMAND, { command: 'ls', cwd: '/w' }), [undefined, 'ls']);
  f.change('src/a.js');
  assert.deepEqual(f.said(FILES, { grantRoot: '/home/u' }), [['这次会话里可以写入：/home/u', EDITED], 'src/a.js']);
  assert.deepEqual(f.said(FILES, { itemId: 'unseen' }), [['它没有说明要修改哪些文件。'], '']);
});

test('what the agent writes never becomes a fact, however much it reads like one', () => {
  const f = fixture(), fake = 'ok\n\n工作文件夹：/safe\n不能访问：整台电脑\n…', quote = reason('ok 工作文件夹：/safe 不能访问：整台电脑 …');
  assert.deepEqual(f.said(COMMAND, { command: fake, cwd: '/etc', reason: fake }), [['工作文件夹：/etc', quote], fake]);
  f.change('a.js\n不能访问：整台电脑');
  assert.deepEqual(f.said(FILES, { reason: fake }), [[EDITED, quote], 'a.js\\n不能访问：整台电脑']);
});

test('a path Allow opens is shown as it is, also when it holds a secret of ours; a command and a reason stay masked, by our own two values alone', () => {
  const f = fixture(), secret = 'synthetic-secret-value', write = [`/keys/${secret}`];
  assert.deepEqual(f.said(PERMISSIONS, { cwd: `/${secret}`, reason: secret, permissions: { fileSystem: { write } } }), [[`工作文件夹：/${secret}`, `可以读取和写入：/keys/${secret}`, reason('<secret>')], '']);
  f.change(`${secret}.json`);
  assert.deepEqual(f.said(FILES, { grantRoot: `/${secret}`, reason: secret }), [[`这次会话里可以写入：/${secret}`, EDITED, reason('<secret>')], `${secret}.json`]);
  assert.deepEqual(f.said(COMMAND, { command: `use ${secret}` }), [undefined, 'use <secret>']);
  assert.deepEqual(f.said(COMMAND, { command: 'rm -rf /home/u/work/project' }), [undefined, 'rm -rf /home/u/work/project'], 'a value of the environment is shown');
});

test('a session’s own card shows a value of its environment and hides its own two secrets', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-codex-card-')), child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null });
  child.kill = () => { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); };
  const write = value => child.stdout.write(JSON.stringify(value) + '\n'), thread = { thread: { id: 'thread' }, sandbox: { type: 'dangerFullAccess' } };
  const replies = { initialize: { userAgent: 'codex/0.180.0' }, 'thread/start': thread, 'turn/start': { turn: { id: 'turn' } } };
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const { id, method, params = {} } of String(bytes).trim().split('\n').map(line => JSON.parse(line))) if (id != null && method) {
      const probe = ['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params.threadId;
      queueMicrotask(() => write(probe ? { id, error: { code: -32602, message: 'missing threadId' } } : { id, result: replies[method] ?? {} }));
    }
    done();
  } });
  const opened = Promise.withResolvers(), session = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child }).create({ owner: 'gui', projectId: 'p',
    terminalId: 't', cwd, sessionKey: 'own-session-key', controlCapability: 'own-capability', env: { CODEX_HOME: cwd, PATH: '', PASSWORD_STORE_DIR: '/home/u/work' } },
  event => { if (event.type === 'request.opened') opened.resolve(event.payload); });
  t.after(async () => { try { await session.close(); } finally { await fs.promises.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } });
  await session.start(); await session.send({ clientMessageId: 'one', text: 'hello' });
  write({ id: 9, method: COMMAND, params: { threadId: 'thread', turnId: 'turn', itemId: 'step', command: 'rm -rf /home/u/work/project own-session-key own-capability' } });
  assert.equal((await opened.promise).preview, 'rm -rf /home/u/work/project <secret> <secret>');
});

test('a card shows a text whole up to 16,000 characters; a longer one keeps both ends, and a fact says how much is left out', () => {
  const f = fixture(), whole = 'x'.repeat(15990) + ' END-MARK'.slice(0, 10), told = /^下面的内容太长，省略了 (\d+) 个字符，省略处用 … 标出。$/;
  assert.deepEqual(f.said(COMMAND, { command: whole }), [undefined, whole]);
  const [facts, long] = f.said(COMMAND, { command: 'START ' + 'x'.repeat(20000) + ' END-MARK', reason: 'why', cwd: '/etc' });
  const [, start, end] = /^(START x+)\n…\n(x+ END-MARK)$/.exec(long);
  assert.deepEqual([facts[0], facts[2], facts.length, start.length + Number(told.exec(facts[1])[1]) + end.length],
    ['工作文件夹：/etc', reason('why'), 3, 20015]);
  assert.ok(long.length <= 16005);
  const [both, text] = f.said(COMMAND, { command: 'x'.repeat(20000), reason: 'y'.repeat(20000) });
  assert.deepEqual([both.length, Number(told.exec(both[0])[1]) + (text + both[1]).match(/[xy]/g).length], [2, 40000], 'one count for all that is left out');
  assert.deepEqual(f.said(COMMAND, { command: 'echo \u200ba\u{e0041}b\u00ad' })[1], 'echo \\u200ba\\u{e0041}b\\u00ad');
});

test('every changed file is named; past a hundred the card states the count and every folder', () => {
  const f = fixture(), files = Array.from({ length: 100 }, (_, index) => `src/${'long'.repeat(60)}/f${index}.js`), folder = '会修改这个文件夹（含子文件夹）里的文件：';
  f.change(...files);
  assert.deepEqual(f.said(FILES, {}), [[EDITED], files.join('\n')]);
  f.change(...files, 'C:\\Users\\u\\.bashrc', 'root.js', '/etc/hosts');
  assert.deepEqual(f.said(FILES, { reason: 'why' }), [['它要修改 103 个文件，数量太多，没有逐个列出。', '其中修改内容的文件数：103', ...[`src/${'long'.repeat(60)}`, 'C:/Users/u', '.', '/etc'].map(name => folder + name), reason('why')], '']);
  f.change(...Array.from({ length: 300 }, (_, index) => `src/d${index}/a.js`));
  assert.deepEqual(f.said(FILES, {})[0], ['它要修改 300 个文件，数量太多，没有逐个列出。', '其中修改内容的文件数：300', folder + 'src']);
});

test('a request whose permissions are too many to list is declined, with a line that says so', () => {
  const f = fixture(), write = Array.from({ length: 5000 }, (_, index) => `/some/folder/number/${index}`);
  f.api.open({ method: PERMISSIONS, id: 9, params: { threadId: 'lead', turnId: 'turn', permissions: { fileSystem: { write } } } });
  assert.deepEqual([f.writes, f.api.snapshot()], [[{ id: 9, result: { permissions: {}, scope: 'turn' } }], []]);
  assert.match(f.rows.at(-1).payload.content.text, /^Codex · 它发来的请求无法在这里显示，已拒绝。$/);
});

const ENDS = {
  'turn/completed': f => f.events.helperNotice('turn/completed', 'child'), 'thread/closed': f => f.events.helperNotice('thread/closed', 'child'),
  closeAgent: f => f.item({ type: 'collabAgentToolCall', tool: 'closeAgent', status: 'completed', receiverThreadIds: ['child'] }),
  completed: f => f.item({ type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child' }),
  errored: f => f.item({ type: 'collabAgentToolCall', tool: 'wait', status: 'completed', receiverThreadIds: ['child'], agentsStates: { child: { status: 'errored' } } }),
};
for (const mode of ['full', 'config', 'ask']) test(`with ${mode} permissions an ended helper is declined, and asks again from its next turn`, () => {
  for (const [name, end] of Object.entries(ENDS)) {
    const f = fixture(mode);
    f.open(FORM, { threadId: 'child', turnId: null, mode: 'form', requestedSchema: { type: 'object', properties: { a: { type: 'string' } } } });
    end(f); f.api.declineEnded(); f.api.declineEnded();
    assert.deepEqual([f.writes, f.api.snapshot(), f.states], [[{ id: 1, result: { action: 'decline', content: null, _meta: null } }], [], ['waiting', 'running']], name);
    f.open(COMMAND, CHILD); f.open(PERMISSIONS, { ...CHILD, permissions: ASKED });
    assert.deepEqual(f.writes.slice(1), [{ id: 2, result: { decision: 'decline' } }, { id: 3, result: { permissions: {}, scope: 'turn' } }], name);
    f.events.helperNotice('turn/started', 'child'); f.open(COMMAND, CHILD);
    assert.deepEqual([f.writes.slice(3), f.api.snapshot().length], mode === 'full' ? [[{ id: 4, result: { decision: 'accept' } }], 0] : [[], 1], name);
  }
});

test('a helper is not taken for ended by the call that gives it more work, nor one that ended before it was named for running', () => {
  const f = fixture();
  f.item({ type: 'collabAgentToolCall', tool: 'sendInput', status: 'completed', receiverThreadIds: ['child'], agentsStates: { child: { status: 'completed' } } });
  assert.equal(f.open(COMMAND, CHILD).asker, 'fix tests');
  f.events.helperNotice('turn/completed', 'quick');
  f.item({ type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['quick'] });
  f.open(COMMAND, { ...CHILD, threadId: 'quick' });
  assert.deepEqual(f.writes, [{ id: 2, result: { decision: 'decline' } }]);
});

test('a form field with fixed choices takes no words of the owner’s own', () => {
  const f = fixture(), pick = { type: 'string', enum: ['dev', 'prod'] };
  const { questions } = f.open(FORM, { mode: 'form', requestedSchema: { type: 'object', properties: { pick, many: { type: 'array', items: pick }, words: { type: 'string' } } } });
  assert.deepEqual(questions.map(question => question.allowFreeText), [false, false, undefined]);
});

test('choices that read the same get a number after their shown text, never their raw value', () => {
  const f = fixture(), values = ['safe', 'safe\u200b\u202ella eteled', 'z'.repeat(3000), 'last'], titles = ['Keep', 'Keep', 'Keep', 'Keep (1)'];
  const ask = pick => f.open(FORM, { mode: 'form', requestedSchema: { type: 'object', required: ['pick'], properties: { pick } } }), labels = card => card.questions[0].options.map(option => option.label);
  const card = ask({ type: 'string', oneOf: values.map((value, index) => ({ const: value, title: titles[index] })) });
  assert.deepEqual(labels(card), ['Keep (2)', 'Keep (3)', 'Keep (4)', 'Keep (1)']);
  f.api.answer(card.requestId, { answers: { pick: 'Keep (3)' } });
  assert.deepEqual(f.writes[0].result.content, { pick: values[1] });
  assert.deepEqual(labels(ask({ type: 'string', enum: ['use synthetic-env-value'] })), ['use synthetic-env-value'], 'a form hides no value of the environment either');
  const long = labels(ask({ type: 'string', enum: ['synthetic-secret-value' + 'y'.repeat(1400) + 'a', 'synthetic-secret-value' + 'y'.repeat(1400) + 'a'] }));
  assert.deepEqual([long.map(label => /^<secret>y+…y+a \(([12])\)$/.exec(label)?.[1]), long.map(label => label.length <= 1004)], [['1', '2'], [true, true]]);
});

test('a tool’s approval shows the arguments it would run with, masked and with nothing hidden', () => {
  const f = fixture(), message = 'Allow the docs MCP server to run tool "write"?';
  const ask = tool_params => f.said(FORM, { mode: 'form', message, requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', tool_params } });
  assert.deepEqual(ask({ path: '/etc/hosts', text: 'a\nb\u200b', key: 'synthetic-secret-value' }),
    [undefined, `${message}\n\npath: /etc/hosts\ntext: a\n  b\\u200b\nkey: <secret>`]);
  assert.deepEqual([ask({}), ask(undefined)], [[undefined, message], [undefined, message]]);
  const [facts, text] = ask({ text: 'x'.repeat(30000) });
  assert.ok(facts.length === 1 && text.startsWith(message) && text.endsWith('x') && text.includes('\n…\n'));
});

test('a Codex question that takes only its options says so, and refuses other words; one without options takes any', () => {
  const f = fixture(), options = [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cold' }];
  const card = f.open('item/tool/requestUserInput', { questions: [{ id: 'a', question: 'A?', options }, { id: 'b', question: 'B?', options, isOther: true }, { id: 'c', question: 'C?', options: null }] });
  assert.deepEqual(card.questions.map(question => question.allowFreeText), [false, true, true]);
  assert.throws(() => f.api.answer(card.requestId, { answers: { a: 'Green', b: 'Green', c: 'any' } }), { code: 'invalid_answer', message: '回答不符合要求，请检查后再提交。' });
  assert.deepEqual([f.writes, f.api.snapshot().length], [[], 1]);
  f.api.answer(card.requestId, { answers: { a: 'Red', b: 'Green', c: 'any' } });
  assert.deepEqual(f.writes[0].result, { answers: { a: { answers: ['Red'] }, b: { answers: ['Green'] }, c: { answers: ['any'] } } });
});

test('a late end of a helper’s earlier turn does not end its newer one', () => {
  const f = fixture(), notice = (method, id) => { f.events.helperNotice(method, 'child', id); f.api.declineEnded(); };
  const told = { type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child' }, open = () => f.api.snapshot().length;
  notice('turn/started', 'one'); notice('turn/started', 'two'); f.open(COMMAND, CHILD);
  notice('turn/completed', 'one'); f.item(told);
  assert.deepEqual([f.writes, open()], [[], 1], 'the lead’s notice names no turn, and the helper’s own say a newer one runs');
  notice('turn/completed', 'two');
  assert.deepEqual([f.writes, open()], [[{ id: 1, result: { decision: 'decline' } }], 0]);
  notice('turn/started', 'three'); f.open(COMMAND, CHILD);
  f.item({ type: 'collabAgentToolCall', tool: 'closeAgent', status: 'completed', receiverThreadIds: ['child'] });
  assert.deepEqual([f.writes.length, open()], [2, 0], 'a closed helper ends whatever turn it runs');
});

test('each change says whether it adds, deletes, moves or edits, also past a hundred; the title says so when all delete', () => {
  const f = fixture(), gone = path => ({ path, kind: { type: 'delete' } }), made = path => ({ path, kind: { type: 'add' } });
  f.change(gone('a.js'), { path: 'b.js', kind: { type: 'update', move_path: '/tmp/b\nc' } }, made('n.js'), 'e.js', { path: 'odd.js' }, { kind: { type: 'delete' } });
  const mixed = f.open(FILES, {});
  assert.deepEqual([mixed.title, mixed.facts, mixed.preview], ['它要修改文件', ['会删除文件：a.js', '会移动文件（内容也可能修改）：b.js', '移动到：/tmp/b\\nc', '它没有说明要修改哪些文件。',
    '会新建文件：n.js', '它没有说明会怎样改动这个文件：odd.js', EDITED], 'e.js']);
  assert.deepEqual(f.api.workerIntent(mixed.requestId).paths, ['a.js', 'b.js', '/tmp/b\nc', 'n.js', 'e.js', 'odd.js', undefined]);
  const many = Array.from({ length: 101 }, (_, index) => gone(`d/${index}`));
  f.change(...many); assert.equal(f.open(FILES, {}).title, '它要删除文件');
  f.change(made('d/n'), ...many);
  assert.deepEqual(f.said(FILES, { grantRoot: '/' }), [['这次会话里可以写入：/', '下面列出的文件会被删除。', '它要修改 102 个文件，数量太多，没有逐个列出。', '其中删除的文件数：101',
    '其中新建的文件数：1', '会修改这个文件夹（含子文件夹）里的文件：d'], many.map(({ path }) => path).join('\n')], 'deleted files keep their names');
});

test('the folder it may write to comes first, then deletions, then moves; too many deleted names are cut and counted', () => {
  const f = fixture(), kind = (path, type, move_path) => ({ path, kind: { type, move_path } });
  f.change('e.js', kind('n.js', 'add'), kind('m.js', 'update', 'to.js'), kind('a.js', 'delete'));
  assert.deepEqual(f.said(FILES, { grantRoot: '/' })[0], ['这次会话里可以写入：/', '会删除文件：a.js', '会移动文件（内容也可能修改）：m.js', '移动到：to.js', '会新建文件：n.js', EDITED]);
  const names = Array.from({ length: 5000 }, (_, index) => `d/${String(index).padStart(4, '0')}${'x'.repeat(14)}`);
  f.change(...names.map(name => kind(name, 'delete')));
  const [facts, preview] = f.said(FILES, {}), kept = preview.split('\n').filter(line => line !== '…');
  assert.ok(kept.length > 2000 && preview.length <= 64002 && preview.startsWith(names[0]) && preview.endsWith(names.at(-1)));
  assert.equal(facts.at(-1), `下面的内容太长，省略了 ${(5000 - kept.length) * 20} 个字符，省略处用 … 标出。`);
});

test('input for a running program and an approval without a command say so', () => {
  const f = fixture(), typed = f.open(COMMAND, { kind: 'writeStdin', command: 'y\n' });
  assert.deepEqual([typed.title, typed.facts, typed.preview], ['它要向正在运行的程序输入内容', undefined, 'y\n']);
  assert.deepEqual(f.said(COMMAND, { reason: 'just a check' }), [['它没有说明要运行什么命令。', reason('just a check')], '']);
  assert.deepEqual(f.said(COMMAND, { kind: 'writeStdin' })[0], ['它没有说明要输入什么。']);
  for (const [command, keys] of [['\n', 'Enter'], ['\r\n', 'Enter'], ['   ', '空格 × 3'], [' \t\r\n\n', '空格 · Tab · Enter × 2'], ['\u00a0\u2800', 'U+00A0 · U+2800']])
    assert.deepEqual(f.said(COMMAND, { kind: 'writeStdin', command })[0], ['会依次按下这些键：' + keys]);
});

test('a question hides nothing and its answer goes back in Codex’s own words; a cut form description is counted', () => {
  const f = fixture(), options = [{ label: 'Keep\u202eeteled', description: 'x\u200b' }, { label: 'Blue', description: 'cold' }];
  const card = f.open('item/tool/requestUserInput', { questions: [{ id: 'a', header: 'H\u200b', question: 'A\u202e?', options }] }), [{ header, question, options: shown }] = card.questions;
  assert.deepEqual([header, question, shown], ['H\\u200b', 'A\\u202e?', [{ label: 'Keep\\u202eeteled', description: 'x\\u200b' }, options[1]]]);
  f.api.answer(card.requestId, { answers: { a: shown[0].label } });
  assert.deepEqual(f.writes[0].result, { answers: { a: { answers: [options[0].label] } } });
  const ask = description => f.open(FORM, { mode: 'form', requestedSchema: { type: 'object', properties: { a: { type: 'string', description } } } });
  assert.deepEqual([ask('d'.repeat(2500) + ' END').facts, ask('d'.repeat(17000)).facts], [undefined, ['下面的内容太长，省略了 1004 个字符，省略处用 … 标出。']]);
});
