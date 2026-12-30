// Where dictation goes: Ctrl+T never records into a card the owner is not in, and the box of a conversation not yet started takes words as an open one does,
// also when the conversation opens while the owner talks. The real controller and the real start box; the microphone and the recognizer are fakes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const first = require('../src/shared/first-message.ts');
const { workspaceShown } = require('../src/shared/workspace-gone.ts');
require('../src/features/native-session/draft-handoff.ts');

const none = () => null, settle = async () => { for (let round = 0; round < 40; round++) await null; };
const NO_TARGET = '先点一下要输入的终端，再按 {key} 说话。';

// A page of cards: `split` is a pane's section, `box` the start box of a card without one. Elements answer only what the controller asks of them.
function page() {
  const all = [];
  const card = (expanded = false) => { const self = { expanded, closest: name => name === '.project-panel' ? self : null, contains: element => element.card === self }; return self; };
  const place = (dataset, name, card) => {
    const self = { dataset, card, getClientRects: () => [1], getAttribute: () => '', closest: asked => asked === `[${name}]` ? self : asked === '.project-panel' ? card : null };
    all.push(self); return self;
  };
  const find = selector => {
    if (selector.startsWith('.project-panel.is-focused')) return all.filter(({ card, dataset }) => card?.expanded && dataset.terminalId);
    const wanted = [...selector.matchAll(/\[data-(terminal-id|voice-target)(?:="(\w+)")?\]/g)].map(([, name, id]) => [name === 'terminal-id' ? 'terminalId' : 'voiceTarget', id]);
    return all.filter(({ dataset }) => wanted.some(([key, id]) => dataset[key] && (!id || dataset[key] === id)));
  };
  return { card, split: (id, card) => place({ terminalId: id, sessionId: `s-${id}` }, 'data-terminal-id', card), box: (id, card) => place({ voiceTarget: id }, 'data-voice-target', card),
    document: { activeElement: null, querySelector: selector => find(selector)[0] ?? null, querySelectorAll: find } };
}

async function voice(t, given = {}) {
  const events = {}, errors = [], heard = Promise.withResolvers(), view = page(); let subscribed = false;
  Object.assign(view.document, { addEventListener: (name, run) => { events[name] = run; } });
  stubGlobals(t, { CSS: { escape: value => value }, document: view.document,
    navigator: { mediaDevices: { addEventListener() {}, enumerateDevices: async () => { await given.look; return [{ kind: 'audioinput' }]; } } },
    window: { agentrix: { onVoiceState() {}, getVoiceState: async () => ({ ok: true, value: { ready: true } }), warmVoice() {}, transcribe: () => heard.promise, pasteTerminal: assert.fail,
      routingSeats: async () => ({ lead: 'l', effective: { l: { model: 'opus' } } }), onRouting: () => none } } });
  const module = rendererLoader({ react: { useEffect() {}, useSyncExternalStore: (subscribe, get) => { if (!subscribed) { subscribed = true; subscribe(none); } return get(); } },
    './voice-audio': { MicrophoneCapture: class { async open() {} async close() {} startRecording() {} async stopRecording() { return new ArrayBuffer(4); } } },
    './voice-context': { voiceContext: () => ({}) }, './i18n': { t: text => text }, './platform': {}, './shortcuts': { shortcut: () => '' } })('src/features/voice/voice-input.ts');
  module.useVoice(); await settle();
  return { ...view, module, errors, recording: () => module.useVoice().recording, focusOn: element => { view.document.activeElement = element; events.focusin({ target: element }); },
    press: async () => { await module.quickDictation(message => errors.push(message)); await settle(); },
    toggle: id => module.toggleDictation(id, null, message => errors.push(message)), say: text => { heard.resolve({ ok: true, value: text }); return settle(); } };
}

test('Ctrl+T with the focus in another card never records into the terminal last used: it says that it cannot take it', async t => {
  const v = await voice(t), a = v.card(), b = v.card(), last = v.split('A', a);
  v.split('B', b); v.focusOn(last); v.document.activeElement = b;
  await v.press();
  assert.deepEqual([v.recording(), v.errors], [null, [NO_TARGET]]);
  v.document.activeElement = a; await v.press();
  assert.equal(v.recording(), 'A', 'the card’s own terminal is no other card’s');
});

test('with the focus in no card Ctrl+T still falls back to the terminal last used, and in a card never to the only terminal, which is another’s', async t => {
  const v = await voice(t), last = v.split('A', v.card()); v.split('B', v.card()); v.focusOn(last);
  v.document.activeElement = { closest: none }; await v.press(); assert.equal(v.recording(), 'A');
  const only = await voice(t); only.split('A', only.card()); only.document.activeElement = only.card(); await only.press();
  assert.deepEqual([only.recording(), only.errors], [null, [NO_TARGET]]);
});

test('Ctrl+T takes the start box with the focus, or last used, and no start box of another card before the expanded project', async t => {
  const v = await voice(t), a = v.box('A', v.card()), b = v.box('B', v.card());
  for (const id of ['A', 'B']) v.module.dictateInto(id, none);
  v.focusOn(b); v.document.activeElement = { closest: none }; await v.press(); assert.equal(v.recording(), 'B', 'last used');
  const w = await voice(t); w.box('A', w.card()); w.split('E', w.card(true)); w.module.dictateInto('A', none);
  await w.press(); assert.equal(w.recording(), 'E'); assert.ok(a);
});

// The start box over the real drafts; `voice` is the controller the box and the conversation share.
function startBox(t, v, terminalId = 't1') {
  workspaceShown([{ id: 'p', terminals: [{ id: 't1' }, { id: 't2' }] }]); first.keepDraft('t1', ''); first.keepDraft('t2', '');
  const VoiceButton = () => null, harness = hookHarness('src/features/terminal/LeadStart.tsx', { './voice-input': v.module, './VoiceButton': { VoiceButton }, './i18n': { t: text => text },
    '@phosphor-icons/react': new Proxy({}, { get: () => none }), './cli-names': { cliNames: none }, './UserAvatar': {}, './RoomHistory': {}, './feed-parts': {}, './native-store.ts': {},
    './useFittingHint': { fullHintProps: () => ({}), useFittingHint: none } });
  let gone = false; const props = { terminalId, projectId: 'p', agents: null, armed: false, split: true, onAction: none, onNewTerminal: none, onError: none };
  const draw = (patch = {}) => elements(harness.render('LeadStart', Object.assign(props, patch)).result), leave = () => { if (!gone) { gone = true; harness.dispose(); } };
  t.after(leave);
  return { draw, leave, VoiceButton, input: () => draw().find(node => node.type === 'textarea').props };
}

test('the box of a conversation not yet started has the microphone button and takes the words at its caret, sending nothing', async t => {
  const v = await voice(t), box = startBox(t, v), nodes = box.draw();
  assert.equal(nodes[0].props['data-voice-target'], 't1');
  assert.equal(nodes.find(node => node.type === box.VoiceButton).props.terminalId, 't1');
  first.keepDraft('t1', 'fix  now');
  const told = [], node = { selectionStart: 4, selectionEnd: 4, focus: () => told.push('focus'), setSelectionRange: (...at) => told.push(at) };
  box.input().ref.current = node; v.document.activeElement = node;
  await v.toggle('t1'); assert.equal(v.recording(), 't1'); const ending = v.toggle('t1'); await v.say('the login'); await ending;
  assert.deepEqual([box.input().value, told, first.heldFirstMessage('t1'), v.errors], ['fix the login now', ['focus', [13, 13]], null, []]);
  box.leave();
});

test('a conversation that opens while the owner talks, or while the words are recognized, gets the words in its box', async t => {
  for (const during of ['recording', 'recognizing', 'before the box']) {
    const v = await voice(t), box = startBox(t, v), words = [], open = () => v.module.dictateInto('t1', text => { words.push(text); }, { sessionId: 'rs1' }); box.draw();
    await v.toggle('t1'); let ending;
    if (during === 'recognizing') { ending = v.toggle('t1'); await settle(); }
    if (during === 'before the box') { open(); box.leave(); } else { box.leave(); open(); }
    ending ??= v.toggle('t1'); await v.say('hello'); await ending;
    assert.deepEqual([words, first.draftOf('t1'), v.errors, v.module.useVoice().busy], [['hello'], '', [], null], during);
  }
});

test('while no conversation can take the words yet they are the terminal’s draft; a terminal closed meanwhile ends the dictation', async t => {
  const v = await voice(t), box = startBox(t, v); box.draw(); first.keepDraft('t1', 'say ');
  await v.toggle('t1'); box.leave(); v.module.dictateInto('t1', assert.fail, { available: () => false });
  const ending = v.toggle('t1'); await v.say('hello'); await ending;
  assert.equal(first.draftOf('t1'), 'say hello');
  const w = await voice(t), closed = startBox(t, w); closed.draw(); await w.toggle('t1');
  workspaceShown([{ id: 'p', terminals: [{ id: 't2' }] }]); closed.leave(); await settle();
  assert.equal(w.recording(), null);
});

test('a box handed the split its start added takes the dictation along', async t => {
  const v = await voice(t), box = startBox(t, v); box.draw(); await v.toggle('t1');
  box.draw({ terminalId: 't2' }); assert.equal(v.recording(), 't2');
  const ending = v.toggle('t2'); await v.say('hello'); await ending;
  assert.deepEqual([first.draftOf('t1'), first.draftOf('t2'), box.input().value], ['', 'hello', 'hello']);
});

test('a conversation that opens while the first use looks for a microphone is the one dictated to', async t => {
  const look = Promise.withResolvers(), v = await voice(t, { look: look.promise }), box = startBox(t, v); box.draw();
  const asked = v.toggle('t1'); box.leave(); v.module.dictateInto('t1', none); look.resolve(); await asked;
  assert.equal(v.recording(), 't1');
});
