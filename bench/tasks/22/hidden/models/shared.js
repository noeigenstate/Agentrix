// What the slow calculations share. They look at every moment that could matter and keep everything, for clearness alone.
class Refusal extends Error {
  constructor(code, details) {
    super(code);
    Object.assign(this, details, { code, details });
  }
}
export const refuse = (code, details = {}) => { throw new Refusal(code, details); };

export function compare(a, b) {
  if (!Array.isArray(a)) return a < b ? -1 : Number(a > b);
  const at = a.findIndex((item, index) => index >= b.length || compare(item, b[index]) !== 0);
  return at < 0 ? a.length - b.length : at >= b.length ? 1 : compare(a[at], b[at]);
}
// sorted(people, (one) => [-one.seconds, one.id])
export const sorted = (items, key) => [...items].sort((a, b) => compare(key(a), key(b)));
export const numberOf = (id) => Number(id.slice(1));
export const total = (numbers) => numbers.reduce((sum, one) => sum + one, 0);

// One refused call leaves the state as it was, whatever it had done so far (rule 1.3).
export function guarded(state, methods) {
  return Object.fromEntries(Object.entries(methods).map(([name, method]) => [name, (input = {}) => {
    const before = structuredClone(state);
    try {
      return structuredClone(method(structuredClone(input)));
    } catch (error) {
      Object.assign(state, before);
      throw error;
    }
  }]));
}

// Rule 1.9. due() is the earliest thing to come, { at, … } or null, and happen does it; state.clock is the clock.
export function clocked(state, due, happen) {
  const until = (at) => {
    for (let next = due(); next && next.at <= at; next = due()) happen(next);
  };
  return (work) => (input) => {
    if (input.at < state.clock) refuse('LATE');
    until(input.at);
    state.clock = input.at;
    const answer = work(input);
    until(input.at);
    return answer();
  };
}

// Pieces [{ start, end, … }] with the same label next to each other become one.
export function joined(pieces, label) {
  const whole = [];
  for (const piece of pieces.filter(({ start, end }) => start < end)) {
    const last = whole.at(-1);
    if (last && last.end === piece.start && label(last) === label(piece)) last.end = piece.end;
    else whole.push({ ...piece });
  }
  return whole;
}

// Cuts [from, to) at the given moments and asks what each piece is.
export function pieces(from, to, moments, ask) {
  const cuts = [...new Set([from, to, ...moments.filter((at) => at > from && at < to)])].sort((a, b) => a - b);
  return cuts.slice(0, -1).map((start, index) => ({ start, end: cuts[index + 1], ...ask(start) }));
}

// Both with BigInt; half goes away from zero.
export const floorDivide = (top, bottom) => (top >= 0n || top % bottom === 0n ? top / bottom : top / bottom - 1n);
export const roundDivide = (top, bottom) => (top < 0n ? -roundDivide(-top, bottom) : (2n * top + bottom) / (2n * bottom));
