// A video in a sent message: the note under its words, and the one card the window draws in place of the note and its sheets.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { withVideo, splitVideo } = require('../src/shared/message-video.ts');
const { apartNotes, excerptWords, splitNotes, withNotes } = require('../src/shared/message-notes.ts');
const { withQuote, ownWords } = require('../src/features/reading/message-quote.ts');

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const icons = new Proxy({}, { get: (_, icon) => () => React.createElement('svg', { 'data-icon': icon }) });
const team = { names: new Map([['lead', { name: '总指挥', custom: false }], ['qa', { name: '测试', custom: false }]]), conductor: true, lead: 'lead' };
const load = rendererLoader({ '@phosphor-icons/react': icons, './useSeatNames.ts': { useTeam: () => team, useSeatNames: () => team.names },
  './Markdown': { Markdown: ({ text }) => React.createElement('div', { className: 'md' }, text) } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
before(() => load('src/shared/i18n.ts').applyLanguage('zh'));

const picture = name => `data:image/jpeg;base64,${name}`;
const clip = (more = {}) => ({ name: 'demo.mp4', seconds: 42.31, width: 1920, height: 1080, poster: picture('cover'), sheets: [picture('s1'), picture('s2')],
  path: 'C:\\videos\\demo.mp4', said: 'first line\n\n> second line', quiet: 'none', ...more });
const draw = (type, props) => renderToStaticMarkup(React.createElement(type, props));

test('the note says what the agent gets, and comes apart into exactly what was joined', () => {
  const sent = withVideo('看看这个', clip(), 3);
  assert.equal(sent, ['看看这个', '', '[Video "demo.mp4", 42.3 s, 1920x1080]', 'Pictures 3-4 of this message are sheets of its frames, in time order.',
    'File: C:\\videos\\demo.mp4', 'What is said in it:', '> first line', '> ', '> > second line'].join('\n'));
  const note = { name: 'demo.mp4', seconds: 42.3, width: 1920, height: 1080, path: 'C:\\videos\\demo.mp4', said: 'first line\n\n> second line', quiet: 'none', first: 3, count: 2 };
  assert.deepEqual(splitVideo(sent), { text: '看看这个', video: note });
  assert.deepEqual(splitVideo(sent.replaceAll('\n', '\r\n').replace('\r\n\r\n', '\n\n')).video, note, 'a CLI on Windows may write its line ends');
  for (const quiet of ['none', 'no-audio', 'no-model', 'failed', 'too-long']) for (const text of ['', '一句\n\n', withQuote('旧话', '新话', '前端')]) {
    const { text: words, video } = splitVideo(withVideo(text, clip({ name: 'a "b"]\n.mov', said: null, quiet, path: null, sheets: [picture('s1')] }), 1));
    assert.deepEqual([words, video.name, video.said, video.quiet, video.path, video.count], [text, 'a "b"]\n.mov', null, quiet, null, 1]);
  }
});

test('words without a whole note come back unchanged, and only the last note is one', () => {
  for (const text of ['', '你好', '[Video "x"] 是什么意思？', '看 [Video "demo.mp4", 42.3 s, 1920x1080]', '[Video "demo.mp4", 42.3 s, 1920x1080]', `${withVideo('甲', clip(), 1)}\n还有一句`])
    assert.deepEqual(splitVideo(text), { text, video: null });
  assert.equal(withVideo('甲', null, 1), '甲');
  const twice = withVideo('甲', clip(), 1);
  assert.equal(splitVideo(withVideo(twice, clip({ said: null }), 1)).text, twice);
});

test('words of the owner that only look like a video’s note stay words, sent with or without a video or files, and quoted', () => {
  const typed = withVideo('why a card?', clip(), 1), file = { name: 'a.pdf', size: 1, path: 'C:\\a.pdf' };
  for (const words of [typed, withNotes(typed, { clip: null, files: [] }, 1), withVideo('', clip(), 1)]) for (const parts of [{ clip: null, files: [] }, { clip: null, files: [file] }, { clip: clip(), files: [] }]) {
    const { text, video, files } = splitNotes(withNotes(words, parts, 1));
    assert.deepEqual([text, !!video, files], [words, !!parts.clip, parts.files]);
  }
  assert.equal(excerptWords(withNotes(typed, { clip: null, files: [] }, 1)), typed);
});

test('the sheets come off the message’s pictures by their place, and those the record lost are not made up', () => {
  const sent = withVideo('', clip(), 2), images = [picture('own'), picture('s1'), picture('s2')];
  assert.deepEqual([apartNotes(sent, images).images, apartNotes(sent, images).sheets], [[picture('own')], images.slice(1)]);
  assert.deepEqual(apartNotes(sent, images.slice(0, 2)).sheets, [picture('s1')]);
});

test('an excerpt of a message cut anywhere shows none of the note', () => {
  const sent = withVideo('看看', clip(), 1);
  for (let end = 2; end <= sent.length; end++) assert.equal(excerptWords(sent.slice(0, end)).trimEnd(), '看看', `cut at ${end}`);
  assert.equal(excerptWords('看 [Video] 和 [Vi 这两个'), '看 [Video] 和 [Vi 这两个');
});

test('a sent message shows one card for the video: its name and length, the sheets only once it is opened', () => {
  const { UserMessage } = load('src/features/reading/PendingPromptEntries.tsx');
  const sent = { text: withVideo('看看这个', clip(), 2), images: [picture('own'), picture('s1'), picture('s2')] }, html = draw(UserMessage, sent);
  assert.match(html, /看看这个.*own.*attached-card.*aria-expanded="false".*s1.*demo\.mp4.*0:42/s);
  assert.doesNotMatch(html, /\[Video|sheets of|C:\\|first line|s2/);
  const lost = draw(UserMessage, { text: sent.text, images: [], imagesOmitted: true });
  assert.match(lost, /attached-card.*disabled="".*画面未保留.*图片已省略/s);
  let click; // The card once it was opened: its only state starts as a click leaves it.
  const opened = rendererLoader({ '@phosphor-icons/react': icons, react: { ...React, useId: () => 'sheets',
    useState: value => [click ? click.reduce((now, next) => next, value) : value, next => { (click ??= []).push(next); }] },
    './i18n': load('src/shared/i18n.ts'), './Timeline': {}, './Markdown': {}, './AttachedFiles': {} }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/)('src/features/reading/PendingPromptEntries.tsx');
  const card = elements(opened.UserMessage({ ...sent, text: withVideo('', clip(), 2) })).find(node => node.type.name === 'VideoCard');
  elements(card.type(card.props)).find(node => node.type === 'button').props.onClick();
  assert.match(draw(card.type, card.props), /aria-expanded="true".*alt="视频画面 1".*alt="视频画面 2"/s);
});

test('the words a message is quoted, copied and titled by never hold the note; one of a video alone goes by the video’s name', () => {
  const sent = withVideo(withQuote('旧话', '看看这个', '前端'), clip(), 1), alone = withVideo('', clip(), 1), images = ['s1', 's2'].map(picture);
  assert.deepEqual([ownWords(sent), ownWords(alone)], ['看看这个', '']);
  const entry = (id, text) => ({ id, at: 1, role: 'user', text, images }), answer = { id: 'a', at: 2, role: 'assistant', text: '好。' };
  const { lastRound } = load('src/features/reading/result-round.ts');
  assert.equal(lastRound([entry('q', withVideo('甲', clip(), 1)), answer]).goal, '甲');
  const { ReplyQuote } = load('src/features/reading/ReplyQuote.tsx');
  assert.match(draw(ReplyQuote, { asks: [{ ...entry('q', alone), inserted: false }], projectId: 'p' }), /视频 demo\.mp4/);
  const { ConversationFeed, ConversationDecorations } = load('src/features/reading/ConversationFeed.tsx');
  const feed = draw(ConversationDecorations.Provider, { value: { quote: { disabled: null, pick() {} } }, children: React.createElement(ConversationFeed,
    { entries: [entry('q', sent)], agent: 'claude', projectId: 'p', onError() {} }) });
  assert.match(feed, /aria-label="[^"]*看看这个"/);
  assert.doesNotMatch(feed, /\[Video|sheets of/);
});

test('in the room too: the owner’s message to a role is a card, and an answer quotes it without the note', () => {
  const live = load('src/features/room/room-live.ts'), { RoomLiveItem } = load('src/features/room/RoomLive.tsx');
  const say = (speaker, text, more) => { const [item] = live.liveItems([{ id: 's:room:m', roomId: 't', segmentId: 's', turnId: null, at: 1, speaker, provenance: 'runtime_event',
    blocks: [{ kind: 'text', text }], ...more }]); return draw(RoomLiveItem, { item, projectId: 'p', terminalId: 't', onError() {} }); };
  const role = { kind: 'agent', role: 'role', seatId: 'qa', seatName: 'qa', agent: 'claude', model: null, modelVerified: false, runId: 'r' };
  assert.match(say({ kind: 'owner' }, withVideo('看看', clip(), 1)), /看看.*attached-card/s);
  const answered = excerpt => say(role, '好了。', { replyTo: { entryId: 'm', excerpt } });
  assert.match(answered(withVideo('看看', clip(), 1).slice(0, 90)), /看看.*好了。/s);
  for (const text of ['看看', '']) assert.doesNotMatch(answered(withVideo(text, clip(), 1).slice(0, 90)), /\[Video|sheets/);
  assert.match(answered(withVideo('', clip(), 1).slice(0, 90)), /一段视频/);
});

test('重新发送 of a message to a member brings its video back where this window sent it, else names it with its length and says it must be attached again', async t => {
  const text = withVideo('> **前端**：\n> the plan\n\nlook', clip(), 1), images = clip().sheets, fill = (words, values = {}) => words.replace(/\{(\w+)\}/g, (_, key) => values[key]);
  const target = { seat: 'qa' }, failed = { target, runId: null, status: 'failed', reason: 'busy' }, member = { ...target, name: '测试', model: 'm', agent: 'codex', running: [], lastRunId: null, billing: 'codex' };
  for (const here of [true, false]) {
    let push, click, drawn = [];
    const room = { onEntries: listener => { push = listener; return () => {}; }, members: async () => ({ ok: true, value: [member] }), entries: async () => ({ ok: true, value: { entries: [], conversation: 'A' } }),
      send: async () => ({ ok: true, value: { messageId: 'm', deliveries: [failed] } }) };
    stubGlobals(t, { window: Object.assign(new EventTarget(), { agentrix: { room } }) });
    const runtime = require('react/jsx-runtime'), jsx = make => (type, props, ...rest) => { if (props?.onClick && props.children === '重新发送') click = props.onClick; return make(type, props, ...rest); };
    const page = rendererLoader({ react: { ...React, useEffect: run => { run(); }, useMemo: make => make(), useRef: current => ({ current }), useSyncExternalStore: (_, read) => read() },
      'react/jsx-runtime': { ...runtime, jsx: jsx(runtime.jsx), jsxs: jsx(runtime.jsxs) }, '@phosphor-icons/react': icons, './i18n': { t: fill, currentLanguage: () => 'zh' }, './platform': {},
      './Markdown': { Markdown: ({ text: words }) => words }, './native-store.ts': {}, './native-bridge.ts': {}, './useSeatNames.ts': { useTeam: () => team, useSeatNames: () => team.names } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
    const drafts = page('src/features/native-session/draft-handoff.ts'), { RoomLiveSource } = page('src/features/room/RoomLive.tsx');
    drafts.keepCards('t1', 'rs1', []);
    if (here) await page('src/features/reading/room-mentions.ts').sendToRoom({ projectId: 'p', terminalId: 't1', messageId: 'm', text, images, targets: [member], withLead: true, lead: 'l' });
    const show = () => { RoomLiveSource({ projectId: 'p', terminalId: 't1', onError() {}, onInserts: list => { drawn = list; }, resend: { recorded: new Map(), send() {} } }); drawn.forEach(({ node }) => renderToStaticMarkup(node)); };
    show(); for (let step = 0; step < 20; step++) await null;
    push({ projectId: 'p', terminalId: 't1', conversation: 'A', entries: [{ id: 's:room:m', roomId: 't1', segmentId: 's', conversation: 'A', turnId: null, at: 1, speaker: { kind: 'owner' }, provenance: 'owner_ipc',
      deliveries: [failed], targets: [target], withLead: true, blocks: [{ kind: 'text', text }, { kind: 'images', count: 2, items: [{ status: 'ready', src: picture('preview') }] }] }] });
    show();
    const told = new Promise(resolve => window.addEventListener('agentrix:room-returned', resolve, { once: true })); click(); await told;
    const [draft] = drafts.draftsOf('t1').unsent;
    assert.deepEqual([draft.text, draft.quote, draft.images, draft.clip?.sheets, draft.missing, draft.unread], here ? ['look', { who: '前端', excerpt: 'the plan' }, [], images, undefined, undefined]
      : ['look', { who: '前端', excerpt: 'the plan' }, [], undefined, 2, '视频“demo.mp4”（0:42）的画面没有保留，请重新附加。']);
  }
});
