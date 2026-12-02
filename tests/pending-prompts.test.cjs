const { test } = require('node:test');
const assert = require('node:assert/strict');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { elements: viewElements } = require('./helpers/renderer-fixtures.cjs');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const en = require('../electron/locales/en.json');
const {
  normalizePrompt, isTypedCommand, createPendingPrompts, addPendingPrompt,
  reconcilePendingPrompts, removePendingPrompt, pendingPromptCards, reconcileOutbox, PENDING_PROMPT_TIMEOUT, sameMessage,
} = require('../src/features/reading/pending-prompts.ts');

const user = (id, text) => ({ id, role: 'user', text });
const add = (state, id, text, at = 1000) => addPendingPrompt(state, id, text, at);
const sync = (state, entries, now = 1001, session = 'session') => reconcilePendingPrompts(state, session, entries, now);

// A TSX module of the reading view, compiled for the test; its own requires go through resolve first.
function compileTsx(filename, resolve) {
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = mod.require.bind(mod);
  mod.require = name => resolve(name) ?? originalRequire(name);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText, filename);
  return mod.exports;
}
const timeline = () => compileTsx(path.join(__dirname, '../src/features/reading/Timeline.tsx'), () => null);

function loadEntries(markdown = ({ text }) => text) {
  const filename = path.join(__dirname, '../src/features/reading/PendingPromptEntries.tsx');
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = mod.require.bind(mod);
  const icon = props => React.createElement('svg', { className: props.className });
  mod.require = name => name.endsWith('/UserAvatar') ? { UserAvatar: () => React.createElement('svg') } : name === './Timeline' ? timeline() : name.endsWith('/i18n') ? { t: text => en[text] ?? text } : name.endsWith('.css') ? {} : name === '@phosphor-icons/react' ? new Proxy({}, { get: () => icon }) : name === './pasted-pictures' ? require('../src/features/reading/pasted-pictures.ts') : name === '../files/file-popup' ? { showPopup() {} } : name === './message-quote' ? require('../src/features/reading/message-quote.ts') : name === './Markdown' ? { Markdown: markdown } : originalRequire(name);
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, filename);
  return mod.exports;
}
function pendingMarkup(prompts, props = {}) {
  return renderToStaticMarkup(React.createElement(loadEntries().PendingPromptEntries, { prompts, ...props }));
}

test('pending messages use the user style and translated sending note, and escape pasted markup', () => {
  const state = add(createPendingPrompts('session'), 'p', '<script>hello</script>');
  const html = pendingMarkup(state.prompts);
  assert.match(html, /reading-user reading-pending is-sending/);
  assert.match(html, /role="status">Sending/);
  assert.match(html, /&lt;script&gt;hello&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test("a message in the agent's queue says it is on its way, never queued, and is never offered for sending again", () => {
  const state = add(createPendingPrompts('session'), 'p', 'queued message');
  const html = pendingMarkup(state.prompts, { queued: () => true, undelivered: () => false });
  assert.match(html, /reading-user reading-pending is-queued/);
  assert.doesNotMatch(html, /is-sending|Sending|queued:|Resend|Stop the current reply/);
  assert.match(html, /role="status">Delivering: it reads this once the current step is done/);
});

test('only the waiting message the view names offers to stop the reply in hand, and the click is the only stop', () => {
  let state = add(createPendingPrompts('session'), 'first', 'first'); state = add(state, 'second', 'second', 1001);
  const stopped = [], Entries = loadEntries().PendingPromptEntries;
  const tree = Entries({ prompts: state.prompts, queued: () => true, queuedNote: 'Sends after this turn', sendNow: prompt => prompt.id === 'first', onSendNow: prompt => stopped.push(prompt.id) });
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null, tree));
  assert.equal(html.match(/Stop the current reply and send now/g)?.length, 1, 'one button, on the message that goes next');
  assert.ok(html.indexOf('Stop the current reply') < html.indexOf('>second<'), 'the button sits on the first message');
  assert.equal(html.match(/role="status">Sends after this turn/g)?.length, 2);
  assert.deepEqual(stopped, [], 'drawing it stops nothing');
  const button = viewElements(tree).find(node => node.type === 'button');
  button.props.onClick(); assert.deepEqual(stopped, ['first']);
  const none = pendingMarkup(state.prompts, { queued: () => true, sendNow: () => true });
  assert.doesNotMatch(none, /Stop the current reply/, 'without a handler there is no button');
});

test('an expired echo still renders its text without a sending note', () => {
  const state = sync(add(createPendingPrompts('session'), 'p', 'keep me'), [], 21000);
  const html = pendingMarkup(state.prompts);
  assert.match(html, /reading-user reading-pending/);
  assert.match(html, /keep me/);
  assert.doesNotMatch(html, /Sending|is-sending|role="status"/);
});

test('a normal prompt is echoed synchronously with its original formatting', () => {
  const original = createPendingPrompts('session');
  const next = add(original, 'pending:1', 'first line\n  second line');
  assert.deepEqual(next.prompts, [{ id: 'pending:1', role: 'user', text: 'first line\n  second line', at: 1000, sending: true }]);
  assert.deepEqual(original.prompts, [], 'pure updates leave the previous state intact');
});

test('normalization trims and collapses spaces, tabs, CRLF and trailing newlines', () => {
  assert.equal(normalizePrompt(' \n hello\t world\r\n again\n\n'), 'hello world again');
});

test('typed slash and shell commands and empty prompts have no echo', () => {
  const state = createPendingPrompts('session');
  for (const text of ['/model', '/resume abc', '!echo hello', '', ' \n\t']) assert.equal(add(state, 'p', text), state);
  assert.equal(isTypedCommand('/model'), true);
  assert.equal(isTypedCommand('!echo hello'), true);
  assert.equal(isTypedCommand('/prompts:fix the bug'), true);
  assert.equal(isTypedCommand('/tmp/agentrix-images-0/20261012-210420-21a95830.png 这个是什么'), false, 'a pasted picture path is a message');
  assert.equal(isTypedCommand('/home/lisa/piv_lab/report.md 看一下'), false);
});

test('multiline pasted text beginning with slash or bang remains a normal prompt', () => {
  for (const text of ['/some text\nplease explain', '!a\r\nb']) {
    assert.equal(isTypedCommand(text), false);
    assert.equal(add(createPendingPrompts('session'), 'p', text).prompts[0].text, text);
  }
});

test('a matching real user record removes its echo despite whitespace differences', () => {
  const state = add(createPendingPrompts('session'), 'p', 'hello\n  world');
  const next = sync(state, [user('real:1', ' hello world\n\n')]);
  assert.deepEqual(next.prompts, []);
  assert.equal(state.prompts.length, 1);
});

test('assistant and tool records and different user text cannot remove an echo', () => {
  const state = add(createPendingPrompts('session'), 'p', 'hello');
  const next = sync(state, [{ id: 'a', role: 'assistant', text: 'hello' }, { id: 't', role: 'tool', text: 'hello' }, user('u', 'Hello')]);
  assert.equal(next.prompts.length, 1);
});

test('an older identical message cannot acknowledge a new send', () => {
  const previous = [user('old', 'same')];
  const state = add(createPendingPrompts('session', previous), 'p', 'same');
  assert.equal(sync(state, previous).prompts.length, 1);
  assert.equal(sync(state, [...previous, user('new', 'same')]).prompts.length, 0);
});

test('quick sends stack in order and remove only the matching entry', () => {
  let state = createPendingPrompts('session');
  for (const [id, text] of [['p1', 'first'], ['p2', 'second'], ['p3', 'third']]) state = add(state, id, text);
  assert.deepEqual(state.prompts.map(prompt => prompt.id), ['p1', 'p2', 'p3']);
  state = sync(state, [user('u2', 'second')]);
  assert.deepEqual(state.prompts.map(prompt => prompt.id), ['p1', 'p3']);
});

test('repeated identical sends consume one new user ID each, even on packet replay', () => {
  let state = add(add(createPendingPrompts('session'), 'p1', 'same'), 'p2', 'same');
  state = sync(state, [user('u1', 'same')]);
  assert.deepEqual(state.prompts.map(prompt => prompt.id), ['p2']);
  assert.equal(sync(state, [user('u1', 'same')]), state);
  state = sync(state, [user('u1', 'same'), user('u2', ' same\n')]);
  assert.deepEqual(state.prompts, []);
  state = add(state, 'p3', 'same');
  assert.equal(sync(state, [user('u1', 'same'), user('u2', 'same')]).prompts.length, 1);
});

test('the 20-second boundary drops only the sending note and retains the full text', () => {
  const state = add(createPendingPrompts('session'), 'p', 'Keep\n  everything');
  assert.equal(sync(state, [], 1000 + PENDING_PROMPT_TIMEOUT - 1), state);
  const expired = sync(state, [], 1000 + PENDING_PROMPT_TIMEOUT);
  assert.equal(expired.prompts[0].sending, false);
  assert.equal(expired.prompts[0].text, 'Keep\n  everything');
  assert.equal(sync(expired, [], 999999), expired);
  assert.deepEqual(sync(expired, [user('late', 'Keep everything')], 999999).prompts, []);
});

test('each quick send expires independently without changing order', () => {
  const state = add(add(createPendingPrompts('session'), 'p1', 'first', 1000), 'p2', 'second', 5000);
  const next = sync(state, [], 21000);
  assert.deepEqual(next.prompts.map(prompt => [prompt.id, prompt.sending]), [['p1', false], ['p2', true]]);
});

test('terminal states are independent and session changes clear all echoes', () => {
  const first = add(createPendingPrompts('session'), 'p1', 'one');
  const second = add(createPendingPrompts('other'), 'p2', 'two');
  const cleared = sync(first, [user('history', 'one')], 1001, 'new-session');
  assert.deepEqual(cleared, createPendingPrompts('new-session', [user('history', 'one')]));
  assert.equal(second.prompts[0].text, 'two');
  assert.deepEqual(sync(first, [], 1001, null).prompts, []);
});

test('a failed paste cancels only its own echo', () => {
  const state = add(add(createPendingPrompts('session'), 'p1', 'first'), 'p2', 'second');
  assert.deepEqual(removePendingPrompt(state, 'p1').prompts.map(prompt => prompt.id), ['p2']);
  assert.equal(removePendingPrompt(state, 'missing'), state);
});

test('a late replay predating the send cannot acknowledge it, and a queue record is not acceptance', () => {
  const state = add(createPendingPrompts('session'), 'p', 'same', 5000);
  assert.equal(sync(state, [{ ...user('old-replay', 'same'), at: 2000 }]).prompts.length, 1);
  assert.equal(sync(state, [{ ...user('queue', 'same'), at: 5001, queued: true }]).prompts.length, 1);
  assert.equal(sync(state, [{ ...user('accepted', 'same'), at: 5001 }]).prompts.length, 0);
});

test('queue cards survive without echoes and pair repeated identical sends one-to-one without paste-summary guesses', () => {
  const prompts = add(add(createPendingPrompts('session'), 'p1', 'same'), 'p2', 'same').prompts;
  const queue = { ...user('q1', 'same'), at: 1200, queued: true };
  let cards = pendingPromptCards(prompts, [queue]);
  assert.deepEqual(cards.prompts.map(prompt => [prompt.id, prompt.at, prompt.sending]), [['p1', 1200, false], ['p2', 1000, true]]);
  assert.deepEqual([...cards.queuedIds], ['p1']);
  cards = pendingPromptCards([], [queue]);
  assert.deepEqual(cards.prompts.map(prompt => [prompt.id, prompt.text, prompt.at]), [['q1', 'same', 1200]]);
  assert.deepEqual([...cards.queuedIds], ['q1']);
  const long = add(createPendingPrompts('session'), 'long', 'x'.repeat(300)).prompts;
  assert.equal(pendingPromptCards(long, [{ ...queue, text: '[Pasted Content 300 chars]' }]).prompts.length, 2);
});

test('outbox receipt pairing consumes earlier echoes and each identical waiting send only once', () => {
  const earlier = add(createPendingPrompts('session'), 'direct', 'same', 1000).prompts;
  const messages = [1, 2].map(id => ({ id, text: 'same', at: 2000, uncertain: true, earlier }));
  const first = { ...user('first', 'same'), at: 2100, queued: true };
  let waiting = reconcileOutbox(messages, [first]);
  assert.deepEqual(waiting.map(message => message.id), [1, 2]);
  assert.deepEqual(reconcileOutbox(waiting, [{ ...first, queued: false }]), waiting);
  const second = { ...user('second', 'same'), at: 2200 };
  waiting = reconcileOutbox(waiting, [first, second]);
  assert.deepEqual(waiting.map(message => message.id), [2]);
  assert.deepEqual(reconcileOutbox(waiting, [first, second]), waiting, 'a receipt consumed by one head cannot retire another on a later snapshot');
  assert.deepEqual(reconcileOutbox(waiting, [first, second, { ...user('third', 'same'), at: 2300 }]), []);
  assert.equal(messages[0].earlier.length, 1, 'reconciliation does not mutate the stored snapshot');
});

test('producer-bounded long queued and accepted transcripts keep one echo and its full text', () => {
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const log = new ConversationLog(), timestamp = '2026-10-17T01:00:00Z', text = 'x'.repeat(21000);
  const state = add(createPendingPrompts('session'), 'long', text, Date.parse(timestamp));
  claudeConversation(log, { type: 'queue-operation', operation: 'enqueue', timestamp, content: text });
  const cards = pendingPromptCards(state.prompts, log.list);
  assert.equal(cards.prompts.length, 1); assert.equal(cards.prompts[0].text, text);
  assert.deepEqual([...cards.queuedIds], ['long']);
  claudeConversation(log, { type: 'queue-operation', operation: 'dequeue', timestamp, content: text });
  claudeConversation(log, { type: 'attachment', uuid: 'accepted', timestamp, attachment: { type: 'queued_command', prompt: text } });
  assert.deepEqual(sync(state, log.list, Date.parse(timestamp)).prompts, []);
});

test('the real Claude user/background sequence acknowledges only user echoes and pairs queued sends one-to-one', () => {
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const fixture = require('./fixtures/claude-user-round-background.json'), log = new ConversationLog();
  const atLine = line => fixture.records[fixture.sourceLines.indexOf(line)];
  const prompt = atLine(16501), at = Date.parse(prompt.timestamp);
  let state = add(createPendingPrompts('session'), 'original', prompt.message.content[0].text, at);
  fixture.records.forEach((record, index) => {
    if (fixture.sourceLines[index] > 16564) return;
    claudeConversation(log, record);
    state = sync(state, log.list, Date.parse(record.timestamp));
  });
  assert.deepEqual(pendingPromptCards(state.prompts, log.list).prompts, []);
  assert.equal(log.list.filter(entry => entry.role === 'user').length, 1, 'metadata, notifications and tool results do not become user tasks');
  const first = atLine(16608), second = atLine(16609), sent = Date.parse(first.timestamp);
  state = add(state, 'echo-first', first.content, sent);
  state = add(state, 'echo-repeat', first.content, sent + 90000);
  for (const record of [first, second, { ...first, timestamp: new Date(sent + 90000).toISOString() }]) claudeConversation(log, record);
  const cards = pendingPromptCards(state.prompts, log.list);
  assert.deepEqual(cards.prompts.map(prompt => prompt.text), [first.content, second.content, first.content]);
  assert.equal(cards.queuedIds.size, 3, 'raw-terminal sends keep their own cards and each echo pairs with only one enqueue');
  claudeConversation(log, { type: 'queue-operation', operation: 'dequeue', timestamp: new Date(sent + 120000).toISOString() });
  assert.equal(pendingPromptCards(state.prompts, log.list).queuedIds.size, 3);
  for (const record of [
    { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', content: first.content },
    { type: 'user', uuid: 'accepted', promptSource: 'queued', message: { content: first.content } },
  ]) {
    claudeConversation(log, { timestamp: new Date(sent + 120001).toISOString(), ...record });
    state = sync(state, log.list, sent + 120001);
  }
  assert.deepEqual(state.prompts.map(prompt => prompt.id), ['echo-repeat']);
  assert.deepEqual(pendingPromptCards(state.prompts, log.list).prompts.map(prompt => prompt.text), [second.content, first.content]);
});

for (const accepted of [false, true]) test(`long prompts with the same displayed prefix pair the ${accepted ? 'receipt' : 'queue'} to the full original text`, () => {
  const { ConversationLog, claudeConversation } = require('../electron/conversation.cjs');
  const log = new ConversationLog(), timestamp = '2026-10-17T01:00:00Z', at = Date.parse(timestamp), prefix = 'x'.repeat(20100);
  let state = add(createPendingPrompts('session'), 'first', prefix + 'A', at - 100);
  state = add(state, 'second', prefix + 'B', at - 50);
  claudeConversation(log, { type: 'queue-operation', operation: 'enqueue', timestamp, content: prefix + 'B' });
  if (accepted) {
    claudeConversation(log, { type: 'user', uuid: 'accepted', timestamp, message: { content: prefix + 'B' } });
    state = sync(state, log.list, at);
    assert.deepEqual(state.prompts.map(prompt => prompt.id), ['first']);
  } else {
    const cards = pendingPromptCards(state.prompts, log.list);
    assert.deepEqual([...cards.queuedIds], ['second']);
  }
});

test('a prompt received after one Claude put back in its input still acknowledges the echo', () => {
  const state = add(createPendingPrompts('session'), 'p', '只回复：MARK-4');
  assert.deepEqual(sync(state, [user('u', '写一篇文章。最后写 MARK-3。只回复：MARK-4')]).prompts, []);
});

test('a message still held in the CLI input is recognised through wrapping, image marks and long-paste summaries', () => {
  const message = '合并远端的主分支的内容，然后解决冲突并提交';
  assert.equal(sameMessage(message, '合并远端的主分支的内容，然后解决\n冲突并提交'), true);
  assert.equal(sameMessage(message, '[Image #1] 合并远端的主分支的内容，然后解决冲突并提交'), true);
  assert.equal(sameMessage(message, '合并远端的主分支的内容，然后…'), true, 'a line the CLI cut short');
  assert.equal(sameMessage('first line\nsecond line', '[Pasted text #1 +2 lines]'), true);
  assert.equal(sameMessage('a'.repeat(300), '[Pasted Content 300 chars]'), true, "Codex's paste summary");
  assert.equal(sameMessage(message, ''), false);
  assert.equal(sameMessage(message, '继续'), false, 'a different prompt put back after an interrupt');
});

test('a leftover that only begins like the message is not the message', () => {
  // Enter on it would send the leftover instead of what was written.
  assert.equal(sameMessage('delete nothing', 'delete'), false);
  assert.equal(sameMessage('delete', 'delete nothing'), false);
  assert.equal(sameMessage('合并远端的主分支的内容，然后解决冲突并提交', '[Image #1] 合并远端的主分支的内容'), false);
  assert.equal(sameMessage('fix it', '[Pasted text #1 +40 lines]'), false, 'a short message is never shown as a paste');
  assert.equal(sameMessage('fix', 'f…'), false, 'too little left to tell');
});

test("an SSH project's pasted picture path is shown as the picture pasted, not as a path", () => {
  const { rememberPicture, withPictures } = require('../src/features/reading/pasted-pictures.ts');
  const path = '/tmp/agentrix-images-0/20261012-210420-21a95830.png';
  rememberPicture(path, 'data:image/png;base64,AAAA');
  assert.deepEqual(withPictures(`${path} 这个是什么`), { text: '这个是什么', images: ['data:image/png;base64,AAAA'] });
  assert.deepEqual(withPictures('/tmp/other.png 看看'), { text: '/tmp/other.png 看看', images: [] }, 'a path not pasted here stays text');
});

// The reading view's own parser (raw HTML escaped); the window's sanitizer is the second guard and needs a DOM.
test("a message a model wrote is laid out as Markdown like a reply; yours with the same words stays plain text", () => {
  const { readingMarked } = require('../src/features/reading/markdown-escape.ts');
  const { UserMessage } = loadEntries(({ text }) => React.createElement('div', { className: 'reading-markdown', dangerouslySetInnerHTML: { __html: readingMarked.parse(text) } }));
  const brief = ['# Project memory', '', '- first `src/a.ts`', '- second', '', '```js', 'const a = 1;', '```', '', '<img src=x onerror=alert(1)>'].join('\n');
  const model = renderToStaticMarkup(React.createElement(UserMessage, { text: brief, rendered: true }));
  assert.match(model, /<h1>Project memory<\/h1>/);
  assert.match(model, /<li>first <code>src\/a\.ts<\/code><\/li>/);
  assert.match(model, /<pre><code class="language-js">const a = 1;/);
  assert.match(model, /reading-user-rendered/);
  assert.doesNotMatch(model, /<img/);
  assert.match(model, /&lt;img/);
  const owner = renderToStaticMarkup(React.createElement(UserMessage, { text: brief }));
  assert.doesNotMatch(owner, /<h1>|<li>|<code|reading-markdown/);
  assert.match(owner, /<p class="is-folded"># Project memory/);
});

test('the feed names system input as Agentrix and marks only planner text as rendered', t => {
  const UserMessage = () => null, TimelineStep = () => null, UserAvatar = () => null;
  const view = conversationView({
    './UserAvatar': { UserAvatar }, './useReadingPaths': { useReadingPaths: () => ({ ref: { current: null } }) },
    './Timeline': { TimelineStep }, './PendingPromptEntries': { UserMessage },
    './result-round': { latestResult: () => null }, './reply-links.ts': { generatedCopies: () => new Map() },
    './useVisibleTail': { blocks: entries => entries, conversationTurns: entries => entries.map(entry => ({ kind: 'user', entry })) },
  }, { useContext: () => null });
  t.after(() => view.dispose());
  const entries = [undefined, { kind: 'owner' }, { kind: 'planner' }, { kind: 'system' }].map((sender, id) => ({ id, sender, text: String(id) }));
  // Each message is its own memoised step: draw it (it has no hooks) to read what it shows.
  const steps = viewElements(view.render('ConversationFeed', { entries, agent: 'codex', projectId: 'p', live: false }).result)
    .filter(node => node.type?.$$typeof === Symbol.for('react.memo'));
  const tree = steps.map(node => node.type.type(node.props));
  assert.deepEqual(viewElements(tree).filter(node => node.type === UserMessage).map(node => node.props.rendered), [false, false, true, false]);
  assert.deepEqual(viewElements(tree).filter(node => node.type === TimelineStep).map(node => node.props.who), ['你', '你', '主模型', 'Agentrix']);
});

test('a system notice cannot acknowledge an owner echo with the same words', () => {
  const text = '[Agentrix] Role run example has ended.';
  const state = add(createPendingPrompts('session'), 'pending', text);
  assert.equal(sync(state, [{ ...user('notice', text), sender: { kind: 'system' } }]).prompts.length, 1);
  assert.equal(sync(state, [user('owner', text)]).prompts.length, 0);
});
