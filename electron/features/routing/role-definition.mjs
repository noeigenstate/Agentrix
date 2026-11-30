export const ROLE_DEFINITION_LIMITS = Object.freeze({
  objective: [1, 120], upstream: [0, 6], downstream: [0, 6], doNot: [1, 8, 80], inputs: [0, 6, 80],
  workflow: [1, 6, 100], output: [1, 600], doneWhen: [1, 200], escalateWhen: [1, 6, 80],
});

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unsafe = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]|\p{Bidi_Control}|\p{Surrogate}/u;
const normalized = value => typeof value === 'string' ? value.replace(/\r\n/g, '\n').normalize('NFC').trim() : '';
const fits = (value, min, max, multiline = false) => !unsafe.test(value) && (multiline || !value.includes('\n'))
  && [...value].length >= min && [...value].length <= max;

/** @param {unknown} value @param {Iterable<string>} seats */
export function normalizeRoleDefinition(value, seats) {
  const problem = field => ({ error: { code: /** @type {const} */ ('role-definition'), field } });
  if (!record(value)) return problem('definition');
  const allowed = new Set(['owner', ...seats]);
  const definition = {};
  for (const key of Object.keys(value)) {
    if (key !== 'tools' && !Object.hasOwn(ROLE_DEFINITION_LIMITS, key)) return problem('definition');
  }
  for (const [key, [min, max, itemMax]] of Object.entries(ROLE_DEFINITION_LIMITS)) {
    const input = value[key], field = 'definition.' + key;
    if (key === 'upstream' || key === 'downstream' || itemMax) {
      if (!Array.isArray(input) || input.length < min || input.length > max) return problem(field);
      const items = Array.from(input, normalized);
      if (itemMax ? items.some(item => !fits(item, 1, itemMax)) : items.some(item => !allowed.has(item))) return problem(field);
      definition[key] = itemMax ? items : [...new Set(items)];
    } else {
      const item = normalized(input);
      if (!fits(item, min, max, key === 'output')) return problem(field);
      definition[key] = item;
    }
  }
  const { tools } = value;
  if (!record(tools) || Object.keys(tools).some(key => key !== 'write' && key !== 'commands')) return problem('definition.tools');
  if (tools.write !== 'none' && tools.write !== 'scoped') return problem('definition.tools.write');
  if (typeof tools.commands !== 'boolean') return problem('definition.tools.commands');
  return { definition: { ...definition, tools: { write: tools.write, commands: tools.commands } } };
}
