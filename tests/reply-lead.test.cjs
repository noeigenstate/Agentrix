const { test } = require('node:test');
const assert = require('node:assert/strict');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { roundFacts, latestResult } = require('../src/features/reading/result-round.ts');
const { leadText, placeLead, endedReplies } = require('../src/features/reading/reply-lead.ts');

const NONE = { passed: 0, failed: 0, files: 0 };
const counts = ({ checks, ...rest }) => rest;
const user = (id, patch = {}) => ({ id, role: 'user', at: 1, text: id, ...patch });
const says = (id, text = '修好了。第二句。第三句。', patch = {}) => ({ id, role: 'assistant', at: 1, text, ...patch });
const step = (id, tool) => ({ id, role: 'tool', at: 1, tool: { kind: 'command', tool: 'command', target: 'npm test', detail: '', done: true, failed: false, ...tool } });
const check = (id, target, patch = {}) => step(id, { phrase: '运行测试', target, ...patch });

test('a reply leads with its first sentence when two more follow it, or a list, code, a table or a heading; one or two sentences alone do not', () => {
  assert.equal(leadText('修好了。原因是锁。改了两处。'), '修好了。\n\n原因是锁。改了两处。');
  assert.equal(leadText('\r\n修好了。\r\n原因是锁。\r\n改了两处。'), '修好了。\n\n原因是锁。\n改了两处。');
  assert.equal(leadText('**Done.** Tests pass. Nothing else changed.'), '**Done.**\n\nTests pass. Nothing else changed.');
  for (const more of ['- 一条', '```js\na\n```', '| a | b |\n|---|---|\n| 1 | 2 |', '## 原因']) assert.equal(leadText(`修好了。\n\n${more}`), `修好了。\n\n${more}`);
  for (const short of ['', '修好了。', '修好了。还有一句。', '修好了。\n\n还有一句', '修好了。\n\n---', 'One sentence only, wrapped\nover two lines.']) assert.equal(leadText(short), null, short);
});

test('nothing leads where the opening is no plain paragraph, is too long, or would leave a line that reads as another block', () => {
  const more = '\n\n第二句。第三句。';
  for (const first of ['# 标题', '- 一条', '> 引用', '```\ncode\n```', '| a | b |\n|---|---|', '$$\nx\n$$', '标题\n---']) assert.equal(leadText(first + more), null, first);
  assert.equal(leadText(`${'很'.repeat(41)}。${more}`), null);
  assert.equal(leadText(`${'很'.repeat(39)}。${more}`), `${'很'.repeat(39)}。${more}`);
  for (const opening of ['审查通过：', '界面保持现状，没有改动；', 'Review passed: ']) assert.equal(leadText(`${opening}${'很'.repeat(41)}。${more}`), null, `never cut after ${opening}`);
  assert.equal(leadText('改好了。1. 第一处。2. 第二处。'), null);
});

test('a check run again counts once, by its last run; an unconfirmed or running one is neither; files count once', () => {
  const again = roundFacts([check('1', 'npm test', { failed: true }), check('2', 'npm test'), check('3', 'tsc', { phrase: '检查类型' })]);
  assert.deepEqual(again, { ...NONE, passed: 2, checks: [{ id: '2', phrase: '运行测试', target: 'npm test', done: true, failed: false },
    { id: '3', phrase: '检查类型', target: 'tsc', done: true, failed: false }] }, 'each check once, by its last run');
  assert.deepEqual(counts(roundFacts([check('1', 'npm test'), check('2', 'npm test', { failed: true })])), { ...NONE, failed: 1 });
  const unsure = roundFacts([check('1', 'npm test'), check('2', 'npm test', { unconfirmed: true }), check('3', 'jest', { done: false }), step('4', { phrase: '查看改动' })]);
  assert.deepEqual([counts(unsure), unsure.checks.map(({ id, unconfirmed }) => [id, unconfirmed])], [NONE, [['2', true], ['3', true]]]);
  const edit = (id, written, patch) => step(id, { kind: 'edit', written, ...patch });
  assert.deepEqual(counts(roundFacts([edit('1', ['a', 'b']), edit('2', ['a']), edit('3', ['c'], { failed: true })])), { ...NONE, files: 2 });
  assert.deepEqual(counts(roundFacts([says('a', '3 项检查通过，改了 4 个文件')])), NONE, 'never from the words');
  const result = entries => latestResult([user('u'), ...entries], { idle: true, interrupted: false }), edited = edit('0', ['a']);
  assert.deepEqual([result([edited, says('a')]).answered, result([says('a'), edited]).answered, result([edited, says('a', 'x', { omitted: true })]).answered], [true, undefined, undefined],
    'only a round that closed on its answer needs no list of its own');
});

test('every ended round gives the answer it closed on with its own facts; the newest only once it is over', () => {
  const entries = [user('u1'), says('p1'), check('t1', 'npm test'), says('a1'), user('u2'), says('p2'), step('t2', { kind: 'edit', written: ['x'] }), says('a2')];
  const read = replies => [...replies].map(([id, facts]) => [id, counts(facts)]);
  assert.deepEqual(read(endedReplies(entries, false)), [['a1', { ...NONE, passed: 1 }]]);
  const known = endedReplies(entries, true);
  assert.deepEqual(read(known), [['a1', { ...NONE, passed: 1 }], ['a2', { ...NONE, files: 1 }]]);
  assert.equal(endedReplies([...entries, user('u3')], false, known).get('a2'), known.get('a2'), 'an unchanged answer keeps its facts');
  const rerun = entries.map(entry => entry.id === 't1' ? check('t1', 'npm test -- x') : entry);
  assert.notEqual(endedReplies(rerun, true, known).get('a1'), known.get('a1'), 'the same counts of another check are other facts');
  assert.deepEqual([...endedReplies([...entries, says('n', '已压缩', { notice: true }), user('q', { queued: true })], true).keys()], ['a1', 'a2']);
  assert.deepEqual([...endedReplies([user('u1'), says('p1'), check('t1', 'npm test'), user('u2')], false)], [], 'words before a last step are no answer');
  assert.deepEqual(read(endedReplies([check('t0', 'npm test'), says('a0'), user('u1')], false)), [['a0', NONE]], 'a round cut off at a page counts nothing');
});

// A few lines of a page: what placeLead asks of a reply.
function page() {
  const make = (tag, name = '') => {
    const names = new Set(name ? [name] : []), node = { tag, children: [], textContent: '', parent: null,
      classList: { add: (...values) => values.forEach(value => names.add(value)),
        remove: (...values) => values.forEach(value => names.delete(value)), get length() { return names.size; } }, removeAttribute() { names.clear(); },
      get className() { return [...names].join(' '); }, set className(value) { names.clear(); for (const part of value.split(' ')) names.add(part); },
      append(child) { child.parent = node; node.children.push(child); }, remove() { node.parent.children.splice(node.parent.children.indexOf(node), 1); },
      after(next) { next.parent = node.parent; node.parent.children.splice(node.parent.children.indexOf(node) + 1, 0, next); },
      querySelector: selector => node.querySelectorAll(selector)[0] ?? null,
      querySelectorAll: selector => node.children.filter(child => selector[0] === '.' ? child.className.split(' ').includes(selector.slice(1)) : child.tag === selector) };
    return node;
  };
  const reply = make('div');
  for (const tag of ['p', 'p']) reply.append(make(tag));
  return { reply, make, read: () => reply.children.map(child => [child.tag, child.className]) };
}
test('the first paragraph is marked with the caller’s row right under it; again gives the same, none gives no row, and undefined takes both away', () => {
  const { reply, make, read } = page(), bare = read(), row = make('div', 'reading-proof');
  placeLead(reply, row);
  const led = read();
  assert.deepEqual(led, [['p', 'reading-lead has-facts'], ['div', 'reading-proof'], ['p', '']]);
  placeLead(reply, row); assert.deepEqual([read(), reply.children[1]], [led, row]);
  placeLead(reply, null); assert.deepEqual(read(), [['p', 'reading-lead'], ['p', '']]);
  placeLead(reply, undefined); assert.deepEqual(read(), bare);
});

// The feed on its real grouping and rounds; what each drawn reply hands to Markdown.
function feed(t, words = text => text) {
  const none = () => null, Markdown = () => null;
  let decorations = null;
  const view = conversationView({
    './i18n': { t: (text, values = {}) => words(text).replace(/\{(\w+)\}/g, (_, key) => values[key]) }, './Markdown': { Markdown },
    './useVisibleTail': require('../src/features/reading/useVisibleTail.ts'), './result-round': require('../src/features/reading/result-round.ts'),
    './reply-links.ts': { generatedCopies: () => new Map() }, './useReadingPaths': { useReadingPaths: () => ({ ref: { current: null } }) },
    './ReplyQuote': { quotedAsks: () => [], ReplyQuote: none }, './Timeline': { TimelineStep: none, AgentTurnItem: none, AgentMark: none, stepTime: () => '' },
    './FileCards': { FileCards: none, previewable: () => false }, './user-speaker.ts': { leadName: () => null, memberNames: () => [], userSpeaker: () => ({}) },
  }, { useContext: () => decorations, useMemo: run => run() });
  t.after(() => view.dispose());
  return (entries, { live = false, running = live, main = true, ...props } = {}) => {
    decorations = main ? { start: 0, status: running ? '…' : null, running, beforeResult: null, afterResult: null } : null;
    const tree = view.render('ConversationFeed', { entries, agent: 'claude', projectId: 'p', live, onError() {}, ...props }).result;
    const turns = elements(tree).filter(node => node.props?.turn), replies = turns.flatMap(node => elements(node.type.type(node.props))).filter(node => node.props?.entry && node.props.agent);
    return replies.map(({ type, props: given }) => {
      const { lead, growing } = elements(type.type(given)).find(node => node.type === Markdown).props;
      return [given.entry.id, lead ? counts(lead.props.facts) : lead, growing, given.progress];
    });
  };
}
const round = [user('u1'), says('p1'), check('t1', 'npm test'), check('t2', 'tsc', { failed: true }), step('t3', { kind: 'edit', written: ['x', 'y'] }), says('a1')];
const TAGS = { passed: 1, failed: 1, files: 2 };

test('only the answer of the lead’s ended round is given tags: not words on the way, a running round, a split or a role’s words', t => {
  const draw = feed(t);
  assert.deepEqual(draw(round, { live: true }), [['p1', undefined, false, true], ['a1', undefined, true, true]]);
  assert.deepEqual(draw(round), [['p1', undefined, false, true], ['a1', TAGS, false, false]]);
  assert.deepEqual(draw([...round, user('u2'), says('a2')], { live: true }).map(([, tags]) => tags), [undefined, TAGS, undefined], 'an earlier round keeps its own');
  assert.deepEqual(draw(round, { main: false }).map(([, tags]) => tags), [undefined, undefined]);
  assert.deepEqual(draw(round, { role: '前端' }).map(([, tags]) => tags), [undefined, undefined]);
});

test('an ended answer stays as it is while the next message is on its way, and is one on the way again only when its round goes on', t => {
  const draw = feed(t), ended = draw(round);
  assert.deepEqual(draw(round, { live: true, running: false }), ended);
  assert.deepEqual(draw(round, { live: true }), ended);
  assert.deepEqual(draw([...round, check('t4', 'npm test')], { live: true }).at(-1), ['a1', undefined, false, true]);
});

test('the tags are said in the window’s language; those of the checks open one list of each check’s last run, a file’s tag opens nothing', () => {
  const React = require('react'), { renderToStaticMarkup } = require('react-dom/server'), en = require('../electron/locales/en.json');
  const card = words => rendererLoader({ './i18n': { t: (text, values = {}) => (words[text] ?? text).replace(/\{(\w+)\}/g, (_, key) => values[key]) }, './PathText': { PathText: ({ text }) => text },
    './result-round': require('../src/features/reading/result-round.ts'),
    './file-popup': {}, './Timeline': {}, './useNow.ts': {}, './owner-mention.ts': {}, './role-steps.ts': {}, './pending-prompts.ts': {}, './message-menu.ts': {}, './markdown-escape': {},
    '@phosphor-icons/react': new Proxy({}, { get: (_, name) => name === '__esModule' ? false : () => null }) })('src/features/reading/ResultCard.tsx').ReplyFacts;
  const draw = (words, open, facts = roundFacts(round)) => renderToStaticMarkup(React.createElement(card(words), { facts, open, onToggle() {} }));
  const tags = html => [...html.matchAll(/<(button|span)[^>]*class="soft-tag is-(\w+)"(?: aria-expanded="(\w+)")?[^>]*>([^<]*)</g)].map(found => found.slice(1));
  assert.deepEqual(tags(draw({}, false)), [['button', 'done', 'false', '1 项检查通过'], ['button', 'failed', 'false', '1 项检查没通过'], ['span', 'plain', undefined, '改了 2 个文件']]);
  assert.deepEqual(tags(draw(en, true)).map(([, , open, text]) => [open, text]), [['true', 'Checks passed: 1'], ['true', 'Checks failed: 1'], [undefined, 'Files edited: 2']]);
  assert.doesNotMatch(draw({}, false), /<li|aria-controls/);
  const open = draw({}, true), id = /aria-controls="([^"]+)"/.exec(open)[1];
  assert.ok(open.includes(`<div id="${id}" class="result-evidence">`)); assert.deepEqual(open.match(/<li class="[^"]*"/g), ['<li class="is-passed"', '<li class="is-failed"']);
  assert.doesNotMatch(draw({}, true, roundFacts(round.slice(4))), /<button|<li/, 'without checks there is nothing to open');
});

test('the conclusion, its tags and the words stand 8, 24 and without tags 12 apart; the tags and their list are never part of a selection', () => {
  const css = readCss('src/features/reading/reply-lead.css');
  assertRule(css, '.reading-markdown > .reading-lead', { 'margin-bottom': 'var(--space-3)' });
  assertRule(css, '.reading-markdown > .reading-lead.has-facts', { 'margin-bottom': 'var(--space-2)' });
  assertRule(css, '.reading-markdown > .reading-proof', { margin: '0 0 var(--space-6)' });
  assertRule(css, '.reading-proof', { 'user-select': 'none' });
  assertRule(css, '.reading-proof .result-list [data-reading-path]', { 'user-select': 'none' });
  assertRule(css, '.reading-facts > button::after', { inset: '-5px 0' });
});
