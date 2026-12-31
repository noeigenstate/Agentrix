const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { mentionToken, insertMention, mentionHighlights } = require('../src/features/reading/mention-tokens.ts');

test('mention tokens follow whitespace and stop at the caret, including empty queries', () => {
  assert.deepEqual(mentionToken('@', 1), { start: 0, end: 1, query: '' });
  assert.deepEqual(mentionToken('fix @src/ReadingView.tsx later', 12), { start: 4, end: 12, query: 'src/Rea' });
  assert.deepEqual(mentionToken('line\n@src/', 10), { start: 5, end: 10, query: 'src/' });
  assert.deepEqual(mentionToken('fix @old and @new', 17), { start: 13, end: 17, query: 'new' });
});

test('"@" opens a token after Chinese, spaces, brackets and punctuation, the nearest "@" before the caret', () => {
  assert.deepEqual(mentionToken('这个挺好，按照这个修改吧@', 13), { start: 12, end: 13, query: '' });
  assert.deepEqual(mentionToken('这个挺好，按照这个修改吧@前端', 15), { start: 12, end: 15, query: '前端' });
  assert.deepEqual(mentionToken('(@产品', 4), { start: 1, end: 4, query: '产品' });
  assert.deepEqual(mentionToken('/@src', 5), { start: 1, end: 5, query: 'src' });
  // The caret in the middle of a sentence: the token ends at the caret, the words after it stay.
  assert.deepEqual(mentionToken('请@前 看一下', 3), { start: 1, end: 3, query: '前' });
  assert.deepEqual(mentionToken('ask@前端@', 7), { start: 6, end: 7, query: '' });
  assert.deepEqual(mentionToken('看@"my docs/', 11), { start: 1, end: 11, query: 'my docs/' });
});

test('"@" after a Latin letter, a digit or . _ % + - is part of an address or a version and opens nothing', () => {
  for (const draft of ['hello@前端', 'react@18', 'bob@example.com', 'é@src', 'a.@b', 'a_@b', '50%@b', 'c++@b', 'a-@b', 'a@b@c', 'x@"my docs/']) {
    assert.equal(mentionToken(draft, draft.length), null, draft);
  }
});

test('mentions reject finished words, closed quotes, selections and a caret before the token', () => {
  for (const draft of ['a@b.com 你好', 'fix @src/ after', '@src/a b', '@"complete"', 'plain text', '修改吧@前端 ']) {
    assert.equal(mentionToken(draft, draft.length), null, draft);
  }
  assert.equal(mentionToken('@src', 2, 4), null);
  assert.equal(mentionToken('fix @src', 3), null);
  assert.equal(mentionToken('@src', 20), null);
});

test('file insertion quotes spaces, adds a space and preserves the surrounding draft', () => {
  const draft = 'fix @src/Re later', token = mentionToken(draft, 11);
  assert.deepEqual(insertMention(draft, token, { path: 'src/ReadingView.tsx', kind: 'file' }), { draft: 'fix @src/ReadingView.tsx  later', caret: 25 });
  assert.deepEqual(insertMention('@中文', mentionToken('@中文', 3), { path: 'docs/中文 file.md', kind: 'file' }), { draft: '@"docs/中文 file.md" ', caret: 19 });
  const glued = '改吧@sr看', at = mentionToken(glued, 5);
  assert.deepEqual(insertMention(glued, at, { path: 'src/a.ts', kind: 'file' }), { draft: '改吧@src/a.ts 看', caret: 12 });
});

test('a folder whose path holds "@" is quoted, so the nearest-"@" rule keeps it one token', () => {
  const first = insertMention('看@node', mentionToken('看@node', 6), { path: 'node_modules/@types', kind: 'dir' });
  assert.deepEqual(first, { draft: '看@"node_modules/@types/"', caret: 23 });
  assert.deepEqual(mentionToken(first.draft, first.caret), { start: 1, end: 24, query: 'node_modules/@types/' });
});

test('directory insertion keeps a token open and quotes can be continued into a file', () => {
  const first = insertMention('fix @s', mentionToken('fix @s', 6), { path: 'src', kind: 'dir' });
  assert.deepEqual(first, { draft: 'fix @src/', caret: 9 });
  assert.deepEqual(mentionToken(first.draft, first.caret), { start: 4, end: 9, query: 'src/' });
  const quoted = insertMention('@docs', mentionToken('@docs', 5), { path: 'my docs', kind: 'dir' });
  assert.deepEqual(quoted, { draft: '@"my docs/"', caret: 10 });
  const token = mentionToken(quoted.draft, quoted.caret);
  assert.deepEqual(token, { start: 0, end: 11, query: 'my docs/' });
  assert.deepEqual(insertMention(quoted.draft, token, { path: 'my docs/read me.md', kind: 'file' }), { draft: '@"my docs/read me.md" ', caret: 22 });
});

test('highlights prefer a basename match and otherwise mark path matches or subsequences', () => {
  assert.deepEqual(mentionHighlights('read/ReadingView.tsx', 'REA'), [5, 6, 7]);
  assert.deepEqual(mentionHighlights('src/ReadingView.tsx', 'src/Re'), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(mentionHighlights('src/ReadingView.tsx', 'sRV'), [0, 1, 11]);
  assert.deepEqual(mentionHighlights('src/ReadingView.tsx', ''), []);
  assert.deepEqual(mentionHighlights('src/ReadingView.tsx', 'zzz'), []);
  assert.deepEqual(mentionHighlights('🌸/notes.ts', '🌸nt'), [0, 1, 3, 5]);
});

// ---- the list and the marks while main is slow: the real hook over a main whose answers the test gives ----
const member = (seat, name) => ({ seat, name, model: null, agent: 'claude', running: [], lastRunId: null, billing: 'subscription' });
const TEAM = [member('lead', '总指挥'), member('backend', '后端')], file = path => ({ path, kind: 'file' });
const flush = async () => { for (let turn = 0; turn < 12; turn++) await null; };
function slowBox(t, { team = true } = {}) {
  const views = []; t.after(() => views.forEach(view => view.dispose()));
  const reads = [], searches = [], idle = [], node = { selectionStart: 0, selectionEnd: 0, focused: 0, focus() { node.focused++; }, setSelectionRange() {} };
  const ask = list => (...args) => { const answer = Promise.withResolvers(); list.push({ args, answer: async value => { answer.resolve(value); await flush(); } }); return answer.promise; };
  stubGlobals(t, { requestIdleCallback: run => idle.push(run), cancelIdleCallback() {},
    window: Object.assign(new EventTarget(), { agentrix: { findFiles: ask(searches), ...(team && { room: { members: ask(reads), send() {} } }) } }) });
  const state = { draft: '', targets: [], errors: [] }, open = () => {
    const harness = hookHarness('src/features/reading/useMentions.ts', { './i18n': { t: text => text }, './workspace-gone.ts': gone, './mention-tokens': require('../src/features/reading/mention-tokens.ts') });
    const render = () => harness.render('useMentions', { projectId: 'p1', terminalId: 't1', draft: state.draft, input: { current: node }, disabled: false, edit: value => { state.draft = value; },
      onError: message => state.errors.push(message), targets: state.targets, onTargets: list => { state.targets = list; },
      holdTargets: () => ({ draft: 'box', mark: change => { state.targets = [...change(state.targets)]; }, held: () => true }) }).result;
    views.push(harness);
    const press = key => render().keys({ key, nativeEvent: {}, preventDefault() {} });
    return { render, type(value) { state.draft = value; node.selectionStart = node.selectionEnd = value.length; render(); return render(); },
      press, enter: () => press('Enter') };
  };
  const gone = { onWorkspaceGone() {}, terminalGone: () => false };
  const mark = async (action, seat) => { window.dispatchEvent(new CustomEvent('agentrix:room-mention', { detail: { projectId: 'p1', action, seat } })); await flush(); };
  return { ...open(), open, reads, searches, idle, node, state, mark, seats: () => state.targets.map(target => target.seat) };
}
const paths = mentions => mentions.files.map(({ path }) => path);

test('the file list is searched at the first key, one search at a time, and keeps what it shows until the next answer: narrowed, or whole and not to be picked', async t => {
  const box = slowBox(t, { team: false });
  assert.equal(box.type('@').loading, true);
  assert.deepEqual(box.searches.map(({ args }) => args), [['p1', '']], 'no key waits for a timer');
  await box.searches[0].answer({ ok: true, value: [file('src/a.ts'), file('src/file-01.ts')] });
  const narrowed = box.type('@fi'); box.type('@fil');
  assert.deepEqual([paths(narrowed), narrowed.loading], [['src/file-01.ts'], true], 'the rows that still match stay');
  const kept = box.type('@zz');
  assert.deepEqual([paths(kept), kept.loading], [['src/a.ts', 'src/file-01.ts'], true], 'nothing matches yet: the old rows stay, never an empty list');
  for (const key of ['Enter', 'Tab', 'ArrowDown', 'ArrowUp']) assert.equal(box.press(key), false, `${key} is the box's: no row is what the words ask for`);
  assert.equal(box.searches.length, 2, 'what was typed meanwhile waits for the search in hand');
  await box.searches[1].answer({ ok: true, value: [file('src/file-01.ts')] }); box.render();
  assert.deepEqual(box.searches.map(({ args }) => args[1]), ['', 'fi', 'zz'], 'then the latest words alone are searched');
  await box.searches[2].answer({ ok: true, value: [] });
  const none = box.render(); assert.deepEqual([paths(none), none.loading], [[], false]);
  assert.deepEqual(['Enter', 'Tab', 'ArrowDown', 'Escape'].map(key => box.press(key)), [false, false, false, true], 'a list without rows takes only Esc');
});

test('an answer that comes under the row in hand keeps that row, wherever it now stands', async t => {
  const box = slowBox(t, { team: false }); box.type('@');
  await box.searches[0].answer({ ok: true, value: [file('a.ts'), file('ab.ts'), file('b.ts')] }); box.type('@a');
  box.render().keys({ key: 'ArrowDown', nativeEvent: {}, preventDefault() {} });
  await box.searches[1].answer({ ok: true, value: [file('x-a.ts'), file('a.ts'), file('ab.ts')] });
  assert.equal(box.render().selection, 2); box.enter(); assert.equal(box.state.draft, '@ab.ts ');
});

test('the team is read ahead in an idle moment, and the list opens with it at once and reads it again', async t => {
  const box = slowBox(t); box.render();
  assert.equal(box.reads.length, 0); box.idle.shift()(); await flush();
  await box.reads[0].answer({ ok: true, value: TEAM });
  assert.deepEqual(box.type('@').items.map(({ member }) => member.name), ['总指挥', '后端']);
  assert.equal(box.reads.length, 2, 'and is asked for again');
  await box.reads[1].answer({ ok: true, value: TEAM.slice(0, 1) });
  assert.deepEqual(box.render().items.map(({ member }) => member.name), ['总指挥']);
});

test('the member list’s @ marks at once by the team as last told; a mark main does not bear out is taken back with the reason, and one taken away needs no answer', async t => {
  const box = slowBox(t); box.render(); box.idle.shift()(); await flush(); await box.reads[0].answer({ ok: true, value: TEAM });
  await box.mark('toggle', 'backend');
  assert.deepEqual([box.seats(), box.node.focused, box.reads.length], [['backend'], 1, 2], 'marked and the box focused before main answers');
  await box.reads[1].answer({ ok: true, value: TEAM }); assert.deepEqual([box.seats(), box.node.focused, box.state.errors], [['backend'], 1, []]);
  await box.mark('toggle', 'backend'); assert.deepEqual([box.seats(), box.reads.length], [[], 2]);
  await box.mark('add', 'backend'); await box.reads[2].answer({ ok: true, value: TEAM.slice(0, 1) });
  assert.deepEqual([box.seats(), box.state.errors], [[], ['{name} 已从团队移除或停用，已取消 @。']]);
  await box.mark('add', 'lead'); await box.reads[3].answer({ ok: false, error: 'offline' });
  assert.deepEqual([box.seats(), box.state.errors.at(-1)], [[], 'offline']);
});

test('the Orchestrator’s card (clear) puts the focus in the message box, also when there is nothing to clear', async t => {
  const box = slowBox(t); box.render(); await box.mark('clear'); await box.mark('clear');
  assert.equal(box.node.focused, 2);
});

const { anotherConversation } = require('../src/shared/room-types.ts');
const GONE = '{name} 已从团队移除或停用，已取消 @。', names = mentions => mentions.items.map(({ member }) => member.name);

test('only the newest read of the team is kept, whichever answers last, a refusal too; another conversation begins with none and takes no answer of the one before', async t => {
  const box = slowBox(t); box.render(); box.idle.shift()(); box.type('@');
  await box.reads[1].answer({ ok: true, value: TEAM }); assert.deepEqual(names(box.render()), ['总指挥', '后端']);
  await box.reads[0].answer({ ok: false, error: 'late' });
  assert.deepEqual([names(box.render()), box.state.errors], [['总指挥', '后端'], []]);
  box.type(''); box.type('@'); anotherConversation('t1');
  assert.deepEqual(names(box.render()), [], 'the team of the conversation left is not offered');
  await box.reads[2].answer({ ok: true, value: TEAM }); assert.deepEqual(names(box.render()), []);
  await box.reads[3].answer({ ok: true, value: TEAM.slice(0, 1) }); assert.deepEqual(names(box.render()), ['总指挥']);
});

test('a mark main bears out is made anew from its answer: the name, the lead, the model and the CLI; one overtaken by a newer read goes by that one', async t => {
  const box = slowBox(t); box.render(); box.idle.shift()(); await box.reads[0].answer({ ok: true, value: TEAM });
  const now = { ...TEAM[1], name: '服务端', model: 'gpt-6.2-sol', agent: 'codex' };
  await box.mark('add', 'backend'); await box.reads[1].answer({ ok: true, value: [now, TEAM[0]] });
  assert.deepEqual(box.state.targets, [{ ...now, lead: true }]);
  box.state.targets = []; await box.mark('add', 'backend'); await box.mark('add', 'lead');
  await box.reads[2].answer({ ok: true, value: TEAM.slice(0, 1) }); assert.deepEqual(box.seats(), ['backend', 'lead'], 'the older answer decides nothing');
  await box.reads[3].answer({ ok: true, value: TEAM }); assert.deepEqual([box.state.targets, box.state.errors], [[TEAM[1], { ...TEAM[0], lead: true }], []]);
});

test('a member picked from the list as last told is checked by the read of that list: gone, it is taken back with the reason; until then the mark is unproven', async t => {
  const box = slowBox(t); box.render(); box.idle.shift()(); await box.reads[0].answer({ ok: true, value: TEAM });
  const proof = () => box.render().proving('box', box.state.targets);
  box.type('@后'); box.enter(); assert.deepEqual([box.seats(), box.reads.length], [['backend'], 2], 'marked at once, by no read of its own');
  const waiting = proof(); assert.ok(waiting);
  await box.reads[1].answer({ ok: true, value: TEAM.slice(0, 1) });
  assert.deepEqual([box.seats(), box.state.errors, await waiting, proof()], [[], [GONE], false, null]);
});
