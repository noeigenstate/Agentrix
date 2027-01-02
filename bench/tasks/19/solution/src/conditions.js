// A condition names facts and the test each must pass; a list of conditions holds when one of them does.
const POSTCODES = /^(\d{5})-(\d{5})$/;

function passes(test, value) {
  if (Array.isArray(test)) return test.some((one) => passes(one, value));
  const span = typeof test === 'string' && POSTCODES.exec(test);
  if (span) return value >= span[1] && value <= span[2];
  const isSet = value instanceof Set;
  if (test === null || typeof test !== 'object') return isSet ? value.has(test) : value === test;
  if ('not' in test) return !passes(test.not, value);
  if ('all' in test) return test.all.every((one) => passes(one, value));
  const within = (one) => (test.min === undefined || one >= test.min) && (test.max === undefined || one <= test.max);
  return isSet ? [...value].some(within) : within(value);
}

export function holds(when, facts) {
  if (when === undefined) return true;
  if (Array.isArray(when)) return when.some((one) => holds(one, facts));
  return Object.entries(when).every(([fact, test]) => passes(test, facts[fact]));
}
