const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { adapterOfModel } = require('../cli-adapters/registry.cjs');
const { adapters, agentIds, canonicalModelId } = require('../cli-adapters/registry.mjs');
const { EFFORT, effortValue, validModel, rankByName: rankOf } = require('./seat-rules.mjs');

const RETAIN = 30 * 24 * 60 * 60 * 1000;
const FAILED_RETRY = 60_000;
const PROBE_ERRORS = new Set(['auth_required', 'cli_required', 'cli_outdated']);

function trackModelRuntime(runtime, { local = true, runtimes, observe }) {
  if (!local) return runtime;
  const models = runtime.models.bind(runtime), close = runtime.close.bind(runtime);
  runtimes.add(runtime);
  runtime.models = async () => {
    const rows = await models();
    if (runtimes.has(runtime)) observe(rows);
    return rows;
  };
  runtime.close = async () => { runtimes.delete(runtime); await close(); };
  return runtime;
}

const listedEffort = item => effortValue(typeof item === 'string' ? item : item?.reasoningEffort ?? item?.value ?? item?.id);

// A CLI's own list that says the model has no depths. A session's `efforts` is empty also where its list named none, so it says nothing.
const reportsNoEfforts = raw => raw?.supportsEffort === false
  || [raw?.supportedEffortLevels, raw?.supportedReasoningEfforts].some(list => Array.isArray(list) && !list.length);

function explicitEfforts(raw) {
  if (!raw || typeof raw !== 'object' || raw.effortsReason === 'unknown') return [];
  const supplied = raw.efforts ?? raw.supportedEffortLevels ?? raw.supportedReasoningEfforts;
  const list = Array.isArray(supplied) ? supplied.map(listedEffort).filter(Boolean) : [];
  if (!list.length && reportsNoEfforts(raw)) return ['default'];
  const fallbackDefault = listedEffort(raw.defaultEffort ?? raw.defaultReasoningEffort);
  if (fallbackDefault && fallbackDefault !== 'default' && list.length && !list.includes(fallbackDefault)) {
    list.push(fallbackDefault);
  }
  return [...new Set(list)].slice(0, 32);
}

const isDefaultOnlyEfforts = efforts => Array.isArray(efforts) && efforts.length === 1 && efforts[0] === 'default';
// The depths of a row no list described are its CLI's, a guess that confirms none.
const readEfforts = row => row.effortsReason !== 'unknown' && Array.isArray(row.efforts) && row.efforts.some(value => value !== 'default');
// A session adds the model it runs to its list by its bare id, with no depths and no speed. That row confirms neither.
const namesOnly = raw => {
  const label = raw?.label || raw?.displayName;
  return !!label && label === (raw.resolvedModel || raw.model || raw.value) && !raw.description && raw.fast === false
    && raw.fastReason === undefined && !explicitEfforts(raw).length;
};
const explicitFast = raw => {
  if (!raw || typeof raw !== 'object' || raw.fastReason === 'unknown' || namesOnly(raw)) return false;
  if (typeof (raw.fast ?? raw.supportsFastMode) === 'boolean') return true;
  if ([raw.serviceTiers, raw.additionalSpeedTiers, raw.service_tiers, raw.additional_speed_tiers].some(Array.isArray)) return true;
  return raw.fastReason === 'unsupported' || raw.fastReason === 'agent-tool';
};

function mergeModelRow(prior, incoming, raw) {
  if (!prior || !incoming) return incoming ?? prior ?? null;
  const rawEfforts = explicitEfforts(raw);
  const keepPriorEfforts = !rawEfforts.length
    || isDefaultOnlyEfforts(incoming.efforts) && readEfforts(prior) && !reportsNoEfforts(raw);
  const merged = { ...incoming };
  if (namesOnly(raw)) merged.label = prior.label;
  if (keepPriorEfforts && prior.efforts?.length) {
    merged.efforts = [...prior.efforts];
    if (prior.effortsReason) merged.effortsReason = prior.effortsReason; else delete merged.effortsReason;
    if (prior.defaultEffort && merged.efforts.includes(prior.defaultEffort)) merged.defaultEffort = prior.defaultEffort;
    else if (!merged.efforts.includes(merged.defaultEffort)) {
      merged.defaultEffort = merged.efforts.includes('high') ? 'high' : merged.efforts[0];
    }
  }
  if (!explicitFast(raw) && (prior.fast || prior.fastReason && prior.fastReason !== 'unknown')) {
    merged.fast = prior.fast;
    if (prior.ultrafast) merged.ultrafast = true; else delete merged.ultrafast;
    if (!merged.fast && prior.fastReason) merged.fastReason = prior.fastReason; else delete merged.fastReason;
  }
  return merged;
}

// Earlier releases saved a row that only named the running model as one without fast mode. The lists of a CLI with aliases name every model.
function savedRow(raw) {
  const guessed = raw?.label && raw.label === raw.model && raw.fast === false && raw.fastReason === 'unsupported' && !raw.effortsReason
    && validModel(raw.model) && adapterOfModel(raw.model).manifest.models.aliases.length > 0;
  return guessed ? { ...raw, fastReason: 'unknown', effortsReason: 'unknown' } : raw;
}

function modelRow(raw, source = 'live') {
  if (!raw || typeof raw !== 'object') return null;
  const id = raw.resolvedModel || raw.model || raw.value;
  if (!validModel(id) || id === 'default' || raw.value === 'default') return null;
  const model = canonicalModelId(id);
  const { manifest: { id: family, models: { efforts: baseEfforts, ultrafastTier } }, nativePolicy } = adapterOfModel(model);
  if (nativePolicy?.isCatalogModel?.(model) === false) return null;
  const efforts = explicitEfforts(raw);
  const levels = efforts.length ? efforts : [...baseEfforts];
  const advertised = namesOnly(raw) ? undefined : raw.fast ?? raw.supportsFastMode;
  const tierLists = [raw.serviceTiers, raw.additionalSpeedTiers, raw.service_tiers, raw.additional_speed_tiers].filter(Array.isArray);
  const tiers = tierLists.flat().map(tier => typeof tier === 'string' ? tier : tier?.id);
  const fast = advertised === true || tiers.includes('fast') || tiers.includes('priority');
  const ultrafast = ultrafastTier && (tiers.includes(ultrafastTier) || !tierLists.length && raw.family === family && raw.ultrafast === true);
  const fastReason = ['unsupported', 'unknown', 'agent-tool'].includes(raw.fastReason) ? raw.fastReason
    : advertised === false || tierLists.length ? 'unsupported' : 'unknown';
  const defaultEffort = listedEffort(raw.defaultEffort ?? raw.defaultReasoningEffort);
  const alias = raw.alias || raw.value;
  return { model, label: String(raw.label || raw.displayName || model).replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 80), family,
    efforts: levels, ...(!efforts.length && { effortsReason: 'unknown' }), defaultEffort: levels.includes(defaultEffort) ? defaultEffort : levels.includes('high') ? 'high' : levels[0],
    fast, ...(ultrafast && { ultrafast: true }), ...(!fast ? { fastReason } : {}),
    rank: [1, 2, 3].includes(raw.rank) ? raw.rank : rankOf(model), available: true, source,
    listed: raw.listed !== false, ...(typeof alias === 'string' && adapterOfModel(alias).manifest.models.aliases.includes(alias) && { alias }),
    ...(typeof raw.isDefault === 'boolean' ? { isDefault: raw.isDefault } : {}) };
}

class ModelCatalog {
  constructor({ dataDir, probes = {}, now = Date.now, changed = () => {}, report = () => {} }) {
    Object.assign(this, { probes, now, changed, report });
    this.file = path.join(dataDir, 'seat-models.json'); this.pending = new Map(); this.failures = new Map();
    this.data = { version: 1, ...Object.fromEntries(agentIds().map(id => [id, { at: null, rows: [] }])) };
    try {
      const stored = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (stored.version === 1) for (const family of agentIds()) {
        const at = Number.isFinite(stored[family]?.at) ? stored[family].at : null;
        this.data[family] = { at, rows: this.normalize(stored[family]?.rows, family, 'cached').map(row => ({ ...row,
          lastSeen: Number.isFinite(row.lastSeen) ? Math.min(row.lastSeen, this.now()) : at ?? this.now() })) };
      }
    } catch (error) { if (error.code !== 'ENOENT') report(error); }
  }
  normalize(rows, family, source, priorByModel = null) {
    const result = [], byModel = new Map();
    for (const item of Array.isArray(rows) ? rows : []) {
      const raw = source === 'cached' ? savedRow(item) : item;
      const row = modelRow(raw, source);
      if (!row || row.family !== family) continue;
      const stamped = { ...row, ...(Number.isFinite(raw.lastSeen) ? { lastSeen: raw.lastSeen } : {}) };
      const existingIndex = byModel.get(row.model);
      if (existingIndex === undefined) {
        const merged = priorByModel?.has(row.model) ? mergeModelRow(priorByModel.get(row.model), stamped, raw) : stamped;
        byModel.set(row.model, result.length);
        result.push(merged);
        if (result.length === 300) break;
        continue;
      }
      const existing = result[existingIndex];
      const replace = existing.listed === false && stamped.listed !== false
        || existing.listed === stamped.listed && !readEfforts(existing) && readEfforts(stamped);
      const alias = existing.alias ?? stamped.alias;
      result[existingIndex] = { ...(replace ? mergeModelRow(existing, stamped, raw) : mergeModelRow(stamped, existing, existing)), ...(alias && { alias }) };
    }
    return result;
  }
  rows() { return agentIds().flatMap(id => this.data[id].rows.filter(row => row.listed || this.now() - row.lastSeen < RETAIN)); }
  timestamps() { return Object.fromEntries(agentIds().map(id => [id, this.data[id].at])); }
  errors() { return Object.fromEntries([...this.failures].map(([family, { code }]) => [family, code])); }
  refreshing() { return Object.fromEntries(agentIds().map(id => [id, this.pending.has(id)])); }
  fail(family, code) {
    const previous = this.failures.get(family)?.code;
    this.failures.set(family, { at: this.now(), code });
    if (code !== previous) this.changed();
  }
  // An error read before the CLI itself changed says nothing about the CLI there is now.
  forgetError(family) { this.failures.delete(family); }
  accept(family, rows, background = false) {
    const prior = this.data[family];
    if (!Array.isArray(rows) || !prior?.rows) return;
    const at = this.now(), priorByModel = new Map(prior.rows.map(row => [row.model, row]));
    const fresh = this.normalize(rows, family, 'live', priorByModel).map(row => ({ ...row, listed: true, lastSeen: at }));
    if (!fresh.length) return this.fail(family, 'no_models');
    const recovered = this.failures.delete(family);
    const ids = new Set(fresh.map(row => row.model));
    const retained = prior.rows.filter(row => !ids.has(row.model) && at - row.lastSeen < RETAIN)
      .map(row => ({ ...row, listed: false, source: 'cached' }));
    const next = { at, rows: [...fresh, ...retained].slice(0, 300) };
    const content = rows => JSON.stringify(rows.map(({ lastSeen, source, ...row }) => row));
    const changed = content(next.rows) !== content(prior.rows);
    this.data[family] = next;
    try { writeFileAtomic(this.file, JSON.stringify(this.data)); } catch (error) { this.report(error); }
    if (changed || recovered || background && at !== prior.at) this.changed();
  }
  async refresh(reason = 'dialog', { waitForBackground = true } = {}) {
    await Promise.all(adapters().map(({ manifest: { id: family, models: { catalogAge, catalogBackground } } }) => {
      const age = Object.hasOwn(catalogAge, reason) ? catalogAge[reason] : catalogAge.dialog;
      if (age === null || !this.probes[family]) return;
      const at = this.data[family].at;
      const failed = this.failures.get(family);
      if (reason !== 'manual' && (failed ? this.now() - failed.at < FAILED_RETRY : at !== null && this.now() - at < age)) return;
      if (!this.pending.has(family)) {
        const task = Promise.resolve().then(() => this.probes[family]()).then(rows => this.accept(family, rows, catalogBackground))
          .catch(error => this.fail(family, PROBE_ERRORS.has(error?.catalogCode) ? error.catalogCode : 'probe_failed')).finally(() => this.pending.delete(family));
        this.pending.set(family, task);
      }
      if (!catalogBackground || waitForBackground) return this.pending.get(family);
    }));
  }
}

module.exports = { EFFORT, validModel, rankOf, modelRow, mergeModelRow, explicitEfforts, ModelCatalog, trackModelRuntime };
