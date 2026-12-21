const { test } = require('node:test');
const assert = require('node:assert/strict');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const none = () => null, icons = new Proxy({}, { get: () => none });
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ''));
const TimelineStep = function TimelineStep() { return null; };
const entry = (id, role, at, patch = {}) => ({ id, role, at, text: `${role} ${id}`, ...patch });
const rounds = count => Array.from({ length: count }, (_, index) => [entry(`u${index}`, 'user', index * 10), entry(`a${index}`, 'assistant', index * 10 + 1)]).flat();
const reader = patch => ({ start: 0, status: null, running: false, beforeResult: null, afterResult: null, ...patch });
const tool = (id, at, brief) => ({ id, role: 'tool', at, tool: { target: '', detail: '', failed: false, ...brief } });

// The feed on its real grouping and arrival, with what it draws stood in; decorations() is what the reader around it gives (null: a split).
function feed(t, decorations) {
  const view = conversationView({
    './useVisibleTail': require('../src/features/reading/useVisibleTail.ts'), './action-text': { actionText: () => '', stepVerb: () => '' },
    './result-round': { latestResult: none, writtenBy: () => [], unconfirmed: () => false, failureReason: () => '', roundStartAt: none },
    './reply-links.ts': { generatedCopies: () => new Map(), replyLinkPath: async () => null, openReplyLink() {} }, './PathText': { PathText: none },
    './useReadingPaths': { useReadingPaths: () => ({ ref: { current: null } }) }, './ReplyQuote': { quotedAsks: asks => asks, ReplyQuote: none },
    './Timeline': { TimelineStep, AgentTurnItem: none, AgentMark: none, stepTime: () => '' }, './FileCards': { FileCards: none, previewable: () => false },
    './ResultCard': { RunningStatus: none, StepState: none, groupSummary: () => '', ImageProgress: none },
  }, { useContext: () => decorations() });
  t.after(() => view.dispose());
  const draw = props => view.render('ConversationFeed', { agent: 'claude', projectId: 'p', live: true, onError() {}, ...props }).result;
  const turns = tree => new Map(elements(tree).filter(node => node.props?.turn || node.props?.entry).map(node => [node.key.replace(/^.*\$/, ''), node.props]));
  return { view, draw, turns };
}

test('a new round drops the old result’s quote and actions as the owner’s message comes, so nothing leaves when its first reply is drawn', t => {
  const asks = [{ id: 'u1', text: 'ask', at: 10, inserted: false }];
  let decorations = reader({ anchor: 'a1', asks, afterResult: 'ROW' });
  const { draw, turns } = feed(t, () => decorations), entries = rounds(2);
  assert.deepEqual([turns(draw({ entries })).get('a1').round.afterResult, turns(draw({ entries })).get('a1').anchor], ['ROW', 'a1']);
  decorations = reader();
  const sent = turns(draw({ entries: [...entries, entry('u2', 'user', 100)] })).get('a1');
  assert.deepEqual([sent.anchor, sent.round], [undefined, null], 'nothing of the old result is kept for later');
  const answered = turns(draw({ entries: [...entries, entry('u2', 'user', 100), entry('a2', 'assistant', 101)] })).get('a1');
  assert.deepEqual([answered.anchor, answered.round], [undefined, null], 'the first reply changes nothing above it');
});

test('a feed shown again after it was paused is restored: what entered before does not play again, and later news still enters', t => {
  const { draw, turns } = feed(t, () => reader()), entries = rounds(2);
  const enter = (props, id) => turns(draw({ entries, ...props })).get(id).enter;
  draw({ entries });
  assert.equal(enter({ entries: [...entries, entry('u2', 'user', 100)] }, 'u2'), 'user');
  const sent = [...entries, entry('u2', 'user', 100)];
  assert.deepEqual([enter({ entries: sent, paused: true }, 'u2'), enter({ entries: sent }, 'u2')], [undefined, undefined]);
  assert.equal(enter({ entries: [...sent, entry('a2', 'assistant', 101)] }, 'a2'), 'reply');
});

test('a streamed reply reads its files once it is written, and looks for a closing block only when its heading’s words are there; a deferred picture is keyed by project', t => {
  const read = { files: 0, delivery: 0 };
  const view = conversationView({
    './reply-files': { replyFiles: () => { read.files++; return []; } }, './delivery.ts': { withoutDelivery: text => { read.delivery++; return text; } },
  });
  t.after(() => view.dispose());
  const reply = (patch, props = {}) => view.render('AssistantReply', { agent: 'claude', who: 'Lead', projectId: 'p', onError() {}, entry: { id: 'r', text: 'saved out.png', ...patch }, ...props }).result;
  reply({}, { growing: true }); reply({ text: 'saved out.png and more' }, { growing: true });
  assert.deepEqual(read, { files: 0, delivery: 0 }, 'nothing read again for each streamed piece');
  reply({ text: 'saved out.png and more' }); reply({ text: 'done\n\n【交付】\n问题：a\n原因：b\n结果：c' });
  assert.deepEqual(read, { files: 2, delivery: 1 });
  const deferred = projectId => elements(reply({ text: '', generated: { path: 'C:/out/p.png', prompt: '', deferred: true } }, { projectId }))
    .find(node => node.type?.name === 'DeferredPicture').key;
  assert.notEqual(deferred('p'), deferred('q'), 'another project starts the picture from its button again');
});

test('steps and their groups are memoised on their records; the feed’s pause reaches a picture being drawn, and a memory line reads as words alone', t => {
  const { draw } = feed(t, () => null);
  const entries = [entry('u0', 'user', 0), tool('t1', 1, { kind: 'other', tool: 'image_gen', done: false }),
    tool('t2', 2, { kind: 'mcp', tool: 'memory_remember', done: true, memory: { call: 'remember', key: 'k', updated: false } })];
  const turn = elements(draw({ entries, paused: true })).find(node => node.props?.turn);
  assert.equal(turn.props.paused, true);
  const steps = elements(turn.type.type(turn.props)).find(node => node.props?.block);
  const regrouped = { ...steps.props, block: { ...steps.props.block, entries: [...steps.props.block.entries] } };
  assert.deepEqual([steps.type.compare(steps.props, regrouped), steps.type.compare(steps.props, { ...regrouped, block: { ...regrouped.block, entries: [entries[1]] } })], [true, false]);
  const group = elements(steps.type.type(steps.props)).find(node => node.props?.entries);
  assert.equal(group.type.compare(group.props, { ...group.props, entries: [...group.props.entries] }), true);
  const drawn = elements(group.type.type(group.props));
  assert.equal(drawn.find(node => node.props?.step === 't1').props.paused, true);
  assert.match(drawn.find(node => node.type === 'li' && node.key.endsWith('$t2')).props.className, /\bis-role\b/);
});

test('the working line counts seconds for a minute, then a clock as the sidebar does; a paused picture holds no timer and catches up when shown', t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 10_000_000 });
  const parts = { '@phosphor-icons/react': icons, './i18n': { t: fill }, './role-steps.ts': {}, './file-popup': {}, './Timeline': { stepTime: none }, './result-round': {},
    './PathText': {}, './markdown-escape': {}, './pending-prompts.ts': {}, './owner-mention.ts': {} };
  const line = hookHarness('src/features/reading/ResultCard.tsx', parts), small = startedAt => elements(line.render('WorkingLine',
    { agent: 'claude', sessionId: 's', label: 'go', waiting: false, startedAt }).result).find(node => node.type === 'small').props.children;
  t.after(() => line.dispose());
  assert.deepEqual([small(10_000_000 - 59_000), small(10_000_000 - 3_581_000)], ['（59 秒 · Esc 中断）', '（59:41 · Esc 中断）']);
  let redraws = 0;
  const picture = hookHarness('src/features/reading/ResultCard.tsx', parts, {}, () => redraws++);
  t.after(() => picture.dispose());
  const words = paused => elements(picture.render('ImageProgress', { step: 'polish-step', paused }).result).find(node => node.type === 'span' && !node.props['aria-hidden']).props.children;
  words(true); t.mock.timers.tick(65_000);
  assert.deepEqual([words(true), redraws], ['正在生成图片… 0 秒', 0]);
  assert.equal(words(false), '正在生成图片… 1:05');
});

test('a file card is read once: a sibling coming in neither clears it nor asks main again, and the group still learns its picture', async t => {
  const asked = [], reported = [], observers = [];
  const answer = Promise.resolve({ ok: true, value: { kind: 'image', path: 'C:/p/a.png', picture: 'data:image/png;base64,A' } });
  stubGlobals(t, { window: { agentrix: { fileCard: (_project, file) => { asked.push(file); return answer; } } },
    IntersectionObserver: class { constructor(callback) { observers.push(callback); } observe() {} disconnect() {} } });
  const refs = [];
  let at = 0;
  const view = hookHarness('src/features/reading/FileCards.tsx', { '@phosphor-icons/react': icons, './i18n': { t: fill }, './file-popup': {}, './reading-paths': { pathTooltip: () => '' } },
    { useRef: initial => refs[at++] ??= { current: initial ?? {} } });
  t.after(() => view.dispose());
  const mod = view.load('src/features/reading/FileCards.tsx'), spies = new Map();
  const spy = report => spies.get(report) ?? spies.set(report, (file, card) => { reported.push(file); report(file, card); }).get(report);
  // The group and its first card drawn together, as React draws them.
  mod.Probe = props => { at = 0; const card = mod.FileCards(props).props.children[0][0]; return card.type({ ...card.props, onResolved: spy(card.props.onResolved) }); };
  const draw = files => view.render('Probe', { projectId: 'p', files, renderMarkdown: text => text, onError: assert.fail }).result;
  draw(['a.png']); observers[0]([{ isIntersecting: true }]); draw(['a.png']);
  await answer;
  draw(['a.png']);
  const shown = draw(['a.png', 'b.png']);
  assert.deepEqual([asked, reported], [['a.png'], ['a.png', 'a.png']], 'one request; the new group is told the picture again');
  assert.equal(elements(shown).find(node => node.type === 'img')?.props.src, 'data:image/png;base64,A', 'the card keeps its picture');
});

test('the message menu: Home and End reach its ends, Tab closes it as Escape does, and a link’s late path opens nothing once the card is gone', async t => {
  let active = null, closed = 0, keydown = null, changes = 0;
  const items = ['quote', 'copy', 'path'].map(name => ({ name, focus() { active = this; } }));
  stubGlobals(t, { window: { innerWidth: 1000, innerHeight: 800 }, document: { get activeElement() { return active; }, removeEventListener() {},
    addEventListener: (type, listener) => { if (type === 'keydown') keydown = listener; } } });
  const parts = { '@phosphor-icons/react': icons, './i18n': { t: fill }, './NativeToast': { NativeToast: none }, 'react-dom': { createPortal: node => node },
    './message-menu': require('../src/features/reading/message-menu.ts'), './reply-links.ts': { isPicture: () => false, isGeneratedPicture: () => false } };
  const menuNode = { querySelector: () => items[0], querySelectorAll: () => items };
  const menu = hookHarness('src/features/reading/MessageMenu.tsx', parts, { useRef: initial => ({ current: initial ?? menuNode }) });
  stubGlobals(t, {}, () => menu.dispose());
  menu.render('MessageMenu', { place: { x: 0, y: 0, selected: '' }, text: 'm', who: 'You', quote: { disabled: null, pick() {} }, onCopy() {}, onClose: () => closed++ });
  const press = key => { const event = { key, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {} }; keydown(event); return event; };
  press('End'); const end = active.name; press('Home');
  assert.deepEqual([end, active.name, press('Tab').prevented, closed], ['path', 'quote', true, 1]);
  let found;
  const card = hookHarness('src/features/reading/MessageMenu.tsx', parts, {}, () => changes++);
  const link = { target: { closest: selector => selector === '.reading-markdown a[data-reading-path]' ? { dataset: { readingPath: 'a.png' } } : null },
    clientX: 5, clientY: 5, preventDefault() {} };
  const lookup = () => card.render('MessageCard', { id: 'm', className: 'reading-assistant', text: 'reply', who: 'Lead', quote: { disabled: null, pick() {} },
    pathOf: () => new Promise(resolve => { found = resolve; }), onError() {}, children: 'reply' }).result.props.onContextMenu(link);
  const answered = async () => { const path = new Promise(resolve => { found('C:/p/a.png'); resolve(); }); await path.then(none).then(none); };
  lookup(); await answered();
  assert.equal(changes, 1, 'a path found while the card is there opens the menu');
  lookup(); card.dispose(); await answered();
  assert.equal(changes, 1, 'once the card is gone, the late answer opens nothing');
});

test('a folded message offers 展开全文 when words come into it after it was laid out, and still measures only after a layout', t => {
  let scroll = 20, changed = null, reads = 0;
  const pending = new Set();
  const box = { get scrollHeight() { reads++; return scroll; }, clientHeight: 20 };
  stubGlobals(t, {
    ResizeObserver: class { constructor(callback) { this.callback = callback; } observe() { pending.add(this); } unobserve() { pending.delete(this); } disconnect() { pending.delete(this); } },
    MutationObserver: class { constructor(callback) { changed = callback; } observe() {} disconnect() {} },
  });
  const report = () => { for (const observer of [...pending]) { pending.delete(observer); observer.callback([]); } };
  const view = hookHarness('src/features/reading/PendingPromptEntries.tsx', {
    '@phosphor-icons/react': icons, './i18n': { t: fill }, './Timeline': {}, './Markdown': { Markdown: none }, './file-popup': {}, './UserAvatar': {},
    './message-quote': {}, './pasted-pictures': {}, './room-mentions.ts': {}, './time': {},
  }, { useRef: () => ({ current: box }) });
  t.after(() => view.dispose());
  const more = () => view.render('UserText', { text: 'a brief', rendered: true }).result.props.children[1];
  more(); report(); scroll = 60; report();
  assert.equal(more(), false, 'the box kept its height, so no size report came');
  changed([]);
  assert.equal(reads, 1, 'the change itself reads nothing');
  report();
  assert.equal(more().props.children, '展开全文');
});
