// Runs the recognizer off the main thread: loading a model of hundreds of MB and decoding
// block for hundreds of milliseconds, which would otherwise stall terminal IPC.
const { parentPort, workerData } = require('node:worker_threads');
const path = require('node:path');
function loadSherpa(load, runtimeDirectory) {
  // addon.js only searches package-relative paths. Seed its exports so every sherpa wrapper shares this addon.
  const bridge = load.resolve('sherpa-onnx-node/addon.js');
  load.cache[bridge] = { id: bridge, filename: bridge, loaded: true, exports: load(path.join(runtimeDirectory, 'sherpa-onnx.node')) };
  return load('sherpa-onnx-node');
}

// hotwords: a comma-separated string, sent only for Qwen3-ASR; a recognizer whose stream has no options ignores it.
function decodeSamples(asr, samples, hotwords) {
  const stream = asr.createStream();
  if (hotwords && typeof stream.setOption === 'function') stream.setOption('hotwords', hotwords);
  stream.acceptWaveform({ sampleRate: 16000, samples });
  asr.decode(stream);
  return asr.getResult(stream).text || '';
}

function listen(parentPort, workerData) {
  const sherpa = loadSherpa(require, workerData.runtimeDirectory);
  let engine;
  function recognizer() {
    // workerData.model is the model part of the configuration, from MODELS in voice.cjs.
    engine ??= new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: { ...workerData.model, numThreads: workerData.threads, provider: 'cpu', debug: 0 },
      decodingMethod: 'greedy_search',
    });
    return engine;
  }

  parentPort.on('message', ({ id, samples, warm, hotwords }) => {
    // Loading ahead of a recording; a failure is reported by the recognition that follows.
    if (warm) { try { recognizer(); } catch { } return; }
    try { parentPort.postMessage({ id, text: decodeSamples(recognizer(), samples, hotwords) }); } catch (error) { parentPort.postMessage({ id, error: error.message || String(error) }); }
  });
}

module.exports = { loadSherpa, decodeSamples };
if (parentPort) listen(parentPort, workerData);
