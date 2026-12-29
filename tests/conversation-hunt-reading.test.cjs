const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { splitAnswer } = require('../src/features/reading/answer-parts.ts');
const { withQuote } = require('../src/features/reading/message-quote.ts');

const ask = (id, text) => ({ id, text, at: 1, inserted: false });
const read = (text, ...said) => splitAnswer(text, said.map((words, index) => ask(`q${index + 1}`, words))).map(part => [part.ask?.id ?? null, part.text]);

test('a quote whose symbols tell two messages apart points to the one it words exactly, and never to the other when that one is quoted already', () => {
  assert.deepEqual(read('> 当 x < 1\n\n好。', '当 x > 1', '当 x < 1'), [['q2', '好。']]);
  assert.deepEqual(read('> Explain C#\n\nA.\n\n> Explain C++\n\nB.', 'Explain C++', 'Explain C#'), [['q2', 'A.'], ['q1', 'B.']]);
  assert.deepEqual(read('> Explain C#\n\nA.', 'Explain C++', 'Explain C# generics, please'), [['q2', 'A.']], 'its exact beginning comes before a loose whole');
  assert.deepEqual(read('> Explain C#\n\nA.\n\n> Explain C#\n\nB.', 'Explain C++', 'Explain C#'), [['q2', 'A.\n\n> Explain C#\n\nB.']]);
});

test('a loose quote is read as before where one message has its words, and stays as the agent wrote it where several do', () => {
  assert.deepEqual(read('> 当 x ≥ 1\n\n好。', '当 x > 1', '当 x < 1'), [[null, '> 当 x ≥ 1\n\n好。']]);
  assert.deepEqual(read('> “npm test” 是什么?\n\n好。', '别的', '`npm test` 是什么？'), [['q2', '好。']]);
  assert.deepEqual(read('> 继续\n\n好。', '继续画图', '继续。'), [['q2', '好。']], 'a full stop left out is no other wording');
  assert.deepEqual(read('> 继续画图！\n\n好。', '继续画图', '继续画图'), [['q1', '好。']], 'the same words twice are not ambiguous');
});

// The feed on its real grouping: the keys its turns are mounted under, and the props each was given.
function feed(t, decorations = {}) {
  const none = () => null, shown = { start: 0, status: null, running: false, beforeResult: null, afterResult: null };
  const view = conversationView({
    './useVisibleTail': require('../src/features/reading/useVisibleTail.ts'), './result-round': require('../src/features/reading/result-round.ts'),
    './reply-links.ts': { generatedCopies: () => new Map(), replyLinkPath: none }, './useReadingPaths': { useReadingPaths: () => ({ ref: { current: null } }) },
    './ReplyQuote': { quotedAsks: () => [], ReplyQuote: none }, './Timeline': { TimelineStep: none, AgentTurnItem: none, AgentMark: none, stepTime: () => '' },
    './ResultCard': { RunningStatus: none, ReplyFacts: none }, './FileCards': { FileCards: none, previewable: () => false },
    './user-speaker.ts': { leadName: none, memberNames: () => [], userSpeaker: () => ({}) },
  }, { useContext: () => Object.assign(shown, decorations) });
  t.after(() => view.dispose());
  return (entries, start = 0) => {
    decorations.start = start;
    const { result } = view.render('ConversationFeed', { entries, agent: 'codex', projectId: 'p', live: false, onError() {} });
    return elements(result).filter(node => node.props?.turn).map(node => ({ key: node.key.replace(/^.*\$/, ''), turn: node.props.turn,
      same: before => node.type.compare(before.props, node.props), props: node.props }));
  };
}
const user = id => ({ id, role: 'user', at: 1, text: id });
const says = (id, patch = {}) => ({ id, role: 'assistant', at: Number(id.slice(1)), text: id, ...patch });
const keys = turns => turns.map(turn => turn.key);

test('a page put before a turn cut by it keeps the turn mounted, as do a second page and the words that come after', t => {
  const draw = feed(t), a = Array.from({ length: 12 }, (_, index) => says(`a${index + 1}`)), after = [user('u2'), says('b1')];
  assert.deepEqual(keys(draw([...a.slice(7), ...after])), ['a8', 'b1']);
  assert.deepEqual(keys(draw([...a.slice(3), ...after])), ['a8', 'b1']);
  assert.deepEqual(keys(draw([says('a4'), ...a.slice(4), ...after, user('u3'), says('c1')])), ['a8', 'b1', 'c1'], 'also when its first record is made anew');
  const whole = [user('u1'), ...a, ...after, user('u3'), says('c1')], last = draw(whole);
  assert.deepEqual(keys(last), ['a8', 'b1', 'c1']);
  const grown = draw([...whole.slice(0, -1), says('c1', { text: 'more' })]);
  assert.deepEqual(grown.map((turn, index) => turn.same(last[index])), [true, true, false], 'a growing reply draws no finished turn again');
  assert.deepEqual(keys(draw([user('x1'), says('x2')])), ['x2'], 'another conversation keeps nothing of it');
});

test('a page that brings one of Agentrix’s own lines into the turn still keeps the words after it mounted, each under a key of its own', t => {
  const draw = feed(t), rest = [says('a4'), says('a5')], page = [says('a1'), says('a2', { notice: true }), says('a3')];
  assert.deepEqual(keys(draw(rest)), ['a4']);
  assert.deepEqual(keys(draw([...page, ...rest], 3)), ['a4'], 'the page is held above the window');
  assert.deepEqual(keys(draw([...page, ...rest])), ['a1', 'a4']);
});

test('a message known only by the quote it opened with is named as no pictures, and pictures are counted where there are some', () => {
  globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
  const load = rendererLoader({ '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './useSeatNames.ts': { useTeam: () => ({ names: new Map(), lead: null }) } },
    /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { ReplyQuote } = load('src/features/reading/ReplyQuote.tsx');
  const draw = (text, images) => renderToStaticMarkup(React.createElement(ReplyQuote, { asks: [{ ...ask('q', text), images }], projectId: 'p' }));
  const cut = withQuote('word '.repeat(70), '检查这些数据', 'Lead').slice(0, 240);
  assert.equal(draw(cut), '', 'a record of an earlier release has nothing of the owner’s to show');
  assert.match(draw(cut, ['data:image/png;base64,AA']), /1 张图片/);
  assert.match(draw('> 只有这一行'), /只有这一行/);
});

const NINE = Array.from({ length: 9 }, (_, index) => `![图 ${index + 1}](d${index + 1}.png)`);
test('the parts of an answer and of a report are given the whole text to count pictures by, and a growing answer none', t => {
  const Markdown = () => null, view = conversationView({ './Markdown': { Markdown }, './ReplyQuote': { ReplyQuote: () => null }, './FileCards': { FileCards: () => null } });
  t.after(() => view.dispose());
  const text = `> 一\n\n${NINE.slice(0, 8).join('\n')}\n\n> 二\n\n${NINE[8]}`, asks = [ask('q1', '一'), ask('q2', '二')];
  const parts = growing => elements(view.render('AssistantReply', { entry: { id: 'a', text }, agent: 'codex', who: '', projectId: 'p', asks, growing, onError() {} }).result)
    .filter(node => node.type === Markdown).map(node => node.props.whole);
  assert.deepEqual(parts(false), [text, text]);
  assert.deepEqual(parts(true), ['', '']);
  const load = rendererLoader({ '../reading/feed-parts': { Markdown }, './feed-parts': { Markdown }, react: { ...React, useMemo: make => make() } }, /report-units|lead-cut/);
  const report = `${NINE[0]}\n\n${NINE.slice(1).join('\n')}`;
  const words = elements(load('src/features/room/ReportWords.tsx').ReportWords({ text: report, ownerAsk: false })).filter(node => node.type === Markdown);
  assert.ok(words.length > 0 && words.every(node => node.props.whole === report));
});

test('cards tell the message they stand in which files they could not show, where they leave no card for them', async t => {
  const { missingIn } = require('../src/features/reading/reply-files.ts'), words = {}, message = { contains: node => node === words };
  const seen = [], bad = Promise.resolve({ ok: false, error: 'x' });
  const answers = { 'a.png': Promise.resolve({ ok: true, value: { kind: 'image', path: 'a.png', picture: null } }), 'C:\\Out\\b.png': bad };
  stubGlobals(t, { window: { agentrix: { fileCard: (_project, file) => answers[file] } }, IntersectionObserver: class { constructor(run) { seen.push(run); } observe() {} disconnect() {} } });
  for (const quiet of [true, false]) {
    let at = 0;
    const refs = [], view = hookHarness('src/features/reading/FileCards.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }),
      './i18n': { t: text => text }, './file-popup': {}, './reading-paths': { pathTooltip: () => '' }, './reply-files.ts': require('../src/features/reading/reply-files.ts') },
    { useRef: initial => refs[at++] ??= { current: initial ?? { parentElement: message } } });
    const mod = view.load('src/features/reading/FileCards.tsx');
    mod.Probe = props => { at = 0; const cards = mod.FileCards(props); for (const card of cards.props.children[0]) card.type(card.props); return cards; };
    const draw = () => view.render('Probe', { projectId: 'p', files: Object.keys(answers), renderMarkdown: text => text, onError: assert.fail, quiet });
    draw(); for (const run of seen.splice(0)) run([{ isIntersecting: true }]);
    draw(); assert.equal(missingIn(words).size, 0, 'nothing is said before a card has failed');
    await bad; draw();
    assert.deepEqual([...missingIn(words)], quiet ? ['c:/out/b.png'] : []);
    view.dispose(); assert.equal(missingIn(words).size, 0);
  }
});
