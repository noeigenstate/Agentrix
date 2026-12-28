const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const tokens = require('../src/features/reading/mention-tokens.ts');
const { canWithdraw, leadingMark, leadMarked, memberMatches, mentionTarget, requestedTargets, ROOM_MENTION_EVENT, roomSent, sendToRoom, splitTargets, watchRoomSent,
  withdrawFromRoom, withoutMention, withReceipts } = require('../src/features/reading/room-mentions.ts');
const { wordsOn } = require('../src/shared/room-types.ts');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), v8 = require('node:v8'), vm = require('node:vm'), { execFileSync } = require('node:child_process');
const { findFiles } = require('../electron/project-files.cjs');

// "@" in a message box names the team before the files: the lead and the roles main lists, each marked the way it speaks in the conversation,
// a dot on a member that runs. A member picked, the lead included, becomes a mark beside the words (any number); the marked roles get the
// message through main's room at once, and a marked lead gets it the box's own way. A stand-in room answers for main: no Electron and no CLI.
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);
const time = rendererLoader({ './i18n': { t: fill, currentLanguage: () => 'zh' } })('src/shared/time.ts');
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
const searches = [];
const withMain = room => Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: Object.assign(new EventTarget(), { agentrix: {
  findFiles: async (projectId, query) => { searches.push(query); return { ok: true, value: FILES }; }, room } }) });
// Main's answer to a send it took: under the id the message went out with.
const taken = deliveries => async (_project, _terminal, { messageId }) => ({ ok: true, value: { messageId, deliveries } });
// The real bubbles, their surroundings plain.
const bubbleParts = () => hookHarness('src/features/reading/PendingPromptEntries.tsx', {
  '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: fill },
  './Timeline': { TimelineStep: ({ children, who }) => React.createElement('section', { 'data-who': who }, children) },
  './Markdown': { Markdown: ({ text }) => React.createElement('div', null, text) }, './UserAvatar': { UserAvatar: () => null },
  './file-popup': { showPopup() {} }, './pasted-pictures': { withPictures: (text, images) => ({ text, images: images ?? [] }) },
  './message-quote': require('../src/features/reading/message-quote.ts'), './time': time,
}).load('src/features/reading/PendingPromptEntries.tsx');

test('members match by name or seat in main’s order, the lead first; a path’s characters leave only files, and a marked member is not listed again', () => {
  const names = (query, marked = []) => memberMatches(TEAM, query, marked).map(({ member, lead }) => `${member.name}${lead ? '*' : ''}`);
  assert.deepEqual(names(''), ['总指挥*', '后端', '前端', '审查', '测试']);
  assert.deepEqual(names('后'), ['后端']); assert.deepEqual(names('FRONT'), ['前端'], 'the seat matches too, in any case');
  for (const query of ['src/', 'a.ts', 'docs\\x']) assert.deepEqual(names(query), [], query);
  assert.deepEqual(names('', [TEAM[1]]), ['总指挥*', '前端', '审查', '测试']);
  assert.deepEqual(withoutMention('ask @后 now', { start: 4, end: 6 }), { draft: 'ask now', caret: 4 });
  // "@" right after a word: picking the member leaves the words before and after it whole.
  const glued = '按照这个修改吧@前端';
  assert.deepEqual(withoutMention(glued, tokens.mentionToken(glued, glued.length)), { draft: '按照这个修改吧', caret: 7 });
  assert.deepEqual(withoutMention('请@前 看一下', tokens.mentionToken('请@前 看一下', 3)), { draft: '请看一下', caret: 1 });
});

// The real hook on the harness's hooks: the box's caret and words are a plain object. A box of another terminal beside it (no room: the same window)
// holds a draft of its own; hold stands in for what the view gives of the draft in its box.
function mentionBox(room, { terminalId = 't1', draft = 'box', hold } = {}) {
  if (room) withMain(room);
  searches.length = 0;
  const harness = hookHarness('src/features/reading/useMentions.ts', { './mention-tokens': tokens, './i18n': { t: fill } });
  const node = { value: '', selectionStart: 0, selectionEnd: 0, focused: 0, focus() { node.focused++; }, setSelectionRange(at) { node.selectionStart = node.selectionEnd = at; } };
  const state = { draft: '', targets: [], errors: [], revealed: 0 };
  const render = () => harness.render('useMentions', { projectId: 'p1', terminalId, draft: state.draft, input: { current: node }, disabled: false,
    edit: value => { state.draft = node.value = value; }, onError: message => state.errors.push(message), targets: state.targets, onTargets: list => { state.targets = list; },
    holdTargets: hold ?? (() => ({ draft, mark: change => { state.targets = [...change(state.targets)]; }, held: () => true })),
    reveal: () => { state.revealed++; } }).result;
  const type = value => { state.draft = node.value = value; node.selectionStart = node.selectionEnd = value.length; return render(); };
  const key = (name, extra = {}) => { const event = { key: name, shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() { event.prevented = true; }, ...extra };
    const taken = render().keys(event); render(); return taken; };
  return { harness, node, state, render, type, key, searches, done: () => harness.dispose() };
}
const listed = mentions => mentions.items.map(item => item.kind === 'member' ? `@${item.member.name}` : item.file.path);

test('with a team the @ list holds only its members and searches no file; a path or no match closes it; ↑↓ go round the members', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asked = [], box = mentionBox({ members: async (...args) => { asked.push(args); return { ok: true, value: TEAM }; }, send: async () => ({ ok: true, value: {} }) });
  try {
    box.type('@'); await searched(t);
    const mentions = box.render();
    assert.deepEqual([listed(mentions), mentions.files, mentions.searchesFiles, mentions.loading], [['@总指挥', '@后端', '@前端', '@审查', '@测试'], [], false, false]);
    assert.deepEqual(asked, [['p1', 't1']], 'the team is read once for the list that opened');
    assert.deepEqual(box.searches, [], 'no file is searched');
    box.type('@后'); await searched(t);
    assert.deepEqual(listed(box.render()), ['@后端']);
    for (const words of ['@.agentrix/', '@src/', '@nobody']) {
      box.type(words); await searched(t);
      assert.deepEqual([box.render().open, listed(box.render())], [false, []], `${words}: nothing to pick, and Enter is the box’s own`);
      assert.equal(box.key('Enter'), false);
    }
    assert.deepEqual(box.searches, [], 'still no file searched');
    box.type('@'); await searched(t);
    assert.equal(box.key('ArrowUp'), true); assert.equal(box.render().selection, 4, '↑ from the first goes round to the last member');
    assert.equal(box.key('ArrowDown'), true); assert.equal(box.render().selection, 0);
    assert.equal(box.key('Escape'), true); assert.equal(box.render().open, false, 'Esc closes the list as before');
  } finally { box.done(); }
});

test('without a team (one model, no room) @ searches the files as before', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const box = mentionBox({ members: async () => ({ ok: true, value: [] }), send: async () => ({ ok: true, value: {} }) });
  try {
    box.type('@'); assert.equal(box.render().open, false, 'nothing is drawn while the team is read');
    await searched(t); assert.equal(box.render().loading, true, 'the files are searched once the team is known to be empty');
    await searched(t);
    const mentions = box.render();
    assert.deepEqual([listed(mentions), mentions.searchesFiles, box.searches], [['src/a.ts', 'src/lib'], true, ['']]);
  } finally { box.done(); }
});

test('with conductor mode on and the lead alone main lists nobody, so @ searches the files until a role joins', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { createRoomSend } = require('../electron/app/room-send.cjs');
  const lead = { id: 'lead', name: '总指挥', agent: 'claude', model: 'claude-opus-5-5' };
  const scope = { project: { id: 'p1' }, terminalId: 't1', segmentId: 's', roles: [lead], leadSeat: 'lead', runs: [], conductor: true };
  const main = createRoomSend({ scope: async () => scope, record: async () => true, intervene: async () => ({}), launch: async () => ({}) });
  const room = { members: async (...args) => ({ ok: true, value: await main.members(...args) }), send: async () => ({ ok: true, value: {} }) };
  const box = mentionBox(room);
  try {
    box.type('@'); await searched(t);
    assert.equal(box.render().searchesFiles, true, 'the lead alone: the team is known to have nobody to address');
    await searched(t);
    assert.deepEqual([listed(box.render()), box.searches], [['src/a.ts', 'src/lib'], ['']], 'the files, no member');
    scope.roles = [lead, { id: 'review', name: '审查', agent: 'claude', model: 'claude-sonnet-5-5' }];
    assert.deepEqual((await main.members('p1', 't1')).map(member => member.seat), ['lead', 'review'], 'a role joined: the team is listed, the lead first');
  } finally { box.done(); }
});

test('a member picked, the lead included, becomes a mark and leaves the words; the whole team can be marked; Backspace at the start takes the last mark', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const box = mentionBox({ members: async () => ({ ok: true, value: TEAM }), send: async () => ({ ok: true, value: {} }) });
  const seats = () => box.state.targets.map(target => `${target.seat}${target.lead ? '*' : ''}`);
  try {
    box.type('please @后'); await searched(t);
    assert.equal(box.key('Enter'), true);
    assert.deepEqual([box.state.draft, seats()], ['please ', ['backend']]);
    box.type('please @总'); await searched(t); box.key('Enter');
    assert.deepEqual([box.state.draft, seats()], ['please ', ['backend', 'lead*']], 'the lead is a mark too, known as the lead');
    assert.deepEqual(box.render().addressed, { lead: true, roles: [TEAM[1]] }, 'the lead is told apart from the roles main’s room takes');
    box.type('@'); await searched(t);
    assert.deepEqual(listed(box.render()), ['@前端', '@审查', '@测试'], 'a marked lead is not listed again');
    box.type('@前'); await searched(t); box.key('Tab');
    assert.deepEqual(seats(), ['backend', 'lead*', 'frontend']);
    box.type('@测'); await searched(t);
    assert.equal(box.render().open, true); assert.equal('full' in box.render(), false, 'no limit to report');
    assert.equal(box.key('Enter'), true);
    assert.deepEqual([box.state.draft, seats()], ['', ['backend', 'lead*', 'frontend', 'test']], 'a fourth is marked like any other');
    box.type('@'); await searched(t);
    assert.deepEqual(listed(box.render()), ['@审查'], 'only the member not yet marked is left');
    box.key('Enter');
    assert.deepEqual(seats(), ['backend', 'lead*', 'frontend', 'test', 'review'], 'a fifth too: the whole team is marked');
    assert.deepEqual(box.state.errors, [], 'no limit is ever reported');
    box.type('@'); await searched(t);
    assert.deepEqual([box.render().open, listed(box.render())], [false, []], 'nobody left to pick: the list stays shut');
    box.type('hi'); box.node.selectionStart = box.node.selectionEnd = 1;
    assert.equal(box.key('Backspace'), false, 'Backspace inside the words is the box’s own');
    box.node.selectionStart = box.node.selectionEnd = 0;
    assert.equal(box.key('Backspace'), true); assert.deepEqual(seats(), ['backend', 'lead*', 'frontend', 'test']);
    box.key('Backspace'); box.key('Backspace');
    assert.deepEqual(seats(), ['backend', 'lead*']);
    assert.equal(box.key('Backspace'), true); assert.deepEqual(seats(), ['backend'], 'the lead’s mark goes the same way');
  } finally { box.done(); }
});

test('the lead’s mark is told apart from the roles, so main’s room never gets the lead’s seat', () => {
  const lead = mentionTarget({ member: TEAM[0], lead: true });
  assert.deepEqual([lead.lead, mentionTarget({ member: TEAM[1], lead: false })], [true, TEAM[1]]);
  assert.deepEqual(splitTargets([lead, TEAM[1], TEAM[2]]), { lead: true, roles: [TEAM[1], TEAM[2]] });
  assert.deepEqual(splitTargets([lead]), { lead: true, roles: [] });
  assert.deepEqual(splitTargets([TEAM[1]]), { lead: false, roles: [TEAM[1]] });
  assert.deepEqual(splitTargets([]), { lead: false, roles: [] });
});

// What the box showed is what the conversation shows: the lead's words carry "@总指挥 ", and a bubble draws that word as the lead's mark.
test('the lead’s words carry its mark as the box showed it, and a bubble reads it back as the mark; an @file word stays words', () => {
  assert.equal(leadMarked(['总指挥'], '帮我看下'), '@总指挥 帮我看下');
  assert.equal(leadMarked(['总指挥'], ''), '@总指挥', 'pictures alone carry the mark alone');
  assert.equal(leadMarked([], '帮我看下'), '帮我看下', 'unmarked, the words go as they are');
  assert.deepEqual(leadingMark('@总指挥 帮我看下', '总指挥'), { names: ['总指挥'], rest: '帮我看下' });
  assert.deepEqual(leadingMark('@总指挥', '总指挥'), { names: ['总指挥'], rest: '' });
  assert.deepEqual(leadingMark('@总指挥\n第二行', '总指挥'), { names: ['总指挥'], rest: '第二行' });
  for (const words of ['@总指挥们 好', '帮 @总指挥 看下', '@src/a.ts 看下']) {
    assert.deepEqual(leadingMark(words, '总指挥'), { names: [], rest: words }, words);
  }
  assert.deepEqual(leadingMark('@总指挥 帮我看下', null), { names: [], rest: '@总指挥 帮我看下' }, 'no team, no mark');
});

// One send to the lead and roles is one message: the lead's words carry every mark, and the bubble reads all of them back as marks.
test('the lead’s words carry the marks of every member sent with it, and a bubble reads them all back; other words stay words', () => {
  const team = ['总指挥', '测试', '后端', '测试组长'];
  assert.equal(leadMarked(['总指挥', '测试', '后端'], '目前还有遗留问题吗'), '@总指挥 @测试 @后端 目前还有遗留问题吗');
  assert.deepEqual(leadingMark('@总指挥 @测试 @后端 目前还有遗留问题吗', '总指挥', team), { names: ['总指挥', '测试', '后端'], rest: '目前还有遗留问题吗' });
  assert.deepEqual(leadingMark('@总指挥 @测试组长 看下', '总指挥', team), { names: ['总指挥', '测试组长'], rest: '看下' }, 'the whole name, not its start');
  assert.deepEqual(leadingMark('@总指挥 @测试', '总指挥', team), { names: ['总指挥', '测试'], rest: '' });
  for (const [words, names, rest] of [['@总指挥 @src/a.ts 看下', ['总指挥'], '@src/a.ts 看下'], ['@总指挥 @测试们 好', ['总指挥'], '@测试们 好'],
    ['@测试 @总指挥 好', [], '@测试 @总指挥 好'], ['@总指挥 @测试 #2 号问题', ['总指挥', '测试'], '#2 号问题']]) {
    assert.deepEqual(leadingMark(words, '总指挥', team), { names, rest }, words);
  }
});

// The team list beside the conversation asks the box of its project to mark a member (agentrix:room-mention).
test('a request from the team list: add marks once, toggle marks or unmarks, the lead as well, an unknown seat changes nothing, any number is marked, clear drops all', () => {
  const ask = (targets, action, seat) => requestedTargets(targets, TEAM, { projectId: 'p1', action, seat }).map(target => target.seat);
  assert.equal(ROOM_MENTION_EVENT, 'agentrix:room-mention');
  assert.deepEqual(ask([], 'add', 'backend'), ['backend']);
  assert.deepEqual(ask([TEAM[1]], 'add', 'backend'), ['backend']);
  assert.deepEqual(ask([TEAM[1]], 'toggle', 'backend'), []);
  assert.deepEqual(ask([TEAM[1]], 'toggle', 'frontend'), ['backend', 'frontend']);
  const marked = [TEAM[1]];
  for (const seat of ['ghost', undefined]) assert.equal(requestedTargets(marked, TEAM, { projectId: 'p1', action: 'toggle', seat }), marked, `${seat}: the same marks, unchanged`);
  const lead = requestedTargets([TEAM[1]], TEAM, { projectId: 'p1', action: 'toggle', seat: 'lead' });
  assert.deepEqual(lead.map(target => [target.seat, !!target.lead]), [['backend', false], ['lead', true]], 'the lead is marked, as the lead');
  assert.deepEqual(ask(lead, 'toggle', 'lead'), ['backend'], 'and toggled away');
  assert.deepEqual(ask(lead, 'add', 'lead'), ['backend', 'lead']);
  assert.deepEqual(ask(TEAM.slice(1, 4), 'add', 'test'), ['backend', 'frontend', 'review', 'test'], 'a fourth is marked');
  assert.deepEqual(ask(TEAM.slice(1, 5), 'add', 'lead'), ['backend', 'frontend', 'review', 'test', 'lead'], 'a fifth, the lead, too');
  assert.deepEqual(ask(TEAM.slice(1, 4), 'clear'), []);
});

test('the box takes the team list’s requests for its own project only: the words stay, nothing is sent, the box is focused, clear shows the newest', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [], box = mentionBox({ members: async () => ({ ok: true, value: TEAM }), send: async (...args) => { sent.push(args); return { ok: true, value: {} }; } });
  const ask = async detail => { window.dispatchEvent(new CustomEvent(ROOM_MENTION_EVENT, { detail })); await flush(); box.render(); };
  try {
    box.type('half a thought');
    await ask({ projectId: 'p1', action: 'add', seat: 'backend' });
    assert.deepEqual([box.state.targets.map(target => target.seat), box.state.draft, box.node.focused], [['backend'], 'half a thought', 1]);
    await ask({ projectId: 'p2', action: 'add', seat: 'frontend' });
    assert.deepEqual(box.state.targets.map(target => target.seat), ['backend'], 'another project’s box is not this one');
    for (const seat of ['frontend', 'review', 'test']) await ask({ projectId: 'p1', action: 'toggle', seat });
    await ask({ projectId: 'p1', action: 'add', seat: 'lead' });
    assert.deepEqual([box.state.targets.map(target => target.seat), box.state.errors], [['backend', 'frontend', 'review', 'test', 'lead'], []],
      'a fourth and a fifth are marked, and no limit is reported');
    await ask({ projectId: 'p1', action: 'clear' });
    assert.deepEqual([box.state.targets, box.state.draft, box.state.revealed, sent], [[], 'half a thought', 1, []]);
    box.done();
    await ask({ projectId: 'p1', action: 'add', seat: 'backend' });
    assert.deepEqual(box.state.targets, [], 'a box that is gone listens no more');
  } finally { box.done(); }
});

test('a mark cleared before the team came leaves the focus where the owner went, so the next pick goes to that box', async t => {
  let clock = 0; t.mock.method(performance, 'now', () => ++clock);
  const late = Promise.withResolvers(), reads = [late.promise];
  const a = mentionBox({ members: () => reads.shift() ?? Promise.resolve({ ok: true, value: TEAM }), send: async () => ({ ok: true, value: {} }) }, { terminalId: 'tA', draft: 'a' });
  const b = mentionBox(null, { terminalId: 'tB', draft: 'b' });
  // The box's focus is heard by the box, as the textarea's is.
  for (const box of [a, b]) box.node.focus = () => { box.node.focused++; box.render().focused(); };
  const ask = async detail => { window.dispatchEvent(new CustomEvent(ROOM_MENTION_EVENT, { detail: { projectId: 'p1', ...detail } })); await flush(); a.render(); b.render(); };
  try {
    a.render(); b.render(); a.node.focus();
    await ask({ action: 'add', seat: 'backend' }); await ask({ action: 'clear' }); b.node.focus();
    const focused = a.node.focused; late.resolve({ ok: true, value: TEAM }); await flush();
    assert.deepEqual([a.node.focused, a.state.targets], [focused, []], 'voided: no mark, and the focus stays in the other box');
    await ask({ action: 'add', seat: 'frontend' });
    assert.deepEqual([a.state.targets, b.state.targets.map(target => target.seat)], [[], ['frontend']]);
  } finally { a.done(); b.done(); }
});

test('a mark waiting for a team that never comes holds nothing once its draft is gone or its terminal closes; a draft still held takes the team that comes', async () => {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc'), { workspaceShown } = require('../src/shared/workspace-gone.ts');
  const show = ids => workspaceShown([{ id: 'p1', terminals: ids.map(id => ({ id })) }]);
  let read = () => new Promise(() => {}), gone = false, picks = 0;
  // Each pick is for a draft of its own, its id big enough to weigh (one flat string each: a padded one shares its filler).
  const marked = [], box = mentionBox({ members: () => read(), send: async () => ({ ok: true, value: {} }) }, { terminalId: 'held', hold: () => ({
    draft: `${++picks}${Buffer.alloc(60000, 'x')}`, mark: change => marked.push(change([]).map(target => target.seat)), held: () => !gone }) });
  const ask = async () => { window.dispatchEvent(new CustomEvent(ROOM_MENTION_EVENT, { detail: { projectId: 'p1', action: 'add', seat: 'backend' } })); await flush(); };
  const weigh = async letGo => {
    gc(); const before = process.memoryUsage().heapUsed;
    for (let pick = 0; pick < 300; pick++) await ask();
    letGo(); gc(); return process.memoryUsage().heapUsed - before;
  };
  show(['held']);
  try {
    box.render();
    const sent = await weigh(() => { gone = true; box.render(); });
    const team = Promise.withResolvers(); read = () => team.promise; gone = false;
    await ask(); box.render(); team.resolve({ ok: true, value: TEAM }); await flush();
    assert.deepEqual(marked, [['backend']], 'a draft moved out of the box is still held');
    read = () => new Promise(() => {});
    const closed = await weigh(() => { box.done(); show([]); });
    assert.ok(sent < 8e6 && closed < 8e6, `held ${sent} bytes after the drafts went and ${closed} after the terminal closed`);
  } finally { box.done(); }
});

test('Agentrix’s own folder is never offered to @, whether Git lists the project or its folders are walked', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-mention-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of ['.agentrix/routing.json', '.agentrix/memory/a.db', 'src/a.ts', 'docs/.agentrix/x.md']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), 'x');
  }
  const paths = async id => (await findFiles({ id, path: root, kind: 'local' }, '')).map(entry => entry.path);
  const walked = await paths(`walk-${Date.now()}`);
  assert.deepEqual(walked.filter(file => file.includes('.agentrix')), [], 'the folder walk skips it');
  assert.ok(walked.includes('src/a.ts'));
  execFileSync('git', ['init', '-q'], { cwd: root, windowsHide: true });
  const listed = await paths(`git-${Date.now()}`);
  assert.deepEqual([listed.filter(file => file.includes('.agentrix')), listed.includes('src/a.ts')], [[], true], 'a Git list that holds it leaves it out');
});

test('a main that cannot take a message to members lists no team, and a failed read says why and leaves the files', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const quiet = mentionBox({ members: async () => ({ ok: true, value: TEAM }) });
  try { quiet.type('@'); await searched(t); assert.deepEqual(listed(quiet.render()), ['src/a.ts', 'src/lib']); } finally { quiet.done(); }
  const refused = mentionBox({ members: async () => ({ ok: false, error: '读取团队失败' }), send: async () => ({ ok: true, value: {} }) });
  try {
    refused.type('@'); await searched(t); refused.render(); await searched(t);
    assert.deepEqual([listed(refused.render()), refused.state.errors], [['src/a.ts', 'src/lib'], ['读取团队失败']]);
  } finally { refused.done(); }
});

test('the list draws each member with its model’s mark and name, one status dot at the mark; the file line only while files are searched; no member is ever shown unavailable; the box’s marks show the logo and name without "@"', () => {
  const harness = hookHarness('src/features/reading/MentionPalette.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) }), './i18n': { t: fill },
    './Timeline': { AgentMark: ({ agent, model }) => React.createElement('i', { className: `mark-${agent}`, 'data-model': model }) }, './mention-tokens': tokens,
  });
  const { MentionPalette, MentionTargets } = harness.load('src/features/reading/MentionPalette.tsx');
  const mentions = () => ({ open: true, loading: false, query: 'a', selection: 1, listId: 'list', optionId: index => `list-${index}`, complete() {},
    files: [FILES[0]], items: [{ kind: 'member', member: TEAM[0], lead: true }, { kind: 'member', member: TEAM[1], lead: false }, { kind: 'member', member: TEAM[2], lead: false },
      { kind: 'file', file: FILES[0] }] });
  const html = renderToStaticMarkup(React.createElement(MentionPalette, { mentions: mentions() }));
  const options = [...html.matchAll(/<div id="list-\d"[^>]*class="([^"]+)"[^>]*>(.*?)<\/div>(?=<div id="list-|<\/div>$)/g)].map(([, kind, body]) => [kind.split(' ')[1], body.replace(/<b>|<\/b>/g, '')]);
  assert.deepEqual(options.map(([kind]) => kind), ['reading-member', 'reading-member', 'reading-member', 'reading-file']);
  const mark = (agent, model, word) => `<div class="reading-member-mark" role="img" aria-label="${word}" title="${word}"><i class="mark-${agent}" data-model="${model}"></i>`;
  assert.ok(options[1][1].startsWith(`${mark('claude', 'claude-opus-5-5', '干活中')}<i class="reading-member-dot"></i></div><span>后端</span>`), options[1][1]);
  assert.ok(options[2][1].startsWith(`${mark('codex', 'gpt-6.1-sol', '在线')}<i class="reading-member-dot"></i></div><span>前端</span>`), 'a member that does not run is online: one green dot');
  assert.match(html, new RegExp('aria-selected="true"[^>]*class="reading-command reading-member is-working"><div class="reading-member-mark"[^>]*>'
    + '<i class="mark-claude"[^>]*></i><i class="reading-member-dot"></i></div><span>后端'));
  assert.doesNotMatch(html, /role="status"/, 'a team’s list says nothing about files');
  const files = extra => renderToStaticMarkup(React.createElement(MentionPalette, { mentions: { ...mentions(), items: [], files: [], searchesFiles: true, ...extra } }));
  assert.match(files({ loading: true }), /<span>正在搜索文件…<\/span>/); assert.match(files({}), /<span>没有匹配的文件<\/span>/);
  assert.equal(renderToStaticMarkup(React.createElement(MentionPalette, { mentions: { ...mentions(), open: false } })), '');
  assert.doesNotMatch(html, /aria-disabled|最多 @/, 'no member is greyed out and no limit is told');
  // A mark in the box is the member's model logo, its bare name (no "@") and its remove button.
  const logo = ({ agent, model }) => `<i class="mark-${agent}" data-model="${model}"></i>`;
  const removed = [], marks = MentionTargets({ targets: [TEAM[2]], onRemove: seat => removed.push(seat) });
  const marksHtml = renderToStaticMarkup(marks);
  assert.ok(marksHtml.includes(`<span class="reading-mention-target">${logo(TEAM[2])}<span>前端</span><button type="button" title="不发给 前端"`), marksHtml);
  assert.match(marksHtml, /<svg data-icon="X"><\/svg><\/button><\/span>/);
  assert.doesNotMatch(marksHtml, /@前端/, 'no "@" before the name');
  marks.props.children[0].props.children[2].props.onClick(); assert.deepEqual(removed, ['frontend']);
  const leadMark = MentionTargets({ targets: [mentionTarget({ member: TEAM[0], lead: true }), TEAM[1]], onRemove: seat => removed.push(seat) });
  const leadHtml = renderToStaticMarkup(leadMark);
  assert.ok(leadHtml.includes(`<span class="reading-mention-target">${logo(TEAM[0])}<span>总指挥</span><button type="button" title="不发给 总指挥"`),
    'the lead’s mark looks like any other: its logo and name');
  assert.doesNotMatch(leadHtml, /@/);
  leadMark.props.children[0].props.children[2].props.onClick(); assert.deepEqual(removed, ['frontend', 'lead']);
});

test('a message to members is a bubble at once, takes main’s receipt per member and tells the caller of each, and a refusal takes the bubble away for the words to go back', async () => {
  let answer;
  const sent = [];
  withMain({ send: (...args) => { sent.push(args); return new Promise(resolve => { answer = resolve; }); } });
  const going = sendToRoom({ projectId: 'p1', terminalId: 'room-t', messageId: 'm1', text: 'check this', images: ['data:image/png;base64,AA'], targets: [TEAM[1], TEAM[2]] });
  assert.deepEqual(sent, [['p1', 'room-t', { messageId: 'm1', text: 'check this', images: ['data:image/png;base64,AA'], targets: [{ seat: 'backend' }, { seat: 'frontend' }] }]]);
  assert.deepEqual(roomSent('room-t').map(message => [message.messageId, message.state, message.to, message.text]), [['m1', 'sending', ['后端', '前端'], 'check this']],
    'under its id before main answers, so the room’s own record of the message can take its place');
  answer({ ok: true, value: { messageId: 'm1', deliveries: [{ target: { seat: 'backend' }, runId: 'r-b', status: 'delivered' },
    { target: { seat: 'frontend' }, runId: null, status: 'failed', reason: '会话无法恢复' }] } });
  const each = [{ name: '后端', seat: 'backend', status: 'delivered' }, { name: '前端', seat: 'frontend', status: 'failed', reason: '会话无法恢复' }];
  assert.deepEqual(await going, { error: null, deliveries: each, missed: [] }, 'the caller is told of each, not only the bubble');
  assert.deepEqual(roomSent('room-t')[0].deliveries, each);

  withMain({ send: taken([{ target: { seat: 'review' }, runId: null, status: 'failed', reason: 'not_running' }]) });
  assert.deepEqual(await sendToRoom({ projectId: 'p1', terminalId: 'room-t', text: 'again', targets: [TEAM[3]] }),
    { error: null, deliveries: [{ name: '审查', seat: 'review', status: 'failed', reason: 'not_running' }], missed: [] },
    'every member failed: the bubble stays with its reason and the words go back');
  assert.equal(roomSent('room-t').length, 2);
  withMain({ send: async () => { throw new Error('ipc closed'); } });
  assert.deepEqual(await sendToRoom({ projectId: 'p1', terminalId: 'room-t', text: 'lost', targets: [TEAM[3]] }),
    { error: 'ipc closed', deliveries: [{ name: '审查', seat: 'review', status: 'failed' }], missed: [] }, 'nobody got it');
  assert.deepEqual(roomSent('room-t').map(message => message.text), ['check this', 'again'], 'a refused message leaves no bubble');
});

// Main answers a send under the id the window gave the message; another id names the message everybody had already, so nothing new was sent.
test('a message sent again that everybody has by now leaves the first bubble alone, with main’s word on it, and nobody as failed', async () => {
  const say = status => TEAM.slice(1, 3).map(({ seat }) => ({ target: { seat }, runId: null, status })), targets = TEAM.slice(1, 3);
  const bubbles = () => roomSent('room-again').map(({ messageId, state, deliveries }) => [messageId, state, deliveries.map(({ status }) => status)]);
  const send = (messageId, answer, resendOf) => {
    withMain({ send: async () => answer }); return sendToRoom({ projectId: 'p1', terminalId: 'room-again', messageId, text: 'check this', targets, resendOf }); };
  const ok = (messageId, status) => ({ ok: true, value: { messageId, deliveries: say(status) } });
  for (const before of ['unknown', 'failed']) {
    const first = `first-${before}`, kept = bubbles(); await send(first, ok(first, before));
    const result = await send(`again-${before}`, ok(first, 'delivered'), first);
    assert.deepEqual([result.error, result.deliveries.map(({ status }) => status), result.missed], [null, ['delivered', 'delivered'], []]);
    assert.deepEqual(bubbles(), [...kept, [first, 'answered', ['delivered', 'delivered']]], before);
    assert.equal(wordsOn('room-again', `again-${before}`), undefined, 'main has no message by the new id');
  }
});

test('a message sent again names on its bubble only whom main sent it to now; who had the first one by then is told on that one alone', async () => {
  const { RoomSentEntries } = bubbleParts(), word = (seat, status, more) => ({ target: { seat }, runId: null, status, ...more });
  const drawn = () => RoomSentEntries({ messages: roomSent('room-part') }).map(node => renderToStaticMarkup(node).replace(/<[^>]+>/g, '|').replace(/\|+/g, '|'));
  const tell = (messageId, ...deliveries) => window.dispatchEvent(new CustomEvent('agentrix:room-told', { detail: { terminalId: 'room-part', messages: [{ messageId, deliveries }] } }));
  const send = (messageId, main, resendOf) => { withMain({ send: main });
    return sendToRoom({ projectId: 'p1', terminalId: 'room-part', messageId, text: '请复查', targets: TEAM.slice(1, 4), resendOf }); };
  await send('first', taken(['backend', 'frontend', 'review'].map(seat => word(seat, 'unknown'))));
  assert.deepEqual(drawn(), ['|@后端| |@前端| |@审查| 请复查|后端 送达状态未知；前端 送达状态未知；审查 送达状态未知|'], 'a send of its own names everyone');
  const result = await send('again', (...args) => {
    tell('first', word('backend', 'delivered'), word('frontend', 'delivered'), word('review', 'failed', { resentAs: 'again' }));
    return taken([word('review', 'waiting')])(...args);
  }, 'first');
  assert.deepEqual(result, { error: null, deliveries: [{ name: '审查', seat: 'review', status: 'waiting' }], missed: [] });
  const [first, again] = drawn();
  assert.match(first, /^\|@后端\| \|@前端\| \|@审查\| 请复查\|后端 已送达；前端 已送达\|/);
  assert.equal(again, '|@审查| 请复查|等审查上线|');
  tell('again', word('review', 'delivered'));
  assert.equal(drawn()[1], '|@审查| 请复查|已送达|', 'the one receipt leaves its name to the mark');
  assert.deepEqual(roomSent('room-part')[1].deliveries, [{ name: '审查', seat: 'review', status: 'delivered' }], 'and a later word still knows the member by name');
});

test('a message the lead got as well adds no bubble of its own: main records it as the lead’s too, and a member it never reached is named', async () => {
  const sent = [];
  withMain({ send: async (...args) => { sent.push(args); return { ok: true, value: { messageId: args[2].messageId, deliveries: [
    { target: { seat: 'backend' }, runId: 'r-b', status: 'delivered' }, { target: { seat: 'test' }, runId: null, status: 'failed', reason: '会话无法恢复' }] } }; } });
  const before = roomSent('room-lead').length;
  const result = await sendToRoom({ projectId: 'p1', terminalId: 'room-lead', text: '目前还有遗留问题吗', targets: [TEAM[1], TEAM[4]], withLead: true });
  const [[,, { messageId }]] = sent; assert.match(messageId, /^[0-9a-f-]{36}$/, 'every message has an id');
  assert.deepEqual(sent, [['p1', 'room-lead', { messageId, text: '目前还有遗留问题吗', images: undefined, targets: [{ seat: 'backend' }, { seat: 'test' }], withLead: true }]]);
  assert.equal(roomSent('room-lead').length, before, 'the lead’s conversation holds the one message');
  const missed = { name: '测试', seat: 'test', status: 'failed', reason: '会话无法恢复' };
  assert.deepEqual(result, { error: null, deliveries: [{ name: '后端', seat: 'backend', status: 'delivered' }, missed], missed: [missed] }, 'the member it never reached, to be named');
});

test('a message the lead got as well is kept for the lead’s bubble that names it: no bubble of its own, main’s later word and 撤回 reach it, and each member is named', async () => {
  const calls = [], waiting = seat => ({ target: { seat }, runId: null, status: 'waiting', reason: '离线' });
  withMain({ send: taken([waiting('review'), waiting('test')]), withdraw: async (...args) => { calls.push(args); return { ok: true, value: undefined }; } });
  const { DeliveryNotes, withRoomSent } = bubbleParts();
  await sendToRoom({ projectId: 'p1', terminalId: 'room-both', messageId: 'm-both', text: '都看下', targets: [TEAM[3], TEAM[4]], withLead: true, lead: 'lead-1' });
  window.dispatchEvent(new CustomEvent('agentrix:room-told', { detail: { terminalId: 'room-both', messages: [{ messageId: 'm-both',
    deliveries: [{ target: { seat: 'test' }, runId: null, status: 'delivered' }] }] } }));
  await withdrawFromRoom({ projectId: 'p1', terminalId: 'room-both', messageId: 'm-both', seat: 'review' });
  const [kept] = roomSent('room-both');
  assert.deepEqual([kept.lead, kept.deliveries.map(note => note.status), withRoomSent([], roomSent('room-both')).length, calls.length], ['lead-1', ['withdrawn', 'delivered'], 0, 1]);
  const withdrawn = [], notes = DeliveryNotes({ deliveries: Object.assign([{ name: '审查', seat: 'review', status: 'waiting' }],
    { withLead: { onWithdraw: delivery => withdrawn.push(delivery.seat) } }) });
  assert.equal(renderToStaticMarkup(React.createElement(React.Fragment, null, notes)),
    '<small role="status">等审查上线</small><div class="reading-receipt-actions"><button type="button" class="text-button">撤回给审查的留言</button></div>', 'one member, named: the lead has it too');
  notes.props.children[1].props.children[0].props.onClick();
  assert.deepEqual(withdrawn, ['review']);
});

test('the bubble says whom it went to and each receipt in the pending bubbles’ words, a member that never got it in the warning line', () => {
  const { RoomSentEntries, withRoomSent, missedWords, UserMessage } = bubbleParts();
  const html = messages => renderToStaticMarkup(React.createElement(React.Fragment, null, RoomSentEntries({ messages })));
  // A message the lead got with a role is the lead's one bubble with every mark; a role it never reached is named in words.
  assert.match(renderToStaticMarkup(React.createElement(UserMessage, { text: '@总指挥 @测试 目前还有遗留问题吗', lead: '总指挥', members: ['总指挥', '测试'] })),
    /<span class="reading-room-to"><span class="reading-room-mark">@总指挥<\/span> <span class="reading-room-mark">@测试<\/span><\/span> 目前还有遗留问题吗/);
  assert.equal(missedWords([{ name: '测试', status: 'failed', reason: '会话无法恢复' }, { name: '后端', status: 'failed' }]), '测试 未送达：会话无法恢复；后端 未送达');
  const base = { messageId: 'm', at: 1, text: 'check this', to: ['后端'], deliveries: [] };
  assert.match(html([{ ...base, state: 'sending' }]),
    new RegExp('class="reading-user reading-pending reading-room-sent is-sending"><p class="is-folded"><span class="reading-room-to">'
      + '<span class="reading-room-mark">@后端</span></span> check this</p><small role="status">发送中</small>'),
    'whom it went to is "@后端" at the start of the words, one paragraph as the box showed it');
  assert.match(html([{ ...base, state: 'answered', deliveries: [{ name: '后端', status: 'started' }] }]), /<small role="status">已启动<\/small>/);
  const mixed = html([{ ...base, to: ['后端', '前端'], state: 'answered',
    deliveries: [{ name: '后端', status: 'resumed' }, { name: '前端', status: 'failed', reason: '会话无法恢复' }] }]);
  assert.match(mixed, /<span class="reading-room-to"><span class="reading-room-mark">@后端<\/span> <span class="reading-room-mark">@前端<\/span><\/span> check this/);
  assert.doesNotMatch(mixed, /→/, 'no line of its own above the words');
  const pictures = html([{ ...base, text: '', images: ['data:image/png;base64,AAAA'], state: 'sending' }]);
  assert.match(pictures, /<p class="is-folded"><span class="reading-room-to"><span class="reading-room-mark">@后端<\/span><\/span><\/p><div class="reading-user-images">/,
    'pictures alone: the marks on their own line, then the pictures');
  assert.match(mixed, /<small role="status">后端 已接着上次的会话<\/small><div class="reading-undelivered" role="alert"><small>前端 未送达：会话无法恢复<\/small>/);
  assert.doesNotMatch(mixed, /is-undelivered/, 'one member got it: the bubble is not marked lost');
  assert.match(html([{ ...base, state: 'answered', deliveries: [{ name: '后端', status: 'failed' }] }]), /reading-room-sent is-undelivered.*<small>未送达<\/small>/);
  // The bubbles join the room's own items by time and stay while this window holds them (the room leaves its own copy out); one the history above draws is its.
  const room = [{ key: 'run-1', at: 2, node: null }];
  const sent = [{ ...base, messageId: 'm-above', at: 4 }, { ...base, messageId: 'm-new', at: 6 }];
  const inserts = withRoomSent(room, sent, new Set(['m-above']));
  assert.deepEqual(inserts.map(insert => [insert.key, insert.at]), [['run-1', 2], ['m-new', 6]]);
  assert.match(renderToStaticMarkup(inserts[1].node), /<span class="reading-room-mark">@后端<\/span>/);
  assert.deepEqual(withRoomSent(room, sent).map(insert => insert.key), ['run-1', 'm-above', 'm-new'], 'with no history above, every bubble stays');
});

test('a message kept for an offline member is waiting, not delivered: the words stay out of the box and the bubble keeps main’s reason and deadline', async () => {
  withMain({ send: taken([{ target: { seat: 'review' }, runId: null, status: 'waiting', reason: '它的命令行没装', expiresAt: 1000 }]) });
  assert.deepEqual(await sendToRoom({ projectId: 'p1', terminalId: 'room-wait', text: '上线后看下', targets: [TEAM[3]] }),
    { error: null, deliveries: roomSent('room-wait')[0].deliveries, missed: [] }, 'main keeps it: nothing is named as missed');
  assert.deepEqual(roomSent('room-wait')[0].deliveries, [{ name: '审查', seat: 'review', status: 'waiting', reason: '它的命令行没装', expiresAt: 1000 }]);
  withMain({ send: taken([{ target: { seat: 'backend' }, runId: null, status: 'queued', blockedBy: { seat: 'frontend', name: '前端' }, accessNote: 'scope_required' }]) });
  const queued = await sendToRoom({ projectId: 'p1', terminalId: 'room-wait', text: '改下接口', targets: [TEAM[1]] });
  assert.deepEqual(roomSent('room-wait')[1].deliveries, queued.deliveries);
  assert.deepEqual(queued.deliveries, [{ name: '后端', seat: 'backend', status: 'queued', blockedBy: '前端', accessNote: 'scope_required' }]);
});

test('撤回 asks main to take back the message for that member and marks it withdrawn; main’s refusal comes back as its sentence', async () => {
  const calls = [];
  withMain({ send: async () => ({ ok: true, value: { messageId: 'm-back', deliveries: [
    { target: { seat: 'review' }, runId: null, status: 'waiting', reason: '离线' }, { target: { seat: 'test' }, runId: null, status: 'waiting', reason: '离线' }] } }),
    withdraw: async (...args) => { calls.push(args); return calls.length === 1 ? { ok: true, value: undefined } : { ok: false, error: '它已经上线并读到了' }; } });
  assert.equal(canWithdraw(), true);
  await sendToRoom({ projectId: 'p1', terminalId: 'room-back', messageId: 'm-back', text: '等你', targets: [TEAM[3], TEAM[4]] });
  assert.equal(await withdrawFromRoom({ projectId: 'p1', terminalId: 'room-back', messageId: 'm-back', seat: 'review' }), null);
  assert.deepEqual(calls, [['p1', 'room-back', 'm-back', { seat: 'review' }]]);
  assert.deepEqual(roomSent('room-back')[0].deliveries.map(note => note.status), ['withdrawn', 'waiting'], 'only that member is taken back');
  assert.equal(await withdrawFromRoom({ projectId: 'p1', terminalId: 'room-back', messageId: 'm-back', seat: 'test' }), '它已经上线并读到了');
  assert.deepEqual(roomSent('room-back')[0].deliveries.map(note => note.status), ['withdrawn', 'waiting'], 'a refusal changes nothing');
  withMain({ send: async () => ({ ok: false, error: 'x' }) });
  assert.equal(canWithdraw(), false, 'a main without the call shows no 撤回');
});

test('a bubble takes the receipts main pushed later by its message id: waiting becomes started, queued starts; one main pushed nothing for keeps its own', () => {
  const base = { at: 1, text: 'x', to: ['后端'], state: 'answered' };
  const messages = [{ ...base, messageId: 'm1', deliveries: [{ name: '后端', seat: 'backend', status: 'waiting', reason: '离线' }] },
    { ...base, messageId: 'm2', deliveries: [{ name: '后端', seat: 'backend', status: 'queued', blockedBy: '前端' }] }, { ...base, messageId: 'm3', deliveries: [] }];
  const fresh = withReceipts(messages, new Map([['m1', [{ name: '后端', seat: 'backend', status: 'started' }]]]));
  assert.deepEqual(fresh.map(message => message.deliveries.map(note => note.status)), [['started'], ['queued'], []]);
  assert.equal(fresh[1], messages[1], 'an untouched bubble is the same object, so it draws nothing again');
  assert.equal(withReceipts(messages, new Map()), messages, 'with nothing pushed the list is the same');
  const note = (seat, status, more) => ({ name: seat, seat, status, ...more }), bubble = (...deliveries) => [{ ...base, messageId: 'm', deliveries }];
  const after = (held, came, answer) => withReceipts(bubble(...held), new Map([['m', came]]), answer)[0].deliveries.map(({ seat, status }) => `${seat} ${status}`);
  for (const answer of [false, true]) assert.deepEqual(after([note('a', 'unknown'), note('b', 'unknown')], [note('a', 'queued'), note('b', 'delivered')], answer),
    ['a unknown', 'b delivered'], 'an older queue notice cannot undo unknown, whether pushed or returned by the send');
  assert.deepEqual(after([note('a', 'started'), note('b', 'failed'), note('c', 'waiting')], [note('b', 'waiting'), note('a', 'queued', { blockedBy: '前端' }), note('c', 'failed')]),
    ['a started', 'b failed', 'c failed'], 'what may still go either way takes the place of no word said outright, in any order of the members');
  assert.deepEqual([after([note('a', 'failed'), note('b', 'unknown')], [note('a', 'unknown'), note('b', 'waiting')]), after([note('a', 'waiting')], [note('b', 'failed')])],
    [['a failed', 'b unknown'], ['a waiting', 'b failed']], 'nor does unknown that of a refusal; a member left out keeps its own');
  assert.deepEqual(after([note('a', 'waiting'), note('b', 'unknown'), note('c', 'started')], [note('a', 'queued', { blockedBy: 'x' }), note('b', 'delivered'), note('c', 'failed')], true),
    ['a waiting', 'b delivered', 'c started'], 'the answer to the send settles only what nothing settled yet');
});

test('the receipts say waiting for an offline member and queued behind a role in the quiet line, with 撤回 and 重新发送 only where the view gives them', () => {
  const { DeliveryNotes } = bubbleParts();
  const html = props => renderToStaticMarkup(React.createElement(DeliveryNotes, props));
  const waiting = { name: '后端', seat: 'backend', status: 'waiting', reason: '还没给它配模型' };
  const alone = html({ deliveries: [waiting] });
  assert.equal(alone, '<small role="status">等后端上线：还没给它配模型</small>', 'neutral, never the warning line, and no 撤回 without the view’s action');
  assert.match(html({ deliveries: [{ ...waiting, reason: undefined }] }), /<small role="status">等后端上线<\/small>/);
  const withdrawn = [];
  const both = DeliveryNotes({ deliveries: [waiting, { name: '测试', seat: 'test', status: 'delivered' }], onWithdraw: delivery => withdrawn.push(delivery.seat) });
  const bothHtml = renderToStaticMarkup(React.createElement(React.Fragment, null, both));
  assert.match(bothHtml, /<small role="status">等后端上线：还没给它配模型；测试 已送达<\/small><div class="reading-receipt-actions"><button type="button" class="text-button">撤回给后端的留言<\/button><\/div>/,
    'waiting names the member once, and with several the button says whose message it takes back');
  assert.doesNotMatch(bothHtml, /reading-undelivered/);
  both.props.children[1].props.children[0].props.onClick();
  assert.deepEqual(withdrawn, ['backend']);
  assert.match(html({ deliveries: [waiting], onWithdraw() {} }), /<button type="button" class="text-button">撤回<\/button>/);
  assert.equal(html({ deliveries: [{ name: '后端', status: 'queued', blockedBy: '前端' }] }), '<small role="status">排队中：前端正在改文件</small>');
  assert.equal(html({ deliveries: [{ name: '后端', status: 'queued' }] }), '<small role="status">已排队</small>', 'queued with nobody named is plain queued');
  assert.equal(html({ deliveries: [{ name: '后端', status: 'started', accessNote: 'scope_required' }] }), '<small role="status">已启动 · 这次只读：没有给它指定可改的文件范围</small>');
  assert.equal(html({ deliveries: [{ name: '后端', status: 'withdrawn' }] }), '<small role="status">已撤回</small>');
  assert.equal(html({ deliveries: [{ name: '后端', seat: 'backend', status: 'unknown' }], onResend() {} }), '<small role="status">送达状态未知</small>', 'it may have arrived: no 重新发送');
  const today = new Date(); today.setHours(0, 5, 0, 0);
  assert.equal(html({ deliveries: [{ ...waiting, expiresAt: today.getTime() }] }), '<small role="status">等后端上线：还没给它配模型 · 最晚等到 00:05</small>',
    'a time today is the time alone');
  const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1); tomorrow.setHours(18, 51);
  assert.equal(html({ deliveries: [{ ...waiting, expiresAt: tomorrow.getTime() }] }), '<small role="status">等后端上线：还没给它配模型 · 最晚等到 明天 18:51</small>',
    'a time a day away says its day, never only a time that reads as minutes away');
  const resent = [], expired = { name: '后端', seat: 'backend', status: 'failed', reason: '等了一小时还没上线' };
  const lost = DeliveryNotes({ deliveries: [expired], onResend: failed => resent.push(failed) });
  assert.equal(renderToStaticMarkup(React.createElement(React.Fragment, null, lost)),
    '<div class="reading-undelivered" role="alert"><small>未送达：等了一小时还没上线</small><button type="button" class="text-button">重新发送</button></div>');
  lost.props.children[2].props.children[1].props.onClick();
  assert.deepEqual(resent, [[expired]]);
  assert.doesNotMatch(html({ deliveries: [expired] }), /重新发送/, 'a recorded message without the view’s action has no button');
});

// What this window sent leaves a draft among the unsent ones for whoever refuses it, at once or later (draft-handoff.ts), so its bubble offers no second way;
// the room's own record of a message has 重新发送 for members no such record stands for. The room tells main's later word on each member in the
// window as it comes, for the records and the bubbles. The real room view and store on plain hooks.
test('the bubble of a message sent from here never offers 重新发送, the room’s record does only to members no send record stands for, and both say who never got it', async t => {
  stubGlobals(t, { document: { documentElement: { dataset: {}, lang: '' }, getElementById: () => null } });
  const push = [], sends = [], steps = [], failed = (seat, reason) => ({ target: { seat }, runId: null, status: 'failed', reason });
  let deliveries = [failed('backend', '会话无法恢复'), { target: { seat: 'review' }, runId: null, status: 'waiting' }];
  withMain({ onEntries: listener => { push.push(listener); return () => {}; },
    send: async (...args) => { sends.push(args[2]); return { ok: true, value: { messageId: args[2].messageId, deliveries } }; } });
  const hooks = { ...React, useEffect: run => { run(); }, useMemo: make => make(), useRef: current => ({ current }), useSyncExternalStore: (_subscribe, snapshot) => snapshot() };
  const load = rendererLoader({ react: hooks, '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './Markdown': { Markdown: ({ text }) => text },
    './Timeline': { TimelineStep: ({ children }) => { steps.push(children); return React.createElement('section', null, children); } }, './useSeatNames.ts': { useTeam: () => ({ names: new Map(), lead: 'lead' }) } },
  /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { useRoomInserts } = load('src/features/room/RoomLive.tsx'), store = load('src/features/reading/room-mentions.ts');
  const asked = [], resend = recorded => ({ recorded: new Map(recorded), send: (...args) => asked.push(args) });
  const bubbles = recorded => useRoomInserts('p1', 't1', () => {}, resend(recorded)).map(({ node }) => renderToStaticMarkup(node));
  await store.sendToRoom({ projectId: 'p1', terminalId: 't1', messageId: 'm1', text: '看下接口', targets: [TEAM[1], TEAM[3]] });
  assert.match(bubbles()[0], /后端 未送达：会话无法恢复/, 'who never got it is still said');
  assert.doesNotMatch(bubbles()[0], /重新发送/, 'the draft among the unsent ones is the one way to send it again');

  const told = [];
  window.addEventListener('agentrix:room-told', ({ detail: { messages } }) => messages.forEach(({ messageId, deliveries: each }) =>
    told.push([messageId, ...each.map(({ target, status }) => [target.seat, status])])));
  push[0]({ projectId: 'p1', terminalId: 't1', entries: [{ id: 's:room:m1', at: 1, speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: '看下接口' }],
    targets: [{ seat: 'backend' }, { seat: 'review' }], deliveries: [deliveries[0], failed('review', '等了一小时还没上线')] },
    { id: 's:room:m0', at: 1, withLead: true, speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: '都看下' }], deliveries: [failed('test', '离线')] }] });
  assert.deepEqual(told, [['m1', ['backend', 'failed'], ['review', 'failed']], ['m0', ['test', 'failed']]], 'as it comes, by main’s id, those the lead got as well included');
  assert.match(bubbles()[0], /会话无法恢复.*等了一小时还没上线/);
  assert.doesNotMatch(bubbles()[0], /重新发送/, 'one main gave up on later has the draft too');

  push[0]({ projectId: 'p1', terminalId: 't1', entries: [{ id: 's:room:old', at: 2, speaker: { kind: 'owner' }, blocks: [{ kind: 'text', text: '再看下' }],
    deliveries: [failed('backend', '会话无法恢复'), failed('review', '它的命令行没装')] }] });
  const old = recorded => bubbles(recorded).find(html => html.includes('再看下')), both = [['old', ['backend', 'review']]];
  assert.match(old(both), /它的命令行没装/); assert.doesNotMatch(old(both), /重新发送/);
  steps.length = 0; assert.match(old([['old', ['backend']]]), /重新发送/);
  steps.map(step => step.props.children.at(-1).props).find(({ onResend }) => onResend).onResend();
  assert.deepEqual(asked.map(([id, { text }, again]) => [id, text, again.map(({ seat }) => seat)]), [['old', '再看下', ['review']]], 'to those it never reached and no record stands for');
});

test('the bubbles go with their terminal when it closes, a late answer brings none back, and another terminal closing takes none', async () => {
  const { workspaceShown } = require('../src/shared/workspace-gone.ts'), show = (...ids) => workspaceShown([{ id: 'p1', terminals: ids.map(id => ({ id })) }]);
  const got = [{ target: { seat: 'review' }, runId: null, status: 'delivered' }], ok = { ok: true, value: { messageId: 'm-gone', deliveries: got } };
  const say = (terminalId, text) => sendToRoom({ projectId: 'p1', terminalId, text, targets: [TEAM[3]] }), texts = id => roomSent(id).map(message => message.text);
  let told = 0; const stop = watchRoomSent(() => { told++; });
  show('gone-a', 'gone-b', 'gone-c');
  withMain({ send: taken(got) });
  await say('gone-a', 'before'); await say('gone-b', 'kept');
  show('gone-a', 'gone-b');
  assert.deepEqual([texts('gone-a'), texts('gone-b')], [['before'], ['kept']], 'a terminal that stays in the workspace, on screen or not, keeps its bubbles');
  for (const late of [ok, { ok: false, error: 'x' }]) {
    const answer = Promise.withResolvers();
    withMain({ send: () => answer.promise });
    const going = say('gone-a', 'still out'), before = told;
    show('gone-b');
    assert.deepEqual([texts('gone-a'), texts('gone-b'), told], [[], ['kept'], before + 1], 'the views are told once');
    show('gone-a', 'gone-b');
    const empty = roomSent('gone-a');
    answer.resolve(late);
    assert.deepEqual(await going, { error: null, deliveries: [], missed: [] }, 'nothing is said of anybody, taken or refused');
    assert.deepEqual([roomSent('gone-a') === empty, told], [true, before + 1], 'what comes late changes nothing under the same id');
  }
  stop();
});

test('the @ list shows the member list’s one mark at each member’s logo: waiting, stuck, working, offline with a clock and its reason, online', () => {
  const harness = hookHarness('src/features/reading/MentionPalette.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) }), './i18n': { t: fill },
    './Timeline': { AgentMark: ({ agent }) => React.createElement('i', { className: `mark-${agent}` }) }, './mention-tokens': tokens,
  });
  const { MentionPalette } = harness.load('src/features/reading/MentionPalette.tsx');
  const running = [{ runId: 'r', title: 'API' }], offline = { state: 'offline', reason: 'ssh' };
  const team = [member('a', '甲', { awaiting: true, running, stuck: { since: 1, reason: 'silent', runId: 'r' } }),
    member('b', '乙', { running, stuck: { since: 1, reason: 'start_failed', runId: 'r' }, presence: offline }), member('c', '丙', { running, presence: offline }),
    member('d', '丁', { presence: offline }), member('e', '戊', { presence: { state: 'online' } }),
    member('f', '己', { running, waitingFor: { kind: 'resources', reason: 'memory', freePercent: 8 }, presence: { state: 'online' } })];
  const items = team.map(entry => ({ kind: 'member', member: entry, lead: false }));
  const html = renderToStaticMarkup(React.createElement(MentionPalette, { mentions: { open: true, items, files: [], selection: 0, listId: 'l', optionId: index => `l-${index}`, complete() {} } }));
  const rows = [...html.matchAll(/class="reading-command reading-member is-(\w+)"><div class="reading-member-mark" role="img" aria-label="([^"]+)"[^>]*><i class="mark-claude"><\/i>(<[^>]+>)/g)]
    .map(([, mark, word, corner]) => [mark, word, corner]);
  assert.deepEqual(rows, [['awaiting', '等你确认', '<i class="reading-member-dot">'], ['stuck', '卡住了', '<i class="reading-member-dot">'],
    ['working', '干活中', '<i class="reading-member-dot">'], ['offline', '离线 · 远程电脑连不上', '<svg data-icon="Clock">'], ['online', '在线', '<i class="reading-member-dot">'],
    ['resources', '等待系统资源（内存剩余 8%）', '<i class="reading-member-dot">']]);
  const css = readCss('src/features/reading/room-mentions.css');
  const dot = mark => css.rule(`.reading-member.is-${mark} .reading-member-dot`)?.background;
  assert.deepEqual(['working', 'awaiting', 'stuck', 'resources'].map(dot), ['var(--running)', 'var(--warning)', 'var(--danger)', 'var(--text-3)']);
  assertRule(css, '.reading-member-dot', { background: 'var(--success)' });
  assertRule(css, '.reading-member.is-offline .reading-member-mark > :first-child', { opacity: '.45' });
});

test('an @ row keeps the logo left with its whole mark at the corner and the name right after it: no label rule reaches the mark', () => {
  const harness = hookHarness('src/features/reading/MentionPalette.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => ({ className }) => React.createElement('svg', { className }) }), './i18n': { t: fill },
    './Timeline': { AgentMark: () => React.createElement('svg', { 'data-mark': '' }) }, './mention-tokens': tokens,
  });
  const { MentionPalette } = harness.load('src/features/reading/MentionPalette.tsx');
  const items = [member('a', '甲'), member('b', '乙', { presence: { state: 'offline', reason: 'ssh' } })].map(entry => ({ kind: 'member', member: entry, lead: false }));
  const html = renderToStaticMarkup(React.createElement(MentionPalette, { mentions: { open: true, items, files: [], selection: 0, listId: 'l', optionId: index => `l-${index}`, complete() {} } }));
  // Each row: the mark holding the logo and its one corner mark, then the name; nothing else, so nothing sits between them.
  const rows = [...html.matchAll(/class="reading-command reading-member is-\w+"><(\w+) class="reading-member-mark"[^>]*><svg data-mark=""><\/svg><(i|svg) class="reading-member-(dot|clock)"><\/\2><\/\1><span>([^<]+)<\/span><\/div>/g)];
  assert.deepEqual(rows.map(([, , , corner, name]) => [corner, name]), [['dot', '甲'], ['clock', '乙']]);
  const shared = readCss('src/features/reading/reading.css'), css = readCss('src/features/reading/room-mentions.css');
  // The list's label rule grows and clips each span child; the mark must not be one, or it fills the row, pushes the name right and cuts its dot.
  assertRule(shared, '.reading-command > span', { flex: '1', overflow: 'hidden' });
  assert.notEqual(rows[0][1], 'span', 'the mark is not a span the label rule reaches');
  assertRule(css, '.reading-member-mark', { position: 'relative', flex: 'none' });
  assert.equal(css.rule('.reading-member-mark')?.overflow, undefined, 'the mark never clips its corner');
  assertRule(css, '.reading-member-dot', { position: 'absolute' });
  assertRule(css, '.reading-member-mark > svg.reading-member-clock', { position: 'absolute' });
  const pushers = [...shared.declarations, ...css.declarations].filter(({ selector, property, value }) =>
    /\.reading-(member|command)(?![\w-])/.test(selector) && /^margin(-left|-inline-start)?$/.test(property) && /auto/.test(value));
  assert.deepEqual(pushers.map(({ selector }) => selector), [], 'no auto margin pushes a row part to the right');
});
