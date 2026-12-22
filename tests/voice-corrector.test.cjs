const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const { buildContext, buildCorrectionRequest, estimateTokens, guardCorrection, correctText, deliverCorrection, SYSTEM_PROMPT } = require('../electron/features/voice/corrector.cjs');
const { registerVoiceIpc } = require('../electron/features/voice/ipc.cjs');
const { VoiceManager } = require('../electron/voice.cjs');
const { wavFromSamples } = require('../src/features/voice/voice-audio.ts');

const answer = text => async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ text }) } }] }));

test('the request is deterministic, JSON-only, bounded, and its context stays within 150 tokens', () => {
  const context = { projectName: 'x'.repeat(50), activeFiles: ['src/a/App.tsx', 'b.ts'], hotwords: ['useEffect'], beforeCursor: 'y'.repeat(200) };
  const body = buildCorrectionRequest('打开油思爱费克特', context);
  assert.deepEqual([body.temperature, body.top_k, body.seed, body.chat_template_kwargs.enable_thinking, body.max_tokens], [0, 1, 42, false, 28]);
  assert.equal(body.response_format.json_schema.schema.required[0], 'text'); assert.equal(body.messages[0].content, SYSTEM_PROMPT);
  assert.match(body.messages[1].content, /项目：x{32}\n文件：App\.tsx, b\.ts\n热词：useEffect\n光标前：y{80}\n<draft>\n打开油思爱费克特\n<\/draft>$/);
  assert.equal(buildCorrectionRequest('字'.repeat(400)).max_tokens, 256);
  const list = (count, make) => Array.from({ length: count }, (_, i) => make(i));
  const crowded = buildContext({ projectName: '项目', activeFiles: list(20, i => `文件${i}.ts`), hotwords: list(40, i => `热词${i}号`), beforeCursor: '光'.repeat(80) });
  assert.ok(estimateTokens(crowded) <= 150); assert.ok(crowded.split('\n')[1].split(', ').length <= 8);
});

test('every guard falls back to the recognized text', () => {
  const raw = '帮我把这个函数改成异步的';
  assert.deepEqual(guardCorrection(raw, '帮我把这个函数改成异步的。'), { text: '帮我把这个函数改成异步的。' });
  assert.equal(guardCorrection(raw, '  ').fallbackReason, 'empty');
  assert.equal(guardCorrection(raw, '<think>嗯</think>帮我把这个函数改成异步的').fallbackReason, 'think');
  assert.equal(guardCorrection(raw, '帮我改').fallbackReason, 'length');
  assert.equal(guardCorrection(raw, raw + '，并且顺便把所有测试都补上再提交').fallbackReason, 'length');
  assert.equal(guardCorrection(raw, '好的，帮我把这个函数改成异步').fallbackReason, 'preamble');
  assert.equal(guardCorrection('Sure thing, rename it', 'Sure thing, rename it.').text, 'Sure thing, rename it.', 'a draft that opens that way keeps it');
  assert.equal(guardCorrection(raw, '今天天气很好我们一起去公园').fallbackReason, 'similarity');
  assert.equal(guardCorrection('打开油思爱费克特', '打开useEffect', ['useEffect']).text, '打开useEffect', 'a hotword replacement is exempt from similarity');
  assert.equal(guardCorrection('你好', '作为AI我无法回答').fallbackReason, 'preamble');
});

test('a hotword counts only as a whole word and never exempts an off-topic answer from similarity', () => {
  const hotwords = ['PR', 'CI', 'API', 'CLI', 'Git', 'bug'];
  assert.equal(guardCorrection('帮我打印日志', 'print今天天气真好', hotwords).fallbackReason, 'similarity', 'PR inside print is no hotword');
  assert.equal(guardCorrection('帮我把这个函数改成异步的', '今天天气很好我们去提个PR吧', hotwords).fallbackReason, 'similarity');
  assert.equal(guardCorrection('帮我提一个批阿', '帮我提一个PR', hotwords).text, '帮我提一个PR');
});

test('the model answer is taken through the guards, and a slow or failing server keeps the recognized text', async t => {
  const taken = await correctText({ rawText: '打开瑞德米', context: { hotwords: ['README'] }, request: answer('打开README') });
  assert.deepEqual(taken, { text: '打开README', rawText: '打开瑞德米', corrected: true });
  assert.equal((await correctText({ rawText: '打开文件', request: answer('以下是修改后的文本') })).fallbackReason, 'preamble');
  assert.equal((await correctText({ rawText: '打开文件', request: async () => new Response('{}', { status: 500 }) })).fallbackReason, 'http');
  assert.equal((await correctText({ rawText: '打开文件', request: async () => { throw new Error('refused'); } })).fallbackReason, 'error');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let aborted;
  const slow = correctText({ rawText: '打开文件', request: (_body, signal) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }) });
  t.mock.timers.tick(1500);
  assert.deepEqual(await slow, { text: '打开文件', rawText: '打开文件', corrected: false, fallbackReason: 'timeout' }); assert.ok(aborted);
});

test('a progressive window gets the heard text after 450 ms and the correction later; others wait for the final text', async t => {
  const final = { text: '打开README', rawText: '打开瑞德米', corrected: true }, events = [];
  assert.equal(await deliverCorrection({ rawText: '打开瑞德米', correction: Promise.resolve(final), progressive: true }), final);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finish; const correction = new Promise(resolve => { finish = resolve; });
  const quick = deliverCorrection({ rawText: '打开瑞德米', correction, progressive: true, notify: event => events.push(event), id: 'c1' });
  t.mock.timers.tick(450);
  assert.deepEqual(await quick, { text: '打开瑞德米', rawText: '打开瑞德米', corrected: false, pendingCorrectionId: 'c1' });
  finish(final); await correction; await null;
  assert.deepEqual(events, [{ id: 'c1', ...final }]);
  const atomic = deliverCorrection({ rawText: '打开瑞德米', correction: Promise.resolve(final), progressive: false });
  assert.equal(await atomic, final);
});

test('voice:finish and voice:transcribe run the corrector with the project context only when it is ready', async () => {
  const handlers = {}, asked = [], sent = [];
  const voiceManager = { usesHotwords: async () => false, recognizeAudio: async () => '打开瑞德米', transcribe: async () => '打开瑞德米', configure() {},
    ready: false, correctorModel() { return this.ready ? 'qwen3-0.6b' : null; },
    correct: async (rawText, context) => { asked.push(context); return { text: '打开README', rawText, corrected: true }; } };
  registerVoiceIpc({ handle: (name, handler) => { handlers[name] = handler; }, voiceManager, send: (...args) => sent.push(args),
    findProject: () => ({ kind: 'ssh', name: 'demo', path: '/srv' }), getSettings: () => ({ voiceHotwords: 'README' }) });
  assert.equal(await handlers['voice:transcribe']('wav'), '打开瑞德米', 'no corrector: the text alone');
  voiceManager.ready = true;
  assert.deepEqual(await handlers['voice:transcribe']('wav', { projectId: 'p', activeFiles: ['a.ts'], beforeCursor: 'x' }), { text: '打开README', rawText: '打开瑞德米', corrected: true });
  await handlers['voice:segment']('s', 0, 'a');
  assert.deepEqual(await handlers['voice:finish']('s', null, { progressive: true }), { text: '打开README', rawText: '打开瑞德米', corrected: true });
  assert.equal(asked[0].projectName, 'demo'); assert.deepEqual(asked[0].activeFiles, ['a.ts']); assert.equal(asked[0].hotwords[0], 'README');
  assert.deepEqual(sent, []); assert.ok(handlers['voice:prepareCorrector'] && handlers['voice:cancelCorrector']);
});

// A manager whose GGUF recognizer and llama.cpp server are present; server(role) answers requests for that role.
function gpuManager(t, serve, options = {}) {
  const voice = new VoiceManager({ directory: os.tmpdir(), hardware: { backend: 'vulkan', gpuName: null }, listDevices: async () => [{ id: 'Vulkan0', name: 'Test GPU' }],
    llamaAsset: { size: 1, kind: 'vulkan', sha256: 'x' },
    llamaRuntime: { ensure: async (role, files) => { const server = serve(role, files); if (!server) throw new Error('no start'); return server; }, stop: async () => {}, close: async () => {} },
    model: 'qwen3-1.7b', worker: require('node:path').join(__dirname, 'helpers/voice-worker-stub.cjs'), ...options });
  t.after(() => voice.close());
  voice.initialized = Promise.resolve(); voice.runtimeReady = true; voice.llamaReady = true;
  voice.status.sensevoice.phase = 'ready'; voice.gguf['qwen3-1.7b'].phase = 'ready';
  return voice;
}

test('recognition keeps GPU after transient HTTP or timeout errors, trips the breaker on driver or process faults, and honours CPU only', async t => {
  const calls = [];
  let mode = 'ok';
  const voice = gpuManager(t, (role, files) => ({ request: async (pathname, { body }) => {
    calls.push([role, pathname, files.gpu, body.get('prompt')]);
    if (mode === 'http') return new Response('{}', { status: 500 });
    if (mode === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    if (mode === 'crash') throw new Error('llama-server exited (1): Vulkan device lost');
    return new Response(JSON.stringify({ text: 'language Chinese<asr_text>显卡' }));
  } }));
  const audio = wavFromSamples(new Float32Array(16000).fill(.2));
  assert.equal(await voice.transcribe(audio, { hotwords: 'README' }), '显卡');
  assert.deepEqual(calls, [['stt', '/v1/audio/transcriptions', true, 'README']]);
  // Transient HTTP 500 and timeout fall back for that piece without permanently disabling GPU.
  for (const transient of ['http', 'timeout']) {
    mode = transient;
    assert.equal(await voice.transcribe(audio), 'heard', `${transient} falls back to sherpa for this piece`);
    const state = await voice.getState();
    assert.deepEqual([state.active, state.hardware.backend, state.hardware.fallbackReason], ['qwen3-1.7b', 'vulkan', null]);
  }
  mode = 'ok';
  assert.equal(await voice.transcribe(audio), '显卡', 'GPU remains active after transient request errors');
  // Without a CPU fallback model, a transient HTTP error rethrows itself without tripping the GPU breaker.
  const gpuOnly = gpuManager(t, () => ({ request: async () => new Response('{}', { status: 503 }) }));
  gpuOnly.status.sensevoice.phase = 'missing';
  await assert.rejects(gpuOnly.transcribe(audio), /HTTP 503/);
  assert.equal(gpuOnly.breaker.tripped, false);
  // A process/driver/device failure permanently trips the breaker for the rest of the run.
  mode = 'crash';
  assert.equal(await voice.transcribe(audio), 'heard', 'a driver or process fault finishes the recording on sherpa');
  const state = await voice.getState();
  assert.deepEqual([state.active, state.hardware.backend, state.hardware.fallbackReason], ['sensevoice', 'cpu', '显卡推理启动失败，已自动切换为处理器运行。']);
  const countAfterCrash = calls.length;
  mode = 'ok'; assert.equal(await voice.transcribe(audio), 'heard'); assert.equal(calls.length, countAfterCrash, 'the breaker holds for the run');
  const cpu = gpuManager(t, () => assert.fail('CPU only never starts the GPU recognizer'), { gpuMode: 'cpu' });
  assert.equal(await cpu.transcribe(audio), 'heard'); assert.equal((await cpu.getState()).active, 'sensevoice');
});

test('a malformed recognition response falls back to the processor instead of typing an object', async t => {
  const voice = gpuManager(t, () => ({ request: async () => Response.json({ text: {} }) }));
  assert.equal(await voice.transcribe(wavFromSamples(new Float32Array(16000).fill(.2))), 'heard');
});

test('after the idle time a graphics recognition releases the recognizer and corrector servers', async t => {
  const stopped = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const voice = gpuManager(t, () => ({ request: async () => new Response(JSON.stringify({ text: 'language Chinese<asr_text>显卡' })) }), { idle: 10 });
  voice.llamaRuntime.stop = async role => { stopped.push(role); };
  assert.equal(await voice.transcribe(wavFromSamples(new Float32Array(16000).fill(.2))), '显卡');
  t.mock.timers.tick(10);
  assert.deepEqual(stopped.sort(), ['corrector', 'stt']);
});

test('no GGUF recognizer downloads once the server finds no device, and CPU only ends a GGUF download', async t => {
  const fetched = [];
  const folder = await require('node:fs/promises').mkdtemp(require('node:path').join(os.tmpdir(), 'voice-gguf-'));
  t.after(() => require('node:fs/promises').rm(folder, { recursive: true, force: true }));
  const voice = gpuManager(t, () => null, { directory: folder, listDevices: async () => [], llamaAsset: { size: 1, kind: 'vulkan', sha256: 'x' },
    fetcher: async url => { fetched.push(url); throw new Error('offline'); } });
  voice.llamaReady = false; voice.gguf['qwen3-1.7b'].phase = 'missing';
  voice.llamaInstall = Promise.resolve().then(() => { voice.llamaReady = true; });
  await assert.rejects(voice.prepare('qwen3-1.7b'));
  assert.deepEqual(fetched, []); assert.ok(voice.breaker.tripped);
  let fetching; const started = new Promise(resolve => { fetching = resolve; });
  const cpu = gpuManager(t, () => null, { directory: folder,
    fetcher: (_url, { signal }) => { fetching(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))); } });
  cpu.gguf['qwen3-1.7b'].phase = 'missing'; cpu.status.qwen3.phase = 'ready';
  const download = cpu.prepare('qwen3-1.7b');
  await started;
  assert.equal(cpu.download?.id, 'gguf:qwen3-1.7b');
  cpu.configure({ voiceGpuMode: 'cpu' });
  await assert.rejects(download);
  assert.equal(cpu.gguf['qwen3-1.7b'].phase, 'missing'); assert.equal((await cpu.getState()).active, 'qwen3');
});

test('the corrector state follows its choice and download, and the server starts on the processor after a graphics failure', async t => {
  const starts = [];
  const voice = gpuManager(t, (role, files) => { starts.push([role, files.gpu]); return files.gpu ? null : { request: answer('打开README') }; });
  let corrector = (await voice.getState()).corrector;
  assert.deepEqual([corrector.phase, corrector.ready, corrector.choice, corrector.active, corrector.downloadBytes], ['idle', false, 'off', null, 0]);
  assert.deepEqual(corrector.models.map(model => [model.id, model.ready]), [['qwen3-0.6b', false], ['qwen3-1.7b', false]]);
  voice.configure({ voiceCorrector: 'qwen3-0.6b' });
  assert.equal((await voice.correct('打开瑞德米')).fallbackReason, '本地纠错模型尚未就绪。');
  voice.correctorStatus['qwen3-0.6b'].phase = 'ready';
  corrector = (await voice.getState()).corrector;
  assert.deepEqual([corrector.phase, corrector.ready, corrector.active], ['ready', true, 'qwen3-0.6b']); assert.ok(corrector.downloadBytes > 396705472);
  assert.deepEqual(await voice.correct('打开瑞德米', { hotwords: ['README'] }), { text: '打开README', rawText: '打开瑞德米', corrected: true });
  assert.deepEqual(starts, [['corrector', true], ['corrector', false]]);
  assert.equal((await voice.getState()).hardware.backend, 'cpu');
  await assert.rejects(voice.prepareCorrector('qwen3'), /无效的语音纠错模型设置/);
});
