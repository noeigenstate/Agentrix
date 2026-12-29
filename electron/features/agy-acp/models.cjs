const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { SESSION_ID, config, modelKey, depthName } = require('./session.cjs');

// ACP lists orchestration modes as model options with only a value and name, so identify them by their ID family.
const isCatalogModel = model => typeof model === 'string' && !/^(?:agy:)?gemini-pro-orchestrator(?:-|$)/i.test(model);

function transcriptFile(profile, sessionId) {
  if (!profile || !SESSION_ID.test(sessionId)) return null;
  return path.join(profile, 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

async function transcriptOffset(profile, sessionId) {
  const file = transcriptFile(profile, sessionId);
  return file ? fs.promises.stat(file).then(stat => stat.size, () => 0) : 0;
}

async function readActualModel(profile, sessionId, offset = 0) {
  const file = transcriptFile(profile, sessionId);
  if (!file) return null;
  let model = null;
  const source = fs.createReadStream(file, { start: offset });
  const lines = createInterface({ input: source, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      try {
        const row = JSON.parse(line);
        if (row?.type === 'PLANNER_RESPONSE' && typeof row.model === 'string' && /^[\w.-]{1,128}$/.test(row.model)) model = row.model;
      } catch {}
    }
  } catch { return null; }
  finally { lines.close(); source.destroy(); }
  return model;
}

const DEPTH = /-(minimal|low|medium|high|xhigh|max|ultra)$/i;

// The transcript names the model with its depth. A model listed under the whole name has its depth fixed in it.
function observedModel(actual, effective, options) {
  if (!actual) return { model: null, effort: null, fast: null };
  const whole = modelKey(actual), effort = DEPTH.exec(actual)?.[1];
  const listed = whole === effective.model || config(options, 'model')?.options?.some(option => modelKey(option?.value) === whole);
  return effort && !listed ? { model: modelKey(actual.slice(0, -effort.length - 1)), effort: depthName(effort), fast: null } : { model: whole, effort: null, fast: null };
}

module.exports = { DEPTH, isCatalogModel, observedModel, readActualModel, transcriptOffset };
