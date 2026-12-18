// The two ways a piece of speech becomes text: sherpa-onnx on the processor (SenseVoice, Qwen3-ASR 0.6B) and
// Qwen3-ASR GGUF on the graphics card through llama-server. Both take 16 kHz mono samples and hotwords.
const RATE = 16000;
const ASR_TIMEOUT = 60 * 1000;

// 16-bit mono WAV of samples in [-1, 1].
function wavBytes(samples) {
  const bytes = Buffer.alloc(44 + samples.length * 2);
  bytes.write('RIFF', 0, 'ascii'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVE', 8, 'ascii');
  bytes.write('fmt ', 12, 'ascii'); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(RATE, 24); bytes.writeUInt32LE(RATE * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36, 'ascii'); bytes.writeUInt32LE(samples.length * 2, 40);
  for (let index = 0; index < samples.length; index++) bytes.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[index])) * 32767), 44 + index * 2);
  return bytes;
}

// Qwen3-ASR may lead its answer with the detected language ("language Chinese<asr_text>…").
const cleanAsrText = text => String(text ?? '').replace(/^\s*language\s+[\w-]+\s*<asr_text>/i, '').trim();

// decode(samples, hotwords): the sherpa worker's recognition.
class SherpaSttProvider {
  constructor(decode) { this.kind = 'cpu'; this.decode = decode; }
  recognize(samples, hotwords) { return this.decode(samples, hotwords); }
}

// server(): resolves the started llama-server of the recognizer. hotwords go in the prompt.
class LlamaAsrProvider {
  constructor({ server, timeout = ASR_TIMEOUT }) { this.kind = 'gpu'; this.server = server; this.timeout = timeout; }
  async recognize(samples, hotwords = '') {
    const form = new FormData();
    form.append('file', new Blob([wavBytes(samples)], { type: 'audio/wav' }), 'speech.wav');
    form.append('model', 'qwen3-asr');
    form.append('response_format', 'json');
    if (hotwords) form.append('prompt', hotwords);
    const server = await this.server();
    const response = await server.request('/v1/audio/transcriptions', { body: form, signal: AbortSignal.timeout(this.timeout) });
    if (!response.ok) throw new Error(`llama-server transcription failed (HTTP ${response.status}).`);
    const body = await response.json();
    if (typeof body?.text !== 'string') throw new Error('Invalid llama-server transcription.');
    return cleanAsrText(body.text);
  }
}

module.exports = { SherpaSttProvider, LlamaAsrProvider, wavBytes, cleanAsrText };
