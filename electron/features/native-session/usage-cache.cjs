const fs = require('node:fs');
const { writeJson } = require('./storage.cjs');

// Persists each project's and CLI's last numeric quota observation in userData for immediate startup display.
// Stores only numeric window fields, opaque account scope IDs and connection kind — never keys, emails or credentials.
const VERSION = 1;
const MAX_PROJECTS = 64;
const MAX_GROUPS = 16;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const PROJECT_KEY = /^(?:local|ssh):[\w:.-]{1,160}$/;
const SAFE_ID = /^[\w:.-]{1,160}$/;
const SAFE_SCOPE = /^[\w:.-]{1,200}$/;
const SAFE_GROUP = /^[\w:.-]{1,64}$/;
const SECRET_LIKE = /(?:@|Bearer\s|\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{10,}|[\r\n\0])/;

const safeText = (value, max = 80) => typeof value === 'string' && value.length > 0 && value.length <= max && !SECRET_LIKE.test(value) ? value : null;
const safeId = (value, pattern = SAFE_ID) => typeof value === 'string' && pattern.test(value) && !SECRET_LIKE.test(value) ? value : null;
const positiveInt = value => Number.isSafeInteger(value) && value > 0 ? value : null;

// A window without a readable percentage counts only in a complete reading, where it says the plan has that limit.
function sanitizeWindow(window, complete) {
  if (!window || typeof window !== 'object' || Array.isArray(window)) return null;
  const unread = complete && window.usedPercent === null;
  if (!unread && (!Number.isFinite(window.usedPercent) || window.usedPercent < 0 || window.usedPercent > 100)) return null;
  return { usedPercent: window.usedPercent, windowDurationMins: positiveInt(window.windowDurationMins), resetsAtMs: positiveInt(window.resetsAtMs) };
}

function sanitizeLimitsById(raw, complete) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result = {};
  for (const [id, bucket] of Object.entries(raw)) {
    if (!SAFE_GROUP.test(id) || !bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
    const primary = sanitizeWindow(bucket.primary, complete);
    const secondary = sanitizeWindow(bucket.secondary, complete);
    if (!primary && !secondary) continue;
    const limitName = safeText(bucket.limitName, 64);
    result[id] = { ...(limitName && { limitName }), ...(primary && { primary }), ...(secondary && { secondary }) };
    if (Object.keys(result).length >= MAX_GROUPS) break;
  }
  return result;
}

function sanitizeEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const { connection, limits } = entry;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return null;
  if (limits.billingRoute === 'api' || limits.state === 'unavailable') return null;
  if (connection?.kind === 'api' || connection?.kind === 'none') return null;
  const observedAtMs = positiveInt(limits.observedAtMs);
  const completeAtMs = positiveInt(limits.completeAtMs);
  const limitsById = sanitizeLimitsById(limits.limitsById, completeAtMs !== null);
  const measured = Object.values(limitsById).some(bucket => [bucket.primary, bucket.secondary].some(window => Number.isFinite(window?.usedPercent)));
  if (!observedAtMs || !measured) return null;
  const billingRoute = limits.billingRoute === 'subscription' || connection?.kind === 'subscription' ? 'subscription' : 'unknown';
  const kind = connection?.kind === 'subscription' ? 'subscription' : billingRoute === 'subscription' ? 'subscription' : 'unknown';
  const scopeId = safeId(connection?.scopeId) ?? safeId(limits.accountScopeId) ?? null;
  const availableCount = Number.isSafeInteger(limits.resetCredits?.availableCount) && limits.resetCredits.availableCount >= 0
    ? limits.resetCredits.availableCount : null;
  return {
    connection: { kind, source: safeText(connection?.source), observedAt: positiveInt(connection?.observedAt) ?? observedAtMs, ...(scopeId ? { scopeId } : {}) },
    limits: {
      scopeId: safeId(limits.scopeId, SAFE_SCOPE) || 'usage-cache',
      accountScopeId: safeId(limits.accountScopeId) ?? scopeId,
      billingRoute,
      observedAtMs,
      ...(completeAtMs !== null && { completeAtMs }),
      source: safeText(limits.source),
      limitsById,
      resetCredits: availableCount === null ? null : { availableCount },
    },
  };
}

function loadFile(file) {
  if (!file) return { projects: new Map(), raw: null };
  let text;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      if (fs.fstatSync(fd).size > MAX_FILE_BYTES) return { projects: new Map(), raw: null };
      text = fs.readFileSync(fd, 'utf8');
    } finally { fs.closeSync(fd); }
  } catch { return { projects: new Map(), raw: null }; }
  let parsed;
  try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return { projects: new Map(), raw: null }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.version !== VERSION
    || !parsed.projects || typeof parsed.projects !== 'object' || Array.isArray(parsed.projects)) {
    return { projects: new Map(), raw: null };
  }
  const projects = new Map();
  for (const [key, agents] of Object.entries(parsed.projects)) {
    if (!PROJECT_KEY.test(key) || !agents || typeof agents !== 'object' || Array.isArray(agents)) continue;
    const clean = {};
    for (const [agent, entry] of Object.entries(agents)) {
      if (!SAFE_GROUP.test(agent)) continue;
      const valid = sanitizeEntry(entry);
      if (valid) clean[agent] = valid;
    }
    if (Object.keys(clean).length) projects.set(key, clean);
    if (projects.size >= MAX_PROJECTS) break;
  }
  const serialized = JSON.stringify({ version: VERSION, projects: Object.fromEntries(projects) });
  return { projects, raw: text === serialized ? text : null };
}

function createUsageCache(file, { write = writeJson } = {}) {
  const loaded = loadFile(file);
  const projects = loaded.projects;
  let lastWritten = loaded.raw;

  function persist() {
    if (!file) return false;
    const payload = { version: VERSION, projects: Object.fromEntries(projects) };
    const next = JSON.stringify(payload);
    if (next === lastWritten) return false;
    try {
      write(file, payload);
      lastWritten = next;
      return true;
    } catch { return false; }
  }

  return {
    keys: () => [...projects.keys()],
    get(key) {
      const entry = projects.get(key);
      return entry ? structuredClone(entry) : null;
    },
    hydrate(entry, { staleAfterMs = 120000, now = Date.now() } = {}) {
      const state = now - entry.limits.observedAtMs > staleAfterMs ? 'stale' : 'ready';
      return {
        connection: { ...entry.connection, active: false },
        limits: { ...structuredClone(entry.limits), state, ordinaryUsageAllowed: null },
      };
    },
    update(key, updates) {
      if (!PROJECT_KEY.test(key) || !updates || typeof updates !== 'object') return false;
      const existing = projects.get(key);
      const next = existing ? { ...existing } : {};
      let touched = false;
      for (const [agent, value] of Object.entries(updates)) {
        if (!SAFE_GROUP.test(agent) || value === undefined) continue;
        if (value === null) {
          if (Object.hasOwn(next, agent)) { delete next[agent]; touched = true; }
          continue;
        }
        const clean = sanitizeEntry(value);
        if (!clean) continue;
        const existingScope = next[agent]?.connection?.scopeId || next[agent]?.limits?.accountScopeId || null;
        const incomingScope = clean.connection.scopeId || clean.limits.accountScopeId || null;
        if (existingScope && !incomingScope) continue;
        if (JSON.stringify(next[agent]) !== JSON.stringify(clean)) { next[agent] = clean; touched = true; }
      }
      if (!touched) return false;
      projects.delete(key);
      if (Object.keys(next).length) {
        projects.set(key, next);
        if (projects.size > MAX_PROJECTS) projects.delete(projects.keys().next().value);
      }
      return persist();
    },
    clearAgent(agent, prefix = 'local:') {
      if (!SAFE_GROUP.test(agent)) return false;
      let changed = false;
      for (const [key, entry] of [...projects]) {
        if (!key.startsWith(prefix) || !Object.hasOwn(entry, agent)) continue;
        delete entry[agent];
        if (!Object.keys(entry).length) projects.delete(key);
        changed = true;
      }
      return changed ? persist() : false;
    },
    forget(key) {
      return projects.delete(key) ? persist() : false;
    },
  };
}

module.exports = { createUsageCache, sanitizeEntry, VERSION };
