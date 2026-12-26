const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { createVoiceSegments } = require('../electron/features/voice/segments.cjs');

const turns = async () => { for (let round = 0; round < 24; round++) await null; };

// The real controller on a microphone that hears at once; every recognition waits in `answers` until the test gives its words.
async function dictation(t, phrased) {
  const events = new Map(), answers = [], pasted = [], errors = [], cancelled = []; let subscribed = false;
  const hear = () => new Promise(resolve => answers.push(text => resolve({ ok: true, value: { text } })));
  const phrases = { transcribeVoiceSegment: assert.fail, finishVoiceSession: hear, cancelVoiceSession: async id => { cancelled.push(id); return { ok: true, value: true }; } };
  stubGlobals(t, { CSS: { escape: value => value }, document: { hidden: false, querySelector: () => null, addEventListener: (name, run) => events.set(name, run) },
    navigator: { mediaDevices: { addEventListener() {}, enumerateDevices: async () => [{ kind: 'audioinput' }] } },
    window: { agentrix: { onVoiceState() {}, getVoiceState: async () => ({ ok: true, value: { ready: true } }), warmVoice() {}, transcribe: hear,
      pasteTerminal: async (id, text) => { pasted.push([id, text]); return { ok: true }; }, ...(phrased ? phrases : {}) } } });
  const { useVoice, toggleDictation } = rendererLoader({
    react: { useEffect() {}, useSyncExternalStore: (subscribe, get) => { if (!subscribed) { subscribed = true; subscribe(() => {}); } return get(); } },
    './voice-audio': { MicrophoneCapture: class { async open() {} async close() {} startRecording() {} async stopRecording() { return new ArrayBuffer(4); } } },
    './voice-context': { voiceContext: () => ({}) }, './i18n': { t: text => text }, './platform': {}, './shortcuts': { shortcut: () => '' } })('src/features/voice/voice-input.ts');
  useVoice(); await turns();
  return { answers, pasted, errors, cancelled, voice: useVoice, toggle: (id = 't1') => toggleDictation(id, 's1', message => errors.push(message)),
    hide() { document.hidden = true; events.get('visibilitychange')?.(); document.hidden = false; },
    escape() { let taken = false; events.get('keydown')({ key: 'Escape', preventDefault() { taken = true; }, stopPropagation() {} }); return taken; } };
}

for (const phrased of [false, true]) {
  test(`Escape while the words are being recognized pastes nothing and frees the microphone at once, ${phrased ? 'in phrases' : 'whole'}`, async t => {
    const f = await dictation(t, phrased);
    await f.toggle(); const ending = f.toggle(); await turns();
    assert.deepEqual([f.voice().recording, f.voice().busy, f.answers.length], [null, 't1', 1]);
    f.escape(); await ending;
    assert.deepEqual([f.voice().busy, f.cancelled.length], [null, phrased ? 1 : 0]);
    assert.equal(f.escape(), false, 'with nothing left to cancel, Escape is the terminal’s again');
    // The next recording is under way when the dropped words arrive: they neither go in nor disturb it.
    await f.toggle('t2'); f.answers[0]('dropped'); await turns();
    assert.deepEqual([f.pasted, f.voice().recording], [[], 't2']);
    const next = f.toggle('t2'); await turns(); f.answers[1]('kept'); await next;
    assert.deepEqual([f.pasted, f.errors, f.voice().busy], [[['t2', 'kept']], [], null]);
  });
}

test('a window covered or minimized while the owner talks, and while the words are recognized, cancels nothing', async t => {
  const f = await dictation(t, true);
  await f.toggle(); f.hide(); await turns();
  assert.equal(f.voice().recording, 't1');
  const ending = f.toggle(); await turns(); f.hide(); f.answers[0]('all of it'); await ending;
  assert.deepEqual([f.pasted, f.errors, f.cancelled], [[['t1', 'all of it']], [], []]);
});

test('the time limit of a recording is told by its sound, however slow the window’s timers are', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { MicrophoneCapture } = require('../src/features/voice/voice-audio.ts'), rate = 100;
  let ended = 0;
  const capture = Object.assign(new MicrophoneCapture(), { context: { sampleRate: rate } });
  capture.startRecording(); capture.onLimit = () => ended++;
  capture.record(new Float32Array(299 * rate), .1); assert.equal(ended, 0);
  capture.record(new Float32Array(2 * rate), .1);
  assert.deepEqual([ended, capture.count], [1, 300 * rate], 'five minutes, and no sound past them');
});

test('two recordings in a row both go in, and one asked for while the last is recognized is refused as before', async t => {
  const f = await dictation(t, true);
  for (const words of ['one', 'two']) {
    await f.toggle(); const ending = f.toggle(); await turns();
    await f.toggle(); assert.equal(f.errors.pop(), '正在识别上一段语音，请稍候。');
    f.answers.pop()(words); await ending;
  }
  assert.deepEqual([f.pasted, f.cancelled], [[['t1', 'one'], ['t1', 'two']], []]);
});

test('a session cancelled while its text is being corrected gives no text', async () => {
  const correcting = Promise.withResolvers(), corrected = Promise.withResolvers();
  const segments = createVoiceSegments({ recognize: async audio => audio, finalize: text => { correcting.resolve(text); return corrected.promise; } });
  await segments.segment('s', 0, 'heard');
  const finished = segments.finish('s', null);
  assert.equal(await correcting.promise, 'heard');
  segments.cancel('s'); corrected.resolve({ text: 'fixed' });
  await assert.rejects(finished, /已取消/);
});

test('the tail is not recognized once a phrase failed or the session was cancelled', async () => {
  const heard = [], first = Promise.withResolvers();
  const segments = createVoiceSegments({ recognize: async audio => { heard.push(audio); if (audio === 'bad') throw new Error('boom'); return first.promise; } });
  await assert.rejects(segments.segment('s1', 0, 'bad'), /boom/);
  await assert.rejects(segments.finish('s1', Buffer.from('tail')), /boom/);
  const running = segments.segment('s2', 0, 'slow'), finished = segments.finish('s2', Buffer.from('tail'));
  segments.cancel('s2'); first.resolve('late');
  await assert.rejects(finished, /已取消/); assert.equal((await running).text, '');
  assert.deepEqual(heard, ['bad', 'slow']);
});

test('cancelling unknown or finished sessions takes bounded memory, and a segment after its cancel is still not recognized', async () => {
  const segments = createVoiceSegments({ recognize: async audio => audio === 'ok' ? 'ok' : assert.fail('recognized after its cancel') });
  await segments.segment('done', 0, 'ok'); await segments.finish('done', null); assert.equal(segments.size, 0);
  segments.cancel('done');
  for (let index = 0; index < 1000; index++) segments.cancel(`unknown${index}`);
  assert.equal(segments.size, 100);
  assert.deepEqual(await segments.segment('unknown999', 0, 'late'), { sessionId: 'unknown999', seq: 0, text: '' });
  await assert.rejects(segments.finish('unknown999', Buffer.from('late')), /已取消/);
  segments.close(); assert.equal(segments.size, 0);
});
