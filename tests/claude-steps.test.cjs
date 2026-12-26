const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { sessionHistory } = require('../electron/features/claude-sdk/history.cjs');
const { createSecretCleaner } = require('../electron/features/claude-sdk/session.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');

function feed(clean) {
  const events = [], normalize = createNormalizer((type, payload, extra) => events.push({ type, payload, ...extra }), clean);
  let count = 0;
  const say = (type, content, extra) => normalize({ type, uuid: `m${++count}`, session_id: 's', message: { content }, ...extra });
  const run = (id, name, input, content = 'ok', { result, failed = false, ...extra } = {}) => {
    say('assistant', [{ type: 'tool_use', id, name, input }], extra);
    say('user', [{ type: 'tool_result', tool_use_id: id, content, is_error: failed }], { tool_use_result: result, ...extra });
    return events.findLast(event => event.itemId === id).payload;
  };
  const plans = () => events.filter(event => event.type === 'plan.updated').map(event => event.payload);
  return { events, normalize, say, run, plans };
}
const picture = (data = 'AA==', media_type = 'image/png') => ({ type: 'image', source: { type: 'base64', media_type, data } });
const src = (data = 'AA==') => `data:image/png;base64,${data}`;
const KB = 1024, bytes = value => Buffer.byteLength(JSON.stringify(value));

test('PowerShell is a command with its line and its exit status, as Bash is', () => {
  const f = feed();
  const done = f.run('ok', 'PowerShell', { command: 'npm test' }, 'fine', { result: { stdout: 'fine' } });
  assert.deepEqual([done.kind, done.status, done.content.command, done.content.exitCode], ['command', 'completed', 'npm test', 0]);
  assert.ok(done.content.phrase);
  const failed = f.run('no', 'PowerShell', { command: 'npm test' }, 'Exit code 3\nno', { failed: true });
  assert.deepEqual([failed.status, failed.content.exitCode], ['failed', 3]);
  assert.equal(f.run('bg', 'PowerShell', { command: 'x', run_in_background: true }).content.exitCode, null);
  assert.ok(!('exitCode' in f.run('read', 'Read', { file_path: '/a' }).content));
});

test('NotebookEdit is a change of its notebook', () => {
  const edited = feed().run('n', 'NotebookEdit', { notebook_path: '/w/a.ipynb', new_source: 'x = 1' });
  assert.deepEqual([edited.kind, edited.content.path, edited.content.changes], ['file-change', '/w/a.ipynb', [{ path: '/w/a.ipynb', kind: 'edit', diff: 'x = 1' }]]);
  assert.equal(feed().run('n', 'NotebookEdit', { notebook_path: '/w/a.ipynb', edit_mode: 'delete', new_source: '' }).content.changes[0].diff, '');
});

test('a picture a tool read travels with its step; one that cannot is said to be left out', () => {
  const f = feed(), read = (id, content) => f.run(id, 'Read', { file_path: '/a.png' }, content).content;
  const shown = read('one', [{ type: 'text', text: 'words' }, picture()]);
  assert.deepEqual([shown.output, shown.images, shown.imagesOmitted], ['words', [src()], undefined]);
  for (const block of [picture('AA==', 'image/gif'), picture('no base64'), { type: 'image', source: { type: 'url', url: 'https://x' } }]) {
    const left = read(JSON.stringify(block), [block]);
    assert.deepEqual([left.output, left.images, left.imagesOmitted], ['[Image result]', [], true]);
  }
  assert.ok(!('images' in read('text', 'words')));
});

test('pictures tools read never push the conversation out of the snapshot', () => {
  const stream = createEventStream({ agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, () => {});
  const normalize = createNormalizer((type, payload, extra) => stream.publish(type, payload, extra));
  normalize({ type: 'user', uuid: 'first', message: { content: 'the first message' } });
  for (let i = 0; i < 12; i++) {
    normalize({ type: 'assistant', uuid: `a${i}`, message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Read', input: {} }] } });
    normalize({ type: 'user', uuid: `u${i}`, message: { content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: [picture('A'.repeat(500 * KB))] }] } });
  }
  const items = stream.snapshot().events;
  assert.equal(items[0].itemId, 'first');
  assert.deepEqual([items[1].payload.content.images.length, items.at(-1).payload.content.imagesOmitted], [1, true]);
});

test('a reopened message has up to eight pictures within one event, and says when some are left out', () => {
  const said = blocks => {
    const f = feed();
    f.say('user', blocks, { isReplay: true });
    return f.events[0].payload;
  };
  const eight = said([{ type: 'text', text: 'look' }, ...Array(8).fill(picture())]).content;
  assert.deepEqual([eight.images.length, 'imagesOmitted' in eight], [8, false]);
  const nine = said(Array(9).fill(picture())).content;
  assert.deepEqual([nine.images.length, nine.imagesOmitted], [8, true]);
  const large = said([{ type: 'text', text: '\n'.repeat(60000) + 'x' }, picture('A'.repeat(600 * KB)), picture('A'.repeat(600 * KB)), picture()]);
  assert.deepEqual([large.content.images.map(image => image.length > 1000), large.content.imagesOmitted], [[true, false], true]);
  assert.ok(bytes(large) <= 1024 * KB, 'the shared event keeps its pictures only up to 1 MB');
  const alone = said([picture('A'.repeat(5 * 1024 * KB))]).content;
  assert.deepEqual([alone.text, alone.images, alone.imagesOmitted], ['', [], true], 'a message of pictures only is not lost');
});

test('history keeps the newest pictures, the owner’s before the tools’', async () => {
  const large = 'A'.repeat(900 * KB), user = (uuid, content) => ({ type: 'user', uuid, session_id: 's', message: { content } });
  const messages = [user('old', [{ type: 'text', text: 'old' }, picture(large)]), user('mid', [picture(large)]), user('new', [picture(large)]),
    user('tool', [{ type: 'tool_result', tool_use_id: 't', content: [picture(large)] }]), user('words', 'plain')];
  const history = await sessionHistory({ getSessionMessages: async () => messages }, { kind: 'ssh', cwd: '/w' }, 's', async () => [{}]);
  const f = feed();
  for (const message of history) f.normalize({ ...message, isReplay: true });
  const of = id => f.events.find(event => event.itemId === id).payload.content;
  assert.deepEqual(['old', 'mid', 'new', 't'].map(id => [of(id).images.length, of(id).imagesOmitted]), [[0, true], [1, undefined], [1, undefined], [0, true]]);
  assert.equal(messages[0].message.content[1].source.data, large, 'the messages read are not changed');
});

test('TaskCreate and TaskUpdate keep one list, told as Codex tells its plan, and stay steps', () => {
  const f = feed(), create = (id, subject, more) => f.run(`c${id}`, 'TaskCreate', { subject, description: 'd' }, `Task #${id} created successfully: ${subject}`, more);
  const update = (id, input, content = `Updated task #${id} status`, more) => f.run(`u${f.events.length}`, 'TaskUpdate', { taskId: String(id), ...input }, content, more);
  assert.equal(create(1, 'write').kind, 'tool');
  create(2, 'check', { result: { task: { id: '2', subject: 'check' } } });
  update(1, { status: 'in_progress' });
  assert.deepEqual(f.plans().at(-1), { explanation: null, steps: [{ step: 'write', status: 'in-progress' }, { step: 'check', status: 'pending' }] });
  const told = f.plans().length;
  update(2, { status: 'completed' }, 'Task not found', { result: { success: false, taskId: '2' } });
  update(2, { status: 'completed' }, 'refused', { failed: true });
  update(9, { status: 'completed' });
  assert.equal(f.plans().length, told, 'a call that changed no task tells nothing');
  update(1, { status: 'completed', subject: 'write it' }); update(2, { status: 'deleted' });
  assert.deepEqual(f.plans().at(-1).steps, [{ step: 'write it', status: 'completed' }]);
  assert.equal(f.events.at(-2).payload.content.name, 'TaskUpdate');
});

test('a list that is done stays out of the next request’s list', () => {
  const f = feed(), create = id => f.run(`c${id}`, 'TaskCreate', { subject: `task ${id}` }, `Task #${id} created successfully: x`);
  create(1); f.run('u', 'TaskUpdate', { taskId: '1', status: 'completed' }, 'Updated task #1 status');
  create(2); f.normalize({ type: 'result' }); create(3);
  assert.deepEqual(f.plans().at(-1).steps.map(step => step.step), ['task 1', 'task 2', 'task 3'], 'an unfinished list goes on');
  for (const id of [2, 3]) f.run(`d${id}`, 'TaskUpdate', { taskId: String(id), status: 'completed' }, `Updated task #${id} status`);
  f.normalize({ type: 'result' }); create(4);
  assert.deepEqual(f.plans().at(-1).steps.map(step => step.step), ['task 4']);
});

test('TodoWrite replaces the list; its steps are bounded and hold no secret', () => {
  const secret = 'sk-synthetic-secret-value', f = feed(createSecretCleaner(new Set([secret])));
  const write = todos => { f.run(`w${f.events.length}`, 'TodoWrite', { todos }); return f.plans().at(-1).steps; };
  assert.deepEqual(write([{ content: `use ${secret}`, status: 'in_progress', activeForm: 'x' }, { content: 'b', status: 'odd' }, { status: 'pending' }]),
    [{ step: 'use <secret>', status: 'in-progress' }, { step: 'b', status: 'pending' }]);
  const many = write(Array.from({ length: 150 }, (_, index) => ({ content: `${index} `.padEnd(300, 'x'), status: 'pending' })));
  assert.deepEqual([many.length, many[0].step.length], [100, 200]);
  assert.deepEqual(write([]), []);
});

test('a reopened conversation tells its list once, as it stands; a sub-agent’s list is not the session’s', () => {
  const f = feed();
  for (const id of [1, 2]) f.run(`c${id}`, 'TaskCreate', { subject: `task ${id}` }, `Task #${id} created successfully: x`, { isReplay: true });
  f.say('assistant', [{ type: 'tool_use', id: 'k', name: 'TodoWrite', input: { todos: [{ content: 'child', status: 'pending' }] } }], { parent_tool_use_id: 'agent' });
  f.say('user', [{ type: 'tool_result', tool_use_id: 'k', content: 'ok' }], { parent_tool_use_id: 'agent' });
  assert.equal(f.plans().length, 0);
  f.normalize.settleReplay();
  assert.deepEqual([f.plans().length, f.plans()[0].steps.length, f.events.at(-1).replay], [1, 2, true]);
  feed().normalize.settleReplay();
  f.run('u', 'TaskUpdate', { taskId: '1', status: 'completed' }, 'Updated task #1 status');
  assert.deepEqual(f.plans().at(-1).steps.map(step => step.status), ['completed', 'pending'], 'a task made before the reopening goes on');
});
