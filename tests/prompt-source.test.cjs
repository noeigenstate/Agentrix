const { createPublicState } = require('../electron/app/public-state.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { PromptQueue, promptText, promptSummary } = require('../electron/prompt-queue.cjs');
const { deliveryTitle } = require('../electron/delivery-summary.mjs');
const { clean, claudeText } = require('../electron/conversation-record.cjs');
const { ActionLog, claudeRecord, claudePrompt, codexRecord } = require('../electron/agent-actions.cjs');
const { ConversationLog, claudeConversation, codexConversation } = require('../electron/conversation.cjs');
const { isLocalAgentCommand } = require('../electron/agent-commands.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');
const { SubmissionTracker } = require('../electron/terminal-input.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');
const { defineMain } = require('./helpers/main-modules.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');

function activityHarness(mode = 'codex') {
  let now = 2000, alerts = 0, arms = 0;
  const agent = mode.startsWith('claude') ? 'claude' : 'codex';
  const project = { id: 'project', name: 'Synthetic project', path: __dirname, kind: 'local', restore: {}, unread: 0, completionArmed: false, seenEvents: [] };
  const store = new WorkspaceStore(''); store.save = () => {}; store.projects = [project];
  const expectCompletion = store.expectCompletion.bind(store);
  store.expectCompletion = (...args) => { arms++; expectCompletion(...args); };
  const s = { terminalId: project.id, projectId: project.id, sessionId: 'pty', sessionKey: 'key', status: 'running', cliActive: true, agent,
    activitySince: 1000, activityInputAt: 0, promptQueue: new PromptQueue(() => {}, { now: () => now }), actions: new ActionLog(), submissions: new SubmissionTracker(),
    gate: { input() {} }, nativeMessages: [], native: mode.endsWith('-native') ? { registry: { list: () => [] } } : null };
  const sessions = new Map([[s.terminalId, s]]);
  const context = vm.createContext({ adapterOf: require('../electron/features/cli-adapters/registry.cjs').adapterOf, s, project, sessions, store, ConversationLog, summarizeTask: promptSummary, promptText, isLocalAgentCommand, callsOf: () => null, dispatchedOnly: () => null,
    publishConversation() {}, broadcast() {}, scheduleState() {}, notifyCompletion() { alerts++; }, followClaude() {}, refreshClaudeAccounts() {}, describeActions() {},
    memoryFolder: () => '', memoryDir: () => '', roundsOf: () => [], remember: async () => {}, scrubProjectSkills: async () => {},
    setTimeout: () => ({ unref() {} }), Date: class extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } },
    findProject: () => project, randomUUID: require('node:crypto').randomUUID,
  });
  Object.assign(context, { InputGate: require('../electron/terminal-input.cjs').InputGate, PromptQueue,
    CompletionWork: require('../electron/completion-work.cjs').CompletionWork, queueMicrotask });
  const gate = s.gate;
  createTerminalLifecycle(context).registerTerminalSession(s, project);
  s.gate = gate;
  s.promptQueue.now = () => now;
  defineMain(context, 'publishCliState', 'applyActivity', 'claudeActivity', 'acceptDispatchEvent', 'writeBootstrap', 'nativeEnvironment', 'nativeSpec', 'retainAgentState');
  context.now = context.Date?.now;
  context.onEvent = createShellEvents(context).onEvent;
  Object.assign(context, createNativeHost(context));
  context.now = context.Date.now;
  context.structuredEvent = createShellEvents(context).structuredEvent;
  const listeners = {};
  registerTerminalIpc({ handle() {}, listen: (name, fn) => { listeners[name] = fn; }, getSession: id => sessions.get(id), getProjectById: () => project,
    acknowledgeProject: id => store.acknowledge(id), expectCompletion: id => store.expectCompletion(id), scheduleState() {}, pollAfterSubmission() {},
    applyActivity: context.applyActivity, now: () => now });
  return { s, project, store, context, alerts: () => alerts, arms: () => arms, now: value => { now = value; },
    write: text => listeners['terminal:write'](s.terminalId, text) };
}

// Shapes from the CLIs, with synthetic content only.
const injected = [
  ['<task-notification><status>completed</status><summary>Background check</summary></task-notification> Read its output.'],
  ['<agent-message from="worker">[Subagent hand-back] Synthetic report.</agent-message>'],
  ['<teammate-message teammate_id="worker">Synthetic teammate update.</teammate-message>'],
  ['<teammate_message>Synthetic teammate update.</teammate_message>'],
  ['<system-reminder>Synthetic reminder.</system-reminder>'],
  ['<local-command-caveat>Synthetic caveat.</local-command-caveat>'],
  ['<local-command-stdout>Synthetic local output.</local-command-stdout>'],
  ['<local-command-stderr>Synthetic local error.</local-command-stderr>'],
  ['<environment_context><cwd>/synthetic</cwd></environment_context>'],
  ['# AGENTS.md instructions for /synthetic\n<INSTRUCTIONS>Synthetic rules.</INSTRUCTIONS>'],
  ['<user_instructions>Synthetic rules.</user_instructions>'],
  ['<user-prompt-submit-hook>Synthetic hook output.</user-prompt-submit-hook>'],
  ['<subagent_notification>Synthetic report.</subagent_notification>'],
  ['<tool_result>Synthetic result.</tool_result>'],
  ['[Subagent hand-back] Synthetic report.'],
  ['[Request interrupted by user]'],
  ['[Request interrupted by user for tool use]'],
  ['Synthetic metadata.', { isMeta: true }],
  ['Synthetic child prompt.', { isSidechain: true }],
  ['Synthetic compacted history.', { isCompactSummary: true }],
  ['Synthetic transcript-only notice.', { isVisibleInTranscriptOnly: true }],
  ['Synthetic peer update.', { origin: { kind: 'peer' }, promptSource: 'system', turnOrigin: 'peer' }],
  ['Synthetic notification.', { origin: { kind: 'task-notification' }, queueTranscriptOnly: true }],
  ['<scheduled-task id="ci">Synthetic self-check.</scheduled-task>'],
  ['<cron-trigger>Synthetic timer.</cron-trigger>'],
  ['<scheduled-prompt>Synthetic timer.</scheduled-prompt>'],
  ['<wake-up>Synthetic wake-up.</wake-up>'],
  ['Synthetic scheduled check.', { promptSource: 'scheduled' }],
  ['Synthetic queued self-check.', { humanTurn: false }],
  [[{ type: 'tool_result', tool_use_id: 'call', content: 'Synthetic result.' }, { type: 'text', text: 'Synthetic tool context.' }]],
];
const stamp = at => new Date(at).toISOString();
const claude = (content, at = 2000, extra = {}) => ({ type: 'user', uuid: `u-${at}`, timestamp: stamp(at), message: { content }, ...extra });
const codex = (content, at = 2000, extra = {}, modern = true) => ({ type: 'event_msg', timestamp: stamp(at), ...extra,
  payload: modern ? { type: 'item_completed', item: { type: 'UserMessage', id: `u-${at}`, content: typeof content === 'string' ? [{ type: 'text', text: content }] : content, ...extra } }
    : { type: 'user_message', message: content, ...extra } });

test('a prompt Claude Code records as typed by the person stays a prompt; a scheduled source does not', () => {
  const typed = { promptSource: 'typed', turnOrigin: 'human', origin: { kind: 'human' } };
  assert.equal(promptText('Owner typed request.', typed), 'Owner typed request.');
  assert.equal(promptText('Owner typed request.', { ...typed, promptSource: 'scheduled' }), null);
});

test('SDK owner input remains a human prompt after switching to terminal history; SDK injections do not', () => {
  const source = { turnOrigin: 'sdk', promptSource: 'sdk', entrypoint: 'agentrix-sdk' };
  const log = new ConversationLog();
  const record = claude('Owner message sent through the SDK.', 2000, source);
  assert.equal(claudePrompt(record), true);
  claudeConversation(log, record);
  assert.deepEqual(log.list.map(entry => [entry.role, entry.text]), [['user', record.message.content]]);
  for (const [content, extra] of [...injected, ['SDK metadata', { is_meta: true }], ['Child message', { parent_tool_use_id: 'child' }]]) {
    assert.equal(promptText(content, { ...source, ...extra }), null);
  }
  assert.equal(promptText('Unknown SDK source', { turnOrigin: 'sdk' }), null);
});

test('Claude queued notifications and hand-backs never consume a human queue item, including anonymous dequeues', () => {
  const log = new ConversationLog();
  const feed = (operation, content, at) => claudeConversation(log, { type: 'queue-operation', operation, content, timestamp: stamp(at) });
  for (const content of [injected[0][0], injected[1][0]]) {
    feed('enqueue', content, 1000); feed('enqueue', 'Human request.', 1100);
    assert.deepEqual(log.list.map(entry => entry.text), ['Human request.']);
    feed('dequeue', undefined, 1200);
    assert.deepEqual(log.list.map(entry => entry.text), ['Human request.']);
    feed('dequeue', undefined, 1300);
    assert.deepEqual(log.list.map(entry => entry.text), ['Human request.'], 'anonymous dequeues cannot identify the received command');
    claudeConversation(log, claude('Human request.', 1350));
    assert.deepEqual(log.list.map(entry => [entry.text, !!entry.queued]), [['Human request.', false]]);
    log.reset();
    claudeConversation(log, { type: 'attachment', timestamp: stamp(1400), attachment: { type: 'queued_command', commandMode: 'prompt', prompt: content } });
    assert.deepEqual(log.list, []);
  }
  for (const extra of [{ origin: { kind: 'peer' } }, { commandMode: 'task-notification' }, { humanTurn: false }]) {
    claudeConversation(log, { type: 'attachment', attachment: { type: 'queued_command', prompt: 'Synthetic background text.', ...extra } });
    assert.deepEqual(log.list, []);
  }
  feed('enqueue', '[Image #1] Human\nrequest.', 1500); feed('remove', 'Human\nrequest.', 1600);
  assert.deepEqual(log.queue, [], 'normal queue matching retains its marker cleanup');
  assert.deepEqual(log.list.map(entry => [entry.text, entry.queued]), [['Human\nrequest.', false]], 'a named handoff retains its user receipt');
});

test('slash commands are shown as the command while their original wrapper remains available', () => {
  const original = '<command-name>/model</command-name>\n<command-message>model</command-message><command-args>synthetic</command-args>';
  for (const [feed, record] of [[claudeConversation, claude(original)], [codexConversation, codex(original)]]) {
    const log = new ConversationLog(); feed(log, record);
    assert.equal(log.list[0].text, '/model'); assert.equal(log.list[0].original, original);
    const queue = new PromptQueue(); queue.start(log.list[0].original, 2000);
    assert.equal(queue.list()[0].summary, '/model'); assert.equal(queue.list()[0].text, original);
  }
  assert.equal(promptSummary('/model'), '/model');
  for (const [words, kept] of [['把 user_id 改成 account_id', null], ['算一下 2*3*4 和 5 * 6 * 7', null], ['修好 __init__ 里的 get_user_name', null], ['删掉 *.log 和 ~/tmp 里的 *.bak', undefined],
    ['把**按钮**做大', '把按钮做大'], ['*Only* the __save button__ and ~~not~~ **_this_**', 'Only the save button and not this']]) if (kept !== undefined) assert.equal(promptSummary(words), kept ?? words);
  const q = new PromptQueue(); q.start(original, 1000, 'command', true);
  assert.equal(q.task.summary, '/model'); assert.deepEqual(q.list(), []);
  q.start('Human request.', 1100); q.submit('Next request.', true, 1200);
  const before = q.list(); q.start(original, 1300, 'second-command', true);
  assert.deepEqual(q.list(), before); assert.equal(q.task.summary, 'Human request.');
});

// The records Claude Code writes for a slash command it ran itself, in its own shape (synthetic words only).
const CAVEAT = '<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request.</local-command-caveat>';
const ranCommand = (name, args) => `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>`;
const commandRound = (at, name, args, output) => [claude(CAVEAT, at, { uuid: `caveat-${at}`, isMeta: true }), claude(ranCommand(name, args), at, { uuid: `command-${at}` }),
  claude(`<local-command-stdout>${output}</local-command-stdout>`, at, { uuid: `stdout-${at}` })];
const scheduledCheck = (text, at) => claude(text, at, { uuid: `scheduled-${at}`, isMeta: true, promptSource: 'system', turnOrigin: 'scheduled', wakeupSource: 'schedule_wakeup' });

test('request summaries drop tagged pastes, code, markup, attachments and paths, then stop at the first sentence or line', () => {
  const cases = [
    ['**修复按钮**。然后更新测试！', '修复按钮。'],
    ['Fix   the\tbutton. Then update tests!', 'Fix the button.'],
    ['检查按钮！还有别的问题？', '检查按钮！'],
    ['Does it work? Check again.', 'Does it work?'],
    ['First line\r\nSecond line.', 'First line'],
    ['<pasted_content id="1">Raw paste.\nMore paste.</pasted_content>\n解释这个问题。再补测试。', '解释这个问题。'],
    ['<context>Hidden context.</context> Explain the issue.', 'Explain the issue.'],
    ['<img src="/synthetic/screen.png" /> Explain the issue.', 'Explain the issue.'],
    ['<img src="/synthetic/screen.png"> Explain the issue.', 'Explain the issue.'],
    ['```js\nthrow Error("example");\n```\nExplain the failure.', 'Explain the failure.'],
    ['~~~js\nconst example = 1;\n~~~\nExplain the example.', 'Explain the example.'],
    ['[Image #1] C:\\synthetic\\screen.png 看一下布局。继续检查。', '看一下布局。'],
    ['![screen](/synthetic/screen.png) Explain the layout.', 'Explain the layout.'],
    ['[File #1] "C:\\synthetic folder\\sample.ts" Inspect src/sample.ts and /tmp/example.log before changing them. Then test.', 'Inspect and before changing them.'],
    ['[guide](https://example.test/guide) needs **updating**.', 'guide needs updating.'],
    ['Check https://example.test/guide. Then update it.', 'Check.'],
    ['<pasted_content id="1">Only a paste.</pasted_content>', '（粘贴的内容）'],
    ['[Pasted text #1 +4 lines]', '（粘贴的内容）'],
    ['[Image #1]', '（图片）'],
    ['/synthetic/screen.png', '（图片）'],
    ['/synthetic/screen.png.', '（图片）'],
    ['```js\nconst example = 1;\n```', '（代码）'],
    ['[Attachment #1] /synthetic/sample.pdf', '（附件）'],
  ];
  for (const [original, expected] of cases) assert.equal(promptSummary(original), expected, original);
  assert.equal(promptSummary('长'.repeat(70)), '长'.repeat(59) + '…');
  assert.equal([...promptSummary('😀'.repeat(70))].length, 60);
  assert.equal([...promptSummary('A long synthetic request without a sentence ending '.repeat(3))].length, 60);
  assert.equal([...promptSummary('/' + 'command'.repeat(12))].length, 60);
  for (const content of [[{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }], [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }]]) {
    assert.equal(promptSummary(promptText(content)), '（图片）');
  }
  const original = '<pasted_content>long paste</pasted_content>\n' + 'Request details '.repeat(50);
  const q = new PromptQueue(); q.submit(original, true, 1000);
  assert.equal(q.list()[0].text, original); assert.equal([...q.list()[0].summary].length, 60);
});

test('spoken task names keep the short Chinese and English limits while cards retain their longer sentence', () => {
  const options = { spoken: true };
  assert.equal(promptSummary('给登录页加上验证码。然后跑一下测试', options), '给登录页加上验证码');
  assert.equal(promptSummary('Add a captcha to the login page. Then run the tests.', options), 'Add a captcha to the login page');
  assert.equal(promptSummary('<task-notification>Background command completed</task-notification>', options), '');
  const chinese = '把设置对话框右上角的关闭按钮删掉，并且更新所有相关的测试脚本和文档说明';
  const english = 'refactor the voice input so that it works in every terminal and every split view we have';
  assert.equal(promptSummary(chinese, options), '把设置对话框右上角的关闭按钮删掉，并且更新所有相关的测试…');
  assert.equal(promptSummary(english, options), 'refactor the voice input so that it works in every terminal and…');
  assert.equal(promptSummary(chinese), chinese);
  assert.equal([...promptSummary(english)].length, 60);
  assert.equal(promptSummary('修复 `useProjectReorder` 里拖动结束的抖动 https://example.com/issue/1', options), '修复 里拖动结束的抖动');
  assert.equal(promptSummary('看看 C:\\Users\\me\\app\\main.cjs 这个文件的报错', options), '看看 这个文件的报错');
  assert.equal(promptSummary('```js\nconsole.log(1)\n```\n解释这段代码', options), '解释这段代码');
  assert.equal(promptSummary('修复按钮；然后测试', options), '修复按钮');
  assert.equal(promptSummary('Fix version 1.2 first. Then test.', options), 'Fix version 1.2 first');
  assert.equal(promptSummary('长'.repeat(20), { spoken: true, maxChars: 8 }), '长'.repeat(8) + '…');
  assert.equal(promptSummary('one two three four', { spoken: true, maxWords: 3 }), 'one two three…');
});

const titled = () => new PromptQueue(undefined, { titleOf: deliveryTitle });
test('bare follow-ups retain the previous task and hover through completion but keep their own queue text', () => {
  const followUps = ['继续', '接着', '继续吧', '继续执行', '好', '好的', '可以', '行', '嗯', '是', '是的', '对',
    'go on', 'continue', 'keep going', 'ok', 'okay', 'yes', 'y', 'proceed'];
  for (const word of followUps) for (const prompt of [word, ` ${word.toUpperCase()}。 `]) {
    assert.equal(promptSummary(prompt), '', prompt); assert.equal(promptSummary(prompt, { spoken: true }), '', prompt);
    for (const delivered of [false, true]) {
      const q = titled(); q.start('Fix the synthetic button.', 1000);
      if (delivered) q.reply({ at: 1500, text: '【交付】\n问题：Synthetic button fixed.' });
      q.finish(2000);
      const { summary, title } = q.task;
      q.submit(prompt, true, 2100);
      assert.equal(q.list()[0].text, prompt); assert.equal(q.list()[0].summary, prompt.trim());
      q.start(prompt, 2200);
      assert.equal(q.task.summary, summary); assert.equal(q.task.title, title);
      assert.equal(q.list()[0].summary, prompt.trim());
      q.finish(2500);
      assert.equal(q.task.summary, summary); assert.equal(q.task.title, title);
      q.start(prompt, 2600); q.reply({ at: 2700, text: '【交付】\n优化：New delivery.' }); q.finish(2800);
      assert.equal(q.task.summary, 'New delivery.');
    }
  }
  for (const value of ['  ', null, undefined]) assert.equal(promptSummary(value, { spoken: true }), '');
  for (const prompt of ['继续修复按钮。', 'Continue fixing the button.', 'OK, fix the button.']) assert.equal(promptSummary(prompt), prompt);
  const q = titled(); q.start('继续', 1000); q.finish(2000);
  assert.equal(q.task.summary, ''); assert.equal(q.task.title, '');
});

test('completion uses only the last reply of its round and accepts a final reply read after the end', () => {
  const request = 'Fix the synthetic button. Then add tests.';
  for (const label of ['问题', '优化']) for (const late of [false, true]) {
    const q = titled(); q.start(request, 1000);
    const reply = `Notes.\n【交付】\n${label}：**按钮现在可以正常点击**。其他细节。\n验证：Synthetic tests passed.`;
    if (late) q.finish(2000);
    q.reply({ at: 1900, text: reply });
    if (!late) { assert.equal(q.task.summary, 'Fix the synthetic button.'); q.finish(2000); }
    assert.deepEqual(q.list(), []); assert.equal(q.task.summary, '按钮现在可以正常点击。'); assert.equal(q.task.title, reply);
    q.finish(2150);
    q.reply({ at: 2100, text: '【交付】\n问题：Background output.' });
    assert.equal(q.task.summary, '按钮现在可以正常点击。', 'background replies cannot replace completed work');
    q.start('Next request.', 2200); q.reply({ at: 1900, text: reply }); q.finish(2400);
    assert.equal(q.task.summary, 'Next request.');
  }
  const q = titled(); q.start(request, 1000);
  q.reply({ at: 1500, text: '【交付】\n问题：An earlier reply.' }); q.reply({ at: 1900, text: 'The actual final reply has no delivery block.' }); q.finish(2000);
  assert.equal(q.task.summary, 'Fix the synthetic button.'); assert.equal(q.task.title, request);
  const latePrompt = titled(); latePrompt.reply({ at: 1500, text: '【交付】\n优化：Synthetic improvement.' }); latePrompt.finish(2000); latePrompt.start(request, 1000);
  assert.equal(latePrompt.task.summary, 'Synthetic improvement.'); assert.deepEqual(latePrompt.list(), []);
});

test('a Claude reply with several text blocks supplies its whole delivery', () => {
  const q = titled(); q.start('Synthetic request.', 1000);
  const log = new ConversationLog(({ entry }) => { if (entry?.role === 'assistant') q.reply(entry); });
  claudeConversation(log, { type: 'assistant', uuid: 'reply', timestamp: stamp(1500), message: { content: [
    { type: 'text', text: '【交付】\n问题：Synthetic fix.' }, { type: 'text', text: 'Additional checks passed.' },
  ] } });
  q.finish(2000); assert.equal(q.task.summary, 'Synthetic fix.');
  assert.equal(q.task.title, '【交付】\n问题：Synthetic fix.\nAdditional checks passed.');
});

test('the reading view leaves out only a scheduled self-check turn whose answer reports no change', () => {
  const log = new ConversationLog();
  const reply = (at, content) => ({ type: 'assistant', uuid: `a-${at}`, timestamp: stamp(at), message: { model: 'synthetic', content } });
  const scheduled = { promptSource: 'system', turnOrigin: 'scheduled' };
  const edit = { type: 'tool_use', id: 'edit-1', name: 'Edit', input: { file_path: 'a.txt', old_string: 'a', new_string: 'b' } };
  for (const record of [
    claude('Check the CI run.', 2000, scheduled), reply(2100, [{ type: 'text', text: 'CI 仍在运行，无变化。' }]),
    claude('<scheduled-task>Check the CI run.</scheduled-task>', 2200), reply(2300, [edit]), reply(2400, [{ type: 'text', text: 'No changes.' }]),
    claude('Check the CI run.', 2500, scheduled), reply(2600, [{ type: 'text', text: 'CI 失败：测试 build 报错，需要修复。' }]),
    claude('Is anything new?', 2700), reply(2800, [{ type: 'text', text: 'No changes.' }]),
  ]) claudeConversation(log, record);
  assert.deepEqual(log.list.filter(entry => entry.role !== 'tool').map(entry => [entry.role, entry.text]), [
    ['assistant', 'No changes.'], ['assistant', 'CI 失败：测试 build 报错，需要修复。'], ['user', 'Is anything new?'], ['assistant', 'No changes.'],
  ]);
});

test('clean strips oversized and unclosed injected wrapper blocks before truncating to the display limit', () => {
  const reminder = `<system-reminder>${'SECRET_INTERNAL_RULE '.repeat(3000)}</system-reminder>`;
  assert.equal(clean(`${reminder}\n你好，请帮我修复登录按钮`), '你好，请帮我修复登录按钮');
  assert.equal(clean(`${reminder}\n${'正'.repeat(60500)}`), '正'.repeat(60000));
  assert.equal(clean(`<system-reminder>${'SECRET '.repeat(100)}`), '');
  assert.equal(clean('保留正文\n<system-reminder>\n截断的系统提示'), '保留正文');
  assert.equal(clean('<system-reminder>\n```bash\nnpm test\n```\n</system-reminder>\n正文内容'), '正文内容');
  assert.equal(clean('<command-name>/effort</command-name>\n            <command-message>effort</command-message>\n            <command-args>high</command-args>'), '');
  assert.equal(clean('<task-notification id="1"><status>done</status></task-notification>\n保留'), '保留');
});

test('clean preserves inline wrapper tag literals in prose and Markdown code blocks', () => {
  const inline = '你可以把规则放进 <system-reminder>这里</system-reminder> 里。';
  assert.equal(clean(inline), inline);
  const leading = '<system-reminder>这里</system-reminder> 是系统注入的标签。';
  assert.equal(clean(leading), leading);
  const unclosedInline = '不要在回答里输出 <system-reminder> 开头';
  assert.equal(clean(unclosedInline), unclosedInline);
  const inlineCode = '`<system-reminder>这里</system-reminder>`';
  assert.equal(clean(inlineCode), inlineCode);
  const fenced = '示例：\n```xml\n<system-reminder>\n代码里的示例\n</system-reminder>\n```\n~~~xml\n<system-reminder>\n未闭合示例\n~~~\n后续正文';
  assert.equal(clean(fenced), fenced);
  const indented = '示例：\n\n    <system-reminder>缩进代码块</system-reminder>\n\n> <system-reminder>引用</system-reminder>';
  assert.equal(clean(indented), indented);
  assert.equal(clean('<system-reminder-extra>不要删</system-reminder-extra>'), '<system-reminder-extra>不要删</system-reminder-extra>');
  const assistant = { type: 'assistant', message: { content: [{ type: 'text', text: `${inline}\n${fenced}\n<system-reminder>内部提示</system-reminder>` }] } };
  assert.equal(claudeText(assistant), `${inline}\n${fenced}`);
});

test('a tag ends before the next one opens, so a run of unclosed tags is read once', () => {
  assert.equal(clean('<pasted_content'.repeat(3) + ' id="1">正文</pasted_content>'), '<pasted_content'.repeat(2) + '正文');
  const unclosed = '<command-name '.repeat(3) + '>';
  assert.equal(clean(unclosed), unclosed);
});
