// Finds where the owner has finished a phrase while still recording, so that phrase can be recognized before Enter.
// It watches 20 ms frames of the microphone's own rate: after at least 1.5 s with words, a 550 ms pause cuts the
// recording in the middle of the pause; a phrase that runs to 18 s is cut at the quietest frame of its last 3 s.
const MIN_SEGMENT = 1.5, PAUSE = .55, MAX_SEGMENT = 18, VALLEY_WINDOW = 3;

export class VoiceSegmenter {
  private readonly frame: number;
  private pcm = new Float32Array(0);
  private length = 0;
  private levels: number[] = [];
  private silent: boolean[] = [];
  // The quiet room's level: follows a quieter frame at once, and a little louder one slowly; words never raise it.
  private floor = .002;
  private readonly sampleRate: number;
  constructor(sampleRate: number) { this.sampleRate = sampleRate; this.frame = Math.max(1, Math.round(sampleRate / 50)); }

  // Adds recorded samples; returns the phrases cut off by this addition (usually none), oldest first.
  push(samples: Float32Array) {
    this.append(samples);
    const cuts: Float32Array<ArrayBuffer>[] = [];
    while ((this.levels.length + 1) * this.frame <= this.length) {
      const from = this.levels.length * this.frame;
      let energy = 0;
      for (let index = from; index < from + this.frame; index++) energy += this.pcm[index] * this.pcm[index];
      const level = Math.sqrt(energy / this.frame);
      const threshold = Math.max(.005, this.floor * 3);
      if (level < this.floor) this.floor = level;
      else if (level < threshold * 1.5) this.floor += (level - this.floor) * .01;
      this.levels.push(level); this.silent.push(level < threshold);
      const at = this.cutFrame();
      if (at > 0) cuts.push(this.cut(at));
    }
    return cuts;
  }

  // What is left after the last cut, and a fresh start.
  take() {
    const rest = this.pcm.slice(0, this.length);
    this.pcm = new Float32Array(0); this.length = 0; this.levels = []; this.silent = [];
    return rest;
  }

  private cutFrame() {
    const frames = this.levels.length, seconds = frames / 50;
    let pause = 0;
    while (pause < frames && this.silent[frames - 1 - pause]) pause++;
    const spoken = this.silent.slice(0, frames - pause).some(quiet => !quiet);
    if (spoken && seconds >= MIN_SEGMENT && pause / 50 >= PAUSE) return frames - Math.ceil(pause / 2);
    if (seconds < MAX_SEGMENT) return 0;
    let valley = frames - 1;
    for (let index = frames - 1; index >= Math.max(1, frames - VALLEY_WINDOW * 50); index--) {
      if (this.levels[index] < this.levels[valley]) valley = index;
    }
    return valley + 1;
  }

  private cut(frames: number) {
    const end = frames * this.frame, phrase = this.pcm.slice(0, end);
    this.pcm.copyWithin(0, end, this.length); this.length -= end;
    this.levels = this.levels.slice(frames); this.silent = this.silent.slice(frames);
    return phrase;
  }

  private append(samples: Float32Array) {
    if (this.length + samples.length > this.pcm.length) {
      const grown = new Float32Array(Math.max(this.sampleRate, (this.length + samples.length) * 2));
      grown.set(this.pcm.subarray(0, this.length)); this.pcm = grown;
    }
    this.pcm.set(samples, this.length); this.length += samples.length;
  }
}
