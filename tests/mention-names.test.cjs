const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { withQuote } = require('../src/features/reading/message-quote.ts');
const { deliveryNote, leadingMark, leadMarked, memberMatches, mentionTarget } = require('../src/features/reading/room-mentions.ts');
const { leadName, memberNames } = require('../src/features/reading/user-speaker.ts');
const { seatNames } = require('../src/shared/role-steps.ts');
const english = require('../electron/locales/en.json');

const t = (text, values = {}) => (english[text] ?? text).replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);
const chinese = (text, values = {}) => text.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);
const member = (seat, name) => ({ seat, name, model: null, agent: 'claude', running: [], lastRunId: null, billing: 'subscription' });
// 测试 as a project's own role is the owner's word, however the shipped role of that name reads in English.
const TEAM = [member('orchestrator', '总指挥'), member('tester', '测试'), member('x-tester-1', '测试')];

test('in English the @ list and the marks name a shipped role as the member list does, and a role of the project by its own words', t2 => {
  const harness = hookHarness('src/features/reading/MentionPalette.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t },
    './Timeline': { AgentMark: () => null }, './mention-tokens': require('../src/features/reading/mention-tokens.ts') });
  t2.after(() => harness.dispose());
  const { MentionPalette, MentionTargets } = harness.load('src/features/reading/MentionPalette.tsx');
  const names = html => [...html.matchAll(/<span>([^<]+)<\/span>/g)].map(([, name]) => name);
  const mentions = { open: true, items: TEAM.map(entry => ({ kind: 'member', member: entry, lead: false })), files: [], selection: 0, listId: 'l', optionId: index => `l-${index}`, complete() {} };
  assert.deepEqual(names(renderToStaticMarkup(React.createElement(MentionPalette, { mentions }))), ['Orchestrator Agent', 'QA / Tester', '测试']);
  const marks = renderToStaticMarkup(React.createElement(MentionTargets, { targets: TEAM, onRemove() {} }));
  assert.deepEqual(names(marks), ['Orchestrator Agent', 'QA / Tester', '测试']);
  assert.match(marks, /aria-label="Don(?:'|&#x27;)t send to QA \/ Tester"/, 'its remove button says the same name');
});

test('a member is found by the name shown and by main’s own, and the mark a pick leaves keeps main’s name for the message', () => {
  const found = query => memberMatches(TEAM, query, [], t).map(({ member: { seat } }) => seat);
  assert.deepEqual(found('orchestrator a'), ['orchestrator']);
  assert.deepEqual(found('qa'), ['tester']);
  assert.deepEqual(found('测试'), ['tester', 'x-tester-1']);
  assert.equal(mentionTarget(memberMatches(TEAM, 'qa', [], t)[0]).name, '测试');
});

// The team as the project's routing gives it, by main's own names.
const roles = [{ id: 'orchestrator', name: '总指挥' }, { id: 'tester', name: '测试' }, { id: 'x-qa-1', name: '测试组', source: 'custom' }];
const teamOf = list => ({ names: seatNames({ roles: list }), conductor: true, lead: 'orchestrator' });
const bubbles = (words, t2) => {
  const harness = hookHarness('src/features/reading/PendingPromptEntries.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: words },
    './Timeline': { TimelineStep: ({ children }) => children }, './Markdown': { Markdown: ({ text }) => text }, './UserAvatar': { UserAvatar: () => null }, './file-popup': {},
    './pasted-pictures': { withPictures: text => ({ text, images: [] }) }, './message-quote': require('../src/features/reading/message-quote.ts'), './time': {} });
  t2.after(() => harness.dispose());
  return harness.load('src/features/reading/PendingPromptEntries.tsx');
};
const marksIn = html => [...html.matchAll(/reading-room-mark">@([^<]+)</g)].map(([, name]) => name);

test('a message sent with main’s names, or with the names shown, opens with its marks in the owner’s language', t2 => {
  const sent = leadMarked(['总指挥', '测试', '测试组'], 'look');
  assert.equal(sent, '@总指挥 @测试 @测试组 look', 'what is sent keeps main’s names');
  const drawn = (words, text, list = roles) => {
    const { UserMessage } = bubbles(words, t2), team = teamOf(list);
    const html = renderToStaticMarkup(React.createElement(UserMessage, { text, lead: leadName(team, words), members: memberNames(team, words) }));
    return [marksIn(html), html.replace(/<[^>]+>/g, '').split(' ').at(-1)];
  };
  const shown = ['Orchestrator Agent', 'QA / Tester', '测试组'];
  assert.deepEqual(drawn(t, sent), [shown, 'look']);
  assert.deepEqual(drawn(t, '@Orchestrator Agent @QA / Tester @测试组 look'), [shown, 'look']);
  assert.deepEqual(drawn(text => text, sent), [['总指挥', '测试', '测试组'], 'look'], 'in Chinese as before');
  assert.deepEqual(drawn(t, '@总指挥 look', []), [['Orchestrator Agent'], 'look'], 'a lead the routing does not name goes by main’s own word for it');
  // A role of the project that has a shipped role's name keeps it.
  assert.deepEqual(drawn(t, '@总指挥 @测试 look', [roles[0], roles[1], { id: 'x-t-1', name: '测试', source: 'custom' }])[0], ['Orchestrator Agent', '测试']);
});

test('the bubble of a message to members and its receipts say the names shown, and hand main’s record back as it was', t2 => {
  const { RoomSentEntries, missedWords } = bubbles(t, t2);
  const deliveries = [{ name: '测试', seat: 'tester', status: 'waiting' }, { name: '测试', seat: 'x-t-1', status: 'delivered' }];
  const message = { messageId: 'm', at: 1, text: 'look', to: ['测试', '测试'], seats: ['tester', 'x-t-1'], state: 'answered', deliveries };
  const html = renderToStaticMarkup(React.createElement(RoomSentEntries, { messages: [message], actions: { withdraw() {} } }));
  assert.deepEqual(marksIn(html), ['QA / Tester', '测试']);
  assert.equal(html.match(/QA \/ Tester/g).length, 3, 'the mark, the receipt and the button that takes it back');
  assert.match(missedWords([{ name: '测试', seat: 'tester', status: 'failed' }]), /^QA \/ Tester /);
  assert.deepEqual([message.to, deliveries[0].name], [['测试', '测试'], '测试']);
});

test('a receipt names the role it queues behind as shown: a shipped one in the owner’s language, a role of the project by its own words', t2 => {
  const note = blockedBy => deliveryNote({ status: 'queued', blockedBy }, 'backend', () => '后端');
  const said = (words, deliveries, members) => renderToStaticMarkup(React.createElement(bubbles(words, t2).DeliveryNotes, { deliveries, members }))
    .replace(/<[^>]+>/g, '');
  const shipped = note({ seat: 'tester', name: '测试' });
  assert.equal(said(t, [shipped]), 'Queued: QA / Tester is changing files');
  assert.equal(said(chinese, [shipped]), '排队中：测试正在改文件', 'the same receipt in Chinese');
  assert.equal(said(t, [note({ seat: 'tester#3', name: '测试 #3' })]), 'Queued: QA / Tester #3 is changing files');
  assert.equal(said(chinese, [note({ seat: 'tester#3', name: '测试 #3' })]), '排队中：测试 #3 正在改文件', 'a number keeps a space after it');
  const offline = [{ name: 'A', status: 'delivered' }, { name: 'B', status: 'withdrawn' }], failed = offline.map(({ name }) => ({ name, status: 'failed' }));
  assert.deepEqual([said(t, offline), said(t, failed), bubbles(t, t2).missedWords(failed)].map(words => [words.includes('；'), words.includes('; ')]),
    [[false, true], [false, true], [false, true]], 'receipts are set apart in the owner’s language');
  assert.match(said(chinese, offline), /A 已送达；B 已撤回/);
  assert.equal(said(t, [note({ seat: 'x-tester-1', name: '测试' })]), 'Queued: 测试 is changing files');
  assert.equal(said(t, [note({ seat: 'x-tester-1#2', name: '测试 #2' })]), 'Queued: 测试 #2 is changing files');
  assert.equal(shipped.blockedBy, '测试', 'main’s name is kept');
  // A recorded receipt has the name alone; the team tells a role of the project.
  assert.equal(said(t, [{ name: 'Backend', status: 'queued', blockedBy: '测试' }], ['测试']), 'Queued: 测试 is changing files');
  assert.equal(said(t, [{ name: 'Backend', status: 'queued', blockedBy: '测试 #2' }], ['测试']), 'Queued: 测试 #2 is changing files');
});

test('quoted words open with their marks in the owner’s language, and follow a new one', t2 => {
  let words = t;
  const now = (text, values) => words(text, values), team = teamOf(roles), sent = '@总指挥 @测试 @测试组 look', ask = { id: 'a', text: sent, at: 1, inserted: false };
  const harness = hookHarness('src/features/reading/ReplyQuote.tsx', { '@phosphor-icons/react': { Image: () => null }, './i18n': { t: now }, './file-popup': {}, './motion.ts': {},
    './useSeatNames.ts': { useTeam: () => team }, './Timeline': { stepTime: () => '' },
    './message-quote': require('../src/features/reading/message-quote.ts'), './pasted-pictures': { withPictures: text => ({ text, images: [] }) } });
  t2.after(() => harness.dispose());
  const { ReplyQuote } = harness.load('src/features/reading/ReplyQuote.tsx');
  const reply = (more = {}) => renderToStaticMarkup(React.createElement(ReplyQuote, { asks: [{ ...ask, ...more }], projectId: 'p' })).replace(/<[^>]+>/g, '');
  assert.match(reply(), /@Orchestrator Agent @QA \/ Tester @测试组 look$/);
  assert.match(reply({ sender: { kind: 'system' } }), /@总指挥 @测试 @测试组 look$/, 'words that are not the owner’s stay as they are');
  const block = () => renderToStaticMarkup(React.createElement(bubbles(now, t2).UserMessage, { text: withQuote('@总指挥\n- @测试 look', 'ok'),
    lead: leadName(team, now), members: memberNames(team, now) }));
  assert.match(block(), /@Orchestrator Agent\n- @测试 look<\/blockquote>/, 'only the opening marks change, and the lines stay');
  words = chinese;
  assert.match(reply(), /@总指挥 @测试 @测试组 look$/);
  assert.match(block(), /@总指挥\n- @测试 look<\/blockquote>/);
  assert.equal(ask.text, sent);
});

test('a quote names its speaker in the owner’s language, whichever it was quoted in; a role of the project keeps its own words', t2 => {
  const team = teamOf([...roles, { id: 'x-dev-1', name: 'Developer', source: 'custom' }]);
  const chip = words => rendererLoader({ '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: words },
    './message-quote': require('../src/features/reading/message-quote.ts') })('src/features/reading/ReadingQuote.tsx').QuoteChip;
  const drawn = (words, who) => {
    const names = { lead: leadName(team, words), members: memberNames(team, words) }, quote = { who, excerpt: 'look' }, sent = withQuote('look', 'ok', who);
    const box = renderToStaticMarkup(React.createElement(chip(words), { quote, ...names, onRemove() {} }));
    const block = renderToStaticMarkup(React.createElement(bubbles(words, t2).UserMessage, { text: sent, ...names }));
    assert.deepEqual([quote.who, sent.includes(`**${who}**`)], [who, true], 'what is kept and sent stays as it was');
    const shown = [/<b>([^<]*)<\/b>/.exec(box)[1], /quote-who">([^<]*)[：:]/.exec(block)[1]];
    assert.equal(shown[0], shown[1]);
    return shown[0];
  };
  for (const [zh, en] of [['你', 'You'], ['总指挥', 'Orchestrator Agent'], ['主模型', 'Main model'], ['测试', 'QA / Tester'], ['测试 #2', 'QA / Tester #2'], ['前端', 'Frontend']]) {
    assert.deepEqual([drawn(t, zh), drawn(t, en), drawn(chinese, zh), drawn(chinese, en)], [en, en, zh, zh]);
  }
  for (const own of ['测试组', 'Developer', 'Developer #2', 'Opus 5.5']) assert.deepEqual([drawn(t, own), drawn(chinese, own)], [own, own]);
});

test('the names the feed reads marks by change with the language, though the team stays the same', t2 => {
  let words = t;
  const team = teamOf(roles), none = () => null, harness = hookHarness('src/features/reading/ConversationFeed.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => none }),
    './i18n': { t: (text, values) => words(text, values) }, './useSeatNames.ts': { useTeam: () => team }, './Timeline': { AgentMark: none },
    ...Object.fromEntries(['UserAvatar', 'action-text', 'Markdown', 'PathText', 'useReadingPaths', 'reading-paths', 'PendingPromptEntries', 'MessageMenu', 'ResultCard', 'result-round',
      'ReplyQuote', 'FileCards', 'MemoryLine', 'reply-files', 'reply-links.ts', 'useVisibleTail'].map(name => [`./${name}`, {}])) });
  t2.after(() => harness.dispose());
  const read = () => { const { lead, members } = harness.render('useLeadSpeaker', 'p', 'claude', null).result; return leadingMark('@总指挥 @测试 look', lead, members).names; };
  assert.deepEqual(read(), ['Orchestrator Agent', 'QA / Tester']);
  words = chinese;
  assert.deepEqual(read(), ['总指挥', '测试']);
  words = t;
  assert.deepEqual(read(), ['Orchestrator Agent', 'QA / Tester']);
});
