// Deterministic Mulberry32 generator so every randomized hidden test replays the same sequence from its seed.
export function createPrng(seed) {
  if (!Number.isInteger(seed)) throw new TypeError(`seed must be an integer, got ${seed}`);
  let state = seed >>> 0;

  function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  function int(min, maxExclusive) {
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(maxExclusive) || maxExclusive <= min) {
      throw new RangeError(`int(${min}, ${maxExclusive}) needs integers with min < maxExclusive`);
    }
    return min + Math.floor(next() * (maxExclusive - min));
  }

  function pick(arr) {
    if (arr.length === 0) throw new RangeError('pick() needs a non-empty array');
    return arr[int(0, arr.length)];
  }

  const chance = p => next() < p;

  // Returns a shuffled copy so shared fixtures are never reordered in place.
  function shuffle(arr) {
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = int(0, i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }

  return { next, int, pick, chance, shuffle };
}
