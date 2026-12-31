const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { ts, syntax, nodes } = require('./helpers/source-syntax.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

// The conductor's role calls in a conversation: start_role, wait_roles, stop_role, role_result, roles_status and answer_role read as which role does
// what, from the tool's name, its arguments and the JSON it returned. A native session and main's reading of a terminal transcript keep all three.
globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const team = (...roles) => new Map(roles.map(([id, name, custom = false]) => [id, { name, custom }]));
const names = team(['product', '产品'], ['frontend', '前端'], ['qa', '测试']);
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const load = rendererLoader({
  '@phosphor-icons/react': icons, './Markdown': { Markdown: ({ text }) => React.createElement('div', null, text) },
  './useSeatNames.ts': { useSeatNames: () => names, useTeam: () => ({ names, conductor: false, lead: null }) },
}, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const i18n = load('src/shared/i18n.ts');
const { roleCallOf, roleLines, roleOf, roleRuns, roleToolOf, seatNames } = load('src/shared/role-steps.ts');
const { nativeEntries } = load('src/features/native-session/native-entries.ts');
const { groupSummary } = load('src/features/reading/ResultCard.tsx');
const { ConversationFeed, StepLabel } = load('src/features/reading/ConversationFeed.tsx');

before(() => i18n.applyLanguage('zh'));

const json = value => JSON.stringify(value, null, 2);
// A native step as nativeEntries makes it, and a step that kept only the tool's name.
const step = (call, input, output, { done = true, failed = false } = {}) => ({ kind: 'mcp', tool: call, target: `agentrix · ${call}`, detail: '', done, failed,
  ...(output === undefined ? {} : { output: json(output) }), role: roleCallOf(call, 'agentrix', input) });
const terminal = (tool, done = false) => ({ kind: 'mcp', tool, target: 'agentrix · start_role', detail: '', done, failed: false });
const lines = (tool, runs = new Map()) => roleLines(tool, names, runs, i18n.t);

test('every CLI’s spelling of a role tool is recognised by its name, and no other MCP tool is', () => {
  for (const name of ['mcp__agentrix__start_role', 'agentrix.start_role', 'mcp_agentrix_start_role', 'mcp_agentrix_role_start_role']) assert.equal(roleToolOf(name), 'start_role', name);
  for (const [name, expected] of [['mcp__agentrix__start_roles', 'start_roles'], ['mcp__agentrix__discuss', 'discuss'], ['mcp__agentrix__edit_team', 'edit_team'], ['mcp__agentrix__suggest_scope', 'suggest_scope'],
    ['mcp__agentrix__waive_check', 'waive_check'], ['mcp__agentrix_role__long_wait', 'long_wait'], ['mcp_agentrix_role_reply_owner', 'reply_owner']]) {
    assert.equal(roleToolOf(name), expected, name);
  }
  assert.equal(roleToolOf('wait_roles', 'agentrix'), 'wait_roles', 'Codex app-server gives the server apart');
  for (const [name, server] of [['mcp__github__create_issue'], ['start_role'], ['start_role', 'github'], ['mcp__agentrix__unknown_tool']]) assert.equal(roleToolOf(name, server), null, name);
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
  assert.deepEqual(lines(step('wait_roles', { ids: ['r1', 'r2', 'r3'] }, rows), runs), ['产品 已完成：整理需求', '测试 在等回答：回归测试'], 'only the roles that changed');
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
  assert.deepEqual(lines(step('edit_team', { action: 'create', name: '登录安全' }, { state: 'asking', changeId: 'c1' })), ['调整团队角色']);
  assert.deepEqual(lines(step('answer_role', { id: 'r1', wait: 'w', choice: 1 }), runs), ['回答 产品 的提问：整理需求']);
  assert.deepEqual(lines(step('role_result', { id: 'r9' }, undefined, { done: false }), runs), ['查看 角色 的结果'], 'a run nothing told stays 角色, never its id');
  // Codex app-server gives no arguments: the title of a start comes from a later call that returned the run.
  const codex = [step('start_role', {}, { id: 'r5', seat: 'qa' }), step('wait_roles', {}, [{ id: 'r5', seat: 'qa', title: '回归测试', state: 'running' }])];
  assert.deepEqual(lines(codex[0], roleRuns(codex)), ['测试 已开始：回归测试']);
});

test('a step that kept only the tool’s name reads plainly with no role or task', () => {
  assert.deepEqual(lines(terminal('mcp__agentrix__start_role')), ['角色 正在接受任务']);
  assert.deepEqual(lines(terminal('agentrix.wait_roles')), ['等待角色完成']);
  assert.deepEqual(lines(terminal('mcp__agentrix__stop_role', true)), ['角色 已停止']);
  assert.deepEqual(lines(step('start_roles', { roles: [{ seat: 'frontend', title: '改按钮' }] }, { started: [{ id: 'r8', seat: 'frontend', title: '改按钮' }], failed: [] })), ['同时安排角色']);
  assert.deepEqual(lines(step('discuss', { question: '缓存放哪里？' }, { started: [], failed: [], researchers: [] })), ['安排研究员讨论']);
  assert.deepEqual(lines(step('suggest_scope', { title: '改按钮' }, { allow: ['src/**'] })), ['确认可改范围：改按钮']);
  assert.deepEqual(lines(terminal('mcp__agentrix__suggest_scope', true)), ['确认可改范围']);
  assert.deepEqual(lines(step('waive_check', { runIds: ['r1'], reason: '已覆盖' }, { available: true })), ['跳过该项检查']);
  assert.deepEqual(lines(step('long_wait', { what: '构建', minutes: 10, done: '完成' }, { id: 'w1' })), ['等待耗时任务']);
  assert.deepEqual(lines(step('reply_owner', { message_id: 'm1', text: '收到' }, { ok: true })), ['回复主人']);
  const batchRuns = roleRuns([step('start_roles', {}, { started: [{ id: 'r8', seat: 'frontend', title: '改按钮' }], failed: [] }),
    step('long_wait', {}, { id: 'w1', seat: 'qa', title: '忽略' })]);
  assert.deepEqual(batchRuns.get('r8'), { seat: 'frontend', title: '改按钮' });
  assert.equal(batchRuns.has('w1'), false, 'non-run tools never register role runs');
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
  assert.deepEqual([tools[3].kind, tools[3].target], ['mcp', 'github · create issue']);
  const records = nativeEntries({ order: ['e', 'f'], items: { e: item('e', { tool: 'memory_search', server: 'agentrix', input: json({ query: '登录', limit: 5 }) }),
    f: item('f', { name: 'mcp__agentrix__sync_ci', input: json({ commit_sha: '9a36df3958c2' }) }) }, receipts: {}, session: { state: 'running' }, turn: { running: true } });
  assert.deepEqual(records.map(entry => entry.tool.role), [{ call: 'memory_search', query: '登录' }, { call: 'sync_ci', sha: '9a36df3958c2' }], 'a record step keeps what it looks up');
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
  assert.deepEqual(nativeLines, [['产品 已开始：整理需求'], ['测试 已开始：回归测试'], ['等待 产品、测试 完成'], ['产品 已完成：整理需求', '测试 在等回答：回归测试'],
    ['回答 测试 的提问：回归测试'],['查看 产品 的结果：整理需求'], ['测试 已停止：回归测试'], ['查看各角色进度']]);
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
  const html = renderToStaticMarkup(React.createElement(ConversationFeed, { entries: roleOnly, agent: 'claude', projectId: 'p', live: true, onError() {} }));
  assert.match(html, />产品 已开始：整理需求<\/b>/); assert.match(html, />等待 产品 完成<\/b>/);
  assert.match(html, /角色进展 2 条/); assert.doesNotMatch(html, /MCP|start_role|&quot;seat&quot;|reading-tool-output/);
  const mixed = [entry('x', { kind: 'command', tool: 'Bash', target: 'npm test', detail: '', done: true, failed: false }), roleOnly[1], entry('m', { kind: 'mcp', tool: 'mcp__github__x', target: 'github · x', detail: '', done: true, failed: false })];
  assert.equal(groupSummary(mixed), '运行 1 条命令 · 角色进展 1 条 · 调用 1 个外部工具');
});

test('terminal transcripts and the reading view recognize the same project record tools', () => {
  const toolsIn = file => {
    const [declaration] = nodes(syntax(file), node => ts.isVariableDeclaration(node) && node.name.getText() === 'RECORD_TOOLS');
    const initializer = declaration?.initializer;
    assert.ok(initializer, `${file} declares RECORD_TOOLS`);
    const list = ts.isNewExpression(initializer) ? initializer.arguments?.[0]
      : ts.isAsExpression(initializer) ? initializer.expression : initializer;
    assert.ok(list && ts.isArrayLiteralExpression(list), `${file} declares the complete record tool list`);
    return list.elements.map(element => {
      assert.ok(ts.isStringLiteral(element), `${file} lists record tools by name`);
      return element.text;
    }).sort();
  };
  assert.deepEqual(toolsIn('electron/agent-actions.cjs'), toolsIn('src/shared/role-steps.ts'));
});

// The project record tools beside the role tools (integration/role-tools.cjs LEAD_MEMORY, ROLE_MEMORY and finish_role).
const RECORDS = [
  ['plan_task', { title: '改按钮', seat: 'frontend', description: 'long' }, '为 前端 安排任务：改按钮'], ['plan_task', { title: '改按钮' }, '安排任务：改按钮'],
  ['update_task', { task_id: 't1', status: 'verified' }, '更新任务状态'], ['record_commit', { sha: '9a36df3958c269c40703c7912cf22fb95fed3003' }, '记录提交：9a36df3'],
  ['sync_ci', { commit_sha: '9a36df3958c269c40703c7912cf22fb95fed3003' }, '同步 CI 结果：9a36df3'], ['sync_ci', {}, '同步 CI 结果'],
  ['report_bug', { title: '按钮错位', description: 'x' }, '记录一个缺陷：按钮错位'], ['update_bug', { bug_id: 'b1', status: 'fixed' }, '更新缺陷记录'],
  ['memory_search', { query: '登录' }, '搜索项目记录：登录'], ['memory_get', { entity_type: 'task', entity_id: 't1' }, '读取一条项目记录'],
  ['task_board', {}, '查看任务安排'], ['file_history', { path: 'src/a.ts' }, '查看文件记录：src/a.ts'], ['file_history', { task_id: 't1' }, '查看改动记录'],
  ['check_result', { command: 'npm test' }, '查看检查结果：npm test'], ['my_task', {}, '查看自己的任务'], ['update_my_task', { status: 'running', note: 'x' }, '更新任务状态'],
  ['propose_memory', { kind: 'pitfall', title: 'Cache key misses the tenant' }, '提交待核实记录：Cache key misses the tenant'],
  ['propose_memory', {}, '提交待核实记录'],
  ['finish_role', { answer: 'long' }, '交回最终结果'],
];

test('the project record tools read as what they look up or record, never as MCP agentrix · task_board', () => {
  for (const [call, input, line] of RECORDS) assert.deepEqual(lines(step(call, input, { ok: true })), [line], call);
  for (const [name, line] of [['mcp__agentrix__task_board', '查看任务安排'], ['agentrix.memory_search', '搜索项目记录'], ['mcp_agentrix_check_result', '查看检查结果'],
    ['mcp__agentrix_role__finish_role', '交回最终结果'], ['mcp__agentrix_role__my_task', '查看自己的任务']]) assert.deepEqual(lines(terminal(name, true)), [line], 'a terminal step keeps only the name');
  assert.equal(roleToolOf('task_board', 'agentrix'), 'task_board', 'Codex app-server gives the server apart');
  assert.equal(roleToolOf('task_board', 'github'), null);
  const unavailable = step('memory_search', { query: '登录' }, { available: false, reason: 'ssh_memory_on_desktop' });
  assert.deepEqual(lines(unavailable), ['搜索项目记录：登录，但项目记录不可用'], 'a record the tool could not reach is never told as done');
  assert.deepEqual(roleRuns([step('plan_task', { title: '改按钮', seat: 'frontend' }, { id: 't1', seat: 'frontend', title: '改按钮' })]).size, 0, 'a task id is no role run');
});

test('the feed draws a record step as its sentence and counts it as a project record, and English says them in English', t => {
  const entry = (id, tool) => ({ id, at: 1, role: 'tool', tool });
  const steps = [{ id: 'u', at: 0, role: 'user', text: '开始' }, entry('b', step('task_board', {}, { tasks: [{ id: 't1', title: '改按钮' }] })),
    entry('s', step('memory_search', { query: '登录' }, undefined, { done: false }))];
  const html = renderToStaticMarkup(React.createElement(ConversationFeed, { entries: steps, agent: 'codex', projectId: 'p', live: true, onError() {} }));
  assert.match(html, />查看任务安排<\/b>/); assert.match(html, />搜索项目记录：登录<\/b>/); assert.match(html, /项目记录 2 条/);
  assert.doesNotMatch(html, /MCP|task_board|&quot;tasks&quot;/);
  i18n.applyLanguage('en'); t.after(() => i18n.applyLanguage('zh'));
  assert.deepEqual(RECORDS.map(([call, input]) => lines(step(call, input, { ok: true }))[0]), ['Planning a task for Frontend: 改按钮', 'Planning a task: 改按钮',
    'Updating a task’s status', 'Recording commit 9a36df3', 'Syncing CI results for 9a36df3', 'Syncing CI results', 'Recording a defect: 按钮错位',
    'Updating a defect', 'Searching the project record: 登录', 'Reading a project record', 'Checking the task board', 'Reading the file’s history: src/a.ts',
    'Reading the change history', 'Looking up the check result: npm test', 'Reading its own task', 'Updating a task’s status',
    'Submitting an unverified record: Cache key misses the tenant', 'Submitting an unverified record', 'Handing back its final answer']);
  assert.deepEqual([
    lines(step('start_roles', {}, { started: [], failed: [] }))[0],
    lines(step('suggest_scope', { title: 'Button' }, {}))[0],
    lines(terminal('mcp__agentrix__suggest_scope', true))[0],
    lines(step('waive_check', {}, {}))[0],
    lines(step('long_wait', {}, {}))[0],
    lines(step('reply_owner', {}, {}))[0],
  ], ['Starting roles together', 'Checking editable scope: Button', 'Checking editable scope', 'Waiving the risk check', 'Waiting on a long-running task', 'Replying to the owner']);
  assert.equal(groupSummary(steps), 'Project record steps: 2');
  assert.deepEqual(lines(step('memory_search', { query: 'x' }, { available: false, reason: 'r' })), ['Searching the project record: x, but the project record is unavailable']);
});

// The record calls as a terminal records them: each RECORDS call answers a long result, memory_search finds no record, check_result is refused.
const recordLines = tools => tools.map(tool => lines(tool));
const RECORD_RESULTS = RECORDS.map(([call, input]) => [call, input, { ok: true, rows: [{ id: 't1', title: LONG }] }]);
const UNREACHABLE = ['memory_search', { query: '登录' }, { available: false, reason: 'ssh_memory_on_desktop', hint: LONG }];
const expectedRecords = [...RECORDS.map(([, , line]) => [line]), ['搜索项目记录：登录，但项目记录不可用'], ['查看检查结果：npm test']];
const checkRecordSteps = tools => {
  assert.deepEqual(recordLines(tools), expectedRecords);
  assert.deepEqual(recordLines(tools), [...RECORD_RESULTS.map(([call, input, result]) => lines(step(call, input, result))), lines(step(...UNREACHABLE)),
    lines(step('check_result', { command: 'npm test' }, undefined, { failed: true }))], 'a terminal step reads as the native one');
  assert.deepEqual(tools.slice(0, RECORDS.length).map(tool => tool.output), RECORDS.map(() => undefined), 'a record result is never kept whole');
  assert.equal(tools.at(-2).output, JSON.stringify({ available: false }));
  assert.deepEqual([tools.at(-1).failed, tools.at(-1).output], [true, 'Not your task: t9']);
  assert.ok(JSON.stringify(tools).length < 6000, 'no long result text is kept');
};

test('a Claude Code terminal transcript reads each project record call with what it looks up, an unreachable record and a refusal’s reason', () => {
  const log = new ConversationLog(), at = n => `2026-11-27T00:01:${String(n).padStart(2, '0')}Z`;
  [...RECORD_RESULTS, UNREACHABLE, ['check_result', { command: 'npm test' }, null]].forEach(([call, input, result], n) => {
    const server = n % 2 ? 'agentrix_role' : 'agentrix';
    claudeConversation(log, { type: 'assistant', uuid: `a${n}`, timestamp: at(n), message: { content: [{ type: 'tool_use', id: `t${n}`, name: `mcp__${server}__${call}`, input }] } });
    const content = result ? [{ type: 'text', text: json(result) }] : `Not your task: t9\n${LONG}`;
    claudeConversation(log, { type: 'user', uuid: `u${n}`, timestamp: at(n), message: { content: [{ type: 'tool_result', tool_use_id: `t${n}`, content, is_error: !result }] } });
  });
  const tools = roleSteps(log);
  checkRecordSteps(tools);
  assert.deepEqual(tools[0].role, { call: 'plan_task', seat: 'frontend', title: '改按钮' }, 'the description stays out of the step');
  assert.deepEqual(tools[4].role, { call: 'sync_ci', sha: '9a36df3958c269c40703c7912cf22fb95fed3003' }, 'commit_sha is the sha');
});

test('a Codex terminal rollout reads each project record call from the script’s literal arguments and from a direct MCP call', () => {
  const log = new ConversationLog(), at = n => `2026-11-27T00:02:${String(n).padStart(2, '0')}Z`;
  const literal = input => `{${Object.entries(input).map(([key, value]) => `${key}:${JSON.stringify(value)}`).join(',')}}`;
  [...RECORD_RESULTS, UNREACHABLE, ['check_result', { command: 'npm test' }, null]].forEach(([call, input, result], n) => {
    const output = result ? [{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }, { type: 'input_text', text: json(result) }]
      : [{ type: 'input_text', text: 'Script failed\nWall time 0.1 seconds\nOutput:\n' }, { type: 'input_text', text: `Not your task: t9\n${LONG}` }];
    codexConversation(log, { type: 'response_item', timestamp: at(n), payload: { type: 'custom_tool_call', call_id: `c${n}`, name: 'exec',
      input: `const r=await tools.mcp__agentrix__${call}(${literal(input)});for(const c of r.content)if(c.type==="text")text(c.text)\n` } });
    codexConversation(log, { type: 'response_item', timestamp: at(n), payload: { type: 'custom_tool_call_output', call_id: `c${n}`, output } });
  });
  const tools = roleSteps(log);
  assert.deepEqual(recordLines(tools), expectedRecords);
  assert.equal(tools.at(-2).output, JSON.stringify({ available: false }));
  assert.ok(JSON.stringify(tools).length < 6000);
  const direct = new ConversationLog();
  codexConversation(direct, { type: 'response_item', timestamp: at(0), payload: { type: 'function_call', call_id: 'f1', name: 'mcp__agentrix_role__memory_search',
    arguments: JSON.stringify({ query: '登录' }) } });
  codexConversation(direct, { type: 'response_item', timestamp: at(0), payload: { type: 'function_call_output', call_id: 'f1',
    output: JSON.stringify({ content: [{ type: 'text', text: json(UNREACHABLE[2]) }] }) } });
  assert.deepEqual(roleSteps(direct).map(tool => [lines(tool), tool.output]), [[['搜索项目记录：登录，但项目记录不可用'], JSON.stringify({ available: false })]]);
});

test('a terminal’s live step keeps its role call, so the working line names what it looks up without the conversation', () => {
  const { ActionLog, claudeRecord, codexRecord } = require('../electron/agent-actions.cjs');
  const { briefAction } = require('../electron/app/public-state.cjs');
  const claude = new ActionLog(), codex = new ActionLog();
  const at = '2026-11-27T00:03:00Z';
  claudeRecord(claude, { type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id: 't1', name: 'mcp__agentrix__memory_search', input: { query: '登录', limit: 5 } }] } });
  codexRecord(codex, { type: 'response_item', timestamp: at, payload: { type: 'custom_tool_call', call_id: 'c1', name: 'exec',
    input: 'text(await tools.mcp__agentrix__check_result({command:"npm test"}))' } });
  const [fromClaude, fromCodex] = [briefAction(claude.current()), briefAction(codex.current())];
  assert.deepEqual([fromClaude.role, fromCodex.role], [{ call: 'memory_search', query: '登录' }, { call: 'check_result', command: 'npm test' }]);
  const label = tool => renderToStaticMarkup(React.createElement(StepLabel, { tool, projectId: 'p', steps: [] }));
  assert.deepEqual([label(fromClaude), label(fromCodex)], ['搜索项目记录：登录', '查看检查结果：npm test']);
  claudeRecord(claude, { type: 'user', timestamp: '2026-11-27T00:03:01Z', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'refused', is_error: true }] } });
  assert.equal(briefAction(claude.current()).failed, true, 'a failed live step says so');
});

test('a role’s state reads as it is: still starting, unconfirmed, already finished when stopped, lost, never started', () => {
  const runs = roleRuns([step('start_role', { seat: 'product', title: '整理需求' }, { id: 'r1', seat: 'product' })]);
  assert.deepEqual(lines(step('start_role', { seat: 'product', title: '整理需求' }, { id: 'r1', seat: 'product', state: 'starting' })), ['产品 正在接受任务：整理需求'],
    'a start main has not confirmed is not started');
  assert.deepEqual(lines({ ...step('start_role', { seat: 'product', title: '整理需求' }), unconfirmed: true }), ['产品 是否开始未能确认：整理需求']);
  const stopped = result => lines(step('stop_role', { id: 'r1' }, { id: 'r1', seat: 'product', title: '整理需求', state: 'ended', ...result }), runs);
  assert.deepEqual([stopped({ reason: 'killed' }), stopped({ reason: 'exit' }), stopped({ reason: 'error' })], [['产品 已停止：整理需求'], ['产品 已完成：整理需求'], ['产品 没能完成：整理需求']],
    'a stop of a role that had already ended tells how it ended');
  assert.deepEqual(lines({ ...step('stop_role', { id: 'r1' }), unconfirmed: true }, runs), ['让 产品 停止：整理需求'], 'an unconfirmed stop is only asked for');
  const ended = reason => lines(step('wait_roles', {}, [{ id: 'r1', seat: 'product', title: '整理需求', state: 'ended', reason, startSeconds: 1 }]), runs);
  assert.deepEqual([ended('lost'), ended('unconfirmed')], [['产品 已失去联系：整理需求'], ['产品 没能开始：整理需求']]);
  assert.deepEqual(ended('restart-interrupted'), ['产品 应用重启时中断：整理需求']);
  const interrupted = { id: 'r2', seat: 'qa', state: 'ended', reason: 'restart-interrupted' };
  assert.deepEqual(lines(step('stop_role', { id: 'r2' }, interrupted)), ['测试 应用重启时中断']);
});

test('two runs of one seat keep their own tasks, waiting or answered', () => {
  const runs = roleRuns([step('start_role', { seat: 'frontend', title: '改按钮' }, { id: 'r1', seat: 'frontend' }),
    step('start_role', { seat: 'frontend', title: '改表单' }, { id: 'r2', seat: 'frontend' })]);
  const rows = [{ id: 'r1', seat: 'frontend', title: '改按钮', state: 'running', waiting: 'q', startSeconds: 1 },
    { id: 'r2', seat: 'frontend', title: '改表单', state: 'running', menu: {}, startSeconds: 1 }];
  assert.deepEqual(lines(step('wait_roles', {}, rows), runs), ['前端 在等回答：改按钮', '前端 在等回答：改表单']);
  assert.deepEqual([lines(step('answer_role', { id: 'r1' }), runs), lines(step('answer_role', { id: 'r2' }), runs)], [['回答 前端 的提问：改按钮'], ['回答 前端 的提问：改表单']]);
  assert.deepEqual(lines(step('wait_roles', {}, [{ id: 'r9', state: 'running', waiting: 'q', startSeconds: 1 }])), ['角色 在等回答']);
});

test('a seat whose routing gives no name reads 角色, never undefined or nothing', () => {
  const named = seatNames({ roles: [{ id: 'qa', source: 'builtin' }, { id: 'c1', name: ' ', source: 'custom' }, { id: 'c2', name: '数据员', source: 'custom' }], currentRoles: null });
  const said = seat => roleLines(step('start_role', { seat, title: 'x' }, undefined, { done: false }), named, new Map(), i18n.t);
  assert.deepEqual([said('qa'), said('c1'), said('c2')], [['角色 正在接受任务：x'], ['角色 正在接受任务：x'], ['数据员 正在接受任务：x']]);
});

test('a group counts the lines it shows: a wait that told two roles is two updates', () => {
  const wait = step('wait_roles', {}, [{ id: 'r1', seat: 'product', state: 'ended', reason: 'exit', startSeconds: 1 }, { id: 'r2', seat: 'qa', state: 'ended', reason: 'exit', startSeconds: 1 }]);
  assert.equal(groupSummary([{ id: 'w', at: 1, role: 'tool', tool: wait }]), '角色进展 2 条');
});

test('a long title stays on its line with an ellipsis and says itself whole on hover', () => {
  const title = '很长的标题'.repeat(40);
  const entries = [{ id: 's', at: 1, role: 'tool', tool: step('start_role', { seat: 'product', title }, undefined, { done: false }) }];
  const html = renderToStaticMarkup(React.createElement(ConversationFeed, { entries, agent: 'claude', projectId: 'p', live: true, onError() {} }));
  assert.match(html, new RegExp(`<li class="[^"]*is-role[^"]*"[^>]*>.*<b title="产品 正在接受任务：${title}">`));
  const css = readCss('src/features/reading/reading-flow.css');
  assertRule(css, '.reading-tools-tree li.is-role > b', { overflow: 'hidden', 'text-overflow': 'ellipsis' });
});

// A temporary replica (seat-rules.mjs, <seat>#2..#4) reads as its base role's translated name with its number, apart from the base seat's run.
test('a temporary replica reads as its base role’s name with #n, in Chinese and English, and its run stays apart from the base seat’s', t => {
  const runs = roleRuns([step('start_role', { seat: 'frontend', title: '按钮' }, { id: 'r1', seat: 'frontend' }),
    step('start_role', { seat: 'frontend#2', title: '表单' }, { id: 'r2', seat: 'frontend#2' })]);
  assert.deepEqual([lines(step('role_result', { id: 'r1' }), runs), lines(step('role_result', { id: 'r2' }), runs)], [['查看 前端 的结果：按钮'], ['查看 前端 #2 的结果：表单']]);
  assert.deepEqual(lines(step('start_role', { seat: 'developer/frontend#3', title: 'x' }, undefined, { done: false })), ['前端 #3 正在接受任务：x']);
  i18n.applyLanguage('en'); t.after(() => i18n.applyLanguage('zh'));
  assert.deepEqual(roleLines(step('start_role', { seat: 'product#2', title: 'Spec' }, undefined, { done: false }), names, new Map(), i18n.t), ['Product #2 is taking on: Spec']);
});

test('a start the result gave a replica seat reads with its number', () => {
  assert.deepEqual(lines(step('start_role', { seat: 'frontend', title: '表单' }, { id: 'r2', seat: 'frontend#2', state: 'running' })), ['前端 #2 已开始：表单']);
});
