const { SEAT_CHAIN_KEYS, cleanSeatChain, resolveSeatChain, sameSeatChain } = require('./seat-chain.mjs');

// Single default effort constant for the memory service seat; adjust here if the default changes.
const DEFAULT_MEMORY_EFFORT = 'medium';
const DEFAULT_MEMORY_SEAT = Object.freeze({
  enabled: true,
  model: 'gpt-6.2-sol',
  effort: DEFAULT_MEMORY_EFFORT,
  fallbacks: Object.freeze([
    Object.freeze({ model: 'gemini-4-neon', effort: DEFAULT_MEMORY_EFFORT }),
    Object.freeze({ model: 'claude-opus-5-5', effort: DEFAULT_MEMORY_EFFORT }),
  ]),
});
const SERVICE_SEAT_IDS = Object.freeze(['memory']);
const MEMORY_KEYS = Object.freeze(['enabled', ...SEAT_CHAIN_KEYS]);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code, role, message, extra = {}) => {
  throw Object.assign(new Error(message ?? code), { code, ...(role && { role }), ...extra });
};

function cleanMemoryConfig(raw, catalog, { stored = false, file = false, ignored = null } = {}) {
  if (!isObject(raw)) fail('bad-format', 'services.memory');
  if (Object.hasOwn(raw, 'ultracode') && raw.ultracode !== undefined) {
    fail('ultracode-not-allowed', 'services.memory', 'Seat fallback chains do not support Ultracode.', { seat: 'memory' });
  }
  if (Object.keys(raw).some(key => !MEMORY_KEYS.includes(key))) fail('unknown-key', 'services.memory');
  const fields = {};
  if (Object.hasOwn(raw, 'enabled')) {
    if (typeof raw.enabled !== 'boolean') fail('bad-format', 'services.memory');
    fields.enabled = raw.enabled;
  }
  const hasChain = SEAT_CHAIN_KEYS.some(key => Object.hasOwn(raw, key) && raw[key] !== undefined);
  if (hasChain) {
    try {
      Object.assign(fields, cleanSeatChain(raw, 'memory', catalog, { stored, file, allowedKeys: MEMORY_KEYS }));
    } catch (error) {
      if (ignored && error.unrecognizedEffort) ignored.push('services.memory.seat');
      else throw error;
    }
  }
  return Object.keys(fields).length ? fields : null;
}

function cleanServices(raw, catalog, { stored = false, file = false, ignored = null } = {}) {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) fail('bad-format');
  const services = {};
  for (const [id, value] of Object.entries(raw)) {
    if (id !== 'memory') {
      if (!ignored) fail('unknown-key', 'services.' + id);
      ignored.push('services.' + id);
      continue;
    }
    const cleaned = cleanMemoryConfig(value, catalog, { stored, file, ignored });
    if (cleaned) services.memory = cleaned;
  }
  return Object.keys(services).length ? services : undefined;
}

function compactEntry({ model, effort, fast }) {
  return { model, effort, ...(fast === true && { fast: true }) };
}

function compactMemorySeat(raw) {
  if (!raw) return undefined;
  const enabled = raw.enabled !== false;
  const hasChain = raw.model !== undefined;
  const isDefaultChain = !hasChain || sameSeatChain(raw, DEFAULT_MEMORY_SEAT);
  if (enabled && isDefaultChain) return undefined;
  if (!enabled && isDefaultChain) return { enabled: false };
  const [primary, ...fallbacks] = resolveSeatChain(raw).map(compactEntry);
  return { ...(!enabled && { enabled: false }), ...primary, ...(fallbacks.length ? { fallbacks } : {}) };
}

function compactServices(services) {
  if (!services) return undefined;
  const memory = compactMemorySeat(services.memory);
  return memory ? { memory } : undefined;
}

function resolveMemorySeat(config, catalog = []) {
  const raw = config?.services?.memory;
  const enabled = raw?.enabled !== false;
  const hasChain = raw?.model !== undefined;
  const chain = resolveSeatChain(hasChain ? raw : DEFAULT_MEMORY_SEAT, catalog);
  const isDefault = enabled && (!hasChain || sameSeatChain(raw, DEFAULT_MEMORY_SEAT));
  return { enabled, isDefault, chain };
}

module.exports = {
  DEFAULT_MEMORY_EFFORT, DEFAULT_MEMORY_SEAT, SERVICE_SEAT_IDS,
  cleanServices, compactMemorySeat, compactServices, resolveMemorySeat,
};
