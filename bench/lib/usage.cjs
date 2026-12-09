// Model usage read from what Agentrix itself recorded; a value it did not record stays unknown, never estimated.
// Roles: the project's memory database (runs and run_steps). The orchestrator's own sub-agents: the profile's dashboard
// run records. The orchestrator: its conversation's events, collected live by lead-recorder.cjs.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const UNKNOWN = '未知';
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const sum = values => values.length && values.every(value => value !== null) ? values.reduce((a, b) => a + b, 0) : null;
const shown = value => value === null || value === undefined ? UNKNOWN : value;

// The provider family of a model; Claude, Gemini and the rest are totalled apart.
function familyOf(model, agent) {
  const name = String(model ?? '').toLowerCase();
  if (/claude|opus|sonnet|haiku|fable/.test(name)) return 'Claude';
  if (/gemini/.test(name)) return 'Gemini';
  if (/gpt|codex|^o\d/.test(name)) return 'GPT';
  return { claude: 'Claude', agy: 'Gemini', codex: 'GPT' }[agent] ?? '其他';
}

// The memory database of a local Git project: .git/agentrix/memory.db, or .agentrix/memory.db for an older standalone one.
function memoryDbPath(projectDir) {
  return [path.join(projectDir, '.git', 'agentrix', 'memory.db'), path.join(projectDir, '.agentrix', 'memory.db')].find(file => fs.existsSync(file)) ?? null;
}

function withDb(file, read) {
  if (!file) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try { return read(db); } finally { db.close(); }
}

const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

// Role runs not ended yet, as the memory database has them.
function openRuns(projectDir) {
  return withDb(memoryDbPath(projectDir), db => hasTable(db, 'runs')
    ? db.prepare("SELECT count(*) AS n FROM runs WHERE ended_at IS NULL AND origin_source='live'").get().n : 0) ?? 0;
}

// A run's written messages: its say and report steps with their merged counts; unknown when steps were dropped or never kept.
function messagesOf(db, runId) {
  if (!hasTable(db, 'run_steps') || !hasTable(db, 'run_step_heads')) return null;
  const head = db.prepare('SELECT omitted FROM run_step_heads WHERE run_id=?').get(runId);
  if (!head || head.omitted > 0) return null;
  return db.prepare("SELECT coalesce(sum(count), 0) AS n FROM run_steps WHERE run_id=? AND act IN ('say','report')").get(runId).n;
}

function roleRuns(projectDir) {
  return withDb(memoryDbPath(projectDir), db => hasTable(db, 'runs') ? db.prepare(
    "SELECT id, seat, agent, requested_model, observed_model, started_at, ended_at, end_reason, input_tokens, cached_tokens, output_tokens,"
    + " total_output_tokens FROM runs WHERE origin_source='live' ORDER BY started_at").all().map(row => {
    const model = row.observed_model && row.observed_model !== 'unreported' ? row.observed_model : row.requested_model;
    return { id: row.id, seat: row.seat, agent: row.agent, model: model ?? null, family: familyOf(model, row.agent),
      startedAt: row.started_at, endedAt: row.ended_at, endReason: row.end_reason, messages: messagesOf(db, row.id),
      inputTokens: count(row.input_tokens), cachedTokens: count(row.cached_tokens), outputTokens: count(row.total_output_tokens ?? row.output_tokens) };
  }) : []) ?? [];
}

// The orchestrator's in-conversation sub-agents, from the profile's dashboard run records (written when each one ends).
function subagentRuns(profile) {
  const rows = [];
  for (const name of ['runs.1.jsonl', 'runs.jsonl']) {
    const file = path.join(profile, 'dashboard', name);
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      let record; try { record = JSON.parse(line); } catch { continue; }
      if (record?.source !== 'subagent') continue;
      rows.push({ id: record.id, seat: 'orchestrator-subagent', agent: record.agent ?? null, model: record.model ?? null, family: familyOf(record.model, record.agent),
        startedAt: record.startedAt ?? null, endedAt: record.endedAt ?? null, endReason: record.reason ?? null, messages: null,
        inputTokens: count(record.inputTokens), cachedTokens: count(record.cachedTokens), outputTokens: count(record.totalOutputTokens ?? record.outputTokens) });
    }
  }
  return rows;
}

// The orchestrator's totals from its recorded turns: each completed turn's tokens as the app reported them.
function leadUsage(recorded, model) {
  const turns = recorded?.turns ?? [];
  const tokens = turns.map(turn => turn.tokens ?? null);
  const part = read => tokens.map(value => value === null ? null : read(value));
  return { seat: 'orchestrator', model, family: familyOf(model, 'claude'), turns: turns.length, messages: recorded ? recorded.messages.length : null,
    inputTokens: sum(part(value => count(value.input) === null || count(value.cacheWrite) === null ? null : value.input + value.cacheWrite)),
    cachedTokens: sum(part(value => count(value.cachedInput))), outputTokens: sum(part(value => count(value.output))) };
}

function totals(rows) {
  return { conversations: rows.length, messages: sum(rows.map(row => row.messages)), inputTokens: sum(rows.map(row => row.inputTokens)),
    cachedTokens: sum(rows.map(row => row.cachedTokens)), outputTokens: sum(rows.map(row => row.outputTokens)) };
}

// The record kept in results.json: the orchestrator, each seat and each family, unknown values as 未知.
function usageReport({ lead, roles, subagents }) {
  const rows = [lead, ...subagents, ...roles];
  const seats = new Map();
  for (const row of [...subagents, ...roles]) seats.set(row.seat, [...(seats.get(row.seat) ?? []), row]);
  const families = new Map();
  for (const row of rows) families.set(row.family, [...(families.get(row.family) ?? []), row]);
  const clean = value => Object.fromEntries(Object.entries(value).map(([key, item]) => [key, typeof item === 'number' || item === null ? shown(item) : item]));
  return {
    orchestrator: clean(lead),
    seats: [...seats].map(([seat, list]) => ({ seat, models: [...new Set(list.map(row => row.model))], ...clean(totals(list)) })),
    families: Object.fromEntries([...families].map(([family, list]) => [family, clean(totals(list))])),
    runs: [...subagents, ...roles].map(clean),
  };
}

module.exports = { UNKNOWN, familyOf, memoryDbPath, openRuns, roleRuns, subagentRuns, leadUsage, usageReport, shown };
