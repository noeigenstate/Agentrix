const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const settle = async () => { for (let turn = 0; turn < 24; turn++) await null; };

function controller(t, { state = async () => ({ ok: true, value: { ready: true } }), devices = async () => [{ kind: 'audioinput' }] } = {}) {
  const events = new Map(), opens = []; let push, subscribed = false;
  stubGlobals(t, { CSS: { escape: value => value }, document: { hidden: false, querySelector: () => null, addEventListener: (name, run) => events.set(name, run) },
    navigator: { mediaDevices: { addEventListener() {}, enumerateDevices: devices } },
    window: { agentrix: { onVoiceState: run => { push = run; }, getVoiceState: state, warmVoice() {} } } });
  const voice = rendererLoader({
    react: { useEffect() {}, useSyncExternalStore: (subscribe, get) => { if (!subscribed) { subscribed = true; subscribe(() => {}); } return get(); } },
    './voice-audio': { MicrophoneCapture: class { async open() { opens.push('open'); } async close() {} startRecording() {} } },
    './voice-context': { voiceContext: () => ({}) }, './i18n': { t: text => text }, './platform': {}, './shortcuts': { shortcut: () => '' } })('src/features/voice/voice-input.ts');
  voice.useVoice();
  const escape = () => { let taken = false; events.get('keydown')({ key: 'Escape', preventDefault() { taken = true; }, stopPropagation() {} }); return taken; };
  return { voice, opens, escape, push: value => push(value) };
}

test('the first answer about the voice model never replaces newer news of it', async t => {
  const first = Promise.withResolvers(), f = controller(t, { state: () => first.promise });
  f.push({ ready: true }); first.resolve({ ok: true, value: { ready: false } }); await settle();
  assert.equal(f.voice.useVoice().model.ready, true);
});

test('Escape while the first use looks for a microphone cancels it: the microphone stays closed, and the next request records', async t => {
  const found = Promise.withResolvers(), f = controller(t, { devices: () => found.promise }); await settle();
  assert.equal(f.escape(), false, 'nothing to cancel: the key is the terminal’s');
  const asked = f.voice.toggleDictation('t1', 's1', assert.fail);
  assert.deepEqual([f.escape(), f.escape()], [true, false], 'taken once');
  found.resolve([{ kind: 'audioinput' }]); await asked;
  assert.deepEqual([f.opens, f.voice.useVoice().recording], [[], null]);
  await f.voice.toggleDictation('t1', 's1', assert.fail);
  assert.deepEqual([f.opens, f.voice.useVoice().recording], [['open'], 't1']);
});

test('hotwords typed while an earlier save is on its way stay in the box and are saved as it is left', t => {
  const file = 'src/features/voice/VoiceSettings.tsx';
  const h = hookHarness(file, { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: text => text }, './shortcuts': { shortcut: () => '' },
    './Select': { Select: () => null }, './voice-input': { useVoice: () => ({ model: null }) } }, { memo: view => view });
  t.after(() => h.dispose());
  const saved = [], row = value => elements(h.render('VoiceSettings', { settings: { voiceHotwords: value }, update: patch => saved.push(patch.voiceHotwords) }).result)
    .find(node => node.type.name === 'VoiceHotwordsSetting');
  h.load(file).Hotwords = row('').type;
  const box = value => elements(h.render('Hotwords', row(value).props).result).find(node => node.type === 'textarea').props;
  box('').onChange({ target: { value: 'svg ' } }); box('').onBlur();
  box('').onChange({ target: { value: 'svg bug' } });
  assert.equal(box('svg').value, 'svg bug');
  box('svg').onBlur();
  assert.deepEqual(saved, ['svg ', 'svg bug']);
  assert.equal(box('svg bug').value, 'svg bug');
  assert.equal(box('reset').value, 'reset', 'a box with nothing of the owner’s own follows the setting');
});

test('the list of recognizers has English brackets in English', t => {
  const file = 'src/features/voice/VoiceSettings.tsx', words = { '（{reason}）': ' ({reason})', '标准 · 极速': 'Standard · very fast' };
  const model = { models: [{ id: 'sensevoice', label: 'SenseVoice', downloadBytes: 240e6, phase: 'ready' }] };
  const h = hookHarness(file, { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './shortcuts': { shortcut: () => '' },
    './i18n': { t: (text, values = {}) => Object.entries(values).reduce((all, [key, value]) => all.replace(`{${key}}`, value), words[text] ?? text) },
    './Select': { Select: () => null }, './voice-input': { useVoice: pick => pick({ model }) } }, { memo: view => view });
  t.after(() => h.dispose());
  const row = elements(h.render('VoiceSettings', { settings: { voiceModel: 'sensevoice' }, update() {} }).result).find(node => node.type.name === 'VoiceModelRow');
  h.load(file).Row = row.type;
  const list = elements(h.render('Row', row.props).result).find(node => node.props.options);
  assert.deepEqual(list.props.options.map(option => option.label), ['Standard · very fast (SenseVoice · 240 MB)']);
});
