// Clean-up of one stretch of 16 kHz dictation before it goes to the recognizer: the key click that ended it, the
// silence around the words, and a level the recognizer hears well. Pure functions, so the rules are tested directly.
export const VOICE_RATE = 16000;
const FRAME = VOICE_RATE / 50; // 20 ms
const KEY_CLICK = VOICE_RATE * .06; // the Enter (or Ctrl+T) press that ends a recording sounds in its last ~60 ms
const GUARD = VOICE_RATE * .15; // kept either side of the words, so soft first and last consonants survive
const TARGET_RMS = .1, MAX_GAIN = 6, PEAK = .95;

function rms(samples: Float32Array, from: number, to: number) {
  let energy = 0;
  for (let index = from; index < to; index++) energy += samples[index] * samples[index];
  return to > from ? Math.sqrt(energy / (to - from)) : 0;
}

// The voiced span between the first and last frame above the noise, widened by the guard; empty when nothing is voiced.
export function trimSilence(samples: Float32Array) {
  const levels: number[] = [];
  for (let from = 0; from < samples.length; from += FRAME) levels.push(rms(samples, from, Math.min(samples.length, from + FRAME)));
  if (!levels.length) return samples.subarray(0, 0);
  const sorted = [...levels].sort((a, b) => a - b), noise = sorted[Math.floor(sorted.length * .1)], loudest = sorted[sorted.length - 1];
  // Above the quiet room, but never so high that a recording with no pause in it loses its softer words.
  const threshold = Math.max(.004, Math.min(noise * 3, loudest * .1));
  const first = levels.findIndex(level => level > threshold);
  if (first < 0) return samples.subarray(0, 0);
  const last = levels.length - 1 - [...levels].reverse().findIndex(level => level > threshold);
  return samples.subarray(Math.max(0, first * FRAME - GUARD), Math.min(samples.length, (last + 1) * FRAME + GUARD));
}

// Raises quiet speech towards one level, with a gain cap so room noise is not lifted, and never past the peak limit.
export function normalizeLevel(samples: Float32Array) {
  let peak = 0;
  for (const value of samples) peak = Math.max(peak, Math.abs(value));
  const level = rms(samples, 0, samples.length);
  if (!level || !peak) return samples;
  const gain = Math.min(MAX_GAIN, TARGET_RMS / level, PEAK / peak);
  return samples.map(value => Math.max(-PEAK, Math.min(PEAK, value * gain)));
}

// keyEnded: the recording was ended by a key press, whose click is cut off when the recording is long enough to hold one.
export function preprocessVoice(samples: Float32Array, { keyEnded = false } = {}) {
  const ended = keyEnded && samples.length > VOICE_RATE * .4 ? samples.subarray(0, samples.length - KEY_CLICK) : samples;
  const voiced = trimSilence(ended);
  return voiced.length ? normalizeLevel(voiced) : new Float32Array(0);
}
