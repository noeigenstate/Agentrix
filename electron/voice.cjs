const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Worker } = require('node:worker_threads');
const { digest, downloadAsset, extractTarball } = require('./features/voice/archive.cjs');
const { detectHardware, listDevices, createGpuBreaker, GPU_FAILED } = require('./features/voice/hardware.cjs');
const llama = require('./features/voice/llama-runtime.cjs');
const { SherpaSttProvider, LlamaAsrProvider } = require('./features/voice/stt-provider.cjs');
const { correctText } = require('./features/voice/corrector.cjs');

const HOSTS = ['https://huggingface.co', 'https://hf-mirror.com'];
// Every file is pinned to one repository revision, so a repository update can never change the verified bytes.
const pinned = (repository, revision, files) => files.map(file => ({ ...file, urls: HOSTS.map(host => `${host}/${repository}/resolve/${revision}/${file.name}?download=true`) }));

// The recognizers to choose from, all run on the CPU through sherpa-onnx. config turns a file name into the
// model part of the recognizer's configuration.
const MODELS = {
  // SenseVoice Small (int8): strong Mandarin accuracy, simplified output with punctuation, and non-autoregressive
  // decoding that turns a sentence into text in well under a second. The 2025-09-09 re-export was rejected: with
  // sherpa-onnx 1.13.8 it ignores language detection and inverse text normalization.
  sensevoice: {
    label: 'SenseVoice Small', directory: 'sense-voice-2024-07-17',
    files: pinned('csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17', '2365baeacb507f821a0c8120fcee3d484dba7a07', [
      { name: 'tokens.txt', size: 315894, sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc' },
      { name: 'model.int8.onnx', size: 239233841, sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51' },
    ]),
    config: file => ({ senseVoice: { model: file('model.int8.onnx'), language: 'auto', useInverseTextNormalization: 1 }, tokens: file('tokens.txt') }),
  },
  // Qwen3-ASR 0.6B (int8): for speech that mixes Chinese and English. On dictation-style sentences (scripts/voice-bench.mjs)
  // it made about a third fewer errors than SenseVoice on mixed sentences and kept the English words' own spelling
  // and case (useEffect, TypeScript, GitHub), with punctuation. It needs about 1.7 GB while loaded and decodes at
  // about a third of real time. FireRedASR2 scored a little lower on errors but writes English in capitals without
  // punctuation, and is slower.
  qwen3: {
    label: 'Qwen3-ASR 0.6B', directory: 'qwen3-asr-0.6b-2026-03-25',
    files: pinned('csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25', '68818b2313fe77bd06f6a7c5068ff3ef59d02b8a', [
      { name: 'tokenizer/merges.txt', size: 1671853, sha256: '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5' },
      { name: 'tokenizer/tokenizer_config.json', size: 12487, sha256: '4942d005604266809309cabc9f4e9cb89ce855d59b14681fdc0e1cc62ea26c4c' },
      { name: 'tokenizer/vocab.json', size: 2776833, sha256: 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910' },
      { name: 'conv_frontend.onnx', size: 44148281, sha256: 'd22dc4423e0940e49884e903d2ea2f7e5567c14fc1aed97e4e26d6b8f208ef9e' },
      { name: 'encoder.int8.onnx', size: 182491662, sha256: '60748d3e6744a57c9c91e1b17424a6c2990567e8adceb0783940c03ed98fa9d9' },
      { name: 'decoder.int8.onnx', size: 755914231, sha256: '4f6885be5959ae26af3089d38ee7972c5fafbeeb1cf8d5e76eab6d8b61ca5771' },
    ]),
    // The default total length of 512 tokens cut dictation off silently after about 30 seconds.
    config: file => ({ qwen3Asr: {
      convFrontend: file('conv_frontend.onnx'), encoder: file('encoder.int8.onnx'), decoder: file('decoder.int8.onnx'), tokenizer: file('tokenizer'),
      hotwords: '', maxTotalLen: 1024, maxNewTokens: 256,
    } }),
  },
};
// Version and SHA-512 integrities must follow package-lock.json when sherpa-onnx is upgraded.
const RUNTIME_VERSION = '1.13.8';
const RUNTIME_HOSTS = ['https://registry.npmjs.org', 'https://registry.npmmirror.com'];
const RUNTIMES = {
  'win-x64': { size: 8894875, integrity: 'sha512-oZF1c9VPOKtMwn83Bboc5XSWL+76BRoyB3eUuVnCknBKxwSULZU2Foia9VHWzU+n4I12rPsP6z6H9Rp1hD9o8g==' },
  'darwin-arm64': { size: 10047754, integrity: 'sha512-FPNgJMgnWVl/KhRTIhG3KL3A4Om63Rn4YKXc9/uHY7SzLcvqLJLc/h7UBWJwduXvv7K18t5NpxHR6XgXn4sjWw==' },
  'linux-x64': { size: 11089653, integrity: 'sha512-6plnhjagsSeTntCgnlag86hWbs/uZE9Crms1LgOb68/1nKsIQjMd+WG519m+aPwT6TrsBOiEMzrx41t8sL5L5g==' },
  'linux-arm64': { size: 13910679, integrity: 'sha512-Tlg7a70b/Wge3OF8IgTHF9jhSVCsLyKQKhwc4BsJ5A+dL/SrFtGBjzuHp4XeLhiiOT7afCxX5PdSn/D4c8Lnuw==' },
};
for (const [platform, runtime] of Object.entries(RUNTIMES)) {
  runtime.name = `sherpa-onnx-${platform}`;
  runtime.urls = RUNTIME_HOSTS.map(host => `${host}/${runtime.name}/-/${runtime.name}-${RUNTIME_VERSION}.tgz`);
  const extension = platform.startsWith('darwin-') ? 'dylib' : 'so';
  runtime.files = ['package.json', 'sherpa-onnx.node', ...(platform.startsWith('win-')
    ? ['onnxruntime.dll', 'onnxruntime_providers_shared.dll', 'sherpa-onnx-c-api.dll', 'sherpa-onnx-cxx-api.dll']
    : [`libonnxruntime.${extension}`, `libsherpa-onnx-c-api.${extension}`, `libsherpa-onnx-cxx-api.${extension}`])];
}
const CURRENT_RUNTIME = RUNTIMES[`${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`];
// Downloaded after installation, and used while a model chosen later is still downloading.
const DEFAULT_MODEL = 'sensevoice';
const downloadBytes = (id, runtime = CURRENT_RUNTIME) => MODELS[id].files.reduce((total, file) => total + file.size, runtime?.size || 0);
// A loaded model holds a few hundred MB or more. It is released after this long without dictation and loaded
// again while the next recording is being spoken (warm); a machine with plenty of memory keeps it longer.
const idleRelease = (total = os.totalmem()) => total >= 16 * 1024 ** 3 ? 25 * 60 * 1000 : 5 * 60 * 1000;
const IDLE_RELEASE = idleRelease();
const recognizerThreads = (cpus = os.cpus().length) => Math.min(8, Math.max(4, Math.floor(cpus / 2)));
const RATE = 16000;
// Audio longer than LONGEST is recognized in pieces cut at the quietest 20 ms between SHORTEST and LONGEST, so no
// model limit truncates a long recording. A piece of a session shorter than SHORTEST_PIECE holds no speech.
const SHORTEST = 16 * RATE, LONGEST = 22 * RATE, FRAME = RATE / 50, SHORTEST_PIECE = RATE / 5;
// The recognizers settings may name. Qwen3-ASR runs as GGUF on the graphics card when one is usable, else on
// sherpa-onnx; the 1.7B one is graphics only and falls back to the 0.6B sherpa model on the processor.
const VOICE_MODEL_IDS = ['sensevoice', 'qwen3', 'qwen3-1.7b'];
const VOICE_GPU_MODES = ['auto', 'cpu'];
const VOICE_CORRECTORS = ['off', 'qwen3-0.6b', 'qwen3-1.7b'];
const ASR = llama.manifest.asr, CORRECTORS = llama.manifest.correctors;
const fileBytes = files => files.reduce((total, file) => total + file.size, 0);
const missing = () => ({ phase: 'missing', percent: 0, error: null });
const PAUSED = '下载已暂停，下次启动会继续。';
const CORRECTOR_NOT_READY = '本地纠错模型尚未就绪。';
// Driver, process or GPU device faults trip the GPU breaker permanently; transient HTTP/timeout errors do not.
const GPU_FATAL_ERROR = new RegExp([
  'llama-server (?:exited|could not start|did not start)',
  '\\b(?:vulkan|metal|cuda|opencl|rocm|directml|driver)\\b',
  'ggml_(?:vk|metal|cuda|sycl)',
  'vk(?:error|result)',
  'device\\s+lost',
  'out\\s+of\\s+(?:device\\s+)?memory',
  'gpu\\s+(?:error|crash|fault|hang|reset|device)',
].join('|'), 'i');

function isGpuFatalError(error, server) {
  if (server?.exited || error?.gpuFatal === true) return true;
  const message = `${error?.message || ''} ${error?.cause?.message || ''}`;
  return GPU_FATAL_ERROR.test(message);
}

async function runtimePresent(directory, runtime) {
  try {
    const metadata = JSON.parse(await fsp.readFile(path.join(directory, 'package.json'), 'utf8'));
    if (metadata.name !== runtime.name || metadata.version !== RUNTIME_VERSION) return false;
    for (const name of runtime.files) { const file = await fsp.stat(path.join(directory, name)); if (!file.isFile() || !file.size) return false; }
    return true;
  } catch { return false; }
}

async function downloadRuntime(runtime, directory, fetcher, signal, progress) {
  if (await runtimePresent(directory, runtime)) { progress(runtime.size); return; }
  const filename = directory + '.tgz';
  await downloadAsset(runtime, filename, fetcher, signal, progress);
  const temporary = await fsp.mkdtemp(directory + '.tmp-');
  try {
    await extractTarball(filename, temporary, signal, name => name === 'package.json' || /\.(?:node|dll|dylib|so(?:\.\d+)*)$/.test(name));
    if (!await runtimePresent(temporary, runtime)) throw new Error('语音引擎文件不完整，请重试。');
    signal.throwIfAborted();
    await fsp.rm(directory, { recursive: true, force: true });
    await fsp.rename(temporary, directory);
    await fsp.unlink(filename);
  } finally { await fsp.rm(temporary, { recursive: true, force: true }); }
}

// minimum: bytes of samples below which a recording is refused as too short; pieces of a session pass 0.
function validateAudio(value, minimum = 16000) {
  const bytes = Buffer.from(value instanceof ArrayBuffer ? new Uint8Array(value) : value);
  if (bytes.length < 44 || bytes.length > 20 * 1024 * 1024 ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.readUInt32LE(4) !== bytes.length - 8 || bytes.toString('ascii', 8, 12) !== 'WAVE' ||
    bytes.toString('ascii', 12, 16) !== 'fmt ' || bytes.readUInt32LE(16) !== 16 || bytes.readUInt16LE(20) !== 1 || bytes.readUInt16LE(22) !== 1 ||
    bytes.readUInt32LE(24) !== 16000 || bytes.readUInt32LE(28) !== 32000 || bytes.readUInt16LE(32) !== 2 || bytes.readUInt16LE(34) !== 16 ||
    bytes.toString('ascii', 36, 40) !== 'data' || bytes.readUInt32LE(40) !== bytes.length - 44 || (bytes.length - 44) % 2) throw new Error('录音数据无效，请重新录制。');
  if (bytes.length - 44 < minimum) throw new Error('录音太短，请说完后再停止。');
  return bytes;
}

function samplesFromWav(bytes) {
  const samples = new Float32Array((bytes.length - 44) / 2);
  for (let index = 0; index < samples.length; index++) samples[index] = bytes.readInt16LE(44 + index * 2) / 32768;
  return samples;
}

function splitSamples(samples) {
  const pieces = [];
  let start = 0;
  while (samples.length - start > LONGEST) {
    let cut = start + LONGEST, quietest = Infinity;
    for (let frame = start + SHORTEST; frame + FRAME <= start + LONGEST; frame += FRAME) {
      let energy = 0;
      for (let index = frame; index < frame + FRAME; index++) energy += samples[index] * samples[index];
      if (energy < quietest) { quietest = energy; cut = frame + FRAME / 2; }
    }
    // Copies, because each piece's buffer is handed over to the worker.
    pieces.push(samples.slice(start, cut)); start = cut;
  }
  pieces.push(samples.slice(start));
  return pieces;
}

// Joins recognized pieces: a space only between two Latin words or after Latin punctuation, never next to Chinese.
function joinTranscripts(parts) {
  return parts.reduce((text, part) => {
    const next = String(part ?? '').trim();
    if (!next) return text;
    return text + (/[A-Za-z0-9.,!?;:]$/.test(text) && /^[A-Za-z0-9]/.test(next) ? ' ' : '') + next;
  }, '');
}

// One model is chosen in settings. Recordings go to it once it is downloaded; until then they go to the
// default model, so choosing a larger one never interrupts dictation.
class VoiceManager {
  // hardware, llamaAsset, llamaRuntime and listDevices stand in for the machine and llama-server in tests.
  constructor({ directory, model = DEFAULT_MODEL, fetcher = fetch, changed = () => {}, idle = IDLE_RELEASE, worker = path.join(__dirname, 'voice-worker.cjs'), runtime = CURRENT_RUNTIME,
    hardware = detectHardware(), llamaAsset, llamaRuntime, listDevices: devices = listDevices, gpuMode = 'auto', corrector = 'off' }) {
    Object.assign(this, { directory, fetcher, changed, idle, workerFile: worker, runtime, listDevices: devices });
    this.runtimeDirectory = runtime ? path.join(directory, 'runtime', `${runtime.name}-${RUNTIME_VERSION}`) : null;
    this.choice = this.known(model) ? model : DEFAULT_MODEL;
    this.status = Object.fromEntries(Object.keys(MODELS).map(id => [id, missing()]));
    this.hardware = { backend: hardware.backend, gpuName: hardware.gpuName ?? null };
    this.breaker = createGpuBreaker();
    this.llamaAsset = llamaAsset === undefined ? llama.runtimeAsset(process.platform, process.arch, this.hardware.backend) : llamaAsset;
    this.llamaDirectory = this.llamaAsset ? path.join(directory, 'llama', `runtime-${llama.manifest.release}-${this.llamaAsset.kind}`) : null;
    this.llamaRuntime = llamaRuntime || llama.createLlamaRuntime({ binary: () => llama.serverBinary(this.llamaDirectory) });
    this.gguf = Object.fromEntries(Object.keys(ASR).map(id => [id, missing()]));
    this.correctorStatus = Object.fromEntries(Object.keys(CORRECTORS).map(id => [id, missing()]));
    this.gpuMode = VOICE_GPU_MODES.includes(gpuMode) ? gpuMode : 'auto';
    this.correctorChoice = VOICE_CORRECTORS.includes(corrector) ? corrector : 'off';
    this.closer = new AbortController(); this.llamaListeners = new Set();
    this.transcribing = false;
    this.state = this.snapshot();
    this.requests = new Map(); this.sequence = 0;
    this.queue = Promise.resolve(); this.pending = 0;
  }
  known(id) { return Object.hasOwn(MODELS, id) || Object.hasOwn(ASR, id); }
  file(id, name) { return path.join(this.directory, MODELS[id].directory, name); }
  llamaFile(section, id, name) { return path.join(this.directory, 'llama', llama.modelFolder(section, id), name); }
  // The sherpa model standing for id on the processor.
  sherpaId(id) { return Object.hasOwn(MODELS, id) ? id : id === 'qwen3-1.7b' ? 'qwen3' : DEFAULT_MODEL; }
  gpuUsable() { return this.gpuMode !== 'cpu' && this.hardware.backend !== 'cpu' && !this.breaker.tripped && !!this.llamaAsset; }
  // id is recognized on the graphics card once its GGUF files are there.
  wantsGpu(id) { return this.gpuUsable() && Object.hasOwn(ASR, id); }
  gpuModel() { return this.wantsGpu(this.choice) && this.llamaReady && this.gguf[this.choice].phase === 'ready' ? this.choice : null; }
  // The sherpa model recordings go to now: the chosen one, else the default, else any downloaded one while the
  // chosen one is not downloaded yet.
  active() { return [this.sherpaId(this.choice), DEFAULT_MODEL, ...Object.keys(MODELS)].find(id => this.status[id].phase === 'ready') || null; }
  statusOf(id) { return this.wantsGpu(id) ? this.gguf[id] : this.status[this.sherpaId(id)]; }
  bytesOf(id) { return this.wantsGpu(id) ? this.llamaAsset.size + fileBytes(ASR[id].files) : downloadBytes(this.sherpaId(id), this.runtime); }
  label(id) { return MODELS[id]?.label || ASR[id].label; }
  // phase, percent and error describe the model in use, or, before any is downloaded, the chosen one.
  snapshot() {
    const active = this.gpuModel() || this.active(), shown = active ? this.statusOf(active) : this.statusOf(this.choice);
    const ids = [...new Set([...Object.keys(MODELS), ...Object.keys(ASR)])];
    return {
      phase: !active ? shown.phase : this.transcribing ? 'transcribing' : 'ready', ready: !!active, percent: shown.percent, error: shown.error,
      model: this.label(active || this.choice), downloadBytes: this.bytesOf(this.choice), choice: this.choice, active,
      models: ids.map(id => ({ id, label: this.label(id), downloadBytes: this.bytesOf(id), ...this.statusOf(id) })),
      hardware: { backend: this.breaker.tripped ? 'cpu' : this.hardware.backend, gpuName: this.hardware.gpuName, fallbackReason: this.breaker.reason },
      corrector: this.correctorSnapshot(),
    };
  }
  correctorModel() {
    const id = this.correctorChoice;
    return id !== 'off' && this.llamaReady && this.correctorStatus[id].phase === 'ready' ? id : null;
  }
  correctorSnapshot() {
    const choice = this.correctorChoice, shown = choice === 'off' ? null : this.correctorStatus[choice];
    const downloading = Object.values(this.correctorStatus).find(status => status.phase === 'downloading');
    const ready = !!this.correctorModel();
    return {
      phase: !this.llamaAsset ? 'unavailable' : downloading ? 'downloading' : ready ? 'ready' : shown?.phase === 'error' ? 'error' : 'idle',
      ready, percent: downloading ? downloading.percent : null, choice, active: this.correctorModel(),
      models: Object.keys(CORRECTORS).map(id => ({ id, bytes: fileBytes(CORRECTORS[id].files), ready: this.correctorStatus[id].phase === 'ready' })),
      error: shown?.error || null, downloadBytes: choice === 'off' || !this.llamaAsset ? 0 : this.llamaAsset.size + fileBytes(CORRECTORS[choice].files),
    };
  }
  emit() { const next = this.snapshot(); if (JSON.stringify(next) === JSON.stringify(this.state)) return; this.state = next; this.changed(next); }
  set(id, patch) { Object.assign(this.status[id], patch); this.emit(); }
  // Settings: whether the graphics card may be used, and which corrector (if any) runs after recognition.
  configure({ voiceGpuMode, voiceCorrector } = {}) {
    if (VOICE_GPU_MODES.includes(voiceGpuMode) && voiceGpuMode !== this.gpuMode) {
      this.gpuMode = voiceGpuMode;
      if (!this.gpuUsable()) {
        void this.llamaRuntime.stop('stt');
        // A GGUF download is of no use on the processor: the chosen model's processor files download instead.
        if (this.download?.id.startsWith('gguf:') && !this.download.controller.signal.aborted) {
          this.download.controller.abort();
          void this.prepare(this.choice).catch(() => {});
        }
      }
    }
    if (VOICE_CORRECTORS.includes(voiceCorrector) && voiceCorrector !== this.correctorChoice) {
      this.correctorChoice = voiceCorrector;
      if (this.correctorDownload && this.correctorDownload.id !== voiceCorrector) this.correctorDownload.controller.abort();
      if (voiceCorrector === 'off') void this.llamaRuntime.stop('corrector');
    }
    this.emit();
  }
  // Size is enough at startup; the full hash already ran when each file was downloaded.
  async filesPresent(files, filename) {
    try { for (const file of files) if ((await fsp.stat(filename(file.name))).size !== file.size) return false; } catch { return false; }
    return true;
  }
  async readyLlama() {
    if (!this.llamaAsset) return;
    this.llamaReady = await llama.runtimePresent(this.llamaDirectory, this.llamaAsset);
    if (!this.llamaReady) return;
    await this.checkDevices();
    const ready = async (section, statuses, id) => {
      if (statuses[id].phase !== 'downloading' && await this.filesPresent(section === 'asr' ? ASR[id].files : CORRECTORS[id].files, name => this.llamaFile(section, id, name))) {
        Object.assign(statuses[id], { phase: 'ready', percent: 100, error: null });
      }
    };
    await Promise.all([...Object.keys(ASR).map(id => ready('asr', this.gguf, id)), ...Object.keys(CORRECTORS).map(id => ready('correctors', this.correctorStatus, id))]);
    this.emit();
  }
  // The server confirms a device of the detected backend once per run; none means the processor from now on.
  // Every caller waits for the same check, so none goes on before its answer.
  checkDevices() {
    if (this.hardware.backend === 'cpu' || !this.llamaReady) return Promise.resolve();
    this.devicesChecked ??= (async () => {
      const devices = await this.listDevices(llama.serverBinary(this.llamaDirectory), this.hardware.backend, { signal: this.closer.signal });
      if (this.closed || this.closer.signal.aborted) return;
      if (!devices.length) this.breaker.trip(GPU_FAILED);
      else this.hardware.gpuName ??= devices[0].name;
      this.emit();
    })();
    return this.devicesChecked;
  }
  // The llama.cpp server, downloaded once however many models wait for it; a caller's abort only stops its wait.
  async installLlama(signal, progress) {
    if (this.llamaReady) { progress(this.llamaAsset.size); await this.checkDevices(); return; }
    this.llamaListeners.add(progress);
    this.llamaInstall ??= llama.installRuntime(this.llamaAsset, this.llamaDirectory, this.fetcher, this.closer.signal, count => { for (const listener of this.llamaListeners) listener(count); })
      .then(() => { this.llamaReady = true; }).finally(() => { this.llamaInstall = null; });
    const aborted = new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('下载已暂停。')), { once: true }));
    try { await Promise.race([this.llamaInstall, aborted]); } finally { this.llamaListeners.delete(progress); }
    await this.checkDevices();
  }
  // One download per slot ('download' for recognizers, 'correctorDownload' for correctors). A live download of the
  // same id is the one to wait for; any other ends first, so two writers never share a partial file.
  async runDownload(slot, id, status, total, paused, work) {
    while (this[slot]) {
      const previous = this[slot];
      if (previous.id === id && !previous.controller.signal.aborted) return previous.promise;
      previous.controller.abort();
      await previous.promise.catch(() => {});
    }
    const controller = new AbortController();
    const update = patch => { Object.assign(status, patch); this.emit(); };
    update({ phase: 'downloading', error: null });
    const promise = (async () => {
      try {
        await work(controller.signal, count => update({ percent: Math.floor(count / total * 100) }));
        update({ phase: 'ready', percent: 100, error: null });
      } catch (error) {
        update(controller.signal.aborted ? { phase: 'missing', error: paused() } : { phase: 'error', error: error.message });
        throw error;
      } finally { if (this[slot]?.controller === controller) this[slot] = null; }
      return this.snapshot();
    })();
    this[slot] = { id, controller, promise };
    return promise;
  }
  // The llama.cpp server and then each pinned file of section's id, with progress over both.
  llamaWork(section, id) {
    return async (signal, progress) => {
      await this.installLlama(signal, progress);
      // The server found no usable device: GGUF recognizers would never run here.
      if (section === 'asr' && !this.gpuUsable()) throw new Error(this.breaker.reason || GPU_FAILED);
      let completed = this.llamaAsset.size;
      progress(completed);
      for (const file of llama.modelAssets(section, id)) {
        await downloadAsset(file, this.llamaFile(section, id, file.name), this.fetcher, signal, count => progress(completed + count));
        completed += file.size;
      }
    };
  }
  async prepareCorrector(id = this.correctorChoice) {
    if (!Object.hasOwn(CORRECTORS, id)) throw new Error('无效的语音纠错模型设置。');
    await this.getState();
    if (!this.llamaAsset) throw new Error('本地识别引擎不支持当前平台。');
    if (this.correctorStatus[id].phase === 'ready' && this.llamaReady) return this.snapshot();
    await this.runDownload('correctorDownload', id, this.correctorStatus[id], this.llamaAsset.size + fileBytes(CORRECTORS[id].files), () => null, this.llamaWork('correctors', id));
    return this.snapshot();
  }
  async cancelCorrector() {
    const download = this.correctorDownload;
    download?.controller.abort();
    await download?.promise.catch(() => {});
    return this.snapshot();
  }
  async readyModels() {
    if (!this.runtimeReady) return;
    // Size is enough at startup; the full hash already ran when each file was downloaded.
    await Promise.all(Object.keys(MODELS).map(async id => {
      if (this.status[id].phase === 'downloading') return;
      try { for (const file of MODELS[id].files) if ((await fsp.stat(this.file(id, file.name))).size !== file.size) return; } catch { return; }
      this.set(id, { phase: 'ready', percent: 100, error: null });
    }));
  }
  async getState() {
    this.initialized ??= (async () => {
      await this.readyLlama();
      if (!this.runtime) {
        for (const id of Object.keys(MODELS)) this.set(id, { phase: 'error', error: '本地识别引擎不支持当前平台。' });
        return;
      }
      try { this.engineDirectory = path.dirname(require.resolve(`${this.runtime.name}/sherpa-onnx.node`, { paths: [path.dirname(require.resolve('sherpa-onnx-node'))] })); }
      catch { this.engineDirectory = this.runtimeDirectory; }
      this.runtimeReady = await runtimePresent(this.engineDirectory, this.runtime);
      await this.readyModels();
    })();
    await this.initialized; return this.snapshot();
  }
  // Downloads a model (the chosen one unless named). One download runs at a time; starting another pauses it,
  // and its partial files resume later.
  // A model chosen for the graphics card downloads its GGUF files while the sherpa model in use keeps working.
  async prepare(id = this.choice) {
    await this.getState();
    if (this.wantsGpu(id)) {
      if (this.gguf[id].phase === 'ready' && this.llamaReady) return this.snapshot();
      return this.runDownload('download', `gguf:${id}`, this.gguf[id], this.bytesOf(id), () => id === this.choice ? PAUSED : null, this.llamaWork('asr', id));
    }
    id = this.sherpaId(id);
    if (!this.runtime) throw new Error(this.status[id].error);
    if (this.status[id].phase === 'ready') return this.snapshot();
    return this.runDownload('download', id, this.status[id], downloadBytes(id, this.runtime), () => id === this.choice ? PAUSED : null, async (signal, progress) => {
      if (!this.runtimeReady) {
        await downloadRuntime(this.runtime, this.runtimeDirectory, this.fetcher, signal, progress);
        this.engineDirectory = this.runtimeDirectory;
        this.runtimeReady = true;
        await this.readyModels();
      }
      let completed = this.runtime.size;
      progress(completed);
      for (const file of MODELS[id].files) {
        await downloadAsset(file, this.file(id, file.name), this.fetcher, signal, count => progress(completed + count));
        completed += file.size;
      }
    });
  }
  // Chosen in settings: downloads it if needed. The loaded recognizer changes between recordings (engine).
  choose(id) {
    if (!this.known(id) || id === this.choice) return;
    this.choice = id; this.emit();
    const slot = this.wantsGpu(id) ? `gguf:${id}` : this.sherpaId(id);
    if (this.download && this.download.id !== slot) this.download.controller.abort();
    void this.prepare(id).catch(() => {});
  }
  releaseWorker() { const worker = this.worker; this.worker = null; void worker?.terminate(); }
  engine() {
    this.rest();
    const id = this.active();
    if (this.worker && this.workerModel === id) return this.worker;
    // A different model is now in use; the previous one has no recognition pending (transcribe runs one at a time).
    this.releaseWorker();
    const threads = recognizerThreads();
    const worker = this.worker = new Worker(this.workerFile, { workerData: { model: MODELS[id].config(name => this.file(id, name)), threads, runtimeDirectory: this.engineDirectory } });
    this.workerModel = id;
    worker.on('message', ({ id, text, error }) => {
      const request = this.requests.get(id); if (!request) return;
      this.requests.delete(id);
      if (error) request.reject(new Error(`本地识别失败：${error}`)); else request.resolve(text);
    });
    // A released worker exits after its successor may have started; only the current one's end is a failure.
    const fail = error => {
      if (this.worker !== worker) return;
      for (const { reject } of this.requests.values()) reject(new Error(`本地识别引擎已停止：${error?.message || error}`));
      this.requests.clear(); this.worker = null;
    };
    worker.on('error', fail);
    worker.on('exit', code => fail(`退出代码 ${code}`));
    return worker;
  }
  // Counts the idle time again from now. When it runs out the worker and its model are released, and the
  // llama-servers stop so they hold no graphics memory.
  rest() {
    if (this.closed) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.requests.size || this.pending || this.correcting) { this.rest(); return; }
      this.releaseWorker();
      void this.llamaRuntime.stop('stt').catch(() => {});
      void this.llamaRuntime.stop('corrector').catch(() => {});
    }, this.idle);
    this.idleTimer.unref?.();
  }
  // Loads the model while a recording is still being spoken, so recognition starts at once.
  async warm() {
    await this.getState();
    this.rest();
    if (this.gpuModel()) void this.sttServer().catch(() => {});
    // A recognition still running keeps its worker, even if another model was chosen meanwhile.
    else if (this.active() && !this.requests.size) this.engine().postMessage({ warm: true });
    if (this.correctorModel()) void this.correctorServer().catch(() => {});
  }
  // Hotwords are read only for the models that take them (Qwen3-ASR, on either engine).
  async usesHotwords() { await this.getState(); return ['qwen3', 'qwen3-1.7b'].includes(this.gpuModel() || this.active()); }
  // A role's llama-server on the graphics card when usable. A graphics failure trips the breaker for this run: the
  // corrector then starts on the processor, and recognition goes back to sherpa.
  async llamaServer(role, files) {
    const gpu = this.gpuUsable();
    try { return await this.llamaRuntime.ensure(role, { ...files, gpu }); }
    catch (error) {
      if (!gpu || this.closed) throw error;
      this.breaker.trip(GPU_FAILED); this.emit();
      if (role === 'stt') throw error;
      return this.llamaRuntime.ensure(role, { ...files, gpu: false });
    }
  }
  sttServer() {
    const id = this.gpuModel(), file = role => this.llamaFile('asr', id, ASR[id].files.find(item => item.role === role).name);
    return this.llamaServer('stt', { model: file('model'), mmproj: file('mmproj') });
  }
  async correctorServer() {
    const id = this.correctorModel();
    try { return await this.llamaServer('corrector', { model: this.llamaFile('correctors', id, CORRECTORS[id].files[0].name) }); }
    catch (error) {
      // A corrector that cannot start even on the processor waits for the next prepareCorrector instead of retrying.
      if (!this.closed) { Object.assign(this.correctorStatus[id], { phase: 'error', error: CORRECTOR_NOT_READY }); this.emit(); }
      throw error;
    }
  }
  // Stage 2: the corrected transcript, or rawText with a fallbackReason; never rejects.
  async correct(rawText, context = {}) {
    if (!this.correctorModel()) return { text: rawText, rawText, corrected: false, fallbackReason: CORRECTOR_NOT_READY };
    this.correcting = (this.correcting || 0) + 1;
    try {
      return await correctText({ rawText, context, request: async (body, signal) => (await this.correctorServer()).request('/v1/chat/completions', {
        body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, signal }) });
    } finally { this.correcting--; this.rest(); }
  }
  // One piece on the graphics card when its model is there; driver/process/device faults trip the GPU breaker,
  // while ordinary HTTP/timeout/request errors only fall back for this piece.
  async recognizePiece(samples, hotwords) {
    if (this.gpuModel()) {
      let server = null;
      try {
        return await new LlamaAsrProvider({ server: async () => (server = await this.sttServer()) }).recognize(samples, hotwords);
      } catch (error) {
        if (this.closed) throw error;
        if (this.breaker.tripped || isGpuFatalError(error, server)) {
          this.breaker.trip(GPU_FAILED); void this.llamaRuntime.stop('stt'); this.emit();
          if (!this.active()) throw new Error(GPU_FAILED);
        } else if (!this.active()) {
          throw error;
        }
      } finally { this.rest(); }
    }
    return new SherpaSttProvider((piece, words) => this.decode(piece, words)).recognize(samples, hotwords);
  }
  // A whole recording: refused when too short or when nothing was heard. hotwords: a comma-separated string.
  async transcribe(audio, { hotwords = '' } = {}) {
    const text = await this.recognizeAudio(audio, { hotwords });
    if (!text) throw new Error('没有识别到文字，请靠近麦克风重试。');
    return text;
  }
  // Recognitions run one at a time, in the order asked. partial: a piece of a session, which may be short or silent;
  // skip(): true once the piece's session ended, so its queued work is dropped.
  async recognizeAudio(audio, { hotwords = '', partial = false, skip = () => false } = {}) {
    const state = await this.getState();
    if (!state.ready) throw new Error(state.phase === 'downloading' ? `语音模型正在下载（${state.percent}%），完成后即可使用。` : '语音模型尚未下载。');
    const samples = samplesFromWav(validateAudio(audio, partial ? 0 : 16000));
    if (samples.length < SHORTEST_PIECE) return '';
    this.pending++; this.transcribing = true; this.emit();
    const run = this.queue.then(async () => {
      if (skip()) return '';
      const texts = [];
      for (const piece of splitSamples(samples)) texts.push(await this.recognizePiece(piece, hotwords));
      return joinTranscripts(texts);
    });
    this.queue = run.catch(() => {});
    try { return await run; } finally { if (!--this.pending) { this.transcribing = false; this.emit(); } }
  }
  decode(samples, hotwords) {
    if (this.closed) return Promise.reject(new Error('识别已取消。'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      // A worker silent this long is stuck: it is let go, so the next recognition starts a fresh one.
      const timer = setTimeout(() => { this.requests.delete(id); this.releaseWorker(); reject(new Error('识别超时，请缩短录音后重试。')); }, 2 * 60 * 1000);
      timer.unref?.();
      this.requests.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      try {
        const worker = this.engine();
        worker.postMessage({ id, samples, ...(hotwords && this.workerModel === 'qwen3' ? { hotwords } : {}) }, [samples.buffer]);
      } catch (error) { this.requests.get(id)?.reject(error); this.requests.delete(id); }
    });
  }
  // Shutdown: stop any download and fail pending recognitions before the worker goes away; resolves once every
  // llama-server this manager started is stopped by its process ID.
  close() {
    this.closed = true; this.download?.controller.abort(); this.correctorDownload?.controller.abort(); this.closer.abort(); clearTimeout(this.idleTimer);
    for (const { reject } of this.requests.values()) reject(new Error('识别已取消。'));
    this.requests.clear();
    this.releaseWorker();
    return this.llamaRuntime.close();
  }
}
module.exports = { VoiceManager, MODELS, DEFAULT_MODEL, VOICE_MODEL_IDS, VOICE_GPU_MODES, VOICE_CORRECTORS, RUNTIME_VERSION, RUNTIMES, downloadBytes, digest,
  downloadAsset, downloadRuntime, extractTarball, validateAudio, samplesFromWav,
  splitSamples, joinTranscripts, recognizerThreads, idleRelease };
