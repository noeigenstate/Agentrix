const { readJson, writeJson } = require('./storage.cjs');
const { CLAUDE_BILLING } = require('../../claude-billing.mjs');
const defaults = { codexAutoReset: false };
// Each setting and the values it takes. claudeBilling (Settings → Claude 计费方式) has no default: never chosen, it is absent
// and a saved API key is used, as before the setting existed.
const CHECKS = { codexAutoReset: value => typeof value === 'boolean', claudeBilling: value => CLAUDE_BILLING.includes(value) };
const OPTIONAL = new Set(['claudeBilling']);
function validSettings(value, partial = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !Object.hasOwn(CHECKS, key))) return false;
  return Object.entries(CHECKS).every(([key, valid]) => (partial || OPTIONAL.has(key)) && !Object.hasOwn(value, key) || valid(value[key]));
}
// A stored file keeps only the settings that still exist; one an older version wrote (claudePath) is dropped on read.
function createSettings(file) {
  const current = stored => {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return stored;
    return Object.fromEntries(Object.entries(stored).filter(([key]) => Object.hasOwn(CHECKS, key)));
  };
  let value = { ...defaults, ...current(readJson(file, defaults, { validate: stored => validSettings(current(stored), true) })) };
  return { get: () => ({ ...value }), set(patch) {
    if (!validSettings(patch, true)) throw new Error('无效的运行方式设置。');
    const next = { ...value, ...patch }; writeJson(file, next); value = next; return { ...value };
  } };
}
module.exports = { createSettings, validSettings };
