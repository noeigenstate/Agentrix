const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { samplesFromWav, validateAudio } = require('../electron/voice.cjs');

const { hearVideo, pieceEnd, joinSpeech, MAX_SPEECH_SECONDS, MAX_SPEECH_BYTES } = rendererLoader({}, /video-/)('src/features/native-session/video-speech.ts');
const RATE = 16000, ok = value => ({ ok: true, value });

// A window whose decoder answers `sound` (samples of one channel, or an error) and whose recognizer answers `answer`.
function speechWindow(t, { sound = new Float32Array(RATE).fill(.2), ready = true, answer = () => ok('你好') } = {}) {
  const calls = [], globals = {
    window: { agentrix: { getVoiceState: async () => ok({ ready }), transcribe: async wav => { calls.push(samplesFromWav(validateAudio(wav)).length); return answer(calls.length); } } },
    OfflineAudioContext: class { constructor(...args) { assert.deepEqual(args, [1, 1, RATE]); }
      async decodeAudioData() { if (sound instanceof Error) throw sound; return { length: sound.length, numberOfChannels: 1, getChannelData: () => sound }; } },
  };
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => before ? Object.defineProperty(globalThis, key, before) : delete globalThis[key]);
  }
  return calls;
}
const file = (size = 8) => ({ size, arrayBuffer: async () => new ArrayBuffer(8) });

test('a long stretch ends at its quietest late moment and speech joins as it reads', () => {
  const samples = new Float32Array(22 * RATE).fill(.3); samples.fill(0, 18 * RATE, 18.1 * RATE);
  assert.ok(pieceEnd(samples) > 18 * RATE && pieceEnd(samples) < 18.1 * RATE);
  assert.equal(pieceEnd(samples.subarray(0, RATE)), RATE);
  assert.equal(joinSpeech(['Hello there.', ' ', 'Open it', '打开', '设置']), 'Hello there. Open it打开设置');
});

test('speech goes to the recognizer in pieces it accepts, silence and music do not count as words', async t => {
  const sound = new Float32Array(50 * RATE + 100).fill(.2); sound.fill(0, 0, 22 * RATE);
  const shares = [], calls = speechWindow(t, { sound, answer: at => at === 1 ? { ok: false, error: '没有识别到文字，请靠近麦克风重试。' } : ok({ text: `第${at}段` }) });
  assert.deepEqual(await hearVideo(file(), 50, true, undefined, share => shares.push(share)), { said: '第2段', quiet: 'none' });
  assert.equal(calls.length, 2, 'the silent piece is not sent');
  assert.ok(calls.every(length => length >= RATE / 2 && length <= 22 * RATE));
  assert.equal(shares.at(-1), 1);
});

test('why there is no speech is told, and nothing is read when it cannot be heard', async t => {
  const unread = { size: 8, arrayBuffer: () => assert.fail('the file was read') };
  let calls = speechWindow(t, { ready: false });
  assert.deepEqual(await hearVideo(unread, 5, true), { said: null, quiet: 'no-model' });
  assert.equal((await hearVideo(unread, 5, false)).quiet, 'no-audio');
  assert.equal((await hearVideo(unread, MAX_SPEECH_SECONDS + 1, true)).quiet, 'too-long');
  assert.equal((await hearVideo({ ...unread, size: MAX_SPEECH_BYTES + 1 }, 5, true)).quiet, 'too-long');
  assert.equal(calls.length, 0);
  speechWindow(t, { sound: new Error('no decoder') }); assert.equal((await hearVideo(file(), 5, true)).quiet, 'failed');
  speechWindow(t, { answer: () => ({ ok: false, error: '识别超时' }) }); assert.equal((await hearVideo(file(), 5, true)).quiet, 'failed');
  calls = speechWindow(t, { sound: new Float32Array(RATE) });
  assert.deepEqual([(await hearVideo(file(), 5, true)).quiet, calls.length], ['no-audio', 0]);
});

test('a clip with music and no words is not one without sound', async t => {
  const calls = speechWindow(t, { answer: () => ({ ok: false, error: '没有识别到文字，请靠近麦克风重试。' }) });
  assert.deepEqual([await hearVideo(file(), 1, true), calls.length], [{ said: null, quiet: 'none' }, 1]);
  speechWindow(t, { answer: () => ok(' ') });
  assert.deepEqual(await hearVideo(file(), 1, true), { said: null, quiet: 'none' });
});

test('an abort ends the wait for the recognizer and sends no further piece', async t => {
  const stop = new AbortController(), calls = speechWindow(t, { sound: new Float32Array(60 * RATE).fill(.2), answer: () => { stop.abort(); return new Promise(() => {}); } });
  await assert.rejects(hearVideo(file(), 60, true, stop.signal), { name: 'AbortError' });
  assert.equal(calls.length, 1);
});
