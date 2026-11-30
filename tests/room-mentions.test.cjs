const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const tokens = require('../src/features/reading/mention-tokens.ts');
const { MAX_TARGETS, memberMatches, roomSent, sendToRoom, withoutMention } = require('../src/features/reading/room-mentions.ts');

// "@" in a message box names the team before the files: the lead and the roles main lists, each marked the way it speaks in the conversation,
// a dot on a member that runs. A member picked becomes a mark beside the words (at most three; @ the lead is @ nobody), and a message with
// marks goes to main's room at once. A stand-in room answers for main: no Electron and no CLI.
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);
const member = (seat, name, extra = {}) => ({ seat, name, model: 'claude-opus-5-5', agent: 'claude', running: [], lastRunId: null, billing: 'subscription', ...extra });
const TEAM = [member('lead', '总指挥'), member('backend', '后端', { running: [{ runId: 'r-b', title: 'API' }] }), member('frontend', '前端', { agent: 'codex', model: 'gpt-6.1-sol' }),
  member('review', '审查'), member('test', '测试')];
const FILES = [{ path: 'src/a.ts', kind: 'file' }, { path: 'src/lib', kind: 'dir' }];
const flush = async () => { for (let round = 0; round < 12; round++) await Promise.resolve(); };
// The file search waits 80 ms after the last key; the clock is the test's own.
const searched = async t => { t.mock.timers.tick(100); await flush(); };

let previousWindow;
beforeEach(() => { previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window'); });
afterEach(() => { if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow); else delete globalThis.window; });
const withMain = room => Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { agentrix: {
  findFiles: async () => ({ ok: true, value: FILES }), room } } });

test('members match by name or seat in main’s order, the lead first; a path’s characters leave only files, and a marked member is not listed again', () => {
  const names = (query, marked = []) => memberMatches(TEAM, query, marked).map(({ member, lead }) => `${member.name}${lead ? '*' : ''}`);
  assert.deepEqual(names(''), ['总指挥*', '后端', '前端', '审查', '测试']);
  assert.deepEqual(names('后'), ['后端']); assert.deepEqual(names('FRONT'), ['前端'], 'the seat matches too, in any case');
  for (const query of ['src/', 'a.ts', 'docs\\x']) assert.deepEqual(names(query), [], query);
  assert.deepEqual(names('', [TEAM[1]]), ['总指挥*', '前端', '审查', '测试']);
  assert.deepEqual(withoutMention('ask @后 now', { start: 4, end: 6 }), { draft: 'ask now', caret: 4 });
  assert.equal(MAX_TARGETS, 3);
});

// The real hook on the harness's hooks: the box's caret and words are a plain object.
function mentionBox(room) {
  withMain(room);
  const harness = hookHarness('src/features/reading/useMentions.ts', { './mention-tokens': tokens });
  const node = { value: '', selectionStart: 0, selectionEnd: 0, focus() {}, setSelectionRange(at) { node.selectionStart = node.selectionEnd = at; } };
  const state = { draft: '', targets: [], errors: [] };
  const render = () => harness.render('useMentions', { projectId: 'p1', terminalId: 't1', draft: state.draft, input: { current: node }, disabled: false,
    edit: value => { state.draft = node.value = value; }, onError: message => state.errors.push(message), targets: state.targets, onTargets: list => { state.targets = list; } }).result;
  const type = value => { state.draft = node.value = value; node.selectionStart = node.selectionEnd = value.length; return render(); };
  const key = (name, extra = {}) => { const event = { key: name, shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() { event.prevented = true; }, ...extra };
    const taken = render().keys(event); render(); return taken; };
  return { harness, node, state, render, type, key, done: () => harness.dispose() };
}
const listed = mentions => mentions.items.map(item => item.kind === 'member' ? `@${item.member.name}` : item.file.path);

test('the @ list puts the team above the files, filters it by the name typed, and a path goes to the files; ↑↓ cross both', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asked = [], box = mentionBox({ members: async (...args) => { asked.push(args); return { ok: true, value: TEAM }; }, send: async () => ({ ok: true, value: {} }) });
  try {
    box.type('@'); await searched(t);
    assert.deepEqual(listed(box.render()), ['@总指挥', '@后端', '@前端', '@审查', '@测试', 'src/a.ts', 'src/lib']);
    assert.deepEqual(asked, [['p1', 't1']], 'the team is read once for the list that opened');
    box.type('@后'); await searched(t);
    assert.deepEqual(listed(box.render()).filter(name => name.startsWith('@')), ['@后端']);
    box.type('@src/'); await searched(t);
    assert.deepEqual(listed(box.render()), ['src/a.ts', 'src/lib'], 'a path’s characters fall to the files');
    box.type('@'); await searched(t);
    assert.equal(box.key('ArrowUp'), true); assert.equal(box.render().selection, 6, '↑ from the first goes round to the last file');
    assert.equal(box.key('ArrowDown'), true); assert.equal(box.render().selection, 0);
    assert.equal(box.key('Escape'), true); assert.equal(box.render().open, false, 'Esc closes the list as before');
  } finally { box.done(); }
});

test('a member picked becomes a mark and leaves the words; @ the lead is @ nobody; three at most; Backspace at the start takes the last mark', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const box = mentionBox({ members: async () => ({ ok: true, value: TEAM }), send: async () => ({ ok: true, value: {} }) });
  try {
    box.type('please @后'); await searched(t);
    assert.equal(box.key('Enter'), true);
    assert.deepEqual([box.state.draft, box.state.targets.map(target => target.seat)], ['please ', ['backend']]);
    box.type('please @总'); await searched(t); box.key('Enter');
    assert.deepEqual([box.state.draft, box.state.targets.map(target => target.seat)], ['please ', ['backend']], 'the lead is no mark');
    for (const name of ['前', '审']) { box.type(`@${name}`); await searched(t); box.key('Tab'); }
    assert.deepEqual(box.state.targets.map(target => target.seat), ['backend', 'frontend', 'review']);
    box.type('@测'); await searched(t);
    const mentions = box.render();
    assert.equal(mentions.full, true); box.key('Enter');
    assert.deepEqual([box.state.draft, box.state.targets.length], ['@测', 3], 'a fourth is refused and the words stay');
    box.type('hi'); box.node.selectionStart = box.node.selectionEnd = 1;
    assert.equal(box.key('Backspace'), false, 'Backspace inside the words is the box’s own');
    box.node.selectionStart = box.node.selectionEnd = 0;
    assert.equal(box.key('Backspace'), true); assert.deepEqual(box.state.targets.map(target => target.seat), ['backend', 'frontend']);
  } finally { box.done(); }
});

test('a main that cannot take a message to members lists no team, and a failed read says why and leaves the files', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const quiet = mentionBox({ members: async () => ({ ok: true, value: TEAM }) });
  try { quiet.type('@'); await searched(t); assert.deepEqual(listed(quiet.render()), ['src/a.ts', 'src/lib']); } finally { quiet.done(); }
  const refused = mentionBox({ members: async () => ({ ok: false, error: '读取团队失败' }), send: async () => ({ ok: true, value: {} }) });
  try {
    refused.type('@'); await searched(t);
    assert.deepEqual([listed(refused.render()), refused.state.errors], [['src/a.ts', 'src/lib'], ['读取团队失败']]);
  } finally { refused.done(); }
});

test('the list draws each member with its model’s mark and name, a dot while it runs, the files after; a fourth member is shown unavailable', () => {
  const harness = hookHarness('src/features/reading/MentionPalette.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) }), './i18n': { t: fill },
    './Timeline': { AgentMark: ({ agent, model }) => React.createElement('i', { className: `mark-${agent}`, 'data-model': model }) }, './mention-tokens': tokens,
  });
  const { MentionPalette, MentionTargets } = harness.load('src/features/reading/MentionPalette.tsx');
  const mentions = (full = false) => ({ open: true, full, loading: false, query: 'a', selection: 1, listId: 'list', optionId: index => `list-${index}`, complete() {},
    files: [FILES[0]], items: [{ kind: 'member', member: TEAM[0], lead: true }, { kind: 'member', member: TEAM[1], lead: false }, { kind: 'member', member: TEAM[2], lead: false },
      { kind: 'file', file: FILES[0] }] });
  const html = renderToStaticMarkup(React.createElement(MentionPalette, { mentions: mentions() }));
  const options = [...html.matchAll(/<div id="list-\d"[^>]*class="([^"]+)"[^>]*>(.*?)<\/div>/g)].map(([, kind, body]) => [kind.split(' ')[1], body.replace(/<b>|<\/b>/g, '')]);
  assert.deepEqual(options.map(([kind]) => kind), ['reading-member', 'reading-member', 'reading-member', 'reading-file']);
  assert.match(options[1][1], /^<i class="mark-claude" data-model="claude-opus-5-5"><\/i><span>后端<\/span><i class="reading-member-running" role="img" aria-label="正在运行"/);
  assert.match(options[2][1], /^<i class="mark-codex" data-model="gpt-6.1-sol"><\/i><span>前端<\/span>$/, 'a member that does not run has no dot');
  assert.match(html, /aria-selected="true"[^>]*class="reading-command reading-member"><i class="mark-claude"[^>]*><\/i><span>后端/);
  const full = renderToStaticMarkup(React.createElement(MentionPalette, { mentions: mentions(true) }));
  assert.deepEqual([...full.matchAll(/aria-disabled="true"/g)].length, 2, 'the roles are unavailable at three marks, the lead never');
  assert.match(full, /title="一条消息最多 @ 3 个角色"/);
  const removed = [], marks = MentionTargets({ targets: [TEAM[1]], onRemove: seat => removed.push(seat) });
  assert.match(renderToStaticMarkup(marks), /<span class="reading-mention-target"><i class="mark-claude"[^>]*><\/i><span>@后端<\/span><button type="button" title="不发给 后端"/);
  marks.props.children[0].props.children[2].props.onClick(); assert.deepEqual(removed, ['backend']);
});

test('a message to members is a bubble at once, takes main’s receipt per member, and a refusal takes the bubble away for the words to go back', async () => {
  let answer;
  const sent = [];
  withMain({ send: (...args) => { sent.push(args); return new Promise(resolve => { answer = resolve; }); } });
  const going = sendToRoom({ projectId: 'p1', terminalId: 'room-t', text: 'check this', images: ['data:image/png;base64,AA'], targets: [TEAM[1], TEAM[2]] });
  assert.deepEqual(sent, [['p1', 'room-t', { text: 'check this', images: ['data:image/png;base64,AA'], targets: [{ seat: 'backend' }, { seat: 'frontend' }] }]]);
  assert.deepEqual(roomSent('room-t').map(message => [message.state, message.to, message.text]), [['sending', ['后端', '前端'], 'check this']]);
  answer({ ok: true, value: { messageId: 'm1', deliveries: [{ target: { seat: 'backend' }, runId: 'r-b', status: 'delivered' },
    { target: { seat: 'frontend' }, runId: null, status: 'failed', reason: '会话无法恢复' }] } });
  assert.deepEqual(await going, { delivered: true, error: null });
  assert.equal(roomSent('room-t')[0].messageId, 'm1', 'main’s id, so its own record of the message can take the bubble’s place');
  assert.deepEqual(roomSent('room-t')[0].deliveries, [{ name: '后端', status: 'delivered' }, { name: '前端', status: 'failed', reason: '会话无法恢复' }]);

  withMain({ send: async () => ({ ok: true, value: { messageId: 'm2', deliveries: [{ target: { seat: 'review' }, runId: null, status: 'failed', reason: 'not_running' }] } }) });
  assert.deepEqual(await sendToRoom({ projectId: 'p1', terminalId: 'room-t', text: 'again', targets: [TEAM[3]] }), { delivered: false, error: null },
    'every member failed: the bubble stays with its reason and the words go back');
  assert.equal(roomSent('room-t').length, 2);
  withMain({ send: async () => { throw new Error('ipc closed'); } });
  assert.deepEqual(await sendToRoom({ projectId: 'p1', terminalId: 'room-t', text: 'lost', targets: [TEAM[3]] }), { delivered: false, error: 'ipc closed' });
  assert.deepEqual(roomSent('room-t').map(message => message.text), ['check this', 'again'], 'a refused message leaves no bubble');
});

test('the bubble says whom it went to and each receipt in the pending bubbles’ words, a member that never got it in the warning line', () => {
  const harness = hookHarness('src/features/reading/PendingPromptEntries.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill },
    './Timeline': { TimelineStep: ({ children, who }) => React.createElement('section', { 'data-who': who }, children) },
    './Markdown': { Markdown: ({ text }) => React.createElement('div', null, text) }, './UserAvatar': { UserAvatar: () => null },
    './file-popup': { showPopup() {} }, './pasted-pictures': { withPictures: (text, images) => ({ text, images: images ?? [] }) },
    './message-quote': require('../src/features/reading/message-quote.ts'),
  });
  const { RoomSentEntries, withRoomSent } = harness.load('src/features/reading/PendingPromptEntries.tsx');
  const html = messages => renderToStaticMarkup(React.createElement(React.Fragment, null, RoomSentEntries({ messages })));
  const base = { id: 'm', at: 1, text: 'check this', to: ['后端'], deliveries: [] };
  assert.match(html([{ ...base, state: 'sending' }]),
    /class="reading-user reading-pending reading-room-sent is-sending"><small class="reading-room-to">→ 后端<\/small>.*<small role="status">发送中<\/small>/);
  assert.match(html([{ ...base, state: 'answered', deliveries: [{ name: '后端', status: 'started' }] }]), /<small role="status">已启动<\/small>/);
  const mixed = html([{ ...base, to: ['后端', '前端'], state: 'answered',
    deliveries: [{ name: '后端', status: 'resumed' }, { name: '前端', status: 'failed', reason: '会话无法恢复' }] }]);
  assert.match(mixed, /→ 后端、前端/);
  assert.match(mixed, /<small role="status">后端 已接着上次的会话<\/small><div class="reading-undelivered" role="alert"><small>前端 未送达：会话无法恢复<\/small>/);
  assert.doesNotMatch(mixed, /is-undelivered/, 'one member got it: the bubble is not marked lost');
  assert.match(html([{ ...base, state: 'answered', deliveries: [{ name: '后端', status: 'failed' }] }]), /reading-room-sent is-undelivered.*<small>未送达<\/small>/);
  // The bubbles join the room's own items by time; one the room already tells by main's id is the room's.
  const room = [{ key: 'm-told', at: 5, node: null }, { key: 'run-1', at: 2, node: null }];
  const inserts = withRoomSent(room, [{ ...base, id: 'a', messageId: 'm-told', at: 4 }, { ...base, id: 'b', messageId: 'm-new', at: 6 }, { ...base, id: 'c', messageId: null, at: 7 }]);
  assert.deepEqual(inserts.map(insert => [insert.key, insert.at]), [['m-told', 5], ['run-1', 2], ['b', 6], ['c', 7]]);
  assert.match(renderToStaticMarkup(inserts[2].node), /→ 后端/);
  const recorded = withRoomSent([{ key: 'seg-1:room:m-told', at: 5, node: null }], [{ ...base, id: 'a', messageId: 'm-told', at: 4 }]);
  assert.deepEqual(recorded.map(insert => insert.key), ['seg-1:room:m-told'], 'main’s record of the message, by its record id, is the same message');
});
