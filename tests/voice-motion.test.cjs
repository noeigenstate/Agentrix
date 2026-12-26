const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { easeVoiceLevel } = require('../src/features/voice/voice-level.ts');
const { preprocessVoice, normalizeLevel, trimSilence, VOICE_RATE } = require('../src/features/voice/voice-preprocess.ts');
const { VoiceSegmenter } = require('../src/features/voice/voice-vad.ts');

test('voice envelope attacks quickly, releases slowly and never overshoots', () => {
  const attack = easeVoiceLevel(0, 1, 40), release = easeVoiceLevel(1, 0, 40);
  assert.ok(attack > .6 && attack < .65);
  assert.ok(release > .8 && release < .85);
  for (const dt of [0, 1, 1000 / 144, 1000 / 60, 1000 / 32, 5000]) {
    for (const [current, target] of [[0, 1], [1, 0], [.25, .7], [.7, .25], [.5, .5]]) {
      const next = easeVoiceLevel(current, target, dt);
      assert.ok(next >= Math.min(current, target) && next <= Math.max(current, target));
    }
  }
});

test('voice envelope is time based across remote and high-refresh displays', () => {
  for (const hz of [32, 60, 144, 240]) {
    for (const [from, to] of [[0, 1], [1, 0]]) {
      let level = from;
      for (let frame = 0; frame < hz; frame++) level = easeVoiceLevel(level, to, 1000 / hz);
      assert.ok(Math.abs(level - easeVoiceLevel(from, to, 1000)) < 1e-12, `${hz} Hz`);
    }
  }
  const jitter = [7, 29, 11, 85, 4, 22, 42];
  assert.ok(Math.abs(jitter.reduce((level, dt) => easeVoiceLevel(level, .7, dt), 0)
    - easeVoiceLevel(0, .7, jitter.reduce((sum, dt) => sum + dt, 0))) < 1e-12);
});

test('voice envelope contains invalid readings and clocks', () => {
  assert.equal(easeVoiceLevel(.5, 1, -1), .5);
  assert.equal(easeVoiceLevel(.5, 1, NaN), .5);
  assert.equal(easeVoiceLevel(2, 5, 10), 1);
  assert.equal(easeVoiceLevel(-2, -5, 10), 0);
  assert.ok(Number.isFinite(easeVoiceLevel(NaN, NaN, 16)));
});

test('the actual capture worklet sends one level per 4096 samples, plus the final flush', t => {
  let Processor;
  const messages = [];
  stubGlobals(t, {
    AudioWorkletProcessor: class { port = { postMessage: message => messages.push(message) }; },
    registerProcessor(name, constructor) { assert.equal(name, 'agentrix-voice'); Processor = constructor; },
  });
  require('../src/features/voice/voice-capture.worklet.js');
  const processor = new Processor(), quantum = new Float32Array(128).fill(.1);
  for (let i = 0; i < 31; i++) processor.process([[quantum]]);
  assert.equal(messages.length, 0);
  processor.process([[quantum]]);
  assert.equal(messages.length, 1); assert.equal(messages[0].samples.length, 4096);
  assert.ok(Math.abs(messages[0].level - .1) < 1e-7);
  assert.equal(48000 / messages[0].samples.length, 11.71875);
  assert.ok(Math.abs(44100 / messages[0].samples.length - 10.7666015625) < 1e-12);
  processor.process([[quantum]]); processor.port.onmessage({ data: 'flush' });
  assert.equal(messages[1].samples.length, 128); assert.equal(messages[2].flushed, true);
});

function voiceController(t, { devices = [{ kind: 'audioinput' }], openError = null, gate = null, bridge = {}, tail = new ArrayBuffer(0) } = {}) {
  const events = new Map();
  let emit, notifications = 0, subscribed = false, recognize, opens = 0, phrase = null, started = 0;
  const pasted = [], written = [], timers = [], media = { lists: 0, watchers: [] };
  const ready = { ready: true, phase: 'ready' };
  stubGlobals(t, {
    setTimeout: (run, delay) => timers.push({ run, delay }), CSS: { escape: value => value },
    document: { querySelector: () => null, addEventListener: (name, fn) => events.set(name, fn) },
    navigator: { mediaDevices: { addEventListener: (name, fn) => media.watchers.push([name, fn]), enumerateDevices: async () => { media.lists++; return devices; } } },
    window: { agentrix: { onVoiceState() {}, getVoiceState: async () => ({ ok: true, value: ready }), warmVoice() {},
      transcribe: () => new Promise(resolve => { recognize = resolve; }), pasteTerminal: async (...args) => { pasted.push(args); return { ok: true }; },
      writeTerminal: (...args) => written.push(args), ...bridge } },
  });
  const controller = rendererLoader({
    react: { useSyncExternalStore(subscribe, get) {
      if (!subscribed) { subscribed = true; subscribe(() => notifications++); } return get();
    } },
    './voice-audio': { MicrophoneCapture: class {
      async open(_id, onLevel) { opens++; await gate; if (openError) throw openError; emit = onLevel; }
      async close() {}
      startRecording(onPhrase) { started++; phrase = onPhrase; }
      async stopRecording() { return tail; }
    } },
    './voice-context': { voiceContext: () => ({ projectId: 'project', hotwords: ['README'] }) },
    './i18n': { t: text => text }, './platform': {}, './shortcuts': { shortcut: () => 'Ctrl+T' },
  })('src/features/voice/voice-input.ts');
  controller.useVoice();
  return { controller, emit: value => emit(value), get notifications() { return notifications; },
    pasted, written, timers, media, get opens() { return opens; }, get started() { return started; }, phrase: wav => phrase(Promise.resolve(wav)),
    enter() { let taken = false; events.get('keydown')({ key: 'Enter', isComposing: false, preventDefault() { taken = true; }, stopPropagation() {} }); return taken; },
    hide() { document.hidden = true; events.get('visibilitychange')?.(); document.hidden = false; },
    recognize: result => recognize(result), cancel() { events.get('keydown')({ key: 'Escape', preventDefault() {}, stopPropagation() {} }); } };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('startup never lists media devices or watches them; the first dictation looks for the microphone once and watches from then on', async t => {
  const f = voiceController(t); await flush();
  assert.equal(f.controller.useVoice().model.ready, true, 'startup has finished loading the voice model state');
  assert.equal(f.media.lists, 0, 'no device list at startup'); assert.deepEqual(f.media.watchers, [], 'no device-change watch at startup');
  assert.equal(f.controller.useVoice().microphone, null, 'nothing is claimed about the microphone before it is looked for');
  await f.controller.toggleDictation('terminal', 'session', assert.fail);
  assert.equal(f.media.lists, 1); assert.deepEqual(f.media.watchers.map(([name]) => name), ['devicechange']);
  assert.equal(f.controller.useVoice().microphone, true); assert.equal(f.controller.useVoice().recording, 'terminal'); assert.equal(f.opens, 1);
  f.cancel(); await flush();
  await f.controller.toggleDictation('terminal', 'session', assert.fail); f.cancel(); await flush();
  assert.equal(f.media.lists, 1, 'later dictations reuse what was found'); assert.equal(f.media.watchers.length, 1);
  f.media.watchers[0][1](); await flush(); assert.equal(f.media.lists, 2, 'a device change is followed once watched');
});

test('Escape while the first use still looks for the microphone starts no recording; a window covered meanwhile records all the same', async t => {
  const covered = voiceController(t); await flush();
  const looks = covered.controller.toggleDictation('terminal', 'session', assert.fail);
  covered.hide(); await looks;
  assert.equal(covered.controller.useVoice().recording, 'terminal');
  covered.cancel(); await flush();
  const f = voiceController(t); await flush();
  const asked = f.controller.toggleDictation('terminal', 'session', assert.fail);
  f.cancel(); await asked;
  assert.equal(f.opens, 0, 'the microphone stays closed');
  assert.equal(f.controller.useVoice().recording, null);
  await f.controller.toggleDictation('terminal', 'session', assert.fail);
  assert.equal(f.opens, 1); assert.equal(f.controller.useVoice().recording, 'terminal');
  f.cancel(); await flush();
});

test('the voice shortcut is a first use too, and with no microphone it gives the missing-device message without opening one', async t => {
  const f = voiceController(t, { devices: [] }); await flush();
  assert.equal(f.media.lists, 0);
  const terminal = { dataset: { terminalId: 'terminal', sessionId: 'session' }, getClientRects: () => [{}], getAttribute: () => 'Project' };
  document.activeElement = { closest: selector => selector === '[data-terminal-id]' ? terminal : null };
  const errors = [];
  await f.controller.quickDictation(message => errors.push(message));
  assert.deepEqual(errors, ['未检测到麦克风，请连接后重试。']); assert.equal(f.opens, 0);
  assert.equal(f.media.lists, 2, 'the first look, then the miss looks again for next time as before');
  assert.equal(f.controller.useVoice().microphone, false);
});

test('audio messages update only the meter, keeping every useVoice snapshot stable', async t => {
  const f = voiceController(t); await flush();
  await f.controller.toggleDictation('terminal', 'session', assert.fail);
  const before = f.controller.useVoice(), notifications = f.notifications;
  for (const level of [.01, .02, .08, .2]) f.emit(level);
  assert.equal(f.controller.getVoiceLevel(), 1);
  assert.equal(f.controller.useVoice(), before);
  assert.equal(f.notifications, notifications);
  f.cancel(); await flush();
  assert.equal(f.controller.getVoiceLevel(), 0); assert.equal(f.controller.useVoice().recording, null);
  f.emit(.2); assert.equal(f.controller.getVoiceLevel(), 0, 'late messages cannot revive a cancelled meter');
});

test('recognition resets the level and ignores the final audio messages while busy', async t => {
  const f = voiceController(t); await flush();
  const words = [];
  f.controller.dictateInto('terminal', text => words.push([text]));
  await f.controller.toggleDictation('terminal', 'session', assert.fail);
  f.emit(.1); assert.equal(f.controller.getVoiceLevel(), .5);
  const finishing = f.controller.toggleDictation('terminal', 'session', assert.fail);
  await flush();
  assert.equal(f.controller.useVoice().busy, 'terminal'); assert.equal(f.controller.getVoiceLevel(), 0);
  f.emit(.2); assert.equal(f.controller.getVoiceLevel(), 0);
  f.recognize({ ok: true, value: 'hello' }); await finishing;
  assert.deepEqual(words, [['hello']]); assert.equal(f.controller.useVoice().busy, null);
});

test('a native composer refuses recording while disabled and a removed/replaced binding never falls back to terminal paste', async t => {
  const f = voiceController(t); await flush();
  const words = [];
  const unavailable = f.controller.dictateInto('native', assert.fail, { available: () => false, sessionId: 'runtime' });
  await f.controller.toggleDictation('native', null, assert.fail); assert.equal(f.opens, 0); unavailable();
  const unregister = f.controller.dictateInto('native', text => words.push([text]), { sessionId: 'runtime' });
  await f.controller.toggleDictation('native', null, assert.fail);
  const finishing = f.controller.toggleDictation('native', null, assert.fail); await flush();
  unregister();
  const replacement = f.controller.dictateInto('native', () => assert.fail('old recognition entered the replacement session'), { sessionId: 'replacement' });
  f.recognize({ ok: true, value: 'late result' }); await finishing; replacement();
  assert.deepEqual(words, []); assert.deepEqual(f.pasted, []); assert.deepEqual(f.written, []);
});

test('unmount cancels native recording and late recognition errors stay with their original composer only', async t => {
  const f = voiceController(t); await flush();
  const errors = [], unregister = f.controller.dictateInto('native', assert.fail, { sessionId: 'runtime' });
  await f.controller.toggleDictation('native', null, message => errors.push(message));
  unregister(); await flush(); assert.equal(f.controller.useVoice().recording, null);
  const dispose = f.controller.dictateInto('native', assert.fail, { sessionId: 'next' });
  await f.controller.toggleDictation('native', null, message => errors.push(message));
  const finishing = f.controller.toggleDictation('native', null, message => errors.push(message)); await flush();
  dispose(); f.recognize({ ok: false, error: 'late failure' }); await finishing;
  assert.deepEqual(errors, []); assert.deepEqual(f.pasted, []);
});

test('the existing voice shortcut puts native recognition into its composer and never a terminal', async t => {
  const f = voiceController(t); await flush();
  const words = [], unregister = f.controller.dictateInto('native', text => words.push([text]), { sessionId: 'runtime' });
  await f.controller.toggleDictation('native', null, assert.fail);
  const finishing = f.controller.quickDictation(assert.fail); await flush();
  f.recognize({ ok: true, value: 'shortcut words' }); await finishing;
  assert.deepEqual(words, [['shortcut words']]); assert.deepEqual(f.pasted, []); assert.deepEqual(f.written, []); unregister();
});

test('Enter while recording puts the words at a terminal with no box and never presses Enter, even after the old delay', async t => {
  const f = voiceController(t); await flush();
  await f.controller.toggleDictation('terminal', 'session', assert.fail);
  assert.equal(f.enter(), true, 'Enter belongs to dictation while it records');
  await flush(); f.recognize({ ok: true, value: 'spoken words' }); await flush();
  for (const { run } of f.timers.splice(0)) run();
  await flush();
  assert.deepEqual(f.pasted, [['terminal', 'spoken words', 'session']]);
  assert.deepEqual(f.written, [], 'nothing else is written to the terminal'); assert.deepEqual(f.timers, [], 'no delayed key is scheduled');
  assert.equal(f.controller.useVoice().busy, null);
});

test('native dictation uses the existing missing-device, permission, occupied-device and recognition error messages', async t => {
  for (const [options, expected] of [[{ devices: [] }, /未检测到麦克风/], [{ openError: { name: 'NotAllowedError' } }, /麦克风访问被拒绝/], [{ openError: { name: 'NotReadableError' } }, /麦克风无法使用/], [{}, /识别失败/]]) {
    const f = voiceController(t, options); await flush();
    const errors = [], unregister = f.controller.dictateInto('native', assert.fail, { sessionId: 'runtime' });
    await f.controller.toggleDictation('native', null, message => errors.push(message));
    if (!options.devices && !options.openError) {
      const finishing = f.controller.toggleDictation('native', null, message => errors.push(message)); await flush();
      f.recognize({ ok: false, error: '识别失败' }); await finishing;
    }
    assert.match(errors[0], expected); assert.deepEqual(f.pasted, []); unregister();
  }
});

test('the shared microphone button retains icons and status, stops click propagation and obeys the composer disabled state', () => {
  const React = require('react'), { renderToStaticMarkup } = require('react-dom/server');
  const toggles = [];
  let snapshot = { microphone: true, model: { ready: true }, recording: null, busy: null };
  const { VoiceButton } = rendererLoader({
    './voice-input': { useVoice: () => snapshot, toggleDictation: (...args) => toggles.push(args) },
    './i18n': { t: text => text }, './shortcuts': { shortcut: () => 'Ctrl+T' }, './Select': {},
    '@phosphor-icons/react': {
      Microphone: props => React.createElement('svg', { 'data-icon': 'microphone', ...props }),
      SpinnerGap: props => React.createElement('svg', { 'data-icon': 'spinner', ...props }),
    },
  }, /\/(?:voice-level|motion|observeBounds)$/)('src/features/voice/VoiceButton.tsx');
  const button = disabled => VoiceButton({ terminalId: 'native', sessionId: null, name: 'Codex', disabled, onError() {} });
  let stopped = 0; button(true).props.onClick({ stopPropagation() { stopped++; } });
  assert.equal(toggles.length, 0); assert.match(renderToStaticMarkup(button(true)), /disabled=""/);
  button(false).props.onClick({ stopPropagation() { stopped++; } }); assert.equal(toggles.length, 1); assert.equal(stopped, 2);
  snapshot = { ...snapshot, recording: 'native' };
  assert.match(renderToStaticMarkup(button(false)), /is-recording/); assert.match(button(false).props.title, /Enter 或再次点击插入文字/);
  snapshot = { ...snapshot, recording: null, busy: 'native' };
  assert.match(renderToStaticMarkup(button(false)), /data-icon="spinner"/); assert.equal(button(false).props.title, '正在识别…');
  snapshot = { ...snapshot, busy: null, microphone: false }; assert.equal(button(false).props.title, '未检测到麦克风');
  assert.match(renderToStaticMarkup(button(false)), /mic-missing/);
  snapshot = { ...snapshot, microphone: null };
  assert.equal(button(false).props.title, '点击或按 {key} 说话', 'before the first dictation the title says nothing about the microphone');
  assert.doesNotMatch(renderToStaticMarkup(button(false)), /mic-missing|mic-connected|disabled/);
  snapshot = { ...snapshot, model: { ready: false, phase: 'downloading', percent: 40 } }; assert.equal(button(false).props.title, '语音模型下载中 {percent}%');
  snapshot = { ...snapshot, model: { ready: false, phase: 'missing' } }; assert.equal(button(false).props.title, '点击下载语音模型');
  snapshot = { ...snapshot, microphone: true }; assert.equal(button(false).props.title, '麦克风已连接 · 点击下载语音模型');
});

test('the window says the microphone is being prepared until it really records, and Enter before that records nothing', async t => {
  let ready; const gate = new Promise(resolve => { ready = resolve; });
  const f = voiceController(t, { gate }); await flush();
  const opening = f.controller.toggleDictation('terminal', 'session', assert.fail);
  await flush();
  assert.equal(f.controller.useVoice().opening, true); assert.equal(f.started, 0, 'nothing is recorded before the microphone is open');
  assert.equal(f.enter(), true); await flush(); assert.equal(f.controller.useVoice().recording, null);
  ready(); await opening; assert.equal(f.started, 0, 'a cancelled open never starts recording');
  const second = voiceController(t); await flush(); await second.controller.toggleDictation('terminal', 'session', assert.fail);
  assert.equal(second.controller.useVoice().opening, false); assert.equal(second.started, 1);
});

test('phrases are recognized while talking, Enter sends only the rest, and the words come from the finished session', async t => {
  const calls = [], tail = new ArrayBuffer(8);
  const bridge = { transcribeVoiceSegment: async (...args) => { calls.push(['segment', ...args]); return { ok: true, value: { sessionId: args[0], seq: args[1], text: 'hello' } }; },
    finishVoiceSession: async (...args) => { calls.push(['finish', ...args]); return { ok: true, value: { text: 'hello world' } }; },
    cancelVoiceSession: async (...args) => { calls.push(['cancel', ...args]); return { ok: true, value: true }; }, transcribe: assert.fail };
  const f = voiceController(t, { bridge, tail }); await flush();
  await f.controller.toggleDictation('terminal', 'session', assert.fail);
  const phrase = new ArrayBuffer(4); f.phrase(phrase); await flush();
  const [, id, seq, audio, options] = calls[0];
  assert.deepEqual([seq, audio, options], [0, phrase, { projectId: 'project', hotwords: ['README'] }]); assert.equal(f.controller.useVoice().draft, 'hello');
  f.enter(); await flush(); await flush();
  assert.deepEqual(calls[1], ['finish', id, tail, { ...options, progressive: false }]); assert.deepEqual(f.pasted, [['terminal', 'hello world', 'session']]);
  assert.equal(calls.length, 2, 'a finished session is not cancelled'); assert.equal(f.controller.useVoice().draft, '');
});

test('Escape cancels the phrase session, and a late phrase result never reaches the window', async t => {
  const calls = []; let late;
  const bridge = { transcribeVoiceSegment: (...args) => { calls.push(['segment', ...args]); return new Promise(resolve => { late = resolve; }); },
    finishVoiceSession: assert.fail, cancelVoiceSession: async (...args) => { calls.push(['cancel', ...args]); return { ok: true, value: true }; } };
  const f = voiceController(t, { bridge }); await flush();
  await f.controller.toggleDictation('terminal', 'session', assert.fail);
  f.phrase(new ArrayBuffer(4)); await flush(); f.cancel(); await flush();
  assert.deepEqual(calls.map(call => call.slice(0, 2)), [['segment', calls[0][1]], ['cancel', calls[0][1]]]);
  late({ ok: true, value: { text: 'late' } }); f.phrase(new ArrayBuffer(4)); await flush();
  assert.equal(f.controller.useVoice().draft, ''); assert.equal(calls.length, 2, 'nothing more is sent after cancel');
});

// A box that swaps words in place: dictation appends, write replaces the whole text.
function correctedBox(f, id = 'native', sessionId = 'runtime', readable = false) {
  const box = { value: 'say ', writes: [], focus: [] };
  box.unregister = f.controller.dictateInto(id, words => { const at = box.value.length; box.value += words; return { at, value: box.value }; },
    { sessionId, write: (value, caret, focus) => { box.value = value; box.writes.push(value); box.focus.push(focus); }, read: readable ? () => box.value : undefined });
  return box;
}
function correcting(t, transcript) {
  const calls = [], heard = {};
  const bridge = { transcribeVoiceSegment: assert.fail, cancelVoiceSession: async () => ({ ok: true, value: true }),
    finishVoiceSession: async (...args) => { calls.push(args); return { ok: true, value: transcript }; }, onVoiceCorrected: fn => { heard.emit = fn; return () => {}; } };
  return { f: voiceController(t, { bridge }), calls, heard };
}
const dictate = async (f, id = 'native', session = null) => { await f.controller.toggleDictation(id, session, assert.fail); f.enter(); await flush(); await flush(); };

test('a fast correction goes in at once and 恢复原稿 puts the raw words back; the offer ends after 5 s', async t => {
  const { f, calls } = correcting(t, { text: 'open README', rawText: 'open read me', corrected: true }); await flush();
  const box = correctedBox(f); await dictate(f);
  assert.equal(calls[0][2].progressive, true, 'a box that swaps words asks for the progressive result');
  assert.equal(box.value, 'say open README'); assert.equal(f.controller.useVoice().corrected.id, 'native');
  f.controller.restoreVoiceDraft('native');
  assert.equal(box.value, 'say open read me'); assert.equal(f.controller.useVoice().corrected, null);
  await dictate(f); f.timers.filter(timer => timer.delay === 5000).at(-1).run();
  assert.equal(f.controller.useVoice().corrected, null, 'five seconds end the offer'); box.unregister();
});

test('a slow device gets the draft first and the correction swapped in place, with the offer to restore', async t => {
  const { f, heard } = correcting(t, { text: 'git status', rawText: 'git status', corrected: false, pendingCorrectionId: 'c1' }); await flush();
  const box = correctedBox(f); await dictate(f);
  assert.equal(box.value, 'say git status');
  heard.emit({ id: 'other', text: 'x', rawText: 'git status', corrected: true }); assert.equal(box.value, 'say git status', 'another correction is not ours');
  heard.emit({ id: 'c1', text: 'git stash', rawText: 'git status', corrected: true });
  assert.equal(box.value, 'say git stash'); assert.equal(f.controller.useVoice().corrected.id, 'native');
  f.controller.voiceBoxChanged('native', 'say git stash'); assert.ok(f.controller.useVoice().corrected, 'the swap itself is no edit');
  f.controller.voiceBoxChanged('native', 'say git stash!'); assert.equal(f.controller.useVoice().corrected, null, 'an edit ends the offer'); box.unregister();
});

test('a late correction is dropped after an edit, a session switch or 1.5 s', async t => {
  const { f, heard } = correcting(t, { text: 'raw', rawText: 'raw', corrected: false, pendingCorrectionId: 'c1' }); await flush();
  const late = { id: 'c1', text: 'fixed', rawText: 'raw', corrected: true };
  let box = correctedBox(f); await dictate(f);
  f.controller.voiceBoxChanged('native', box.value + ' typed'); heard.emit(late); assert.deepEqual(box.writes, [], 'nothing is swapped'); box.unregister();
  box = correctedBox(f); await dictate(f); box.unregister();
  const next = correctedBox(f, 'native', 'next'); heard.emit(late); assert.deepEqual(next.writes, [], 'the new session never takes it'); next.unregister();
  box = correctedBox(f); await dictate(f); f.timers.filter(timer => timer.delay === 1500).at(-1).run();
  heard.emit(late); assert.deepEqual(box.writes, []); assert.equal(f.controller.useVoice().corrected, null); box.unregister();
});

test('a late correction never takes the focus while 恢复原稿 does, and words typed before the box reported them are never overwritten', async t => {
  const { f, heard } = correcting(t, { text: 'git status', rawText: 'git status', corrected: false, pendingCorrectionId: 'c1' }); await flush();
  const late = { id: 'c1', text: 'git stash', rawText: 'git status', corrected: true };
  let box = correctedBox(f, 'native', 'runtime', true); await dictate(f);
  heard.emit(late); f.controller.restoreVoiceDraft('native');
  assert.equal(box.value, 'say git status'); assert.deepEqual(box.focus, [false, true]); box.unregister();
  box = correctedBox(f, 'native', 'runtime', true); await dictate(f);
  box.value += '!'; heard.emit(late);
  assert.deepEqual(box.writes, [], 'the typed box keeps its words'); assert.equal(f.controller.useVoice().corrected, null); box.unregister();
});

test('a terminal asks for the finished words only and gets one paste with no key to take any back', async t => {
  const { f, calls } = correcting(t, { text: 'npm test', rawText: 'npm tests', corrected: true }); await flush();
  await dictate(f, 'terminal', 'session');
  assert.equal(calls[0][2].progressive, false);
  assert.deepEqual(f.pasted, [['terminal', 'npm test', 'session']]); assert.deepEqual(f.written, []);
  assert.equal(f.controller.useVoice().corrected, null);
});

test('unmounting the box ends its offer to restore', async t => {
  const { f } = correcting(t, { text: 'fixed', rawText: 'raw', corrected: true }); await flush();
  const box = correctedBox(f); await dictate(f);
  assert.ok(f.controller.useVoice().corrected); box.unregister();
  assert.equal(f.controller.useVoice().corrected, null); f.controller.restoreVoiceDraft('native'); assert.equal(box.value, 'say fixed');
});

// Seconds of a 220 Hz tone at amplitude (speech stand-in), or of faint noise at amplitude (a quiet room).
const tone = (seconds, amplitude, rate = VOICE_RATE) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => amplitude * Math.sin(2 * Math.PI * 220 * i / rate));
const hush = (seconds, rate = VOICE_RATE) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => .001 * Math.sin(i * 1.7));
const join = (...parts) => {
  const out = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0)); let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; } return out;
};
const seconds = samples => samples.length / VOICE_RATE;
const peak = samples => samples.reduce((top, value) => Math.max(top, Math.abs(value)), 0);

test('silence around the words is cut down to a 150 ms guard either side, and a silent recording leaves nothing', () => {
  const kept = seconds(trimSilence(join(hush(1), tone(.5, .2), hush(1))));
  assert.ok(Math.abs(kept - .8) <= .021, `${kept}s kept`);
  assert.equal(trimSilence(hush(2)).length, 0);
  assert.equal(preprocessVoice(hush(2)).length, 0);
});

test('a recording ended by a key loses the key click at its end, but a very short one is left whole', () => {
  const clicked = join(tone(1, .2), hush(.3), tone(.06, .9));
  assert.ok(Math.abs(seconds(preprocessVoice(clicked, { keyEnded: true })) - 1.15) <= .021, 'ends at the words plus the guard');
  assert.ok(seconds(preprocessVoice(clicked)) > 1.3, 'without a key press the end is speech and stays');
  const short = join(tone(.2, .2), tone(.06, .9));
  assert.equal(preprocessVoice(short, { keyEnded: true }).length, short.length, 'under 400 ms nothing is taken off the end');
});

test('levelling lifts quiet speech with a capped gain and never clips loud speech', () => {
  const quiet = normalizeLevel(tone(1, .01));
  assert.ok(Math.abs(peak(quiet) - .06) < 1e-3, 'gain stops at 6x so room noise is not raised further');
  const loud = normalizeLevel(join(tone(1, .05), tone(.01, 1)));
  assert.ok(peak(loud) <= .95 + 1e-6, 'peaks stay below full scale');
  assert.equal(normalizeLevel(new Float32Array(10)).length, 10);
});

const feed = (segmenter, samples) => { const cuts = []; for (let at = 0; at < samples.length; at += 4096) cuts.push(...segmenter.push(samples.subarray(at, at + 4096))); return cuts; };

test('a 550 ms pause after at least 1.5 s with words cuts the phrase off; a shorter stretch is kept whole', () => {
  const rate = 48000, segmenter = new VoiceSegmenter(rate);
  const cuts = feed(segmenter, join(tone(1.2, .1, rate), hush(.7, rate), tone(.4, .1, rate)));
  assert.equal(cuts.length, 1);
  assert.ok(cuts[0].length / rate > 1.4 && cuts[0].length / rate < 1.7, `${cuts[0].length / rate}s phrase`);
  assert.ok(segmenter.take().length / rate > .6, 'the rest stays for the next phrase or Enter');
  assert.deepEqual(feed(new VoiceSegmenter(rate), join(tone(.5, .1, rate), hush(.6, rate))), [], 'under 1.5 s nothing is cut');
});

test('a phrase with no pause is cut at 18 s at the quietest moment of its last 3 s', () => {
  const rate = 16000, segmenter = new VoiceSegmenter(rate);
  const cuts = feed(segmenter, join(tone(16.5, .1, rate), tone(.04, .02, rate), tone(3, .1, rate)));
  assert.equal(cuts.length, 1);
  assert.ok(Math.abs(cuts[0].length / rate - 16.52) <= .03, `${cuts[0].length / rate}s phrase`);
});
