const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PromptQueue, promptKey, promptSummary, promptText } = require('../electron/prompt-queue.cjs');
const { deliveryTitle } = require('../electron/delivery-summary.mjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { SubmissionTracker } = require('../electron/terminal-input.cjs');
const { commandPhrase, PHRASES } = require('../electron/agent-actions.cjs');
const { en } = require('../electron/i18n.cjs');

const queue = () => { let now = 1000; const q = new PromptQueue(() => {}, { now: () => now, grace: 5000, titleOf: deliveryTitle }); return { q, at: value => { now = value; } }; };
const view = q => q.list().map(item => `${item.state}:${item.text}`);

test('an input receipt moves only its own prompt from queued through delivered to working', () => {
  const { q, at } = queue();
  q.enqueue('Same text', 1000, 'first');
  q.enqueue('Same text', 1001, 'second');
  q.deliver('second'); q.deliver('second'); q.deliver('unknown');
  q.finish(2000); at(30000);
  assert.deepEqual(view(q), ['queued:Same text', 'delivered:Same text']);
  q.start('Same text', 30100, 'second');
  q.deliver('second');
  assert.deepEqual(view(q), ['working:Same text', 'queued:Same text']);
  q.finish(30200); q.cancel('Same text', 30200, 'first');
  assert.deepEqual(view(q), []);
});

test('a native receipt can show delivery before the CLI echoes the owner message', () => {
  const { q } = queue(), completionWork = new CompletionWork();
  const s = { nativeStructured: true, nativeRuntimeSessionId: 'runtime', nativeMessages: new Map(),
    nativeUsage: { apply() {} }, promptQueue: q, completionWork };
  const project = { id: 'project' }, spec = { owner: 'gui', agent: 'codex' };
  const host = createShellEvents({ sessions: new Map([['pane', s]]), nativeSpecs: new Map([['pane', spec]]),
    store: { findTerminal: () => ({ project }) }, scheduleState() {}, now: () => 1000 });
  const clientMessageId = 'message', text = 'Second request';
  const event = (type, payload) => host.structuredEvent('pane', { runtimeSessionId: 'runtime', receivedAtMs: 1200, type, payload });
  const receipt = status => event('input.receipt', { clientMessageId, status });
  host.rememberNativeInput({ ...spec, terminalId: 'pane', runtimeSessionId: 'runtime' }, { clientMessageId, text }, 'owner');
  receipt('queued');
  assert.deepEqual(view(q), ['queued:Second request']);
  receipt('delivered');
  assert.deepEqual(view(q), ['delivered:Second request']);
  assert.equal(completionWork.state({ state: 'complete' }), 'working');
  event('item.upsert', { kind: 'user-message', content: { clientMessageId, text } });
  receipt('consumed');
  assert.deepEqual(view(q), ['working:Second request']);
  assert.equal(completionWork.state({ state: 'complete' }), 'complete');
});

test('native restore continuation arms completion once without queueing while internal wakeups stay quiet', () => {
  const { q } = queue(), completionWork = new CompletionWork(), armed = [];
  const s = { nativeStructured: true, nativeRuntimeSessionId: 'runtime', nativeMessages: new Map(),
    nativeUsage: { apply() {} }, promptQueue: q, completionWork };
  const project = { id: 'project' }, spec = { owner: 'gui', agent: 'codex', terminalId: 'pane', runtimeSessionId: 'runtime' };
  const host = createShellEvents({ sessions: new Map([['pane', s]]), nativeSpecs: new Map([['pane', spec]]),
    store: { findTerminal: () => ({ project }), expectCompletion: id => armed.push(id), setRestore() {} },
    applyActivity() {}, scheduleState() {}, now: () => 1000 });
  const send = (type, payload) => host.structuredEvent('pane', { runtimeSessionId: 'runtime', receivedAtMs: 1200, type, payload });
  host.rememberNativeInput(spec, { clientMessageId: 'continue-1', text: '继续' }, 'system');
  host.rememberNativeInput(spec, { clientMessageId: 'wake-1', text: '[Agentrix] 角色已完成工作。' }, 'system');
  send('item.upsert', { kind: 'user-message', content: { clientMessageId: 'continue-1', text: '继续', internal: true } });
  send('item.upsert', { kind: 'user-message', content: { clientMessageId: 'wake-1', text: '[Agentrix] 角色已完成工作。', internal: true } });
  assert.deepEqual(view(q), []);
  assert.equal(s.nativeMessages.size, 0);
  send('turn.started', { origin: 'automatic', clientMessageId: 'wake-1' });
  send('turn.started', { origin: 'automatic', clientMessageId: null });
  assert.deepEqual(armed, []);
  send('turn.started', { origin: 'automatic', clientMessageId: 'continue-1' });
  send('turn.started', { origin: 'automatic', clientMessageId: 'continue-1' });
  assert.deepEqual(armed, ['project']);
  host.rememberNativeInput(spec, { clientMessageId: 'continue-rejected', text: '继续' }, 'system');
  send('input.receipt', { clientMessageId: 'continue-rejected', status: 'rejected' });
  send('turn.started', { origin: 'automatic', clientMessageId: 'continue-rejected' });
  assert.deepEqual(armed, ['project']);
});

test('prompts sent while the agent works wait, are taken up in order and leave when their round ends', () => {
  const { q } = queue();
  q.submit('给登录页加验证码', false, 1000);
  q.start('给登录页加验证码', 1100, 'u1');
  q.submit('再补上测试', true, 1200);
  q.submit('然后更新文档', true, 1300);
  assert.deepEqual(view(q), ['working:给登录页加验证码', 'queued:再补上测试', 'queued:然后更新文档']);
  q.finish(2000);
  q.start('再补上测试', 2100, 'u2');
  assert.deepEqual(view(q), ['working:再补上测试', 'queued:然后更新文档']);
  q.start('再补上测试', 2100, 'u2');
  assert.equal(q.list().length, 2, 'a record read twice counts once');
  q.finish(3000); q.start('然后更新文档', 3100, 'u3'); q.finish(4000);
  assert.deepEqual(view(q), []);
});

test('the record decides the text, commands are not prompts, and a line never taken up goes away', () => {
  const { q, at } = queue();
  q.submit('', false, 1000);
  q.submit('/model', false, 1000);
  q.submit('!ls', false, 1000);
  assert.deepEqual(view(q), []);
  q.submit('', true, 1000); q.submit('typed with arrow edits', true, 1000);
  q.start('what was really sent', 1500, 'u1');
  assert.deepEqual(view(q), ['working:what was really sent']);
  q.submit('1', false, 1600);
  at(7000);
  assert.deepEqual(view(q), ['working:what was really sent'], 'an answer to a question is dropped after a while');
});

test('a state read at the grace deadline cannot consume the expiry notification', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let changes = 0;
  const q = new PromptQueue(() => changes++);
  t.after(() => q.reset());
  q.submit('Use the suggested option', true);
  q.finish();
  assert.equal(changes, 1);
  t.mock.timers.tick(q.grace - 1);
  assert.deepEqual(view(q), ['queued:Use the suggested option']);
  assert.equal(changes, 1);
  t.mock.timers.tick(1);
  // publicState reads the queue before its timer's 10 ms margin has passed.
  assert.deepEqual(q.list(), []);
  assert.equal(changes, 2, 'the expiry itself must notify even when a read prunes it first');
  t.mock.timers.tick(10);
  assert.equal(q.timer, null);
  assert.equal(changes, 2, 'the timer cannot notify the same expiry twice');
  t.mock.timers.tick(q.grace);
  assert.deepEqual(q.list(), []); assert.equal(changes, 2);
});

test('recorded queued prompts keep their original submissions beyond grace until their own receipts', t => {
  const { q, at } = queue();
  t.after(() => q.reset());
  q.start('First task', 1000, 'first');
  q.submit('same', true, 1100); q.submit('same', true, 1200);
  q.enqueue('same', 1150, 'queue-first'); q.enqueue('same', 1250, 'queue-second');
  q.enqueue('same', 1150, 'queue-first');
  assert.deepEqual(q.list().map(item => item.at), [1000, 1100, 1200], 'recording and replay cannot duplicate the local submissions or rewrite their times');
  q.finish(2000); at(30000);
  assert.deepEqual(view(q), ['queued:same', 'queued:same'], 'recorded messages do not use the never-recorded expiry');
  q.start('same', 30100, 'queue-first'); q.finish(30050);
  assert.deepEqual(view(q), ['working:same', 'queued:same']);
  q.finish(30200); q.enqueue('same', 1150, 'queue-first');
  assert.deepEqual(view(q), ['queued:same'], 'a completed receipt cannot be replayed into new work');
  q.start('same', 30300, 'queue-second'); q.finish(30400);
  assert.deepEqual(view(q), []);
});

test('reset cancels an outstanding grace timer without a later expiry callback', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  let changes = 0;
  const q = new PromptQueue(() => changes++);
  t.after(() => q.reset());
  q.submit('Use the suggested option', false);
  assert.notEqual(q.timer, null);
  q.reset();
  assert.equal(q.timer, null); assert.equal(changes, 2);
  t.mock.timers.tick(q.grace + 10);
  assert.deepEqual(q.list(), []); assert.equal(changes, 2);
});

test('a message read after its round already ended does not linger as working', () => {
  const { q } = queue();
  q.submit('修复按钮', false, 1000);
  q.finish(2000);
  q.start('修复按钮', 1500, 'u1');
  assert.deepEqual(view(q), []);
  q.start('下一条', 2500, 'u2');
  assert.deepEqual(view(q), ['working:下一条']);
});

test('distinct identical user records take up distinct queued sends during the same round', () => {
  const { q } = queue();
  q.submit('same', true, 1000); q.submit('same', true, 1200);
  q.start('same', 1100, 'first'); q.start('same', 1300, 'second');
  assert.deepEqual(view(q), ['working:same', 'working:same']);
  q.start('same', 1300, 'second'); assert.equal(q.list().length, 2);
  q.finish(1500); assert.deepEqual(view(q), []);
});

test('long common prefixes cannot make the activity queue take up a different waiting send', () => {
  const { q } = queue(), prefix = 'x'.repeat(100);
  q.submit(prefix + 'A', true, 1000); q.submit(prefix + 'B', true, 1100);
  q.start(prefix + 'B', 1200, 'second');
  assert.deepEqual(view(q), [`working:${prefix}B`, `queued:${prefix}A`]);
});

test('a historical withdrawal cannot cancel a newer identical waiting send', () => {
  const { q } = queue();
  q.submit('same', true, 5000);
  q.cancel('same', 1000); assert.deepEqual(view(q), ['queued:same']);
  q.cancel('same', 5100); assert.deepEqual(view(q), []);
});

test('a picture-only prompt compares by how many pictures it carries, however they are numbered', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  const record = promptKey(promptText([image, image]));
  for (const typed of ['[Image #1] [Image #2]', '[Image #3] [Image #4]', [{ type: 'text', text: '[Image #1] [Image #2]' }]]) assert.equal(promptKey(typed), record);
  for (const other of ['[Image #2]', promptText([image]), promptText([image, image, image]), '[Image #1] caption']) assert.notEqual(promptKey(other), record);
  const { q } = queue();
  q.submit('[Image #1] [Image #2]', true, 1000); q.submit('[Image #1]', true, 1100); q.cancel('[Image #1]', 1200);
  assert.deepEqual(view(q), ['queued:[Image #1] [Image #2]']);
});

test('shell commands are described in a few translated words', () => {
  const cases = {
    'npm test': '运行测试', 'cd app && pnpm run build': '构建项目', 'npx tsc --noEmit': '检查类型', 'git status --short': '查看 Git 状态',
    'git diff -- src/App.tsx': '查看改动', 'git commit -m "more tests"': '提交改动', 'rg -n "useState" src': '搜索代码',
    'Get-Content README.md': '读取文件', 'Get-ChildItem -Recurse': '查看目录', 'npm ci': '安装依赖',
  };
  for (const [command, phrase] of Object.entries(cases)) assert.equal(commandPhrase(command).phrase, phrase, command);
  assert.deepEqual(commandPhrase('node scripts/smoke.mjs --fast'), { phrase: '运行脚本', object: 'smoke.mjs' });
  assert.deepEqual(commandPhrase('"C:/tools/ffmpeg.exe" -i a.mp4'), { phrase: '运行命令', object: 'ffmpeg.exe' });
  assert.deepEqual(PHRASES.filter(phrase => !Object.prototype.hasOwnProperty.call(en, phrase)), []);
});

test('a delivery summary written in English names the round like a Chinese one', () => {
  for (const [reply, summary] of [
    ['All done.\n\nDelivery\nProblem: The button did not answer\nCause: x\nResult: y', 'The button did not answer'],
    ['## Delivery:\n- **Optimization**: Faster start\nSolves: x\nBefore and after: y', 'Faster start'],
    ['Delivery is on Monday.\nProblem: none', 'Task A'],
    ['**Delivery**\n__Problem__ : Bold and spaced\nCause: x\nResult: y', 'Bold and spaced'],
    ['【 交付 】\n• 问题 ：按钮没反应', '按钮没反应'],
    ['【交付】\n问题：旧的\n原因：x\n结果：y\n\nDelivery\nCause: x\nProblem: The last one counts', 'The last one counts'],
    ['It ends like this:\n```\nDelivery\nProblem: an example\n```', 'Task A'],
    ['提示里写着 `【交付】`。\n问题：旧提示词写死了语言', 'Task A'],
    ['## Delivery\nThe parcel is late.\n\n## Notes\nProblem: customs', 'Task A'],
  ]) {
    const { q } = queue();
    q.start('Task A', 1000, 'idA'); q.reply({ at: 1800, text: reply }); q.finish(2000);
    assert.equal(q.task.summary, summary);
  }
});

test('a late start overwriting a prior round drops the previous round reply while still claiming an unassigned reply', () => {
  const { q } = queue();
  q.start('任务A', 1000, 'idA');
  q.reply({ at: 1800, text: '【交付】\n问题：完成任务A的修复' });
  q.finish(2000);
  assert.equal(q.task.summary, '完成任务A的修复');
  q.start('任务B', 1500, 'idB');
  assert.equal(q.task.summary, '任务B');
  assert.equal(q.task.title, '任务B');
  assert.equal(q.lastReply, null);
  q.reply({ at: 1700, text: '【交付】\n问题：完成任务B的修复' });
  assert.equal(q.task.summary, '完成任务B的修复');

  const open = queue().q;
  open.start('任务A', 1000, 'idA');
  open.reply({ at: 1800, text: '【交付】\n问题：完成任务A的修复' });
  open.start('任务B', 1500, 'idB');
  open.finish(2000);
  assert.equal(open.task.summary, '任务B');

  const orphan = queue().q;
  orphan.reply({ at: 1500, text: '【交付】\n优化：完成任务A' });
  orphan.finish(2000);
  orphan.start('任务A', 1000, 'idA');
  assert.equal(orphan.task.summary, '完成任务A');
  orphan.start('任务B', 1200, 'idB');
  assert.equal(orphan.task.summary, '任务B');

  const later = queue().q;
  later.finish(2000);
  later.reply({ at: 2500, text: '【交付】\n优化：后续轮次' });
  later.start('任务A', 1000, 'idA');
  assert.equal(later.task.summary, '任务A');
});

// The notes are written by the page (src/shared/message-notes.ts): what it writes is what is left out here.
test('a summary has the owner\'s words alone, without the notes of a video and files, and names a message that has nothing else', async () => {
  const { withNotes } = await import('../src/shared/message-notes.ts');
  const files = [{ name: 'plan "b".pdf', size: 3, path: 'C:\\work\\plan "b".pdf' }];
  const clip = { name: 'demo [1].mp4', seconds: 42.4, width: 1920, height: 1080, path: null, said: 'Hello.', quiet: 'none', sheets: ['a', 'b'] };
  const summary = (words, notes) => promptSummary(withNotes(words, { clip: null, files: [], ...notes }, 1));
  assert.equal(summary('Compare these', { clip, files }), 'Compare these');
  assert.equal(summary('', { files }), '（附件）');
  assert.equal(summary('', { clip, files }), '（视频）');
  assert.equal(summary('What does [Attached files. Open each one at its path.] mean?', {}), 'What does [Attached files.', 'words that only name the note stay');
});
