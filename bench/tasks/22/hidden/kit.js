// What the points share: declaring a point, seeded choices, and playing one list of calls on the service and on its model.
import assert from 'node:assert/strict';

export const HOUR = 3600, DAY = 24 * HOUR, LAST = 4_102_444_800;
export const points = [];
export const service = (name, factory) => (title, run) => points.push({ title, name, file: `../src/services/${name}.js`, factory, run });

// Results are compared as the JSON a caller would save.
export const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
export const same = (actual, expected, message) => assert.deepEqual(plain(actual), plain(expected), message);

export function refusal(work) {
  try {
    work();
  } catch (error) {
    if (typeof error?.code !== 'string') throw error;
    return error;
  }
  return assert.fail(`the call should have been refused: ${work}`);
}
export const refused = (code, ...works) => works.forEach((work) => assert.equal(refusal(work).code, code, String(work)));

export function random(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  const pick = (list) => list[int(0, list.length - 1)];
  // some(list, 1, 3): one to three different items in any order.
  const some = (list, min, max = list.length) => {
    const rest = [...list];
    return Array.from({ length: int(min, Math.min(max, list.length)) }, () => rest.splice(int(0, rest.length - 1), 1)[0]);
  };
  // weighed({ read: 5, tick: 1 }) is 'read' five times out of six.
  const weighed = (weights) => pick(Object.entries(weights).flatMap(([name, weight]) => Array(weight).fill(name)));
  return { int, pick, some, weighed, chance: (share) => next() < share, times: (count, make) => Array.from({ length: count }, (_, index) => make(index)) };
}

export function storyteller(title, seed, count) {
  const own = [...title].reduce((hash, letter) => (Math.imul(hash, 31) + letter.charCodeAt(0)) >>> 0, seed >>> 0);
  return (tell) => {
    for (let nth = 0; nth < count; nth += 1) tell(random(own + nth * 7919), `story ${nth}`);
  };
}

// Spoils an object through and through, as a caller may do with what was passed in or handed out (rule 1.8).
function wreck(value) {
  if (value === null || typeof value !== 'object') return;
  for (const [name, part] of Object.entries(value)) {
    if (part !== null && typeof part === 'object') wreck(part);
    else Reflect.set(value, name, typeof part === 'number' ? -7 : 'wrecked');
  }
  Reflect.set(value, Array.isArray(value) ? value.length : 'wrecked', 'wrecked');
}

function attempt(target, method, input) {
  try {
    return { answer: target[method](input) };
  } catch (error) {
    if (typeof error?.code !== 'string') throw error;
    return { error };
  }
}

// calls: [method, input] pairs. Both sides must answer alike, or refuse with the same code and the same named fields.
// see(answer) leaves out what the docs leave open.
export function play(real, model, calls, note, { wrecking = false, see = plain } = {}) {
  calls.forEach(([method, input], index) => {
    const where = `${note}, call ${index}: ${method} ${JSON.stringify(input)}`;
    const given = structuredClone(input), { answer, error } = attempt(real, method, given), wanted = attempt(model, method, input);
    assert.equal(error?.code, wanted.error?.code, where);
    for (const [name, value] of Object.entries(wanted.error?.details ?? {})) same(error[name], value, `${where}: error.${name}`);
    if (!wanted.error) same(see(answer), see(wanted.answer), where);
    if (wrecking) [given, answer].forEach(wreck);
  });
}
