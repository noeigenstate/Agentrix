'use strict';
// The box of a pane whose lead the owner stopped before it began: nothing starts there until the owner sends, and what came back names the lead it was for. The
// box runs on real hooks, drafts and starts; main is a fake bridge.
const { test } = require('node:test');
const jsx = require('react/jsx-runtime');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const drafts = require('../src/features/native-session/draft-handoff.ts');
const english = require('../electron/locales/en.json');

const none = () => null, ok = value => ({ ok: true, value }), settle = async () => { for (let round = 0; round < 60; round++) await Promise.resolve(); };
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
const INTERRUPTED = '本轮已停止，这条消息没有发出。需要的话，请再发一次。';

function pane(t, terminalId, { language = 'zh', resume = async () => ok({ runtimeSessionId: 'rs2' }), node = null, ...given } = {}) {
  const started = [], missed = [], page = new EventTarget();
  const words = { t: (text, values) => fill(language === 'en' ? english[text] ?? text : text, values), currentLanguage: () => language };
  stubGlobals(t, { document: { activeElement: null }, window: Object.assign(page, { agentrix: { onRouting: () => none,
    routingSeats: async () => ({ lead: 'l', effective: { l: { model: 'gpt-6.1-sol' } } }), nativeSession: { resume: async (id, { agent }) => { started.push(agent); return resume(); } },
    getState: async () => ok({ projects: [{ id: 'p1', terminals: [{ id: terminalId, sessionId: null, status: 'stopped' }] }] }) } }) }, () => harness.dispose());
  const harness = hookHarness('src/features/terminal/LeadStart.tsx', { '@phosphor-icons/react': new Proxy({}, { get: () => none }),
    'react/jsx-runtime': { ...jsx, jsx: (type, props) => { if (type === 'textarea') props.ref.current = node; return jsx.jsx(type, props); } }, './i18n': words, './draft-handoff.ts': drafts,
    './native-store.ts': { refreshNativeSession: async () => true }, './cli-names': { cliNames: none }, './UserAvatar': {}, './RoomHistory': {}, './voice-input': { dictateInto: () => none },
    './VoiceButton': {}, './NativeRequestCard': { settleClicks: none }, './useFittingHint': { fullHintProps: () => ({}), useFittingHint: none }, './FileChips': { useAttaching: () => ({ area: {} }) },
    './feed-parts': { memberLabel: none, markedWords: text => text, withQuote: (_, text) => text, missedWords: ([{ name, reason }]) => { missed.push([name, reason]); return 'missed'; } } });
  const props = { terminalId, projectId: 'p1', agents: { codex: { installed: true } }, armed: true, onAction: async result => (await result).value, onNewTerminal() {}, ...given };
  const all = () => elements(harness.render('LeadStart', props).result), box = () => all().find(({ type }) => type === 'textarea').props;
  const run = async () => { for (let round = 0; round < 4; round++) { all(); await settle(); } };
  return { started, missed, run, box, arm: armed => { props.armed = armed; all(); }, tell: stopped => page.dispatchEvent(new CustomEvent('agentrix:start-called-off', { detail: { terminalId, stopped } })),
    send: async text => { box().onChange({ target: { value: text } }); box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }); await run(); },
    texts: () => all().flatMap(({ props: { children } }) => children).filter(child => typeof child === 'string').join('|'),
    rows: () => { missed.length = 0; all(); return missed.slice(); } };
}

test('where the owner stopped the lead nothing starts by itself; a message starts it once, as soon as main has answered the stop', async t => {
  const f = pane(t, 'called-off'), answer = Promise.withResolvers();
  f.tell(answer.promise); await f.run();
  assert.deepEqual([f.started, f.box().disabled], [[], undefined], 'the box is live and the pane in use');
  await f.send('now'); assert.deepEqual([f.started, f.box().value], [[], ''], 'sent, and main still ends the stopped one');
  answer.resolve(); await f.run(); await f.run();
  assert.deepEqual(f.started, ['codex']);
});

test('the start that was stopped is none of the pane any more: a message sent before main answers it goes with a start of its own, and its failure is not told', async t => {
  const first = Promise.withResolvers(), answers = [first.promise, ok({ runtimeSessionId: 'rs2' })], f = pane(t, 'stopped-start', { resume: () => answers.shift() });
  await f.run(); assert.deepEqual(f.started, ['codex']);
  f.tell(Promise.resolve()); await f.run(); assert.equal(f.texts().includes('正在启动'), false);
  first.resolve({ ok: false, error: 'session_closed' }); await f.run(); assert.equal(f.texts().includes('会话已关闭'), false);
  await f.send('now'); await f.run(); assert.deepEqual([f.started, f.box().value], [['codex', 'codex'], '']);
});

test('a pane left without such a stop starts by itself as ever, also after an earlier one', async t => {
  const f = pane(t, 'left-ended'); f.tell(Promise.resolve()); f.tell(); await f.run();
  assert.deepEqual(f.started, ['codex']);
});

test('a message that came back names the lead it was for, and a sentence an earlier version kept is in the language of the window', async t => {
  const OLD = '总指挥没有切换 CLI，这条消息没有发出。请确认后再发一次。', back = ['claude\ninterrupted', 'interrupted', OLD];
  for (const [language, words] of [['zh', OLD], ['en', english[OLD]]]) {
    const id = `returned-${language}`, f = pane(t, id, { language, armed: false }), said = language === 'en' ? english[INTERRUPTED] : INTERRUPTED;
    drafts.setAside(id, back.map(why => ({ ...drafts.blankDraft(), text: 'hi', kept: true, why: { '': why } }))); await f.run();
    assert.deepEqual(f.rows().slice(-3), [['Claude Code', said], ['Codex', said], ['Codex', words]]);
  }
});

test('a start box that comes back by itself leaves the keys in the left column; one the owner opens or turns to takes them', t => {
  const column = (shown = true) => ({ closest: () => ({}), matches: () => true, checkVisibility: () => shown }), elsewhere = { closest: () => null };
  let count = 0;
  const taken = (at, ...states) => {
    const node = { closest: () => null, focus() { document.activeElement = node; } }, f = pane(t, `keys-${++count}`, { node, armed: states[0], opening: true });
    states.forEach((armed, index) => { if (index === states.length - 1) document.activeElement = at; f.arm(armed); });
    return document.activeElement === node;
  };
  const drawn = at => {
    const node = { closest: () => null, focus() { document.activeElement = node; } }, f = pane(t, `keys-${++count}`, { node, opening: true });
    document.activeElement = at; f.arm(true); return document.activeElement === node;
  };
  assert.equal(drawn(column()), false, 'drawn in place of a session that ended');
  for (const at of [elsewhere, null, column(false)]) assert.equal(drawn(at), true, 'a project or a split opened');
  assert.equal(taken(column(), false, true), true, 'its split chosen');
});
