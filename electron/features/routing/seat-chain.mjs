import { canonicalModelId } from '../cli-adapters/registry.mjs';
import { adapterOfModel, agentOfModel, EFFORT, validModel, unsupportedEffort, modelSeatFast } from './seat-rules.mjs';

export const MAX_SEAT_CHAIN = 5;
export const SEAT_ENTRY_KEYS = Object.freeze(['model', 'effort', 'fast']);
export const SEAT_CHAIN_KEYS = Object.freeze(['model', 'effort', 'fast', 'fallbacks']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unsafeFileModel = value => typeof value === 'string' && (value.endsWith(':') || value.includes('://'));
const fail = (code, seat, message, extra = {}) => {
  throw Object.assign(new Error(message), { ok: false, code, ...(seat ? { seat } : {}), message, ...extra });
};

function hasUnknownKey(value, allowed) {
  return Object.keys(value).some(key => !allowed.includes(key));
}

function fileEffortAllowed(model, effort, catalog) {
  const { efforts, fileEfforts } = adapterOfModel(model).manifest.models;
  if (efforts.includes(effort) || fileEfforts.includes(effort)) return true;
  const id = canonicalModelId(model);
  return catalog?.find(row => row.model === id)?.efforts.includes(effort) ?? false;
}

export function cleanChainEntry(raw, seat, models, { stored = false, file = false, allowedKeys = SEAT_ENTRY_KEYS } = {}) {
  if (!isObject(raw)) fail('invalid-model', seat, 'Expected a valid model id of at most 160 characters.');
  if (Object.hasOwn(raw, 'ultracode') && raw.ultracode !== undefined) {
    fail('ultracode-not-allowed', seat, 'Seat fallback chains do not support Ultracode.');
  }
  if (hasUnknownKey(raw, allowedKeys)) fail('unknown-key', seat, 'Unknown key in seat chain entry.');
  if (file && unsafeFileModel(raw.model)) fail('bad-format', seat, 'Unsafe model id.');
  if (!validModel(raw.model)) fail('invalid-model', seat, 'Expected a valid model id of at most 160 characters.');
  const { manifest } = adapterOfModel(raw.model);
  const { id: agent, models: { efforts } } = manifest;
  const model = canonicalModelId(raw.model);
  const row = models?.find(item => item.model === model);
  if (typeof raw.effort !== 'string' || !EFFORT.test(raw.effort)) fail('invalid-effort', seat, unsupportedEffort(agent));
  if (!stored && !(row?.efforts || efforts).includes(raw.effort)) fail('invalid-effort', seat, unsupportedEffort(agent));
  const { fast } = raw;
  if (fast !== undefined && fast !== 'ultrafast' && (typeof fast !== 'boolean' || !stored && fast && !row?.fast)) {
    fail('fast-not-allowed', seat, 'Fast mode is unavailable for this model.');
  }
  if (file && !fileEffortAllowed(model, raw.effort, models)) {
    fail('invalid-effort', seat, unsupportedEffort(agent), { unrecognizedEffort: true });
  }
  const speed = fast === 'ultrafast' && (!stored || agent !== 'codex') ? modelSeatFast(fast, agent, row) : fast;
  return { model, effort: raw.effort, ...(speed !== undefined ? { fast: speed } : {}) };
}

export function dedupeSeatChain(entries) {
  const seen = new Set();
  const result = [];
  for (const entry of entries) {
    const model = canonicalModelId(entry.model);
    if (seen.has(model)) continue;
    seen.add(model);
    result.push({ ...entry, model });
  }
  return result;
}

export function cleanSeatChain(raw, seat, models, { stored = false, file = false, allowedKeys = SEAT_CHAIN_KEYS } = {}) {
  if (!isObject(raw)) fail('invalid-model', seat, 'Expected a valid model id of at most 160 characters.');
  if (Object.hasOwn(raw, 'ultracode') && raw.ultracode !== undefined) {
    fail('ultracode-not-allowed', seat, 'Seat fallback chains do not support Ultracode.');
  }
  if (hasUnknownKey(raw, allowedKeys)) fail('unknown-key', seat, 'Unknown key in seat chain.');
  const rawFallbacks = raw.fallbacks;
  if (rawFallbacks !== undefined) {
    if (!Array.isArray(rawFallbacks)) fail('bad-format', seat, 'Seat fallbacks must be an array.');
    if (rawFallbacks.length >= MAX_SEAT_CHAIN) {
      fail('chain-limit', seat, `Seat fallback chain allows at most ${MAX_SEAT_CHAIN} models.`);
    }
  }
  const primaryInput = { model: raw.model, effort: raw.effort, ...(Object.hasOwn(raw, 'fast') && { fast: raw.fast }) };
  const cleaned = [];
  let deferredEffortError = null;
  for (const item of [primaryInput, ...(rawFallbacks ?? [])]) {
    try {
      cleaned.push(cleanChainEntry(item, seat, models, { stored, file }));
    } catch (error) {
      if (error.unrecognizedEffort) deferredEffortError ??= error;
      else throw error;
    }
  }
  if (deferredEffortError) throw deferredEffortError;
  const [first, ...fallbacks] = dedupeSeatChain(cleaned);
  return { ...first, ...(fallbacks.length ? { fallbacks } : {}) };
}

export function seatChainEntries(chain) {
  if (Array.isArray(chain)) return chain;
  if (!isObject(chain) || typeof chain.model !== 'string') return [];
  const primary = { model: chain.model, effort: chain.effort, ...(chain.fast !== undefined ? { fast: chain.fast } : {}) };
  return [primary, ...(Array.isArray(chain.fallbacks) ? chain.fallbacks : [])];
}

export function resolveSeatChain(chain, models) {
  return dedupeSeatChain(seatChainEntries(chain)).slice(0, MAX_SEAT_CHAIN).map(entry => {
    const model = entry.model;
    const agent = agentOfModel(model);
    const row = models?.find(item => item.model === model);
    const effort = row && row.efforts?.length && !row.efforts.includes(entry.effort)
      ? (row.defaultEffort || row.efforts[0])
      : entry.effort;
    const fast = models === undefined && agent === 'codex' && entry.fast === 'ultrafast'
      ? entry.fast : modelSeatFast(entry.fast, agent, row);
    return { agent, model, effort, fast };
  });
}

export function sameSeatChain(left, right) {
  if (!left || !right) return left === right;
  const a = resolveSeatChain(left), b = resolveSeatChain(right);
  if (a.length !== b.length) return false;
  return a.every((item, index) => (
    item.agent === b[index].agent && item.model === b[index].model
    && item.effort === b[index].effort && item.fast === b[index].fast
  ));
}
