// What is typed in the box of a pane whose CLI is still starting is the terminal's draft: the conversation goes on with it, and a reload, a restart or a
// failed start loses none of it. Each page is the real start box over the real drafts, as a newly loaded window has them; main is a fake bridge.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const REAL = /^\.{1,2}\/(?!.*\.(?:json|css)$)/, none = () => null, ok = value => ({ ok: true, value });
const settle = async () => { for (let round = 0; round < 60; round++) await null; };
const shell = { id: 't1', sessionId: 's1', status: 'shell' }, free = { id: 't1', sessionId: null, status: 'stopped' };

// disk: what main keeps over a restart; sessionStorage: what the window keeps over a reload. start: main's answer to the start.
function page(t, { disk = new Map(), sessionStorage, terminals = [free], start = () => new Promise(() => {}), ...given } = {}) {
  const calls = [], nativeSession = {
    typedDrafts: async () => ok({ started: Date.now(), kept: [...disk].map(([id, typed]) => [id, { at: 1, talked: false, ...structuredClone(typed) }]) }),
    keepTyped: async (id, typed) => { if (typed) disk.set(id, structuredClone(typed)); else disk.delete(id); return ok([]); },
    resume: async id => { calls.push(id); return start(); } };
  const window = Object.assign(new EventTarget(), { sessionStorage, agentrix: { nativeSession, routingSeats: async () => ({ lead: 'l', effective: { l: { model: 'opus' } } }),
    onRouting: () => none, getState: async () => ok({ projects: [{ id: 'p1', terminals }] }), addTerminal: async () => ok('new') } });
  stubGlobals(t, { window, document: { activeElement: null } }, () => harness.dispose());
  const words = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '') };
  const store = { './native-store.ts': { refreshNativeSession: async () => true, resolveSwitch: none, useNativeEntry: none, takeHandoff: none } };
  const load = rendererLoader({ './i18n': words, ...store }, REAL), drafts = load('src/features/native-session/draft-handoff.ts'), first = load('src/shared/first-message.ts');
  const harness = hookHarness('src/features/terminal/LeadStart.tsx', { ...store, './i18n': words, '@phosphor-icons/react': new Proxy({}, { get: () => none }), './draft-handoff.ts': drafts,
    './first-message.ts': first, './lead-starts.ts': load('src/features/terminal/lead-starts.ts'), './cli-names': { cliNames: none }, './UserAvatar': {}, './RoomHistory': {}, './voice-input': { dictateInto: () => none }, './VoiceButton': {},
    './useFittingHint': { fullHintProps: () => ({}), useFittingHint: none }, './feed-parts': { memberLabel: none, markedWords: text => text, missedWords: none, withQuote: (_quote, text) => text } });
  const props = { terminalId: 't1', projectId: 'p1', agents: { claude: { installed: true } }, armed: true, onAction: async result => (await result).value, onNewTerminal() {}, ...given };
  const all = () => elements(harness.render('LeadStart', props).result), box = () => all().find(node => node.type === 'textarea').props;
  const run = async () => { all(); await settle(); all(); await settle(); return all(); };
  const text = () => all().flatMap(node => node.props.children).filter(child => typeof child === 'string').join();
  return { calls, drafts, first, box, run, text, props, all, close: () => harness.dispose(), leave: () => window.dispatchEvent(new Event('pagehide')),
    type: value => { box().onChange({ target: { value } }); all(); }, enter: () => { box().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }); all(); },
    kept: (id = 't1') => drafts.draftsOf(id).box.text, unsent: (id = 't1') => drafts.draftsOf(id).unsent.map(draft => draft.text) };
}
function pageStorage() {
  const held = new Map();
  return { getItem: key => held.get(key) ?? null, removeItem: key => { held.delete(key); }, setItem: (key, value) => { held.set(key, value); } };
}
// A message box on the page with the owner in it, and what a box that takes its place is told.
const typingIn = (view, at) => { const node = { value: view.box().value, selectionStart: at, selectionEnd: at }; view.box().ref.current = node; document.activeElement = node; };
const nextBox = () => { const told = []; return { told, focus: () => told.push('focus'), setSelectionRange: (...at) => told.push(at) }; };

test('words typed while the CLI starts are the conversation’s draft as it opens, letter for letter while a word is composed, and the caret goes along', async t => {
  const view = page(t); await view.run();
  assert.match(view.text(), /正在启动/);
  // An input method gives each letter of a word it composes as a change of the box.
  for (const value of ['先看 n', '先看 ni', '先看 ni h']) view.type(value);
  assert.deepEqual([view.box().value, view.kept(), view.first.heldFirstMessage('t1')], ['先看 ni h', '先看 ni h', null]);
  typingIn(view, 5); view.close();
  const next = nextBox(), other = nextBox(); view.drafts.goOnTyping('t2', other); view.drafts.goOnTyping('t1', next);
  assert.deepEqual([view.kept(), next.told, other.told], ['先看 ni h', ['focus', [5, 5]], []]);
  await settle(); const late = nextBox(); view.drafts.goOnTyping('t1', late);
  assert.deepEqual(late.told, [], 'a box that comes later takes no focus');
});

test('a message sent and the words typed after it stay two things: the first goes once, the others are the draft', async t => {
  const view = page(t); await view.run();
  view.type('sent'); view.enter(); view.type('not sent'); view.close();
  assert.deepEqual([view.first.takeFirstMessage('t1').text, view.first.takeFirstMessage('t1'), view.kept(), view.unsent()], ['sent', null, 'not sent', []]);
});

test('a reload brings back the words typed in the start box, once', async t => {
  const sessionStorage = pageStorage(), view = page(t, { sessionStorage }); await view.run();
  view.type('half a message'); view.leave();
  for (let load = 0; load < 2; load++) {
    const next = page(t, { sessionStorage }); await next.run();
    assert.deepEqual([next.box().value, next.kept(), next.unsent()], ['half a message', 'half a message', []]);
  }
});

test('a restart of the app brings them back into the start box; emptied by the owner they stay away', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const disk = new Map(), view = page(t, { disk }); await view.run();
  view.type('half a message'); t.mock.timers.tick(5000);
  const next = page(t, { disk }); await next.run();
  assert.deepEqual([next.box().value, next.unsent()], ['half a message', []]);
  next.type(''); t.mock.timers.tick(5000);
  const last = page(t, { disk }); await last.run();
  assert.equal(last.box().value, '');
});

test('a start that fails, and 重试, keep the words typed meanwhile as the draft', async t => {
  let answer; const view = page(t, { start: () => new Promise(resolve => { answer = resolve; }) }); await view.run();
  view.type('typed');
  for (let round = 1; round < 3; round++) {
    answer({ ok: false, error: '启动失败。' }); await view.run();
    assert.match(view.text(), /启动失败。/);
    assert.deepEqual([view.box().value, view.kept(), view.unsent()], ['typed', 'typed', []]);
    view.all().find(node => node.type === 'button' && node.props.children === '重试').props.onClick(); await view.run();
    assert.equal(view.calls.length, round + 1);
  }
});

test('a draft the start box cannot show is never written over: it waits whole in the list beside the words typed', async t => {
  const view = page(t), quote = { who: '前端', excerpt: 'the plan' }, images = ['data:image/png;base64,AAAA'];
  view.drafts.writeBox('t1', { text: 'for later', quote, images }); await view.run();
  assert.equal(view.box().value, '');
  view.type('n'); view.type('new');
  const { unsent } = view.drafts.draftsOf('t1');
  assert.deepEqual([view.kept(), unsent.map(({ text, quote: of, images: pictures }) => [text, of, pictures])], ['new', [['for later', quote, images]]]);
});

test('words typed in a small card go along with the split its start added, when the conversation opens before the box is handed it', async t => {
  let expanded = false;
  const view = page(t, { terminals: [shell], armed: false, split: true, onExpand: () => { expanded = true; } }); await view.run();
  view.type('sent'); view.enter(); await view.run();
  view.type('typed since'); typingIn(view, 5); view.close();
  const next = nextBox(); view.drafts.goOnTyping('new', next);
  assert.deepEqual([view.kept('new'), view.kept('t1'), view.first.heldFirstMessage('new').text, next.told, expanded], ['typed since', '', 'sent', ['focus', [5, 5]], false]);
});
