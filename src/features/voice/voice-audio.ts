import { preprocessVoice, VOICE_RATE } from './voice-preprocess.ts';
import { VoiceSegmenter } from './voice-vad.ts';

export function wavFromSamples(samples: Float32Array) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const text = (offset: number, value: string) => [...value].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, buffer.byteLength - 8, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, samples.length * 2, true);
  for (let index = 0; index < samples.length; index++) { const value = Math.max(-1, Math.min(1, samples[index])); view.setInt16(44 + index * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true); }
  return buffer;
}

// Resamples a recording to 16 kHz, cleans it up for the recognizer and encodes it; null when no words are left.
async function encodeVoice(samples: Float32Array<ArrayBuffer>, sampleRate: number, keyEnded: boolean) {
  if (!samples.length) return null;
  const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil(samples.length * VOICE_RATE / sampleRate)), VOICE_RATE);
  const input = offline.createBuffer(1, samples.length, sampleRate); input.copyToChannel(samples, 0);
  const source = offline.createBufferSource(); source.buffer = input; source.connect(offline.destination); source.start();
  const cleaned = preprocessVoice((await offline.startRendering()).getChannelData(0), { keyEnded });
  return cleaned.length ? wavFromSamples(cleaned) : null;
}
export type VoicePhrase = Promise<ArrayBuffer | null>;

export class MicrophoneCapture {
  stream: MediaStream | null = null;
  context: AudioContext | null = null;
  node: AudioWorkletNode | null = null;
  recording = false;
  chunks: Float32Array[] = [];
  count = 0;
  hasVoice = false;
  onLimit: (() => void) | null = null;
  // Set while recording in phrases: each finished phrase is handed over as it is cut, and only the rest is kept here.
  private segmenter: VoiceSegmenter | null = null;
  private onPhrase: ((phrase: VoicePhrase) => void) | null = null;
  private flushed: (() => void) | null = null;
  async open(deviceId: string, onLevel: (level: number) => void) {
    await this.close();
    try {
      // Echo cancellation and automatic gain smear English consonants and pump the level between words; only
      // steady noise is suppressed. The recognizer gets the level set by voice-preprocess instead.
      const audio = { ...(deviceId ? { deviceId: { exact: deviceId } } : {}), channelCount: 1, echoCancellation: false, autoGainControl: false, noiseSuppression: true };
      this.stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
      this.context = new AudioContext();
      await this.context.audioWorklet.addModule(new URL('./voice-capture.worklet.js?no-inline', import.meta.url).href);
      this.node = new AudioWorkletNode(this.context, 'agentrix-voice');
      this.node.port.onmessage = event => {
        if (event.data.flushed) { this.recording = false; this.flushed?.(); this.flushed = null; return; }
        const { samples, level } = event.data as { samples: Float32Array; level: number };
        onLevel(level);
        if (this.recording) this.record(samples, level);
      };
      const source = this.context.createMediaStreamSource(this.stream), silent = this.context.createGain();
      silent.gain.value = 0; source.connect(this.node); this.node.connect(silent); silent.connect(this.context.destination);
      await this.context.resume();
    } catch (error) { await this.close(); throw error; }
  }
  private record(samples: Float32Array, level: number) {
    const rate = this.context?.sampleRate || 48000, maximum = rate * 300;
    const part = samples.subarray(0, Math.max(0, maximum - this.count));
    if (part.length) {
      this.count += part.length; if (level > .003) this.hasVoice = true;
      if (!this.segmenter) this.chunks.push(part);
      else for (const phrase of this.segmenter.push(part)) this.onPhrase?.(encodeVoice(phrase, rate, false));
    }
    if (this.count >= maximum) this.onLimit?.();
  }
  // onPhrase: recognize finished phrases while recording; without it the whole recording waits for stopRecording.
  startRecording(onPhrase: ((phrase: VoicePhrase) => void) | null = null) {
    this.chunks = []; this.count = 0; this.hasVoice = false; this.recording = true; this.onPhrase = onPhrase;
    this.segmenter = onPhrase ? new VoiceSegmenter(this.context?.sampleRate || 48000) : null;
  }
  // The recording since the last phrase handed over (all of it when not in phrases); null when no words are left in it or
  // the microphone was closed meanwhile.
  async stopRecording() {
    const { node, context } = this;
    if (!node || !context) throw new Error('麦克风尚未连接。');
    const { sampleRate } = context;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { this.flushed = null; reject(new Error('麦克风没有响应，请重试。')); }, 2000);
      this.flushed = () => { clearTimeout(timer); resolve(); }; node.port.postMessage('flush');
    });
    // Closed meanwhile: the recording was cancelled and its samples are gone.
    if (this.node !== node) return null;
    if (!this.hasVoice) throw new Error('未检测到声音，请检查麦克风后重试。');
    let rest: Float32Array<ArrayBuffer>;
    if (this.segmenter) rest = this.segmenter.take();
    else {
      rest = new Float32Array(this.count); let offset = 0;
      for (const chunk of this.chunks) { rest.set(chunk, offset); offset += chunk.length; }
    }
    return encodeVoice(rest, sampleRate, true);
  }
  // Everything is let go before the context's own close is awaited, so a close that ends late never clears what a newer open holds.
  async close() {
    const { context } = this;
    this.context = null; this.flushed?.(); this.flushed = null;
    this.recording = false; this.stream?.getTracks().forEach(track => track.stop()); this.stream = null;
    this.node?.disconnect(); this.node?.port.close(); this.node = null;
    this.chunks = []; this.count = 0; this.onLimit = null; this.onPhrase = null; this.segmenter = null;
    await context?.close().catch(() => {});
  }
}
