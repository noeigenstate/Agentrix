const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { VoiceManager, downloadAsset, validateAudio, samplesFromWav, MODELS } = require('../electron/voice.cjs');
const { wavFromSamples } = require('../src/features/voice/voice-audio.ts');
const { buildHotwords, mergeHotwords } = require('../electron/features/voice/hotwords.cjs');
const { createVoiceSegments } = require('../electron/features/voice/segments.cjs');
const { registerVoiceIpc } = require('../electron/features/voice/ipc.cjs');
const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');
const { cleanSettings } = require('../electron/state.cjs');

function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
// Recognitions the test answers by audio name; called(name) resolves with the options once it was asked for.
function recognitions() {
  const calls = new Map();
  const entry = name => { if (!calls.has(name)) calls.set(name, { called: deferred(), result: deferred() }); return calls.get(name); };
  return { take: (name, options) => { entry(name).called.resolve(options); return entry(name).result.promise; },
    called: name => entry(name).called.promise, answer: (name, text) => entry(name).result.resolve(text) };
}
function voiceIpc(voiceManager, extra = {}) {
  const handlers = {};
  const { segments } = registerVoiceIpc({ handle: (name, handler) => { handlers[name] = handler; }, voiceManager, ...extra });
  return { handlers, segments };
}

test('microphone encoder makes bounded mono 16 kHz WAV with safe clipping', () => {
  const samples = new Float32Array(16000); samples[0] = 2; samples[1] = -2; samples[2] = .5;
  const bytes = validateAudio(wavFromSamples(samples));
  assert.equal(bytes.readInt16LE(44), 32767); assert.equal(bytes.readInt16LE(46), -32768); assert.equal(bytes.readInt16LE(48), 16384);
  assert.throws(() => validateAudio(Buffer.from('invalid audio')), /无效/);
  const corrupt = Buffer.from(bytes); corrupt.writeUInt32LE(1, 40); assert.throws(() => validateAudio(corrupt), /无效/);
  assert.throws(() => validateAudio(wavFromSamples(new Float32Array(100))), /太短/);
});

test('offline model download resumes verified bytes and rejects corrupt content', async t => {
  const prefix = path.join(os.tmpdir(), 'agentrix-voice-test-'); const folder = await fs.mkdtemp(prefix);
  t.after(async () => { assert.ok(path.resolve(folder).startsWith(prefix)); await fs.rm(folder, { recursive: true, force: true }); });
  const bytes = Buffer.from('verified model fixture');
  const asset = { url: 'https://example.invalid/model', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const filename = path.join(folder, 'model.bin'); await fs.writeFile(filename + '.partial', bytes.subarray(0, 5));
  const progress = [];
  await downloadAsset(asset, filename, async (_url, options) => { assert.equal(options.headers.Range, 'bytes=5-'); return new Response(bytes.subarray(5), { status: 206, headers: { 'Content-Range': `bytes 5-${bytes.length - 1}/${bytes.length}` } }); }, new AbortController().signal, value => progress.push(value));
  assert.deepEqual(await fs.readFile(filename), bytes); assert.equal(progress.at(-1), bytes.length);
  const bad = path.join(folder, 'bad.bin');
  await assert.rejects(downloadAsset(asset, bad, async () => new Response(Buffer.alloc(bytes.length, 1)), new AbortController().signal, () => {}), /校验失败/);
  await assert.rejects(fs.stat(bad)); await assert.rejects(fs.stat(bad + '.partial'));
});

test('model download falls back to the mirror and keeps the partial bytes', async t => {
  const prefix = path.join(os.tmpdir(), 'agentrix-voice-test-'); const folder = await fs.mkdtemp(prefix);
  t.after(async () => { assert.ok(path.resolve(folder).startsWith(prefix)); await fs.rm(folder, { recursive: true, force: true }); });
  const bytes = Buffer.from('mirrored model fixture');
  const asset = { urls: ['https://primary.invalid/model', 'https://mirror.invalid/model'], size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  const filename = path.join(folder, 'model.onnx'); await fs.writeFile(filename + '.partial', bytes.subarray(0, 4));
  const requested = [];
  await downloadAsset(asset, filename, async (url, options) => {
    requested.push([url, options.headers.Range]);
    if (url.startsWith('https://primary')) throw new TypeError('fetch failed');
    return new Response(bytes.subarray(4), { status: 206, headers: { 'Content-Range': `bytes 4-${bytes.length - 1}/${bytes.length}` } });
  }, new AbortController().signal, () => {});
  assert.deepEqual(requested, [['https://primary.invalid/model', 'bytes=4-'], ['https://mirror.invalid/model', 'bytes=4-']]);
  assert.deepEqual(await fs.readFile(filename), bytes);
});

test('recorded WAV becomes normalized samples for the recognizer', () => {
  const samples = new Float32Array(16000); samples[0] = .5; samples[1] = -1;
  const decoded = samplesFromWav(validateAudio(wavFromSamples(samples)));
  assert.equal(decoded.length, 16000); assert.ok(Math.abs(decoded[0] - .5) < 1e-4); assert.equal(decoded[1], -1);
});

test('the files of every recognizer are pinned and verified by size and SHA-256 on both hosts', () => {
  for (const [id, model] of Object.entries(MODELS)) {
    assert.ok(model.files.length >= 2, id); assert.ok(model.label && model.directory, id);
    for (const file of model.files) {
      assert.match(file.sha256, /^[0-9a-f]{64}$/); assert.ok(file.size > 0);
      assert.deepEqual(file.urls.map(url => new URL(url).host), ['huggingface.co', 'hf-mirror.com']);
      assert.ok(file.urls.every(url => /\/resolve\/[0-9a-f]{40}\//.test(url)), 'downloads are pinned to one repository revision');
    }
    // Every file the recognizer opens is one of the verified downloads.
    const opened = JSON.stringify(model.config(name => `<${name}>`)).match(/<[^>]+>/g);
    assert.deepEqual(opened.filter(name => !model.files.some(file => `<${file.name}>` === name || file.name.startsWith(name.slice(1, -1) + '/'))), [], id);
  }
});

test('the recognizer is released when idle and loads again for the next recording', async t => {
  const voice = new VoiceManager({ directory: os.tmpdir(), idle: 40, worker: path.join(__dirname, 'helpers/voice-worker-stub.cjs') });
  t.after(() => voice.close());
  // Stands for a downloaded model; the stub worker never opens it.
  voice.initialized = Promise.resolve(); voice.runtimeReady = true; voice.status.sensevoice.phase = 'ready';
  const released = async () => { for (let tries = 0; voice.worker && tries < 2000; tries++) await new Promise(resolve => setTimeout(resolve, 1)); return !voice.worker; };
  await voice.warm();
  const first = voice.worker;
  assert.ok(first, 'warming at the start of a recording loads the recognizer');
  assert.ok(await released(), 'released once idle');
  assert.equal(await voice.transcribe(wavFromSamples(new Float32Array(16000))), 'heard');
  assert.ok(voice.worker && voice.worker !== first);
  assert.ok(await released());
});

test('a chosen model downloads while dictation keeps using the default, then takes over between recordings', async t => {
  const prefix = path.join(os.tmpdir(), 'agentrix-voice-test-'); const folder = await fs.mkdtemp(prefix);
  const bytes = Buffer.from('larger model fixture');
  MODELS.fixture = { label: 'Fixture', directory: 'fixture', files: [{ name: 'model.onnx', urls: ['https://example.invalid/model'], size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }], config: file => ({ fixture: file('model.onnx') }) };
  let release; const served = new Promise(resolve => { release = resolve; });
  const states = [];
  const voice = new VoiceManager({ directory: folder, idle: 1000, worker: path.join(__dirname, 'helpers/voice-worker-stub.cjs'), changed: state => states.push(state), fetcher: async () => { await served; return new Response(bytes); } });
  t.after(async () => { voice.close(); delete MODELS.fixture; assert.ok(path.resolve(folder).startsWith(prefix)); await fs.rm(folder, { recursive: true, force: true }); });
  voice.initialized = Promise.resolve(); voice.runtimeReady = true; voice.status.sensevoice.phase = 'ready';
  voice.choose('fixture'); await new Promise(resolve => setImmediate(resolve));
  let state = await voice.getState();
  assert.deepEqual([state.choice, state.active, state.ready, state.model], ['fixture', 'sensevoice', true, 'SenseVoice Small']);
  assert.equal(state.models.find(model => model.id === 'fixture').phase, 'downloading');
  assert.equal(await voice.transcribe(wavFromSamples(new Float32Array(16000))), 'heard');
  assert.equal(voice.workerModel, 'sensevoice', 'recordings go to the default while the chosen model downloads');
  const first = voice.worker;
  release(); await voice.download.promise;
  state = await voice.getState();
  assert.deepEqual([state.active, state.model, state.phase], ['fixture', 'Fixture', 'ready']);
  assert.deepEqual(await fs.readFile(path.join(folder, 'fixture', 'model.onnx')), bytes);
  assert.equal(await voice.transcribe(wavFromSamples(new Float32Array(16000))), 'heard');
  assert.equal(voice.workerModel, 'fixture'); assert.notEqual(voice.worker, first, 'the next recording loads the chosen model');
  assert.ok(states.some(item => item.phase === 'transcribing'));
  voice.choose('sensevoice');
  assert.equal((await voice.getState()).active, 'sensevoice', 'choosing back switches at once');
});

test('a downloaded model stays in use when the chosen one and the default are both missing', () => {
  const voice = new VoiceManager({ directory: os.tmpdir(), model: 'sensevoice' });
  voice.status.qwen3.phase = 'ready';
  assert.equal(voice.active(), 'qwen3');
  voice.status.sensevoice.phase = 'ready';
  assert.equal(voice.active(), 'sensevoice', 'the chosen model once it is there');
});

test('choosing a model back while its download is being stopped starts it again', async t => {
  const prefix = path.join(os.tmpdir(), 'agentrix-voice-test-'); const folder = await fs.mkdtemp(prefix);
  const bytes = Buffer.from('fixture'), sha256 = createHash('sha256').update(bytes).digest('hex');
  MODELS.fixture = { label: 'Fixture', directory: 'fixture', files: [{ name: 'model.onnx', urls: ['https://example.invalid/m'], size: bytes.length, sha256 }], config: file => ({ fixture: file('model.onnx') }) };
  let calls = 0;
  const fetcher = async (_url, { signal }) => { calls++; if (calls === 1) await new Promise((_, reject) => signal.addEventListener('abort', () => setTimeout(() => reject(new Error('aborted')), 30))); return new Response(bytes); };
  const voice = new VoiceManager({ directory: folder, fetcher });
  t.after(async () => { voice.close(); delete MODELS.fixture; await fs.rm(folder, { recursive: true, force: true }); });
  voice.initialized = Promise.resolve(); voice.runtimeReady = true; voice.status.sensevoice.phase = 'ready';
  voice.choose('fixture');
  for (let tries = 0; tries < 200 && !calls; tries++) await new Promise(resolve => setTimeout(resolve, 5));
  voice.choose('sensevoice'); voice.choose('fixture');
  for (let tries = 0; tries < 200 && voice.status.fixture.phase !== 'ready'; tries++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(voice.status.fixture.phase, 'ready'); assert.equal(calls, 2);
});

test('hotwords drop case-insensitive duplicates, keep built-in spelling and stay within 40 words and 380 characters', () => {
  assert.equal(mergeHotwords([['readme', 'Agentrix'], ['README', 'agentrix', ' 热词 ']]), 'README,Agentrix,热词');
  assert.equal(mergeHotwords([Array.from({ length: 60 }, (_, index) => `word${index}`)]).split(',').length, 40);
  const long = mergeHotwords([Array.from({ length: 30 }, (_, index) => `${'x'.repeat(30)}${index}`)]);
  assert.ok(long.length <= 380); assert.equal(long.split(',').length, 11);
});

test('hotwords take the window words, then settings, then the project folder, branch and package.json', async t => {
  const prefix = path.join(os.tmpdir(), 'agentrix-voice-hotwords-'), folder = await fs.mkdtemp(prefix);
  t.after(async () => { assert.ok(path.resolve(folder).startsWith(prefix)); await fs.rm(folder, { recursive: true, force: true }); });
  await fs.mkdir(path.join(folder, '.git')); await fs.writeFile(path.join(folder, '.git', 'HEAD'), 'ref: refs/heads/voice-batch\n');
  const dependencies = { react: '1', '@types/node': '1', 'sherpa-onnx-node': '1' };
  await fs.writeFile(path.join(folder, 'package.json'), JSON.stringify({ name: '@scope/demo-app', version: '1.7.0', dependencies }));
  const words = (await buildHotwords({ projectPath: folder, hotwords: ['useEffect'], settingsHotwords: 'Tauri，Vite\nreadme' })).split(',');
  assert.deepEqual(words.slice(0, 10), ['useEffect', 'Tauri', 'Vite', 'README', path.basename(folder), 'voice-batch', 'demo-app', '1.7.0', 'React', 'sherpa-onnx-node']);
  assert.ok(!words.includes('node') && words.includes('Agentrix'));
  assert.match(await buildHotwords({ projectPath: path.join(folder, 'missing') }), /^missing,README,Git,/);
});

test('segments finishing out of order are joined in seq order, with spaces only between Latin words', async () => {
  const calls = recognitions();
  const { handlers, segments } = voiceIpc({ usesHotwords: async () => true, recognizeAudio: (audio, options) => calls.take(String(audio), options) },
    { findProject: () => ({ kind: 'ssh', path: '/srv' }), getSettings: () => ({ voiceHotwords: 'Tauri' }) });
  const first = handlers['voice:segment']('s1', 0, 'a0', { projectId: 'p', hotwords: ['useEffect'] });
  const second = handlers['voice:segment']('s1', 1, 'a1');
  const [{ hotwords }] = await Promise.all([calls.called('a0'), calls.called('a1')]);
  calls.answer('a1', 'README file');
  assert.deepEqual(await second, { sessionId: 's1', seq: 1, text: 'README file' });
  const finished = handlers['voice:finish']('s1', Buffer.from('tail'));
  calls.answer('a0', '打开'); await calls.called('tail'); calls.answer('tail', 'and commit');
  assert.deepEqual(await first, { sessionId: 's1', seq: 0, text: '打开' });
  assert.deepEqual(await finished, { text: '打开README file and commit', rawText: '打开README file and commit', corrected: false });
  assert.match(hotwords, /^useEffect,Tauri,README,/); assert.ok(!hotwords.split(',').includes('srv'), 'SSH projects are not read');
  assert.equal(segments.size, 0);
});

test('a cancelled session drops pending and late segments, and invalid requests are refused', async () => {
  const calls = recognitions();
  const { handlers, segments } = voiceIpc({ usesHotwords: async () => false, recognizeAudio: (audio, options) => calls.take(String(audio), options) });
  const running = handlers['voice:segment']('s2', 0, 'a');
  const { skip, hotwords } = await calls.called('a');
  assert.equal(hotwords, '');
  assert.equal(handlers['voice:cancel']('s2'), true); assert.equal(skip(), true);
  calls.answer('a', '丢弃');
  assert.deepEqual(await running, { sessionId: 's2', seq: 0, text: '' });
  assert.deepEqual(await handlers['voice:segment']('s2', 1, 'b'), { sessionId: 's2', seq: 1, text: '' });
  await assert.rejects(handlers['voice:finish']('s2', null), /已取消/);
  await assert.rejects(handlers['voice:segment']('', 0, 'a'), /无效的语音分段请求/);
  await assert.rejects(handlers['voice:segment']('s3', 1.5, 'a'), /无效的语音分段请求/);
  assert.throws(() => handlers['voice:cancel']('x'.repeat(65)), /无效的语音分段请求/);
  segments.close(); assert.equal(segments.size, 0);
});

test('closing the segments ends open sessions as cancelled, so their queued work is skipped', async () => {
  const calls = recognitions();
  const segments = createVoiceSegments({ recognize: (audio, options, skip) => calls.take(String(audio), { ...options, skip }) });
  const running = segments.segment('s5', 0, 'a');
  const { skip } = await calls.called('a');
  segments.close(); assert.equal(segments.size, 0); assert.equal(skip(), true);
  calls.answer('a', '丢弃'); assert.deepEqual(await running, { sessionId: 's5', seq: 0, text: '' });
});

test('a recognition the worker cannot take or never answers leaves no timer or entry, and a stuck worker is let go', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const voice = new VoiceManager({ directory: os.tmpdir() });
  t.after(() => voice.close());
  voice.engine = () => { throw new Error('no worker'); };
  await assert.rejects(voice.decode(new Float32Array(4)), /no worker/); assert.equal(voice.requests.size, 0);
  let terminated = 0;
  voice.engine = () => (voice.worker = { postMessage() {}, terminate() { terminated++; } });
  const stuck = voice.decode(new Float32Array(4));
  t.mock.timers.tick(2 * 60 * 1000);
  await assert.rejects(stuck, /识别超时/);
  assert.deepEqual([terminated, voice.requests.size, voice.worker], [1, 0, null]);
});

test('a session left unfinished is forgotten after its time to live', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const segments = createVoiceSegments({ recognize: () => new Promise(() => {}), ttl: 1000 });
  void segments.segment('s4', 0, 'a');
  assert.equal(segments.size, 1); t.mock.timers.tick(1000); assert.equal(segments.size, 0);
});

test('the single-argument transcribe call still works and hotwords reach the worker only for Qwen3-ASR', async t => {
  const transcribed = [];
  const { handlers } = voiceIpc({ usesHotwords: async () => false, transcribe: async (...args) => { transcribed.push(args); return 'text'; } });
  assert.equal(await handlers['voice:transcribe']('wav'), 'text'); assert.deepEqual(transcribed, [['wav', { hotwords: '' }]]);
  const voice = new VoiceManager({ directory: os.tmpdir() });
  t.after(() => voice.close());
  voice.initialized = Promise.resolve(); voice.runtimeReady = true; voice.status.qwen3.phase = 'ready';
  const posted = [];
  voice.engine = () => {
    voice.workerModel = voice.active();
    return { postMessage: message => { posted.push(message); queueMicrotask(() => voice.requests.get(message.id).resolve(`part${posted.length}`)); } };
  };
  // 40 seconds of sound with a quiet 40 ms at 18 seconds: cut there, inside the 16-22 second window.
  const samples = new Float32Array(40 * 16000).fill(.3); samples.fill(0, 18 * 16000, 18 * 16000 + 640);
  assert.equal(await voice.usesHotwords(), true);
  assert.equal(await voice.transcribe(wavFromSamples(samples), { hotwords: 'README,Git' }), 'part1 part2');
  assert.deepEqual(posted.map(message => [message.samples.length, message.hotwords]), [[18 * 16000 + 160, 'README,Git'], [22 * 16000 - 160, 'README,Git']]);
  assert.equal(await voice.recognizeAudio(wavFromSamples(new Float32Array(1000)), { partial: true }), '');
  voice.status.qwen3.phase = 'missing'; voice.status.sensevoice.phase = 'ready';
  assert.equal(await voice.transcribe(wavFromSamples(new Float32Array(16000)), { hotwords: 'README' }), 'part3');
  assert.equal(posted.length, 3); assert.equal(posted[2].hotwords, undefined);
});

test('voiceHotwords is trimmed and capped in the store and refused over 500 characters from the window', () => {
  assert.equal(cleanSettings({}).voiceHotwords, ''); assert.equal(cleanSettings({ voiceHotwords: 5 }).voiceHotwords, '');
  assert.equal(cleanSettings({ voiceHotwords: '  Tauri, Vite \n' }).voiceHotwords, 'Tauri, Vite');
  assert.equal(cleanSettings({ voiceHotwords: 'x'.repeat(600) }).voiceHotwords.length, 500);
  const handlers = {}, written = [];
  registerWorkspaceIpc({ handle: (name, handler) => { handlers[name] = handler; }, updateStoreSettings: patch => written.push(patch),
    broadcast() {}, clearRestorePlans() {}, chooseVoiceModel() {}, getSettings: () => ({}) });
  handlers['workspace:settings']({ voiceHotwords: 'Tauri' });
  assert.throws(() => handlers['workspace:settings']({ voiceHotwords: 'x'.repeat(501) }), /最多 500/);
  assert.throws(() => handlers['workspace:settings']({ voiceHotwords: ['x'] }), /无效的设置/);
  assert.deepEqual(written, [{ voiceHotwords: 'Tauri' }]);
});
