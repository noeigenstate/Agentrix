const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

// One step reads in the same words whichever CLI took it: the items are the ones each adapter publishes, the words the working line's.
const load = rendererLoader({ './feed-parts': {} }, /^\.(?!.*\.(?:json|css|mjs)$)/);
const { nativeEntries } = load('src/features/native-session/native-entries.ts');
const { applyEvents, emptyModel } = load('src/features/native-session/native-model.ts');
const { actionText } = load('src/features/agents/action-text.ts');
const { roleLines } = load('src/shared/role-steps.ts');
const { applyLanguage, t } = load('src/shared/i18n.ts');
const page = Object.getOwnPropertyDescriptor(globalThis, 'document');
before(() => { Object.defineProperty(globalThis, 'document', { configurable: true, value: { documentElement: {} } }); applyLanguage('zh'); });
after(() => { if (page) Object.defineProperty(globalThis, 'document', page); else delete globalThis.document; });

const entryOf = (kind, content, { status = 'completed', id = 'i1' } = {}, sent) =>
    nativeEntries(applyEvents(emptyModel(), [{ schemaVersion: 1, eventId: 'e1', sequence: 1, connectionEpoch: 'ep', provider: 'codex',
  transport: 'x', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs', providerSessionId: null, runId: null, turnId: null, itemId: id, receivedAtMs: 1, occurredAtMs: null, replay: false,
  type: 'item.upsert', payload: { kind, status, content } }]).model, sent)[0];
const stepOf = (...item) => entryOf(...item).tool;
const says = (...item) => actionText(stepOf(...item));
const other = (providerType, content) => ['other', { text: null, providerType, ...content }];

test('Claude: PowerShell is a command, NotebookEdit a file change, and its helper tools have Chinese words', () => {
  const shell = stepOf('tool', { name: 'PowerShell', input: '{"command":"npm test"}', command: 'npm test', phrase: '运行测试', exitCode: 1, output: 'no' });
  assert.deepEqual([shell.kind, shell.target, shell.phrase, shell.failed], ['command', 'npm test', '运行测试', true]);
  const note = stepOf('tool', { name: 'NotebookEdit', input: '{"notebook_path":"/w/a.ipynb","new_source":"x"}' });
  assert.deepEqual([note.kind, note.written, actionText(note)], ['edit', ['/w/a.ipynb'], '修改 a.ipynb']);
  const words = [['TaskCreate', '新建任务：写测试', { subject: '写测试' }], ['TaskCreate', '新建任务'], ['TaskUpdate', '更新任务清单'], ['TodoWrite', '更新任务清单'], ['ToolSearch', '查找可用工具'], ['ReportFindings', '整理审查结果']];
  for (const [name, word, input = {}] of words) assert.equal(stepOf('tool', { name, input: JSON.stringify(input) }).target, word, name);
});

test('a helper of Codex reads like Claude’s, with its task; the other helper calls say what they do', () => {
  const claude = says('tool', { name: 'Agent', input: '{"description":"找出缺陷"}' });
  assert.equal(claude, '派出助手 找出缺陷');
  assert.equal(says(...other('collabAgentToolCall', { name: 'spawnAgent', arguments: { prompt: '找出缺陷\n\n细节……' } })), claude);
  assert.equal(says(...other('subAgentActivity', { arguments: '{"kind":"started","prompt":"找出缺陷"}' })), claude);
  assert.equal(says(...other('subAgentActivity')), '派出助手 子任务', 'an adapter that sends no task yet');
  assert.equal(stepOf(...other('collabAgentToolCall', { name: 'wait' })).target, '等待助手完成');
  assert.equal(stepOf(...other('collabAgentToolCall', { name: 'closeAgent' })).target, '停止助手');
  assert.equal(stepOf(...other('subAgentActivity', { arguments: { kind: 'completed' } })).target, '助手已完成');
  const long = stepOf(...other('collabAgentToolCall', { name: 'spawnAgent', arguments: { prompt: 'x'.repeat(5000) } })).target;
  assert.ok(long.length <= 80, 'a long task is cut to one line');
});

test('a command that only reads, lists or searches is a read or a search; a mixed or unknown one and the owner’s "!" line stay commands', () => {
  const run = (commandActions, more) => stepOf('command', { command: 'the line', phrase: '读取文件', output: 'x', commandActions }, more);
  const read = run([{ type: 'read', name: 'b.ts', path: '/a/b.ts' }]);
  assert.deepEqual([read.kind, read.target, read.phrase, read.output, actionText(read)], ['read', '/a/b.ts', undefined, 'x', says('tool', { name: 'Read', path: '/a/b.ts' })]);
  assert.equal(actionText(run([{ type: 'read', path: '/a/b.ts' }, { type: 'read', path: '/a/c.ts' }])), '读取 b.ts、c.ts');
  assert.equal(actionText(run([{ type: 'search', query: 'needle', path: 'src' }])), says('tool', { name: 'Grep', input: '{"pattern":"needle"}' }));
  assert.equal(actionText(run([{ type: 'listFiles', path: 'src' }])), '搜索“src”');
  for (const actions of [undefined, [], [{ type: 'unknown' }],
    [{ type: 'read', path: 'a' }, { type: 'unknown' }], [{ type: 'read', path: 'a' }, { type: 'search', query: 'q' }]]) assert.equal(run(actions).kind, 'command');
  assert.deepEqual([run([{ type: 'read', path: 'a' }], { id: 'shell:1' }).kind, run([{ type: 'read', path: 'a' }], { id: 'shell:1' }).target], ['command', 'the line']);
});

test('a web search shows its query, an MCP call its server and tool in words, and an unknown tool stays readable', () => {
  assert.equal(says('web', { text: null, providerType: 'webSearch', query: 'node 24' }), says('tool', { name: 'WebSearch', input: '{"query":"node 24"}' }));
  assert.equal(stepOf('web', { text: null }).target, '网页');
  assert.equal(says('tool', { tool: 'get_library_docs', server: 'docs' }), '调用 docs 的 get library docs');
  assert.equal(says('tool', { name: 'mcp__docs__get_library_docs' }), says('tool', { tool: 'get_library_docs', server: 'docs' }));
  assert.deepEqual([says('tool', { tool: 'view_file' }), says('tool', { tool: 'grep_search' })], ['读取 文件', '搜索“项目文件”'], 'Antigravity names no path');
  assert.equal(stepOf('tool', { name: 'brand_new_tool' }).target, 'brand new tool');
  assert.equal(stepOf(...other('newItem', { name: 'brand_new_tool' })).target, 'brand new tool');
  assert.equal(stepOf(...other('newItem')).target, '内置工具');
});

test('a named step says its words alone; a tool known by its name only is said to be called', () => {
  assert.equal(says('tool', { name: 'TaskUpdate' }), '更新任务清单');
  assert.equal(says('tool', { name: 'TaskCreate', input: '{"subject":"写测试"}' }), '新建任务：写测试');
  assert.deepEqual([says(...other('contextCompaction')), says(...other('collabAgentToolCall', { name: 'wait' }))], ['压缩上下文', '等待助手完成']);
  assert.deepEqual([says('tool', { name: 'brand_new_tool' }), says(...other('newItem', { name: 'brand_new_tool' })), says(...other('newItem'))],
    ['调用工具 brand new tool', '调用工具 brand new tool', '调用工具 内置工具']);
});

test('a step carries the pictures it gave back, and a step or a message says when some or all were left out', () => {
  const images = Array.from({ length: 8 }, (_, index) => `data:image/png;base64,AAA${index}`);
  const of = (...item) => { const entry = entryOf(...item); return [entry.images, entry.imagesOmitted]; };
  const read = { name: 'Read', path: '/a/b.png', output: '' };
  assert.deepEqual([of('tool', { ...read, images }), of('tool', read)], [[images, undefined], [undefined, undefined]]);
  assert.deepEqual([of('tool', { ...read, images, imagesOmitted: true }), of('command', { command: 'x', images: [], imagesOmitted: true })], [[images, true], [undefined, true]]);
  const message = { text: 'look', clientMessageId: 'i1', images: images.slice(0, 2), imagesOmitted: true };
  assert.deepEqual(of('user-message', message), [images.slice(0, 2), true], 'some are shown and the note stays');
  assert.deepEqual(of('user-message', message, {}, [{ id: 'i1', text: 'look', images, at: 0 }]), [images, undefined], 'this window still holds them all');
});

test('start_role says its role and title, and a failed call its reason', () => {
  const failed = stepOf('tool', { tool: 'start_role', server: 'agentrix', arguments: { seat: 'qa', title: '查首页' }, output: '', error: '席位正忙' }, { status: 'failed' });
  assert.deepEqual(roleLines(failed, new Map([['qa', { name: '测试', custom: false }]]), new Map(), t), ['测试 没能开始：查首页']);
  assert.deepEqual([failed.target, failed.output], ['安排任务：查首页', '席位正忙'], 'the failed round names the step without the tool’s name');
  assert.equal(stepOf('tool', { tool: 'x', server: 'docs', error: { message: '超时' } }, { status: 'failed' }).output, '超时');
  assert.equal(stepOf('web', { query: 'q', error: '断网' }, { status: 'failed' }).output, '断网');
  assert.equal(stepOf('tool', { tool: 'x', server: 'docs', output: 'said', error: 'also' }, { status: 'failed' }).output, 'said');
});
