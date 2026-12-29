const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PHASES, emptyFold, foldEvent, foldSteps, progressOf, stepEvent, stepsFromEntries, testCounts } = require('../electron/features/run-steps/run-steps.mjs');
const { stepRedactor } = require('../electron/features/run-steps/redact.cjs');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { itemPayload } = require('../electron/features/codex-app-server/events.cjs');
const { createEvents, turnItems } = require('../electron/features/agy-acp/events.cjs');

const options = { redact: stepRedactor({ homes: ['/home/someone', 'C:\\Users\\someone'], users: ['someone'] }) };
let clock = 1000;
const up = (itemId, kind, status, content, at = clock += 10) => ({ type: 'item.upsert', itemId, at, kind, status, content });
const read = (id, path) => up(id, 'tool', 'completed', { name: 'Read', path, input: JSON.stringify({ file_path: path }) });
const command = (id, line, phrase, extra = {}) => up(id, 'command', 'completed', { command: line, phrase, exitCode: 0, ...extra });
const edit = (id, ...paths) => up(id, 'file-change', 'completed', { changes: paths.map(path => ({ path, kind: 'update', diff: '' })) });
const say = (id, text) => up(id, 'agent-message', 'completed', { text });
const tool = (id, name, input = {}) => up(id, 'tool', 'completed', { name, input: JSON.stringify(input) });
const finish = id => tool(id, 'mcp__agentrix_role__finish_role', { answer: 'Done.' });
const testRun = (id, failed) => command(id, 'node --test tests/a.test.cjs', '运行测试', { exitCode: failed ? 1 : 0, output: `ℹ tests 3\nℹ pass ${3 - failed}\nℹ fail ${failed}\n` });
const stepsOf = (events, extra = {}) => foldSteps(events, { ...options, ...extra }).steps;
const shape = steps => steps.map(step => [step.act, step.phase, step.status, step.count, step.check && [step.check.passed, step.check.failed]]);
const phaseList = (steps, run = { live: false, failed: false }) => progressOf(steps, run).phases.map(mark => mark.phase);

test('consecutive reads in one module join one step with their count, and commands stand alone with their status', () => {
  const steps = stepsOf([
    read('r1', 'src/features/agents/a.ts'), read('r2', 'src/features/agents/b.ts'), read('r3', 'src/features/agents/c.ts'), read('r4', 'src/features/agents/a.ts'),
    read('r5', 'electron/app/main.cjs'),
    command('c1', 'sed -n 1,40p src/x.ts', '读取文件'), command('c2', 'cat src/y.ts', '读取文件'),
    command('g1', 'git commit -m x', '提交改动'), command('g2', 'npm install', '安装依赖', { exitCode: 1 }),
    up('g3', 'command', 'in-progress', { command: 'npm run dev', phrase: '启动项目', exitCode: null }),
    edit('e1', 'src/features/agents/a.ts', 'src/features/agents/d.ts'), edit('e2', 'src/features/agents/b.ts'),
    testRun('t1', 1), command('t2', 'npx tsc --noEmit -p .', '检查类型', { output: 'no summary here' }),
  ]);
  assert.deepEqual(steps.map(step => [step.act, step.count, step.area, step.status]), [
    ['read', 4, 'agents', 'done'], ['read', 1, 'app', 'done'], ['read', 2, null, 'done'],
    ['run', 1, null, 'ok'], ['run', 1, null, 'failed'], ['run', 1, null, 'running'],
    ['edit', 2, 'agents', 'done'], ['check', 1, null, 'failed'], ['check', 1, null, 'ok'],
  ]);
  assert.deepEqual(steps[0].items, ['a.ts', 'b.ts', 'c.ts'], 'a step names each file once');
  assert.deepEqual(steps[6].items, ['a.ts', 'd.ts', 'b.ts']);
  assert.equal(steps[0].phase, 'learn'); assert.equal(steps[3].phase, 'command'); assert.equal(steps[7].phase, 'check');
  assert.deepEqual([steps[2].phrase, steps[3].phrase, steps[7].phrase], [null, '提交改动', '运行测试']);
  assert.deepEqual(steps[7].check, { key: '运行测试 a.test.cjs', passed: 2, failed: 1 });
  assert.deepEqual(steps[8].check, { key: '检查类型', passed: null, failed: null }, 'no summary: only passed or not');
  assert.equal(steps[7].detail, 'node --test tests/a.test.cjs');
  assert.equal(steps[5].endedAt, null);
  const named = stepsOf([read('m1', 'src/features/agents/a.ts'), read('m2', 'src/features/room/b.ts')], { areaOf: path => path.includes('/agents/') ? 'Activity pane' : 'Room' });
  assert.deepEqual(named.map(step => step.area), ['Activity pane', 'Room'], 'the caller names the modules');
});

test('test counts come from node, vitest, jest, pytest and mocha summaries, else stay null', () => {
  assert.deepEqual(testCounts('# tests 4\n# suites 0\n# pass 3\n# fail 1\n'), { passed: 3, failed: 1 });
  assert.deepEqual(testCounts('ℹ tests 4\nℹ pass 4\nℹ fail 0\nℹ duration_ms 12'), { passed: 4, failed: 0 });
  assert.deepEqual(testCounts(' Test Files  1 failed | 2 passed (3)\n      Tests  2 failed | 10 passed (12)\n   Duration  1.2s'), { passed: 10, failed: 2 });
  assert.deepEqual(testCounts('Test Suites: 1 failed, 1 total\nTests:       1 failed, 11 passed, 12 total'), { passed: 11, failed: 1 });
  assert.deepEqual(testCounts('===== 2 failed, 10 passed in 0.52s ====='), { passed: 10, failed: 2 });
  assert.deepEqual(testCounts('===== 7 passed in 0.12s ====='), { passed: 7, failed: 0 });
  assert.deepEqual(testCounts('  12 passing (30ms)\n  1 failing\n'), { passed: 12, failed: 1 });
  assert.deepEqual(testCounts('Compiled successfully.'), { passed: null, failed: null });
  assert.deepEqual(testCounts(null), { passed: null, failed: null });
});

test('phases are the ones the run went through in first-seen order, and a return points current back without a new entry', () => {
  const events = [read('p1', 'src/a.ts'), say('p2', 'I will change a.ts.'), edit('p3', 'src/a.ts'), testRun('p4', 1), edit('p5', 'src/a.ts')];
  let steps = stepsOf(events), progress = progressOf(steps, { live: true, failed: false });
  assert.deepEqual(progress.phases, [
    { phase: 'learn', state: 'passed', steps: 1, visits: 1 }, { phase: 'edit', state: 'now', steps: 2, visits: 2 },
    { phase: 'check', state: 'passed', steps: 1, visits: 1 }, { phase: 'report', state: 'end', steps: 0, visits: 0 },
  ]);
  assert.equal(progress.current, 'edit');
  assert.deepEqual(progress.stretches, [{ phase: 'learn', visit: 1, from: 0, to: 1 }, { phase: 'edit', visit: 1, from: 2, to: 2 },
    { phase: 'check', visit: 1, from: 3, to: 3 }, { phase: 'edit', visit: 2, from: 4, to: 4 }], 'a message joins the stretch it falls in');
  assert.deepEqual(progress.counts, [{ key: 'edited', value: 1, failed: 0 }, { key: 'checks', value: 1, failed: 1 }, { key: 'read', value: 1, failed: 0 }]);
  assert.equal(progress.latest, 'p5');
  steps = stepsOf([...events, testRun('p6', 0), say('p7', 'All pass.')]);
  progress = progressOf(steps, { live: true, failed: false });
  assert.equal(progress.current, 'check', 'a message does not move the current phase');
  assert.deepEqual(progress.phases.map(mark => [mark.phase, mark.visits]), [['learn', 1], ['edit', 2], ['check', 2], ['report', 0]]);
  assert.deepEqual(progress.counts[1], { key: 'checks', value: 1, failed: 0 }, 'failed, fixed and rerun counts as passed');
  steps = stepsOf([...events, testRun('p6', 0), finish('p8')]);
  progress = progressOf(steps, { live: false, failed: false });
  assert.deepEqual(progress.phases.map(mark => [mark.phase, mark.state]), [['learn', 'passed'], ['edit', 'passed'], ['check', 'passed'], ['report', 'passed']]);
  assert.equal(progress.current, null);
  progress = progressOf(stepsOf([...events, finish('p9')]), { live: false, failed: true });
  assert.deepEqual(progress.phases.map(mark => [mark.phase, mark.state]), [['learn', 'passed'], ['edit', 'stopped'], ['check', 'passed'], ['report', 'passed']]);
  progress = progressOf(stepsOf(events), { live: false, failed: false, result: { edited: 4, checks: { passed: 5, failed: 1 } } });
  assert.deepEqual(progress.counts.slice(0, 2), [{ key: 'edited', value: 4, failed: 0 }, { key: 'checks', value: 6, failed: 1 }], 'the recorded result wins');
  progress = progressOf(stepsOf(events), { live: false, failed: false, result: { edited: 0, checks: { passed: 0, failed: 0 } } });
  assert.deepEqual(progress.counts, progressOf(stepsOf(events), { live: true, failed: false }).counts, 'a finished run with nothing recorded keeps the counts it had while it ran');
  assert.deepEqual(progressOf([], { live: true, failed: false }), { phases: [{ phase: 'report', state: 'end', steps: 0, visits: 0 }], current: null, stretches: [], counts: [], latest: null });
  assert.deepEqual(PHASES, ['learn', 'research', 'edit', 'command', 'check', 'look', 'ask', 'report']);
});

test('coding, testing, read-only and design roles get different phase lists from their steps alone', () => {
  const coder = stepsOf([read('a1', 'src/a.ts'), tool('a2', 'Grep', { pattern: 'foo' }), edit('a3', 'src/a.ts'), testRun('a4', 0), finish('a5')]);
  const tester = stepsOf([read('b1', 'tests/a.test.cjs'), testRun('b2', 1), tool('b3', 'mcp__claude-in-chrome__computer', { action: 'screenshot' }), finish('b4')]);
  const reader = stepsOf([tool('c1', 'mcp__agentrix_role__memory_search', { query: 'x' }), read('c2', 'docs/a.md'), tool('c3', 'WebSearch', { query: 'acp spec' }),
    command('c4', 'node scripts/count.cjs', '运行脚本'), finish('c5')]);
  const designer = stepsOf([read('d1', 'src/a.css'), edit('d2', '.agentrix/mockups/w/index.html'), tool('d3', 'take_screenshot'), read('d4', 'shots/w.png'), finish('d5')]);
  const lists = [coder, tester, reader, designer].map(steps => phaseList(steps));
  assert.deepEqual(lists, [['learn', 'edit', 'check', 'report'], ['learn', 'check', 'look', 'report'], ['learn', 'research', 'command', 'report'], ['learn', 'edit', 'look', 'report']]);
  assert.equal(new Set(lists.map(String)).size, 4);
  const counts = steps => progressOf(steps, { live: false, failed: false }).counts.map(count => count.key);
  assert.deepEqual([coder, tester, reader, designer].map(counts), [['edited', 'checks', 'read'], ['checks', 'looked', 'read'], ['researched', 'read', 'commands'], ['edited', 'looked', 'read']]);
  assert.deepEqual(designer.map(step => step.act), ['read', 'edit', 'look', 'look', 'report'], 'a screenshot tool and a picture read both look at the screen');
  assert.deepEqual(progressOf(designer, { live: false, failed: false }).counts[1], { key: 'looked', value: 2, failed: 0 });
  assert.ok(!counts(reader).includes('edited'), 'a run that changed nothing has no edited count');
});

test('the step list keeps its limit and counts what it dropped; replays and late updates change nothing', () => {
  const commands = Array.from({ length: 8 }, (_, index) => command(`k${index}`, `node scripts/s${index}.cjs`, '运行脚本'));
  let fold = foldSteps(commands, { ...options, limit: 5 });
  assert.deepEqual([fold.steps.length, fold.omitted, fold.steps[0].id], [5, 3, 'k3']);
  assert.equal(foldEvent(fold, { ...commands[0], status: 'failed', at: commands[0].at + 1 }, { ...options, limit: 5 }), fold, 'a dropped step stays dropped');
  assert.equal(foldEvent(fold, commands[7], options), fold, 'the same event again changes nothing');
  const start = { ...up('x1', 'command', 'in-progress', { command: 'npm test', phrase: '运行测试', exitCode: null }, 5000), received: 5000 };
  const done = { ...start, status: 'completed', content: { ...start.content, exitCode: 0, output: 'ℹ pass 2\nℹ fail 0' }, received: 5900 };
  const inOrder = stepsOf([start, done]), reversed = stepsOf([done, start]);
  assert.deepEqual(reversed, inOrder, 'the newer update wins in either order');
  assert.deepEqual([inOrder[0].status, inOrder[0].at, inOrder[0].endedAt], ['ok', 5000, 5900]);
  assert.deepEqual(stepsOf([start, done, start]), inOrder, 'a late running update does not reopen a finished command');
  fold = foldSteps([say('w1', 'x'.repeat(500))], options);
  assert.deepEqual([fold.steps[0].said.length, fold.steps[0].said.at(-1)], [240, '…']);
  const ended = foldSteps([say('z1', 'Working.'), up('z2', 'command', 'running', { command: 'npm run dev', phrase: '启动项目' }), say('z3', 'Here is what I found.'),
    { type: 'run.end', at: 9999 }], options);
  assert.deepEqual(ended.steps.map(step => [step.act, step.status]), [['say', 'done'], ['run', 'interrupted'], ['report', 'done']], 'the last message is the report');
  assert.equal(ended.steps[1].endedAt, 9999);
});

test('folding one event at a time equals folding all at once, through a JSON round trip', () => {
  const late = read('i1', 'src/other/a.ts');
  const events = [read('i1', 'src/x/a.ts'), read('i2', 'src/x/b.ts'), testRun('i3', 1), edit('i4', 'src/x/a.ts'), say('i5', 'Fixing.'),
    say('i8', 'Checking.'), say('i9', 'Checked.'), testRun('i6', 0), testRun('i6', 0),
    { ...late, at: late.at + 1000, received: late.at + 1000 }, ...Array.from({ length: 12 }, (_, index) => read(`j${index}`, `lib/m${index % 3}/f.ts`)),
    finish('i7'), { type: 'run.end', at: clock += 10 }];
  const small = { ...options, limit: 6 };
  const whole = foldSteps(events, small);
  const stepwise = events.reduce((fold, event) => JSON.parse(JSON.stringify(foldEvent(fold, event, small))), emptyFold());
  assert.deepEqual(stepwise, whole);
  assert.deepEqual(foldSteps(events.slice(9), small, foldSteps(events.slice(0, 9), small)), whole);
  // A late update that splits an earlier merged step regroups exactly as if it had come first.
  const early = [{ ...late, at: events[0].at, received: late.at + 1000 }, ...events.slice(1, 9)];
  assert.deepEqual(stepsOf(events.slice(0, 10)), stepsOf(early));
  assert.deepEqual(stepsOf(events.slice(0, 10)).slice(0, 2).map(step => [step.area, step.count]), [['other', 1], ['x', 1]]);
});

// The scenario every role CLI is put through: read two files, edit, a failing test, edit, a passing test, a message, the report.
const SCENARIO = [['read', 'learn', 'done', 2, null], ['edit', 'edit', 'done', 1, null], ['check', 'check', 'failed', 1, [2, 1]],
  ['edit', 'edit', 'done', 1, null], ['check', 'check', 'ok', 1, [3, 0]], ['say', null, 'done', 1, null], ['report', 'report', 'done', 1, null]];

function claudeSample() {
  let time = Date.parse('2026-12-01T10:00:00Z'), received = time;
  const events = [], normalize = createNormalizer((type, payload, extra) => events.push({ type, payload, itemId: extra?.itemId ?? null,
    occurredAtMs: extra?.occurredAtMs ?? null, receivedAtMs: received += 5, replay: !!extra?.replay }));
  const stamp = () => new Date(time += 1000).toISOString();
  const use = (id, name, input) => normalize({ type: 'assistant', uuid: `u-${id}`, timestamp: stamp(), message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id, content, error = false) => normalize({ type: 'user', uuid: `r-${id}`, timestamp: stamp(),
    message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: error }] } });
  use('t1', 'Read', { file_path: '/w/proj/src/x/a.ts' }); use('t2', 'Read', { file_path: '/w/proj/src/x/b.ts' }); result('t1', 'a'); result('t2', 'b');
  use('t3', 'Edit', { file_path: '/w/proj/src/x/a.ts', old_string: 'a', new_string: 'b' }); result('t3', 'ok');
  use('t4', 'Bash', { command: 'node --test tests/a.test.cjs' }); result('t4', 'ℹ pass 2\nℹ fail 1', true);
  use('t5', 'Edit', { file_path: '/w/proj/src/x/a.ts', old_string: 'b', new_string: 'c' }); result('t5', 'ok');
  use('t6', 'Bash', { command: 'node --test tests/a.test.cjs' }); result('t6', 'ℹ pass 3\nℹ fail 0');
  normalize({ type: 'assistant', uuid: 'u-say', timestamp: stamp(), message: { id: 'm-say', content: [{ type: 'text', text: 'The tests pass now.' }] } });
  use('t7', 'mcp__agentrix_role__finish_role', { answer: 'Fixed a.ts.' }); result('t7', 'saved');
  return events;
}

function codexSample() {
  let received = Date.parse('2026-12-01T10:00:00Z');
  const events = [], emit = (item, completed) => events.push({ type: 'item.upsert', itemId: item.id, payload: itemPayload(item, completed),
    occurredAtMs: null, receivedAtMs: received += 500, replay: false });
  const both = item => { emit({ ...item, status: 'inProgress', exitCode: null, aggregatedOutput: '' }, false); emit(item, true); };
  both({ type: 'commandExecution', id: 'c1', command: 'sed -n 1,80p src/x/a.ts', cwd: '/w/proj', status: 'completed', exitCode: 0, aggregatedOutput: 'a' });
  both({ type: 'commandExecution', id: 'c2', command: 'cat src/x/b.ts', cwd: '/w/proj', status: 'completed', exitCode: 0, aggregatedOutput: 'b' });
  emit({ type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: '/w/proj/src/x/a.ts', kind: { type: 'update' }, diff: '-a\n+b' }] }, true);
  both({ type: 'commandExecution', id: 'c3', command: 'node --test tests/a.test.cjs', cwd: '/w/proj', status: 'failed', exitCode: 1, aggregatedOutput: 'ℹ pass 2\nℹ fail 1' });
  emit({ type: 'fileChange', id: 'f2', status: 'completed', changes: [{ path: '/w/proj/src/x/a.ts', kind: { type: 'update' }, diff: '-b\n+c' }] }, true);
  both({ type: 'commandExecution', id: 'c4', command: 'node --test tests/a.test.cjs', cwd: '/w/proj', status: 'completed', exitCode: 0, aggregatedOutput: 'ℹ pass 3\nℹ fail 0' });
  emit({ type: 'agentMessage', id: 'm1', text: 'The tests pass now.', phase: null }, true);
  emit({ type: 'mcpToolCall', id: 'r1', tool: 'finish_role', server: 'agentrix_role', status: 'completed', result: { content: [{ type: 'text', text: 'saved' }] } }, true);
  return events;
}

function agySample() {
  let now = Date.parse('2026-12-01T10:00:00Z');
  const events = [], stream = createEvents({ agent: 'agy', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => events.push(event), () => now += 250);
  const turn = turnItems(stream, 'turn-1');
  const call = (id, name, rawInput, done = 'completed', rawOutput) => {
    turn.update({ sessionUpdate: 'tool_call', toolCallId: id, name, rawInput, status: 'pending' });
    turn.update({ sessionUpdate: 'tool_call_update', toolCallId: id, name, rawInput, status: done, ...(rawOutput && { rawOutput }) });
  };
  call('a1', 'view_file', { AbsolutePath: '/w/proj/src/x/a.ts' }); call('a2', 'view_file', { AbsolutePath: '/w/proj/src/x/b.ts' });
  call('a3', 'replace_file_content', { TargetFile: '/w/proj/src/x/a.ts' });
  call('a4', 'run_command', { CommandLine: 'node --test tests/a.test.cjs', Cwd: '/w/proj' }, 'failed', 'ℹ pass 2\nℹ fail 1');
  call('a5', 'replace_file_content', { TargetFile: '/w/proj/src/x/a.ts' });
  call('a6', 'run_command', { CommandLine: 'node --test tests/a.test.cjs', Cwd: '/w/proj' }, 'completed', 'ℹ pass 3\nℹ fail 0');
  turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The tests ' } });
  turn.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pass now.' } });
  call('a7', 'mcp_agentrix_role_finish_role', { answer: 'Fixed a.ts.' });
  turn.finish('completed');
  return events;
}

test('Claude, Codex and Antigravity samples from their own translators fold to the same steps', () => {
  const samples = { claude: claudeSample(), codex: codexSample(), agy: agySample() };
  const folded = Object.fromEntries(Object.entries(samples).map(([name, events]) => [name, stepsOf(events.map(stepEvent).filter(Boolean))]));
  for (const [name, steps] of Object.entries(folded)) {
    assert.deepEqual(shape(steps), SCENARIO, name);
    assert.deepEqual(steps.slice(1).map(step => step.area), ['x', null, 'x', null, null, null], `${name}: edits name their module`);
    assert.equal(steps[5].said, 'The tests pass now.', name);
    assert.deepEqual(steps.map(step => Object.keys(step)), folded.claude.map(step => Object.keys(step)), `${name}: one shape`);
    assert.deepEqual(phaseList(steps), ['learn', 'edit', 'check', 'report'], name);
  }
  assert.deepEqual(folded.claude[0].items, ['a.ts', 'b.ts'], 'reads that name their files list them');
  assert.equal(stepEvent({ type: 'item.delta', itemId: 'x', payload: {} }), null);
});

test('reading-view entries of an in-conversation sub-agent fold to the same steps', () => {
  const steps = stepsFromEntries([
    { id: 'u', at: 1, role: 'user', text: 'brief' },
    { id: 'a', at: 2, role: 'tool', tool: { kind: 'read', tool: 'Read', target: 'src/x/a.ts', done: true } },
    { id: 'b', at: 3, role: 'tool', tool: { kind: 'read', tool: 'Read', target: 'src/x/b.ts', done: true } },
    { id: 'c', at: 4, role: 'tool', tool: { kind: 'edit', tool: 'Edit', target: 'src/x/a.ts', written: ['/w/src/x/a.ts'], done: true } },
    { id: 'd', at: 5, role: 'tool', tool: { kind: 'command', tool: 'Bash', target: 'npm test', phrase: '运行测试', done: true, failed: true } },
    { id: 'e', at: 6, role: 'tool', tool: { kind: 'mcp', tool: 'mcp__agentrix_role__memory_get', target: 'agentrix_role · memory_get', done: false } },
    { id: 'f', at: 7, role: 'assistant', text: 'Found it.' },
  ], options);
  assert.deepEqual(steps.map(step => [step.act, step.count, step.status]), [['read', 2, 'done'], ['edit', 1, 'done'], ['check', 1, 'failed'], ['read', 1, 'running'], ['say', 1, 'done']]);
});

test('home folders, user names and keys never reach a step', () => {
  const steps = stepsOf([
    say('s1', 'Saved /home/someone/proj/notes.md, key sk-ant-api03-abcdefghijklmnop, ask someone.'),
    read('s2', 'C:\\Users\\someone\\notes.md'),
    command('s3', 'curl -H "Authorization: Bearer abcdef1234567890" https://example.com/x', '访问网络'),
    command('s4', 'node --test /home/someone/proj/tests/a.test.cjs --token=ghp_abcdefghijklmnop', '运行测试'),
    tool('s5', 'WebFetch', { url: 'https://docs.example.com/a?token=abcdef1234567890' }),
  ]);
  const json = JSON.stringify(steps);
  for (const secret of ['someone', 'sk-ant-api03', 'abcdef1234567890', 'ghp_abcdefghijklmnop']) assert.ok(!json.includes(secret), secret);
  assert.match(steps[0].said, /<home>\/proj\/notes\.md/);
  assert.equal(steps[1].area, '<user>');
  assert.deepEqual(steps.at(-1).items, ['docs.example.com']);
  assert.throws(() => foldSteps([say('s6', 'x')], {}), /redact/);
});

test('memory tool steps carry only bounded, redacted metadata from completed calls', () => {
  const name = 'mcp__agentrix_role__memory_remember';
  const input = { key: 'draft-key', summary: 'draft', text: 'whole note', quote: 'owner quote' };
  const summary = `Working copy\n/home/someone/repo -----BEGIN PRIVATE KEY-----\n${'p'.repeat(300)}\n-----END PRIVATE KEY-----`;
  const output = { content: [{ type: 'text', text: JSON.stringify({ key: 'release-notes', summary, updated: false }) }] };
  const steps = stepsOf([
    up('pending', 'tool', 'in-progress', { name, input }),
    up('save', 'tool', 'completed', { name, input, output }),
    up('failed', 'tool', 'failed', { name, input }),
    up('other', 'tool', 'completed', { tool: 'memory_remember', server: 'other', input, output }),
    up('recall', 'tool', 'completed', { tool: 'memory_recall', server: 'agentrix_role', input: { key: '回'.repeat(81) } }),
  ]);
  assert.deepEqual(steps.map(step => step.memory), [undefined,
    { call: 'remember', key: 'release-notes', summary: 'Working copy <home>/repo <private-key>', updated: false },
    undefined, undefined, { call: 'recall', key: '回'.repeat(80) }]);
});

test('high-frequency Agentrix tools map to plain Chinese phrases across CLI prefixes without hijacking other servers', () => {
  const steps = stepsOf([
    tool('t1', 'mcp__agentrix__start_roles', {}),
    tool('t2', 'agentrix.suggest_scope', { title: '改按钮' }),
    tool('t3', 'mcp_agentrix_waive_check', {}),
    up('t4', 'tool', 'completed', { tool: 'long_wait', server: 'agentrix_role', input: {} }),
    tool('t5', 'mcp__agentrix_role__reply_owner', { text: '收到，继续处理。' }),
    tool('t6', 'mcp_agentrix_role_propose_memory', { title: 'x' }),
    up('t7', 'tool', 'completed', { tool: 'update_my_task', server: 'agentrix_role', input: { status: 'running', note: 'ok' } }),
    up('t8', 'tool', 'completed', { tool: 'long_wait', server: 'github', input: {} }),
    tool('t9', 'mcp__agentrix__edit_team', { action: 'enable', role: 'qa' }),
  ]);
  assert.deepEqual(steps.map(step => [step.act, step.phrase, step.said]), [
    ['tool', '同时安排角色', null], ['tool', '确认可改范围', null], ['tool', '跳过该项检查', null],
    ['tool', '等待耗时任务', null], ['say', '回复主人', '收到，继续处理。'], ['tool', '提交待核实记录', null],
    ['tool', '更新任务状态', null], ['tool', 'long_wait', null], ['tool', '调整团队角色', null],
  ]);
  const fromEntries = stepsFromEntries([
    { id: 'e1', at: 1, role: 'tool', tool: { kind: 'mcp', tool: 'mcp__agentrix_role__long_wait', target: 'agentrix_role · long_wait', done: true } },
    { id: 'e2', at: 2, role: 'tool', tool: { kind: 'mcp', tool: 'mcp__github__long_wait', target: 'github · long_wait', done: true } },
  ], options);
  assert.deepEqual(fromEntries.map(step => step.phrase), ['等待耗时任务', 'long_wait']);
});

test('empty commands wait hidden until filled, and bound never evicts a running command', () => {
  const start = { ...up('e1', 'command', 'in-progress', { name: 'Bash', input: '{}' }, 2000), received: 2000 };
  const fill = { ...up('e1', 'command', 'in-progress', { name: 'Bash', command: 'npm run build', phrase: '构建项目' }, 2000), received: 2000 };
  const doneBare = { ...up('e1', 'command', 'completed', { name: 'Bash', output: 'ok', exitCode: 0 }, 2000), received: 2500 };
  let fold = foldEvent(emptyFold(), start, options);
  assert.deepEqual(fold.steps, [], 'an empty command is hidden like an empty agent-message');
  assert.equal(foldEvent(fold, start, options), fold, 'a repeated empty command changes nothing');
  fold = foldEvent(fold, fill, options);
  assert.deepEqual(fold.steps.map(step => [step.id, step.act, step.phrase, step.status]), [['e1', 'check', '构建项目', 'running']]);
  fold = foldEvent(fold, doneBare, options);
  assert.deepEqual(fold.steps.map(step => [step.id, step.act, step.phrase, step.status]), [['e1', 'check', '构建项目', 'ok']], 'a bare completion keeps the known command');

  const events = [
    { ...up('live', 'command', 'in-progress', { command: 'node scripts/watch.cjs', phrase: '运行脚本', exitCode: null }, 3000), received: 3000 },
    ...Array.from({ length: 8 }, (_, index) => up(`d${index}`, 'command', 'completed', { command: `node scripts/d${index}.cjs`, phrase: '运行脚本', exitCode: 0 }, 3010 + index * 10)),
    { ...up('live', 'command', 'completed', { command: 'node scripts/watch.cjs', phrase: '运行脚本', exitCode: 0 }, 3000), received: 9000 },
    up('d8', 'command', 'completed', { command: 'node scripts/d8.cjs', phrase: '运行脚本', exitCode: 0 }, 9010),
  ];
  const small = { ...options, limit: 5 };
  const running = foldSteps(events.slice(0, 9), small);
  assert.deepEqual([running.steps.length, running.omitted, running.steps[0].id, running.steps[0].status], [5, 4, 'live', 'running']);
  const whole = foldSteps(events, small);
  const stepwise = events.reduce((state, event) => JSON.parse(JSON.stringify(foldEvent(state, event, small))), emptyFold());
  assert.deepEqual(stepwise, whole);
  assert.deepEqual([whole.steps[0].id, whole.steps[0].status, whole.steps[0].endedAt], ['live', 'ok', 9000], 'a just-finished command stays for the next flush');
});

test('bound enforces step and item limits in every state without poisoning floor', () => {
  // Alternating running mergeable reads and finished commands past limit still evict earliest finished steps.
  const alternating = [];
  let at = 1000;
  for (let i = 0; i < 6; i++) {
    alternating.push(up(`r${i}`, 'tool', 'in-progress', { name: 'Read', path: `src/a/f${i}.ts` }, at++));
    if (i < 5) alternating.push(up(`c${i}`, 'command', 'completed', { command: `echo ${i}`, phrase: '运行命令', exitCode: 0 }, at++));
  }
  const boundedAlt = foldSteps(alternating, { ...options, limit: 5 });
  assert.ok(boundedAlt.steps.length <= 5 && boundedAlt.omitted >= 1, 'mergeable neighbours do not block finished eviction');
  assert.ok(!boundedAlt.steps.some(step => step.id === 'c0'), 'earliest finished command evicted first');

  // All-running steps past limit evict the earliest running steps.
  const allRunning = Array.from({ length: 8 }, (_, i) => up(`run${i}`, 'command', 'in-progress', { command: `sleep ${i}`, phrase: '等待' }, 2000 + i));
  const boundedRun = foldSteps(allRunning, { ...options, limit: 5 });
  assert.deepEqual([boundedRun.steps.length, boundedRun.omitted, boundedRun.steps[0].id], [5, 3, 'run3']);

  // Hidden finished items with a skewed future received do not raise floor above normal items, and all-running hidden items stay bounded.
  const skewed = [
    { ...up('future', 'command', 'completed', { name: 'Bash' }, 500), received: 999_999 },
    ...Array.from({ length: 22 }, (_, i) => ({ ...up(`h${i}`, 'command', 'completed', { name: 'Bash' }, 1000 + i), received: 1000 + i })),
  ];
  let fold = foldSteps(skewed, { ...options, limit: 5 });
  assert.ok(fold.items.length <= 20 && fold.floor < 5000);
  fold = foldEvent(fold, { ...up('real', 'command', 'in-progress', { command: 'sleep 700', phrase: '等待' }, 5000), received: 5000 }, { ...options, limit: 5 });
  assert.deepEqual(fold.steps.map(step => step.id), ['real']);

  const runningHidden = Array.from({ length: 25 }, (_, i) => up(`rh${i}`, 'command', 'in-progress', { name: 'Bash', input: '{}' }, 3000 + i));
  assert.equal(foldSteps(runningHidden, { ...options, limit: 5 }).items.length, 20);
});

test('late filled events populate empty hidden records while keeping newer status, and running commands carry commandAt', () => {
  const emptyDone = { ...up('c1', 'command', 'completed', { name: 'Bash', output: 'ok', exitCode: 0 }, 1000), received: 1500 };
  const filledEarlier = { ...up('c1', 'command', 'in-progress', { name: 'Bash', command: 'sleep 700', phrase: '等待' }, 1000), received: 1000 };
  assert.deepEqual(stepsOf([emptyDone, filledEarlier]), stepsOf([filledEarlier, emptyDone]));

  // Clock skew: newer empty in-progress followed by earlier filled in-progress keeps running and fills command.
  const skewedEmpty = { ...up('c2', 'command', 'in-progress', { name: 'Bash', input: '{}' }, 5000), received: 1000 };
  const filledLocal = { ...up('c2', 'command', 'in-progress', { name: 'Bash', command: 'sleep 700', phrase: '等待' }, 1500), received: 1500 };
  assert.deepEqual(stepsOf([skewedEmpty, filledLocal]).map(s => [s.id, s.at, s.act, s.status, s.detail]), [['c2', 1500, 'run', 'running', 'sleep 700']]);

  // Running commands classified as read/web carry commandAt (using the command's own start time when merged), omitted once done.
  const merged = stepsOf([
    up('r0', 'tool', 'completed', { name: 'Read', path: 'package.json' }, 100),
    up('cat1', 'command', 'in-progress', { command: 'cat foo.txt && sleep 700', phrase: '读取文件' }, 5000),
    up('curl1', 'command', 'in-progress', { command: 'curl https://example.com', phrase: '访问网络' }, 6000),
    up('toolRead', 'tool', 'in-progress', { name: 'Read', path: 'src/a/x.ts' }, 7000),
  ]);
  assert.deepEqual(merged.map(s => [s.id, s.act, s.at, s.commandAt]), [
    ['r0', 'read', 100, 5000], ['curl1', 'web', 6000, 6000], ['toolRead', 'read', 7000, undefined],
  ]);
  // Settling with an earlier run.end never produces endedAt < at.
  const ended = stepsOf([up('s1', 'command', 'in-progress', { command: 'sleep 700', phrase: '等待' }, 5000), { type: 'run.end', at: 2000 }]);
  assert.deepEqual([ended[0].at, ended[0].endedAt], [5000, 5000]);
});
