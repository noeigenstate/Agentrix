// The speech in a video as text, through the recognizer dictation uses. It never downloads a model and never opens a microphone.
import { wavFromSamples } from '../voice/voice-audio.ts';

export type Heard = { said: string | null; quiet: 'none' | 'no-audio' | 'no-model' | 'failed' | 'too-long' };

// The browser can only decode sound from the whole file in memory, so both the file and the clip have a limit.
export const MAX_SPEECH_SECONDS = 600, MAX_SPEECH_BYTES = 200 * 1024 * 1024;
const RATE = 16000, FRAME = RATE / 50;
// A piece is as long as the recognizer takes whole (electron/voice.cjs), and dictation waits for one piece at most.
const SHORTEST = 16 * RATE, LONGEST = 22 * RATE, LEAST = RATE / 2;
const HEARD = .003;
// What main answers for a piece with sound but no words in it, such as music.
const NO_WORDS = '没有识别到文字，请靠近麦克风重试。';

// The work's result, or an AbortError at once when the owner gives up; what the work then comes to is dropped.
export function abortable<T>(work: Promise<T>, signal?: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new DOMException('The read was cancelled.', 'AbortError'));
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal?.removeEventListener('abort', stop));
  });
}

// Where the piece at the start of `samples` ends: all of it, or the quietest 20 ms late in it, so no word is cut in two.
export function pieceEnd(samples: Float32Array) {
  if (samples.length < LONGEST) return samples.length;
  let end = LONGEST, quietest = Infinity;
  for (let from = SHORTEST; from + FRAME <= LONGEST; from += FRAME) {
    let energy = 0;
    for (let at = from; at < from + FRAME; at++) energy += samples[at] * samples[at];
    if (energy < quietest) { quietest = energy; end = from + FRAME / 2; }
  }
  return end;
}

// A space only between two Latin words; Chinese pieces join directly.
export const joinSpeech = (parts: string[]) => parts.map(part => part.trim()).filter(Boolean)
  .reduce((text, part) => text + (/[A-Za-z0-9.,!?;:]$/.test(text) && /^[A-Za-z0-9]/.test(part) ? ' ' : '') + part, '');

// One channel of the next stretch, at least as long as the recognizer accepts.
function mixed(sound: AudioBuffer, from: number) {
  const length = Math.min(LONGEST, sound.length - from), samples = new Float32Array(Math.max(LEAST, length));
  for (let channel = 0; channel < sound.numberOfChannels; channel++) {
    const data = sound.getChannelData(channel);
    for (let at = 0; at < length; at++) samples[at] += data[from + at] / sound.numberOfChannels;
  }
  return samples;
}

const isHeard = (samples: Float32Array) => samples.some(value => Math.abs(value) > HEARD);
async function transcribed(samples: Float32Array, signal?: AbortSignal) {
  const result = await abortable(window.agentrix.transcribe(wavFromSamples(samples)), signal);
  if (result.ok) return typeof result.value === 'string' ? result.value : result.value.text;
  if (result.error === NO_WORDS) return '';
  throw new Error(result.error);
}

// sound: whether the clip has a sound track. A silent track reads like none; one with sound but no words in it, such as music, does not.
export async function hearVideo(file: File, seconds: number, sound: boolean, signal?: AbortSignal,
  onProgress: (share: number) => void = () => {}): Promise<Heard> {
  const silent = (quiet: Heard['quiet']): Heard => ({ said: null, quiet });
  if (!sound) return silent('no-audio');
  if (seconds > MAX_SPEECH_SECONDS || file.size > MAX_SPEECH_BYTES) return silent('too-long');
  try {
    const voice = await abortable(window.agentrix.getVoiceState(), signal);
    if (!voice.ok) return silent('failed');
    if (!voice.value.ready) return silent('no-model');
    const bytes = await abortable(file.arrayBuffer(), signal);
    const decoded = await abortable(new OfflineAudioContext(1, 1, RATE).decodeAudioData(bytes), signal), parts: string[] = [];
    let heard = false;
    for (let from = 0; from < decoded.length;) {
      const stretch = mixed(decoded, from), end = pieceEnd(stretch);
      const piece = stretch.subarray(0, end);
      if (isHeard(piece)) { heard = true; parts.push(await transcribed(piece, signal)); }
      from += end; onProgress(Math.min(1, from / decoded.length));
    }
    return { said: joinSpeech(parts) || null, quiet: heard ? 'none' : 'no-audio' };
  } catch (error) {
    if (signal?.aborted) throw error;
    return silent('failed');
  }
}
