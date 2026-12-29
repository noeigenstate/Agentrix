// A model id as a run reports it: "claude-opus-5-5[1m]", "claude-sonnet-5-5-20260101" and "gpt-6.1-sol" all name one
// model without their context-window or date suffix.
const { canonicalModelId } = require('../cli-adapters/registry.mjs');
const modelKey = model => canonicalModelId(String(model ?? '').trim().toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, ''));

module.exports = { modelKey };
