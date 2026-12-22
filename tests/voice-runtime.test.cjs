const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const { VoiceManager, MODELS, RUNTIMES, RUNTIME_VERSION, downloadRuntime, extractTarball, recognizerThreads, idleRelease } = require('../electron/voice.cjs');

function tarball(entries) {
  const chunks = [];
  for (const { name, bytes = Buffer.alloc(0), type = '0', mode = 0o644, link = '', prefix = '' } of entries) {
    const header = Buffer.alloc(512);
    const octal = (value, offset, length) => header.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length);
    header.write(name, 0, 100); octal(mode, 100, 8); octal(0, 108, 8); octal(0, 116, 8);
    octal(bytes.length, 124, 12); octal(0, 136, 12); header.fill(32, 148, 156);
    header.write(type, 156, 1); header.write(link, 157, 100); header.write('ustar\0', 257, 6); header.write('00', 263, 2); header.write(prefix, 345, 155);
    octal(header.reduce((sum, byte) => sum + byte, 0), 148, 8);
    chunks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}

async function temporary(t) {
  const prefix = path.join(os.tmpdir(), 'agentrix-voice-runtime-'), folder = await fs.mkdtemp(prefix);
  t.after(async () => { assert.ok(path.resolve(folder).startsWith(prefix)); await fs.rm(folder, { recursive: true, force: true }); });
  return folder;
}

function fixture() {
  const name = 'sherpa-onnx-fixture';
  const files = {
    'package.json': Buffer.from(JSON.stringify({ name, version: RUNTIME_VERSION })),
    'sherpa-onnx.node': Buffer.from('native addon fixture'),
    'libonnxruntime.so': Buffer.from('onnx runtime fixture'),
    'libsherpa-onnx-c-api.so': Buffer.from('c api fixture'),
    'libsherpa-onnx-cxx-api.so': Buffer.from('cxx api fixture'),
  };
  const bytes = tarball([...Object.entries(files).map(([name, bytes]) => ({ name: `package/${name}`, bytes, mode: 0o755 })),
    { name: 'package/index.js', bytes: Buffer.from('not needed') }, { name: 'package/README.md', bytes: Buffer.from('not needed') }]);
  return { bytes, files, runtime: { name, files: Object.keys(files), size: bytes.length, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    urls: ['https://registry.npmjs.org', 'https://registry.npmmirror.com'].map(host => `${host}/${name}/-/${name}-${RUNTIME_VERSION}.tgz`) } };
}

function modelFixture(t) {
  const id = 'runtime-fixture', bytes = Buffer.alloc(700, 'm');
  MODELS[id] = { label: 'Runtime fixture', directory: id, files: [{ name: 'model.onnx', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), urls: ['https://example.invalid/model.onnx'] }], config: file => ({ fixture: file('model.onnx') }) };
  t.after(() => { delete MODELS[id]; });
  return { id, bytes };
}

test('runtime version and SHA-512 pins match the installed sherpa lockfile on both npm hosts', () => {
  const lock = require('../package-lock.json');
  assert.equal(RUNTIME_VERSION, lock.packages['node_modules/sherpa-onnx-node'].version);
  assert.deepEqual(Object.keys(RUNTIMES).sort(), ['darwin-arm64', 'linux-arm64', 'linux-x64', 'win-x64']);
  for (const runtime of Object.values(RUNTIMES)) {
    const pin = lock.packages[`node_modules/${runtime.name}`];
    assert.equal(pin.version, RUNTIME_VERSION); assert.equal(runtime.integrity, pin.integrity);
    assert.match(runtime.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/); assert.ok(runtime.size > 0);
    assert.equal(runtime.urls[0], pin.resolved);
    assert.equal(runtime.urls[1], pin.resolved.replace('registry.npmjs.org', 'registry.npmmirror.com'));
  }
});

test('ustar extraction strips package/, creates nested directories and preserves file bytes and modes', async t => {
  const folder = await temporary(t), archive = path.join(folder, 'fixture.tgz'), output = path.join(folder, 'extracted');
  await fs.writeFile(archive, tarball([
    { name: 'package/', type: '5', mode: 0o755 }, { name: 'package/nested/', type: '5', mode: 0o755 },
    { name: 'package/sherpa-onnx.node', bytes: Buffer.from('addon'), mode: 0o755 },
    { name: 'libonnxruntime.so.1', prefix: 'package/nested/deeper', bytes: Buffer.from('shared library'), mode: 0o755 },
    { name: 'package/package.json', bytes: Buffer.from('{}') },
  ]));
  await extractTarball(archive, output);
  assert.equal(await fs.readFile(path.join(output, 'sherpa-onnx.node'), 'utf8'), 'addon');
  assert.equal(await fs.readFile(path.join(output, 'nested/deeper/libonnxruntime.so.1'), 'utf8'), 'shared library');
  assert.equal(await fs.readFile(path.join(output, 'package.json'), 'utf8'), '{}');
  await assert.rejects(fs.stat(path.join(output, 'package')), { code: 'ENOENT' });
  if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(output, 'sherpa-onnx.node'))).mode & 0o777, 0o755);
});

test('ustar extraction preserves relative library symlinks', async t => {
  const folder = await temporary(t), archive = path.join(folder, 'fixture.tgz'), output = path.join(folder, 'extracted');
  try { await fs.symlink('probe-target', path.join(folder, 'probe')); }
  catch (error) { if (error.code !== 'EPERM') throw error; t.skip('Windows symlink creation requires privileges'); return; }
  await fs.writeFile(archive, tarball([
    { name: 'package/libonnxruntime.so', type: '2', link: 'libonnxruntime.so.1' },
    { name: 'package/libonnxruntime.so.1', bytes: Buffer.from('library'), mode: 0o755 },
  ]));
  await extractTarball(archive, output);
  assert.equal(await fs.readlink(path.join(output, 'libonnxruntime.so')), 'libonnxruntime.so.1');
  assert.equal(await fs.readFile(path.join(output, 'libonnxruntime.so'), 'utf8'), 'library');
});

test('ustar extraction rejects absolute paths, parent traversal and escaping symlinks', async t => {
  const folder = await temporary(t), archive = path.join(folder, 'fixture.tgz'), output = path.join(folder, 'extracted');
  await fs.mkdir(output);
  for (const name of ['/absolute.node', '../escape.node', 'package/../escape.node', 'package/nested/../../escape.node', 'C:/absolute.node', 'package/C:/absolute.node', 'package\\..\\escape.node']) {
    await fs.writeFile(archive, tarball([{ name, bytes: Buffer.from('escape') }]));
    await assert.rejects(extractTarball(archive, output), /不安全路径/, name);
  }
  for (const link of ['../escape.so', '/absolute.so', 'C:\\absolute.so']) {
    await fs.writeFile(archive, tarball([{ name: 'package/libevil.so', type: '2', link }]));
    await assert.rejects(extractTarball(archive, output), /不安全路径/, link);
  }
  assert.deepEqual(await fs.readdir(output), []);
  await assert.rejects(fs.stat(path.join(folder, 'escape.node')), { code: 'ENOENT' });
});

test('runtime integrity mismatch installs nothing and deletes corrupt partial bytes', async t => {
  const folder = await temporary(t), { runtime, bytes } = fixture(), output = path.join(folder, `${runtime.name}-${RUNTIME_VERSION}`);
  const corrupt = Buffer.from(bytes); corrupt[corrupt.length - 1] ^= 1;
  const calls = [];
  await assert.rejects(downloadRuntime(runtime, output, async url => { calls.push(url); return new Response(corrupt); }, new AbortController().signal, () => {}), /校验失败/);
  assert.deepEqual(calls, runtime.urls); assert.deepEqual(await fs.readdir(folder), []);
});

test('runtime installation keeps the addon, libraries and package metadata after complete extraction', async t => {
  const folder = await temporary(t), { runtime, bytes, files } = fixture(), output = path.join(folder, `${runtime.name}-${RUNTIME_VERSION}`);
  const progress = [];
  await downloadRuntime(runtime, output, async (_url, { signal }) => {
    assert.equal(signal.aborted, false);
    await assert.rejects(fs.stat(output), { code: 'ENOENT' });
    return new Response(bytes);
  }, new AbortController().signal, count => progress.push(count));
  assert.deepEqual((await fs.readdir(output)).sort(), Object.keys(files).sort());
  for (const [name, content] of Object.entries(files)) assert.deepEqual(await fs.readFile(path.join(output, name)), content);
  assert.equal(progress.at(-1), bytes.length); assert.deepEqual(await fs.readdir(folder), [path.basename(output)]);
  await downloadRuntime(runtime, output, () => assert.fail('a complete runtime is reused'), new AbortController().signal, () => {});
});

test('an incomplete runtime archive never replaces an installed directory', async t => {
  const folder = await temporary(t), { runtime, files } = fixture(), output = path.join(folder, `${runtime.name}-${RUNTIME_VERSION}`);
  const bytes = tarball([{ name: 'package/package.json', bytes: files['package.json'] }]);
  const incomplete = { ...runtime, size: bytes.length, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` };
  await fs.mkdir(output); await fs.writeFile(path.join(output, 'previous'), 'previous incomplete install');
  await assert.rejects(downloadRuntime(incomplete, output, async () => new Response(bytes), new AbortController().signal, () => {}), /文件不完整/);
  assert.deepEqual(await fs.readdir(output), ['previous']);
  assert.ok(!(await fs.readdir(folder)).some(name => name.includes('.tmp-')));
});

test('runtime fallback uses the npm mirror and resumes the same verified tarball', async t => {
  const folder = await temporary(t), { runtime, bytes } = fixture(), output = path.join(folder, `${runtime.name}-${RUNTIME_VERSION}`);
  await fs.writeFile(output + '.tgz.partial', bytes.subarray(0, 20));
  const calls = [];
  await downloadRuntime(runtime, output, async (url, { headers }) => {
    calls.push([url, headers.Range]);
    if (url === runtime.urls[0]) throw new TypeError('fetch failed');
    return new Response(bytes.subarray(20), { status: 206, headers: { 'Content-Range': `bytes 20-${bytes.length - 1}/${bytes.length}` } });
  }, new AbortController().signal, () => {});
  assert.deepEqual(calls, runtime.urls.map(url => [url, 'bytes=20-']));
  assert.ok((await fs.stat(path.join(output, 'sherpa-onnx.node'))).size > 0);
});

test('aborting an engine download preserves partial bytes for the next attempt', async t => {
  const folder = await temporary(t), { runtime, bytes } = fixture(), output = path.join(folder, `${runtime.name}-${RUNTIME_VERSION}`);
  const controller = new AbortController();
  await assert.rejects(downloadRuntime(runtime, output, async (_url, { signal }) => new Response(new ReadableStream({
    start(stream) { stream.enqueue(bytes.subarray(0, 20)); signal.addEventListener('abort', () => stream.error(new Error('aborted')), { once: true }); },
  })), controller.signal, count => { assert.equal(count, 20); controller.abort(); }), /aborted/);
  await assert.rejects(fs.stat(output), { code: 'ENOENT' });
  assert.deepEqual(await fs.readFile(output + '.tgz.partial'), bytes.subarray(0, 20));
  await downloadRuntime(runtime, output, async (_url, { headers }) => {
    assert.equal(headers.Range, 'bytes=20-');
    return new Response(bytes.subarray(20), { status: 206, headers: { 'Content-Range': `bytes 20-${bytes.length - 1}/${bytes.length}` } });
  }, new AbortController().signal, () => {});
  assert.ok((await fs.stat(path.join(output, 'sherpa-onnx.node'))).size > 0);
});

test('readiness requires both runtime and model, and prepare downloads only the missing parts', async t => {
  const folder = await temporary(t), engine = fixture(), model = modelFixture(t);
  for (const [hasEngine, hasModel] of [[false, false], [false, true], [true, false], [true, true]]) {
    const directory = path.join(folder, `${hasEngine}-${hasModel}`), calls = [];
    const voice = new VoiceManager({ directory, model: model.id, runtime: engine.runtime, fetcher: async url => {
      calls.push(url); return new Response(url.endsWith('.tgz') ? engine.bytes : model.bytes);
    } });
    t.after(() => voice.close());
    if (hasEngine) await downloadRuntime(engine.runtime, voice.runtimeDirectory, async () => new Response(engine.bytes), new AbortController().signal, () => {});
    if (hasModel) { await fs.mkdir(path.dirname(voice.file(model.id, 'model.onnx')), { recursive: true }); await fs.writeFile(voice.file(model.id, 'model.onnx'), model.bytes); }
    assert.equal((await voice.getState()).ready, hasEngine && hasModel);
    assert.equal(voice.engineDirectory, voice.runtimeDirectory);
    assert.equal(voice.runtimeReady, hasEngine);
    assert.deepEqual(calls, []);
    assert.equal((await voice.prepare()).ready, true);
    assert.equal(voice.engineDirectory, voice.runtimeDirectory);
    assert.equal(voice.runtimeReady, true);
    assert.deepEqual(calls, [...(hasEngine ? [] : [engine.runtime.urls[0]]), ...(hasModel ? [] : [MODELS[model.id].files[0].urls[0]])]);
    const restarted = new VoiceManager({ directory, model: model.id, runtime: engine.runtime });
    t.after(() => restarted.close());
    assert.equal((await restarted.getState()).ready, true);
  }
});

test('a development checkout reuses its platform package without downloading a runtime', async t => {
  const runtime = RUNTIMES[`${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`];
  if (!runtime) { t.skip('no pinned runtime for this platform'); return; }
  let installed;
  try { installed = path.dirname(require.resolve(`${runtime.name}/sherpa-onnx.node`)); }
  catch { t.skip('no development platform package installed'); return; }
  const directory = await temporary(t), model = modelFixture(t);
  const voice = new VoiceManager({ directory, model: model.id, fetcher: () => assert.fail('the engine and model already exist') });
  t.after(() => voice.close());
  await fs.mkdir(path.dirname(voice.file(model.id, 'model.onnx')), { recursive: true }); await fs.writeFile(voice.file(model.id, 'model.onnx'), model.bytes);
  assert.equal((await voice.getState()).ready, true); assert.equal((await voice.prepare()).ready, true);
  assert.equal(voice.engineDirectory, installed); assert.equal(voice.runtimeReady, true);
  await assert.rejects(fs.stat(voice.runtimeDirectory), { code: 'ENOENT' });
});

test('a missing shared library prevents readiness even with an addon and complete model', async t => {
  const directory = await temporary(t), engine = fixture(), model = modelFixture(t);
  const voice = new VoiceManager({ directory, model: model.id, runtime: engine.runtime });
  t.after(() => voice.close());
  await downloadRuntime(engine.runtime, voice.runtimeDirectory, async () => new Response(engine.bytes), new AbortController().signal, () => {});
  await fs.unlink(path.join(voice.runtimeDirectory, 'libonnxruntime.so'));
  await fs.mkdir(path.dirname(voice.file(model.id, 'model.onnx')), { recursive: true }); await fs.writeFile(voice.file(model.id, 'model.onnx'), model.bytes);
  assert.equal((await voice.getState()).ready, false);
  assert.equal(voice.engineDirectory, voice.runtimeDirectory); assert.equal(voice.runtimeReady, false);
});

test('download totals and percent include engine bytes before the model is fetched', async t => {
  const directory = await temporary(t), engine = fixture(), model = modelFixture(t), states = [], calls = [];
  let release, reached;
  const holdModel = new Promise(resolve => { release = resolve; }), requestedModel = new Promise(resolve => { reached = resolve; });
  const voice = new VoiceManager({ directory, model: model.id, runtime: engine.runtime, changed: state => states.push(state), fetcher: async url => {
    calls.push(url);
    if (url.endsWith('.tgz')) return new Response(new ReadableStream({
      start(stream) { const half = Math.floor(engine.bytes.length / 2); stream.enqueue(engine.bytes.subarray(0, half)); stream.enqueue(engine.bytes.subarray(half)); stream.close(); },
    }));
    reached(); await holdModel; return new Response(model.bytes);
  } });
  t.after(() => { release(); voice.close(); });
  const preparing = voice.prepare();
  await requestedModel;
  const during = await voice.getState(), total = engine.bytes.length + model.bytes.length;
  assert.deepEqual(calls, [engine.runtime.urls[0], MODELS[model.id].files[0].urls[0]]);
  assert.equal(during.ready, false); assert.equal(during.phase, 'downloading'); assert.equal(during.downloadBytes, total);
  assert.equal(during.percent, Math.floor(engine.bytes.length / total * 100));
  assert.equal(during.models.find(item => item.id === model.id).downloadBytes, total);
  assert.ok((await fs.stat(path.join(voice.runtimeDirectory, 'sherpa-onnx.node'))).size > 0);
  release(); assert.equal((await preparing).percent, 100);
  assert.ok(states.some(state => state.phase === 'downloading' && state.percent === during.percent));
  assert.ok(states.some(state => state.phase === 'downloading' && state.percent === Math.floor(Math.floor(engine.bytes.length / 2) / total * 100)));
});

test('runtime failures use the model error path and retry successfully', async t => {
  const directory = await temporary(t), engine = fixture(), model = modelFixture(t);
  let corrupt = true;
  const voice = new VoiceManager({ directory, model: model.id, runtime: engine.runtime, fetcher: async url => new Response(url.endsWith('.tgz') ? (corrupt ? Buffer.alloc(engine.bytes.length) : engine.bytes) : model.bytes) });
  t.after(() => voice.close());
  await assert.rejects(voice.prepare(), /校验失败/);
  const state = await voice.getState();
  assert.equal(state.phase, 'error'); assert.equal(state.ready, false); assert.match(state.error, /校验失败/);
  await assert.rejects(fs.stat(voice.runtimeDirectory), { code: 'ENOENT' });
  corrupt = false; assert.equal((await voice.prepare()).ready, true);
});

test('an unsupported platform reports unavailable without fetching or starting a worker', async t => {
  const directory = await temporary(t);
  const voice = new VoiceManager({ directory, runtime: null, fetcher: () => assert.fail('unsupported runtimes are never downloaded') });
  t.after(() => voice.close());
  const state = await voice.getState();
  assert.equal(state.phase, 'error'); assert.equal(state.ready, false); assert.match(state.error, /不支持当前平台/);
  await assert.rejects(voice.prepare(), /不支持当前平台/); await voice.warm(); assert.equal(voice.worker, undefined);
});

test('the worker seeds sherpa with the engine directory chosen by the main process', async () => {
  const { loadSherpa } = require('../electron/voice-worker.cjs');
  for (const runtimeDirectory of [path.resolve('node_modules/sherpa-onnx-linux-x64'), path.resolve('voice/runtime/sherpa-onnx-linux-x64-1.13.8')]) {
    const bridge = path.resolve('node_modules/sherpa-onnx-node/addon.js'), addon = path.join(runtimeDirectory, 'sherpa-onnx.node');
    const native = {}, calls = [];
    const load = name => {
      if (name === addon) { calls.push(name); return native; }
      if (name === 'sherpa-onnx-node') { assert.equal(load.cache[bridge].exports, native); assert.equal(load.cache[bridge].loaded, true); return {}; }
      assert.fail(`unexpected require ${name}`);
    };
    load.cache = {};
    load.resolve = name => {
      assert.equal(name, 'sherpa-onnx-node/addon.js');
      return bridge;
    };
    loadSherpa(load, runtimeDirectory);
    assert.deepEqual(calls, [addon]);
  }
});

test('Qwen3-ASR is configured past the 30 second cut-off and the worker sets hotwords only on streams that take options', () => {
  const { qwen3Asr } = MODELS.qwen3.config(name => name);
  assert.equal(qwen3Asr.maxTotalLen, 1024); assert.equal(qwen3Asr.maxNewTokens, 256);
  const { decodeSamples } = require('../electron/voice-worker.cjs');
  const options = [];
  const asr = withOptions => ({
    createStream: () => ({ acceptWaveform() {}, ...(withOptions ? { setOption: (key, value) => options.push([key, value]) } : {}) }),
    decode() {}, getResult: () => ({ text: 'ok' }),
  });
  assert.equal(decodeSamples(asr(true), new Float32Array(4), 'README,Git'), 'ok');
  assert.equal(decodeSamples(asr(true), new Float32Array(4), ''), 'ok');
  assert.equal(decodeSamples(asr(false), new Float32Array(4), 'README'), 'ok');
  assert.deepEqual(options, [['hotwords', 'README,Git']]);
});

test('recognizer threads and the idle release scale with the machine', () => {
  assert.deepEqual([2, 8, 12, 32].map(cpus => recognizerThreads(cpus)), [4, 4, 6, 8]);
  assert.equal(idleRelease(16 * 1024 ** 3), 25 * 60 * 1000); assert.equal(idleRelease(8 * 1024 ** 3), 5 * 60 * 1000);
});

const { extractLlamaArchive } = require('../electron/features/voice/archive.cjs');
const { detectHardware, parseDevices, listDevices } = require('../electron/features/voice/hardware.cjs');
const llama = require('../electron/features/voice/llama-runtime.cjs');

// A ZIP of stored entries; unix: the entry's mode bits in the external attributes.
function zipOf(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, bytes = Buffer.alloc(0), unix } of entries) {
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(bytes.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(Buffer.byteLength(name), 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central[5] = unix ? 3 : 0;
    central.writeUInt32LE(bytes.length, 20); central.writeUInt32LE(bytes.length, 24); central.writeUInt16LE(Buffer.byteLength(name), 28);
    central.writeUInt32LE(((unix || 0) << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), bytes); centrals.push(central, Buffer.from(name));
    offset += 30 + Buffer.byteLength(name) + bytes.length;
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test('llama archives keep only the server and its libraries, flattened, and refuse unsafe paths and links', async t => {
  const folder = await temporary(t), zip = path.join(folder, 'build.zip'), tgz = path.join(folder, 'build.tar.gz');
  await fs.writeFile(zip, zipOf([{ name: 'llama-server.exe', bytes: Buffer.from('server') }, { name: 'bin/ggml-vulkan.dll', bytes: Buffer.from('vk') },
    { name: 'llama-cli.exe' }, { name: 'llama-cli-impl.dll' }, { name: 'llama-server-impl.dll', bytes: Buffer.from('impl') }, { name: 'LICENSE' }]));
  await extractLlamaArchive(zip, path.join(folder, 'zip'));
  assert.deepEqual((await fs.readdir(path.join(folder, 'zip'))).sort(), ['ggml-vulkan.dll', 'llama-server-impl.dll', 'llama-server.exe']);
  await fs.writeFile(tgz, tarball([{ name: 'llama-b1/', type: '5' }, { name: 'llama-b1/llama-server', bytes: Buffer.from('server'), mode: 0o755 },
    { name: 'llama-b1/libllama.so.1.1.1', bytes: Buffer.from('lib'), mode: 0o755 }, { name: 'llama-b1/llama-tts', bytes: Buffer.from('x') }]));
  await extractLlamaArchive(tgz, path.join(folder, 'tar'));
  assert.deepEqual((await fs.readdir(path.join(folder, 'tar'))).sort(), ['libllama.so.1.1.1', 'llama-server']);
  for (const name of ['../llama-server', '/llama-server', 'C:/llama-server', 'a\\..\\llama-server']) {
    await fs.writeFile(zip, zipOf([{ name, bytes: Buffer.from('x') }]));
    await assert.rejects(extractLlamaArchive(zip, path.join(folder, 'unsafe')), /不安全路径/, name);
  }
  await fs.writeFile(zip, zipOf([{ name: 'libggml.so', unix: 0o120777, bytes: Buffer.from('/etc/passwd') }]));
  await assert.rejects(extractLlamaArchive(zip, path.join(folder, 'unsafe')), /不安全路径/);
  for (const link of ['../libggml.so', 'sub/libggml.so', 'llama-tts']) {
    await fs.writeFile(tgz, tarball([{ name: 'llama-b1/libggml.so', type: '2', link }]));
    await assert.rejects(extractLlamaArchive(tgz, path.join(folder, 'unsafe')), /不安全路径/, link);
  }
  assert.deepEqual(await fs.readdir(path.join(folder, 'unsafe')), []);
});

test('the llama.cpp build and GGUF models are pinned to one release and revision with full SHA-256', () => {
  const { manifest } = llama;
  assert.equal(manifest.release, 'b13171'); assert.match(manifest.commit, /^[0-9a-f]{40}$/);
  assert.deepEqual(Object.keys(manifest.runtimes).sort(), ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64']);
  assert.deepEqual([llama.runtimeAsset('win32', 'x64', 'vulkan').kind, llama.runtimeAsset('win32', 'x64', 'cpu').kind, llama.runtimeAsset('darwin', 'arm64', 'metal').kind,
    llama.runtimeAsset('linux', 'x64', 'vulkan').kind, llama.runtimeAsset('linux', 'arm64')], ['vulkan', 'cpu', 'metal', 'vulkan', null]);
  for (const builds of Object.values(manifest.runtimes)) for (const build of Object.values(builds)) { assert.match(build.sha256, /^[0-9a-f]{64}$/); assert.ok(build.size > 0); }
  for (const [section, id] of [['asr', 'qwen3'], ['asr', 'qwen3-1.7b'], ['correctors', 'qwen3-0.6b'], ['correctors', 'qwen3-1.7b']]) {
    assert.match(manifest[section][id].revision, /^[0-9a-f]{40}$/);
    for (const file of llama.modelAssets(section, id)) {
      assert.match(file.sha256, /^[0-9a-f]{64}$/); assert.ok(file.size > 0);
      assert.deepEqual(file.urls.map(url => new URL(url).host), ['huggingface.co', 'hf-mirror.com']);
    }
  }
});

test('the graphics backend follows the platform and the Vulkan loader, and the server confirms its devices', async () => {
  const none = () => false, all = () => true;
  assert.deepEqual(detectHardware({ platform: 'darwin', arch: 'arm64', exists: none }), { backend: 'metal', gpuName: null });
  assert.deepEqual(detectHardware({ platform: 'win32', arch: 'x64', exists: file => file === 'D:\\Win\\System32\\vulkan-1.dll', systemRoot: 'D:\\Win', gpuName: ' GPU ' }),
    { backend: 'vulkan', gpuName: 'GPU' });
  assert.equal(detectHardware({ platform: 'win32', arch: 'x64', exists: none }).backend, 'cpu');
  assert.equal(detectHardware({ platform: 'linux', arch: 'x64', exists: all }).backend, 'vulkan');
  assert.equal(detectHardware({ platform: 'darwin', arch: 'x64', exists: all }).backend, 'cpu');
  const output = 'Available devices:\n  Vulkan0: AMD Radeon RX 9070 XT (16304 MiB, 15439 MiB free)\n  MTL0: Apple M2 (10922 MiB, 10922 MiB free)\n';
  assert.deepEqual(parseDevices(output).map(device => device.name), ['AMD Radeon RX 9070 XT', 'Apple M2']);
  const run = (stdout, error = null) => (_file, args, _options, done) => { assert.deepEqual(args, ['--list-devices']); done(error, stdout, ''); };
  assert.deepEqual(await listDevices('llama-server', 'metal', { run: run(output) }), [{ id: 'MTL0', name: 'Apple M2' }]);
  assert.deepEqual(await listDevices('llama-server', 'vulkan', { run: run('', new Error('crash')) }), []);
  // AbortSignal cancels an in-flight probe without waiting for the 15s timeout, and VoiceManager.close aborts it.
  const preAborted = new AbortController(); preAborted.abort();
  assert.deepEqual(await listDevices('llama-server', 'vulkan', { run: () => assert.fail('pre-aborted never spawns'), signal: preAborted.signal }), []);
  const controller = new AbortController();
  let killed = false, passedSignal;
  const pending = listDevices('llama-server', 'vulkan', {
    signal: controller.signal,
    run: (_file, _args, options) => { passedSignal = options.signal; return { kill: () => { killed = true; } }; },
  });
  controller.abort();
  assert.deepEqual(await pending, []);
  assert.equal(passedSignal, controller.signal); assert.equal(killed, true);
  let deviceSignal;
  const closing = new VoiceManager({ directory: os.tmpdir(), hardware: { backend: 'vulkan', gpuName: null },
    llamaAsset: { size: 1, kind: 'vulkan', sha256: 'x' },
    llamaRuntime: { ensure: async () => {}, stop: async () => {}, close: async () => {} },
    listDevices: (_binary, _backend, options) => {
      deviceSignal = options?.signal;
      return new Promise(resolve => { options?.signal?.addEventListener('abort', () => resolve([]), { once: true }); });
    } });
  closing.llamaReady = true;
  const check = closing.checkDevices();
  await closing.close();
  await check;
  assert.equal(deviceSignal?.aborted, true); assert.equal(closing.breaker.tripped, false);
});

test('a role started twice at once runs one server, and close stops what is starting and refuses new starts', async () => {
  const { EventEmitter } = require('node:events');
  let pid = 5000;
  const spawned = [], killed = [];
  const spawn = () => { const child = Object.assign(new EventEmitter(), { pid: ++pid, stderr: new EventEmitter() }); spawned.push(child.pid); return child; };
  const runtime = llama.createLlamaRuntime({ binary: () => 'llama-server', spawn, kill: async id => { killed.push(id); }, fetch: async () => new Response('{}') });
  const files = { model: 's.gguf', mmproj: 'p.gguf', gpu: true };
  await Promise.all([runtime.ensure('stt', files), runtime.ensure('stt', files)]);
  assert.equal(spawned.length, 1, 'concurrent starts of the same role share one server');
  const starting = runtime.ensure('corrector', { model: 'c.gguf', gpu: true }).catch(error => error);
  await runtime.close();
  await starting;
  assert.deepEqual(killed.sort(), spawned.sort(), 'every server started is stopped by close');
  assert.ok(spawned.every(id => !llama.live.has(id)));
  await assert.rejects(runtime.ensure('stt', files), /closed/);
  assert.equal(runtime.size, 0);
});

test('stopping a recognizer during its health check rejects a late success and kills the process only once', async () => {
  const { EventEmitter } = require('node:events');
  const entered = Promise.withResolvers(), reply = Promise.withResolvers(), killed = [];
  const server = new llama.LlamaServer({ binary: 'llama-server', args: [], spawn: () => Object.assign(new EventEmitter(), { pid: 5400 }),
    fetch: () => { entered.resolve(); return reply.promise; }, kill: async pid => { killed.push(pid); } });
  const starting = server.start();
  await entered.promise;
  await server.stop();
  reply.resolve({ ok: true });
  await assert.rejects(starting, /stopped/);
  assert.deepEqual(killed, [5400]);
});

test('a recognizer exit cancels a pending transcription without waiting for its deadline', async () => {
  const child = new (require('node:events').EventEmitter)(), pending = Promise.withResolvers();
  const server = new llama.LlamaServer({ binary: 'llama-server', args: [], spawn: () => child,
    fetch: (url, { signal }) => {
      if (url.endsWith('/health')) return { ok: true };
      signal.addEventListener('abort', () => pending.reject(signal.reason), { once: true });
      return pending.promise;
    } });
  await server.start();
  const response = server.request('/v1/audio/transcriptions', { signal: new AbortController().signal });
  child.emit('exit', 1);
  pending.resolve({ ok: true });
  await assert.rejects(response, /exited/);
});

test('llama-server listens on 127.0.0.1 with a fresh key, the corrector gets its fixed flags, and stopping kills by PID', async () => {
  const corrector = llama.serverArgs('corrector', { model: 'c.gguf', gpu: true }, 120);
  assert.deepEqual(corrector.slice(4), ['--reasoning-budget', '0', '--cache-prompt', '-c', '1024', '-np', '1', '--sleep-idle-seconds', '120']);
  assert.deepEqual(llama.serverArgs('stt', { model: 'a.gguf', mmproj: 'p.gguf', gpu: false }).slice(0, 8), ['-m', 'a.gguf', '--mmproj', 'p.gguf', '-ngl', '0', '--device', 'none']);
  const spawned = [], killed = [], { EventEmitter } = require('node:events');
  const spawn = (binary, args) => { const child = Object.assign(new EventEmitter(), { pid: 4242, stderr: new EventEmitter() }); spawned.push(args); return child; };
  const runtime = llama.createLlamaRuntime({ binary: () => 'llama-server', spawn, kill: async pid => { killed.push(pid); },
    fetch: async (url, { headers }) => {
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/health$/); assert.match(headers.Authorization, /^Bearer [0-9a-f]{64}$/);
      return new Response('{}');
    } });
  await runtime.ensure('corrector', { model: 'c.gguf', gpu: true });
  await runtime.ensure('corrector', { model: 'c.gguf', gpu: true });
  assert.equal(spawned.length, 1, 'the same files and device reuse the running server');
  assert.deepEqual(spawned[0].slice(0, 3), ['--host', '127.0.0.1', '--port']); assert.match(spawned[0][5], /^[0-9a-f]{64}$/);
  assert.ok(llama.live.has(4242));
  await runtime.close(); assert.deepEqual(killed, [4242]); assert.ok(!llama.live.has(4242));
  const calls = [];
  await llama.killPid(77, { platform: 'win32', run: (file, args, _options, done) => { calls.push([file, ...args]); done(); } });
  assert.deepEqual(calls, [['taskkill.exe', '/PID', '77', '/T', '/F']]);
});

test('the recognizer server sleeps when idle, a spawn error fails the start at once, and a stop during the port search spawns nothing', async () => {
  assert.deepEqual(llama.serverArgs('stt', { model: 'a.gguf', mmproj: 'p.gguf', gpu: true }, 90).slice(-2), ['--sleep-idle-seconds', '90']);
  const { EventEmitter } = require('node:events');
  let spawned = 0;
  const spawn = () => { spawned++; const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter() });
    process.nextTick(() => child.emit('error', Object.assign(new Error('spawn llama-server ENOENT'), { code: 'ENOENT' }))); return child; };
  const fetch = async () => { throw new Error('refused'); };
  const runtime = llama.createLlamaRuntime({ binary: () => 'llama-server', spawn, fetch, kill: async () => {} });
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(reject, 2000, new Error('still waiting')); });
  await assert.rejects(Promise.race([runtime.ensure('stt', { model: 'a.gguf', mmproj: 'p.gguf', gpu: true }), late]), /ENOENT/);
  clearTimeout(timer); assert.equal(runtime.size, 0);
  const server = new llama.LlamaServer({ binary: 'llama-server', args: [], spawn, fetch, kill: async () => {} });
  const starting = server.start(); void server.stop();
  await assert.rejects(starting, /stopped while starting/); assert.equal(spawned, 1);
});
