const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

// The conductor's role calls in a conversation: start_role, wait_roles, stop_role, role_result, roles_status and answer_role read as which role does
// what, from the tool's name, its arguments and the JSON it returned. A native session and main's reading of a terminal transcript keep all three.
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const team = (...roles) => new Map(roles.map(([id, name, custom = false]) => [id, { name, custom }]));
const names = team(['product', '产品'], ['frontend', '前端'], ['qa', '测试']);
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const load = rendererLoader({
  '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => React.createElement('div', null, text) },
  './useSeatNames.ts': { useSeatNames: () => names },
}, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const i18n = load('src/shared/i18n.ts');
const { roleCallOf, roleLines, roleOf, roleRuns, roleToolOf, seatNames } = load('src/shared/role-steps.ts');
const { nativeEntries } = load('src/features/native-session/native-entries.ts');
const { groupSummary } = load('src/features/reading/ResultCard.tsx');
const { ConversationFeed } = load('src/features/reading/ConversationFeed.tsx');

before(() => i18n.applyLanguage('zh'));

const json = value => JSON.stringify(value, null, 2);
// A native step as nativeEntries makes it, and a step that kept only the tool's name.
const step = (call, input, output, { done = true, failed = false } = {}) => ({ kind: 'mcp', tool: call, target: `agentrix · ${call}`, detail: '', done, failed,
  ...(output === undefined ? {} : { output: json(output) }), role: roleCallOf(call, 'agentrix', input) });
const terminal = (tool, done = false) => ({ kind: 'mcp', tool, target: 'agentrix · start_role', detail: '', done, failed: false });
const lines = (tool, runs = new Map()) => roleLines(tool, names, runs, i18n.t);

test('every CLI’s spelling of a role tool is recognised by its name, and no other MCP tool is', () => {
  for (const name of ['mcp__agentrix__start_role', 'agentrix.start_role', 'mcp_agentrix_start_role', 'mcp_agentrix_role_start_role']) assert.equal(roleToolOf(name), 'start_role', name);
  assert.equal(roleToolOf('wait_roles', 'agentrix'), 'wait_roles', 'Codex app-server gives the server apart');
  for (const [name, server] of [['mcp__github__create_issue'], ['start_role'], ['start_role', 'github'], ['mcp__agentrix__start_roles']]) assert.equal(roleToolOf(name, server), null, name);
  assert.equal(roleOf({ kind: 'mcp', tool: 'mcp__github__create_issue', target: 'github · create_issue', detail: '', done: true }), null);
  assert.deepEqual(roleCallOf('start_role', 'agentrix', { seat: 'product', title: '写需求', brief: 'long', ids: 'x' }), { call: 'start_role', seat: 'product', title: '写需求' });
});

test('start_role: taking the task, started, or could not start, with the seat’s team name and the title', () => {
  const input = { seat: 'product', title: '整理需求' };
  assert.deepEqual(lines(step('start_role', input, undefined, { done: false })), ['产品 正在接受任务：整理需求']);
  assert.deepEqual(lines(step('start_role', input, { id: 'r1', seat: 'product', started: 'pid 1' })), ['产品 已开始：整理需求']);
  assert.deepEqual(lines(step('start_role', input, undefined, { failed: true })), ['产品 没能开始：整理需求']);
  assert.deepEqual(lines(step('start_role', { seat: 'developer/frontend', title: '改按钮' }, undefined, { done: false })), ['前端 正在接受任务：改按钮'], 'developer/<specialty> runs as the specialty');
  assert.deepEqual(lines(step('start_role', { seat: 'ghost', title: 'x' }, undefined, { done: false })), ['角色 正在接受任务：x'], 'a seat the team does not name is never shown by its id');
});

test('wait_roles: whom it waits for, then a line for each role that changed', () => {
  const runs = roleRuns([step('start_role', { seat: 'product', title: '整理需求' }, { id: 'r1', seat: 'product' }), step('start_role', { seat: 'qa', title: '回归测试' }, { id: 'r2', seat: 'qa' })]);
  assert.deepEqual(lines(step('wait_roles', { ids: ['r1', 'r2'] }, undefined, { done: false }), runs), ['等待 产品、测试 完成']);
  assert.deepEqual(lines(step('wait_roles', {}, undefined, { done: false }), runs), ['等待角色完成'], 'a wait for every running role names none');
  assert.deepEqual(lines(step('wait_roles', { ids: ['r9'] }, undefined, { done: false }), runs), ['等待角色完成'], 'a run no call told stays unnamed');
  const changed = (row, extra) => ({ id: row, startSeconds: 1, refused: [], ...extra });
  const rows = [changed('r1', { seat: 'product', title: '整理需求', state: 'ended', reason: 'exit', end: 'ended r1' }),
    changed('r2', { seat: 'qa', title: '回归测试', state: 'running', waiting: 'question' }),
    { id: 'r3', seat: 'frontend', title: '改按钮', state: 'running', seconds: 4 }];
  assert.deepEqual(lines(step('wait_roles', { ids: ['r1', 'r2', 'r3'] }, rows), runs), ['产品 已完成：整理需求', '测试 在等回答'], 'only the roles that changed');
  assert.deepEqual(lines(step('wait_roles', {}, [{ id: 'r3', seat: 'frontend', title: '改按钮', state: 'running' }]), runs), ['前端 还在进行：改按钮'], 'a timeout tells each role still working');
  const ended = extra => lines(step('wait_roles', {}, [changed('r1', { seat: 'product', title: '整理需求', state: 'ended', ...extra })]), runs);
  assert.deepEqual([ended({ reason: 'killed' }), ended({ reason: 'error' }), ended({})], [['产品 已停止：整理需求'], ['产品 没能完成：整理需求'], ['产品 已结束：整理需求']],
    'a row without its reason only says it ended');
});

test('stop_role, role_result, roles_status and answer_role name the role and task from the result or from earlier calls', () => {
  const runs = roleRuns([step('start_role', { seat: 'product', title: '整理需求' }, { id: 'r1', seat: 'product' })]);
  assert.deepEqual(lines(step('stop_role', { id: 'r1' }, undefined, { done: false }), runs), ['让 产品 停止：整理需求']);
  assert.deepEqual(lines(step('stop_role', { id: 'r1' }, { id: 'r1', seat: 'product', title: '整理需求', state: 'ended' }), runs), ['产品 已停止：整理需求']);
  assert.deepEqual(lines(step('role_result', { id: 'r1' }, undefined, { done: false }), runs), ['查看 产品 的结果：整理需求']);
  assert.deepEqual(lines(step('roles_status', {}, { roles: [] })), ['查看各角色进度']);
  assert.deepEqual(lines(step('answer_role', { id: 'r1', wait: 'w', choice: 1 }), runs), ['回答 产品 的提问']);
  assert.deepEqual(lines(step('role_result', { id: 'r9' }, undefined, { done: false }), runs), ['查看 角色 的结果'], 'a run nothing told stays 角色, never its id');
  // Codex app-server gives no arguments: the title of a start comes from a later call that returned the run.
  const codex = [step('start_role', {}, { id: 'r5', seat: 'qa' }), step('wait_roles', {}, [{ id: 'r5', seat: 'qa', title: '回归测试', state: 'running' }])];
  assert.deepEqual(lines(codex[0], roleRuns(codex)), ['测试 已开始：回归测试']);
});

test('a step that kept only the tool’s name reads plainly with no role or task', () => {
  assert.deepEqual(lines(terminal('mcp__agentrix__start_role')), ['角色 正在接受任务']);
  assert.deepEqual(lines(terminal('agentrix.wait_roles')), ['等待角色完成']);
  assert.deepEqual(lines(terminal('mcp__agentrix__stop_role', true)), ['角色 已停止']);
});

test('English reads the same calls in English', t => {
  i18n.applyLanguage('en'); t.after(() => i18n.applyLanguage('zh'));
  const english = team(['product', '产品'], ['qa', '数据员', true]), runs = roleRuns([step('start_role', { seat: 'product', title: 'Write the spec' }, { id: 'r1', seat: 'product' }), step('start_role', { seat: 'qa' }, { id: 'r2', seat: 'qa' })]);
  assert.deepEqual(roleLines(step('start_role', { seat: 'product', title: 'Write the spec' }, undefined, { done: false }), english, runs, i18n.t), ['Product is taking on: Write the spec']);
  assert.deepEqual(roleLines(step('wait_roles', { ids: ['r1', 'r2'] }, undefined, { done: false }), english, runs, i18n.t), ['Waiting for Product, 数据员 to finish']);
  assert.deepEqual(roleLines(step('wait_roles', {}, [{ id: 'r1', startSeconds: 1, state: 'ended', reason: 'exit' }]), english, runs, i18n.t), ['Product finished: Write the spec']);
  assert.deepEqual([...seatNames({ roles: [{ id: 'product', name: '产品', source: 'builtin' }, { id: 'c1', name: '数据员', source: 'custom' }], currentRoles: null })],
    [['product', { name: '产品', custom: false }], ['c1', { name: '数据员', custom: true }]], 'a built-in name is translated when shown, a custom one is kept as written');
});

test('native sessions keep the arguments of a role call on its step, and every other tool step is as before', () => {
  const item = (id, content, status = 'completed') => ({ id, kind: 'tool', status, at: 1, content, deltas: {} });
  const model = { order: ['a', 'b', 'c', 'd'], items: {
    a: item('a', { tool: 'start_role', server: 'agentrix', output: json({ id: 'r1', seat: 'product' }) }),
    b: item('b', { name: 'mcp__agentrix__wait_roles', input: json({ ids: ['r1'], seconds: 60 }) }, 'in-progress'),
    c: item('c', { tool: 'mcp_agentrix_role_stop_role', output: 'No role run r2 in this conversation.' }, 'failed'),
    d: item('d', { tool: 'create_issue', server: 'github' }),
  }, receipts: {}, session: { state: 'running' }, turn: { running: true } };
  const tools = nativeEntries(model).map(entry => entry.tool);
  assert.deepEqual(tools.map(tool => tool.role ?? null), [{ call: 'start_role' }, { call: 'wait_roles', ids: ['r1'] }, { call: 'stop_role' }, null]);
  assert.deepEqual([tools[3].kind, tools[3].target], ['mcp', 'github · create_issue']);
});

// The same role calls as a Claude Code transcript and a Codex rollout record them, read by main's ConversationLog. Each result carries the
// long fields a real one has (brief, started, end, activity, answer), which the step must not keep.
const { ConversationLog, claudeConversation, codexConversation } = require('../electron/conversation.cjs');
const LONG = 'x'.repeat(5000);
const CALLS = [
  ['start_role', { seat: 'product', title: '整理需求', brief: LONG }, { id: 'r1', seat: 'product', started: LONG }],
  ['start_role', { seat: 'qa', title: '回归测试', brief: LONG }, { id: 'r2', seat: 'qa', started: LONG }],
  ['wait_roles', { ids: ['r1', 'r2'], seconds: 60 }, null],
  ['wait_roles', { ids: ['r1', 'r2'] }, [{ id: 'r1', seat: 'product', title: '整理需求', state: 'ended', reason: 'exit', startSeconds: 1, end: LONG, refused: [] },
    { id: 'r2', seat: 'qa', title: '回归测试', state: 'running', waiting: { question: LONG }, startSeconds: 1, activity: LONG }]],
  ['answer_role', { id: 'r2', wait: 'w', choice: 1 }, { id: 'r2', status: 'delivered' }],
  ['role_result', { id: 'r1' }, { id: 'r1', seat: 'product', title: '整理需求', state: 'ended', answer: LONG }],
  ['stop_role', { id: 'r2' }, { id: 'r2', seat: 'qa', title: '回归测试', state: 'ended' }],
  ['roles_status', {}, { roles: [{ id: 'r1', seat: 'product', title: '整理需求', state: 'ended', end: LONG }] }],
];
const roleSteps = log => log.list.filter(entry => entry.role === 'tool').map(entry => entry.tool);
const allLines = tools => { const runs = roleRuns(tools); return tools.map(tool => lines(tool, runs)); };
const nativeLines = allLines(CALLS.map(([call, input, result]) => step(call, input, result ?? undefined, { done: result !== null })));

test('a Claude Code terminal transcript reads each role call as the native session does, and keeps only the role fields of a result', () => {
  const log = new ConversationLog(), at = n => `2026-11-27T00:00:${String(n).padStart(2, '0')}Z`;
  CALLS.forEach(([call, input, result], n) => {
    claudeConversation(log, { type: 'assistant', uuid: `a${n}`, timestamp: at(n), message: { content: [{ type: 'tool_use', id: `t${n}`, name: `mcp__agentrix__${call}`, input }] } });
    if (result) claudeConversation(log, { type: 'user', uuid: `u${n}`, timestamp: at(n), message: { content: [{ type: 'tool_result', tool_use_id: `t${n}`, content: [{ type: 'text', text: json(result) }] }] } });
  });
  const tools = roleSteps(log);
  assert.deepEqual(allLines(tools), nativeLines);
  assert.deepEqual(nativeLines, [['产品 已开始：整理需求'], ['测试 已开始：回归测试'], ['等待 产品、测试 完成'], ['产品 已完成：整理需求', '测试 在等回答'],
    ['回答 测试 的提问'], ['查看 产品 的结果：整理需求'], ['测试 已停止：回归测试'], ['查看各角色进度']]);
  assert.deepEqual(tools[0].role, { call: 'start_role', seat: 'product', title: '整理需求' }, 'the brief stays out of the step');
  assert.deepEqual(JSON.parse(tools[3].output), [{ id: 'r1', seat: 'product', title: '整理需求', state: 'ended', reason: 'exit', startSeconds: 1 },
    { id: 'r2', seat: 'qa', title: '回归测试', state: 'running', startSeconds: 1, waiting: true }]);
  assert.ok(JSON.stringify(log.list).length < 3000, 'no brief, start note, end note, activity or answer text is kept');
});

test('a failed Claude role call keeps its first line, and other tools keep what they kept before', () => {
  const log = new ConversationLog(), at = '2026-11-27T00:00:00Z';
  const use = (id, name, input) => claudeConversation(log, { type: 'assistant', uuid: `a${id}`, timestamp: at, message: { content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id, content, error = false) => claudeConversation(log, { type: 'user', uuid: `u${id}`, timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: error }] } });
  use('f', 'mcp__agentrix__start_role', { seat: 'product', title: '整理需求' }); result('f', `[dispatch] failed to start r9: busy\n${LONG}`, true);
  use('g', 'mcp__github__create_issue', { title: 'x' }); result('g', [{ type: 'text', text: json({ id: 1, title: 'x' }) }]);
  use('b', 'Bash', { command: 'npm test' }); result('b', 'ok');
  const [failed, github, bash] = roleSteps(log);
  assert.deepEqual(lines(failed), ['产品 没能开始：整理需求']);
  assert.equal(failed.output, '[dispatch] failed to start r9: busy');
  for (const tool of [github, bash]) assert.deepEqual([tool.role, tool.output, tool.done], [undefined, undefined, true], tool.tool);
});

test('a Codex terminal rollout reads each role call as the native session does, from the script’s literal arguments', () => {
  const log = new ConversationLog(), at = n => `2026-11-27T00:00:${String(n).padStart(2, '0')}Z`;
  const literal = input => `{${Object.entries(input).map(([key, value]) => `${key}:${JSON.stringify(value)}`).join(',')}}`;
  CALLS.forEach(([call, input, result], n) => {
    const script = `const r=await tools.mcp__agentrix__${call}(${literal(input)});for(const c of r.content)if(c.type==="text")text(c.text)\n`;
    codexConversation(log, { type: 'response_item', timestamp: at(n), payload: { type: 'custom_tool_call', call_id: `c${n}`, name: 'exec', input: script } });
    if (result) codexConversation(log, { type: 'response_item', timestamp: at(n), payload: { type: 'custom_tool_call_output', call_id: `c${n}`,
      output: [{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }, { type: 'input_text', text: json(result) }] } });
  });
  assert.deepEqual(allLines(roleSteps(log)), nativeLines);
  assert.ok(JSON.stringify(log.list).length < 3000);
});

test('Codex: a script with two role calls, or arguments held in a variable, leaves the result and the names out', () => {
  const log = new ConversationLog(), at = '2026-11-27T00:00:00Z';
  const call = (id, input, output) => {
    codexConversation(log, { type: 'response_item', timestamp: at, payload: { type: 'custom_tool_call', call_id: id, name: 'exec', input } });
    codexConversation(log, { type: 'response_item', timestamp: at, payload: { type: 'custom_tool_call_output', call_id: id, output: [{ type: 'input_text', text: json(output) }] } });
  };
  call('c1', 'const a=tools.mcp__agentrix__start_role({seat:"product",title:"整理需求"});const b=tools.mcp__agentrix__start_role({seat:"qa"});text(JSON.stringify(await a))',
    { id: 'r1', seat: 'product' });
  call('c2', 'const ids=all.map(r=>r.id);text(await tools.mcp__agentrix__wait_roles({ids, seconds: 60}))', [{ id: 'r1', state: 'running' }]);
  const tools = roleSteps(log);
  assert.deepEqual(tools.map(tool => tool.output), [undefined, undefined, JSON.stringify([{ id: 'r1', state: 'running' }])], 'two role calls share one output: neither keeps it');
  assert.deepEqual(tools.map(tool => tool.role), [{ call: 'start_role', seat: 'product', title: '整理需求' }, { call: 'start_role', seat: 'qa' }, { call: 'wait_roles' }]);
  assert.deepEqual(lines(tools[2]), ['角色 还在进行'], 'a run nothing named stays 角色');
});

test('Codex: a direct MCP function call reads its JSON arguments and the MCP result inside its output', () => {
  const log = new ConversationLog(), at = '2026-11-27T00:00:00Z';
  codexConversation(log, { type: 'response_item', timestamp: at, payload: { type: 'function_call', call_id: 'f1', name: 'mcp__agentrix__start_role', arguments: JSON.stringify({ seat: 'product', title: '整理需求' }) } });
  codexConversation(log, { type: 'response_item', timestamp: at, payload: { type: 'function_call_output', call_id: 'f1',
    output: JSON.stringify({ content: [{ type: 'text', text: json({ id: 'r1', seat: 'product', started: LONG }) }] }) } });
  const [tool] = roleSteps(log);
  assert.deepEqual([lines(tool), tool.output], [['产品 已开始：整理需求'], JSON.stringify({ id: 'r1', seat: 'product' })]);
});

test('the feed draws a role step as its sentence, never the JSON it returned, and a group of role steps says so in its title', () => {
  const entry = (id, tool) => ({ id, at: 1, role: 'tool', tool });
  const user = { id: 'u', at: 0, role: 'user', text: '开始' };
  const roleOnly = [user, entry('s', step('start_role', { seat: 'product', title: '整理需求' }, { id: 'r1', seat: 'product' })), entry('w', step('wait_roles', { ids: ['r1'] }, undefined, { done: false }))];
  const html = renderToStaticMarkup(React.createElement(ConversationFeed, { entries: roleOnly, agent: 'claude', projectId: 'p', live: true, hideToolOutput: false, onError() {} }));
  assert.match(html, /<b>产品 已开始：整理需求<\/b>/); assert.match(html, /<b>等待 产品 完成<\/b>/);
  assert.match(html, /角色进展 2 条/); assert.doesNotMatch(html, /MCP|start_role|&quot;seat&quot;|reading-tool-output/);
  const mixed = [entry('x', { kind: 'command', tool: 'Bash', target: 'npm test', detail: '', done: true, failed: false }), roleOnly[1], entry('m', { kind: 'mcp', tool: 'mcp__github__x', target: 'github · x', detail: '', done: true, failed: false })];
  assert.equal(groupSummary(mixed), '运行 1 条命令 · 角色进展 1 条 · 调用 1 个 MCP 工具');
});
