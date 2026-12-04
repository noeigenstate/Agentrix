const { randomUUID } = require('node:crypto');
const {
  ensureConsolidationSchema, ensureExtractionSchema, isUnavailable, rowStatement, runInTx, updateRow,
} = require('./db.cjs');
const {
  RECENT_PERIOD_MS, applyScrub, classifyModelFailure, getState, normalizeObservedModel, recordConsolidationRun, setState,
} = require('./extract.cjs');
const { normalizeWhitespace } = require('./extract-filter.cjs');
const { applyPlan, operationFromLog, touch, validateOperation } = require('./dream-ops.cjs');
const { dreamKeyRows } = require('./keyed.cjs');

// Model-driven consolidation ("dreaming"), paced like Claude Code's auto-dream: due after 24 hours and 5 lead sessions,
// one holder per project, the session scan at most every 10 minutes, no per-day count.
const HOUR_MS = 60 * 60 * 1000;
const DREAM_MIN_GAP_MS = 24 * HOUR_MS;
const DREAM_MIN_SESSIONS = 5;
const DREAM_LOCK_STALE_MS = HOUR_MS;
const DREAM_SCAN_INTERVAL_MS = 10 * 60 * 1000;
// About 200k characters hold a week of useful records; 64k held only the last day. A 64k call took 50 s, so the
// timeout keeps the same threefold headroom over the larger call. 200 operations stay far above the 8 a trial proposed.
const DREAM_INPUT_BUDGET = 200_000;
const DREAM_FIRST_PERIOD_MS = RECENT_PERIOD_MS;
const DREAM_TIMEOUT_MS = 480_000;
const DREAM_MAX_OPERATIONS = 200;
const DAY_MS = 24 * HOUR_MS;
const DREAM_JOB = 'consolidate_tier2';
// Model consolidation state (its lock, last completion and period cursor) outlives a wipe of the layer it maintains.
const DREAM_STATE_PREFIX = 'dream.';
const KEYS = {
  lastCompleted: 'dream.last_completed_at', lock: 'dream.lock', lastScan: 'dream.last_scan_at', cursor: 'dream.cursor',
};
// The digests the handoff shows. Module hotspots, period summaries and rule candidates stay out.
const DREAM_DIGEST_KINDS = ['topic_summary', 'issue_cluster'];
const OWNER_EXTRACTION_CATEGORIES = ['owner_decision', 'owner_requirement', 'owner_correction', 'open_commitment'];
const FACT_CATEGORIES = ['project_fact'];
const LAYER_LIMITS = { extractions: 400, facts: 400, digests: 200 };
const RECORD_LIMIT = 2000;
const TEXT_MAX = { title: 160, summary: 400, quote: 300, body: 500, record: 600 };
const LOG_REASON_MAX = 200;

const finite = value => (Number.isFinite(Number(value)) && value !== null ? Number(value) : null);
const clip = (value, max) => {
  const text = normalizeWhitespace(String(value ?? ''));
  return [...text].length > max ? [...text].slice(0, max - 1).join('') + '…' : text;
};
const countBy = (map, key) => { map[key] = (map[key] || 0) + 1; };

function dreamOptions(options = {}) {
  const clock = typeof options.now === 'function' ? options.now
    : Number.isFinite(options.now) ? () => options.now : () => Date.now();
  return {
    clock, now: Math.trunc(clock()),
    minGapMs: options.minGapMs ?? DREAM_MIN_GAP_MS, minSessions: options.minSessions ?? DREAM_MIN_SESSIONS,
    lockStaleMs: options.lockStaleMs ?? DREAM_LOCK_STALE_MS, scanIntervalMs: options.scanIntervalMs ?? DREAM_SCAN_INTERVAL_MS,
    budget: options.budget ?? DREAM_INPUT_BUDGET, timeoutMs: options.timeoutMs ?? DREAM_TIMEOUT_MS,
    pid: options.pid ?? process.pid, isAlive: options.isAlive ?? isProcessAlive,
    runModel: options.runModel, scrubText: options.scrubText, scrubContext: options.scrubContext ?? {},
  };
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

// A lead conversation counts once when it gained timeline records after the last completed consolidation; role runs do not count.
function countLeadSessionsSince(db, since) {
  return rowStatement(db, `SELECT count(DISTINCT t.provider_session_id) AS n FROM timeline t
    WHERE t.recorded_at>? AND t.provider_session_id IS NOT NULL AND t.run_id IS NULL AND t.speaker_kind<>'role'
      AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.provider_session_id=t.provider_session_id)`).get(since ?? -1).n;
}

function checkDreamDue(db, options = {}) {
  if (isUnavailable(db) || db.readOnly) return { due: false, reason: 'db_unavailable', waitUntil: null };
  ensureConsolidationSchema(db);
  const o = dreamOptions(options);
  const lastCompletedAt = finite(getState(db, KEYS.lastCompleted, null));
  if (lastCompletedAt != null && o.now - lastCompletedAt < o.minGapMs) {
    return { due: false, reason: 'too_soon', waitUntil: lastCompletedAt + o.minGapMs, lastCompletedAt };
  }
  const lastScanAt = finite(getState(db, KEYS.lastScan, null));
  if (lastScanAt != null && o.now - lastScanAt < o.scanIntervalMs) {
    return { due: false, reason: 'scan_throttled', waitUntil: lastScanAt + o.scanIntervalMs, lastCompletedAt };
  }
  runInTx(db, () => setState(db, KEYS.lastScan, o.now, o.now));
  const sessions = countLeadSessionsSince(db, lastCompletedAt);
  if (sessions < o.minSessions) {
    return { due: false, reason: 'few_sessions', sessions, waitUntil: o.now + o.scanIntervalMs, lastCompletedAt };
  }
  return { due: true, reason: null, sessions, waitUntil: null, lastCompletedAt };
}

function acquireDreamLock(db, o) {
  return runInTx(db, () => {
    const lastCompletedAt = finite(getState(db, KEYS.lastCompleted, null));
    if (lastCompletedAt != null && o.now - lastCompletedAt < o.minGapMs) return { ok: false, reason: 'not_due' };
    const held = getState(db, KEYS.lock, null);
    const heldAt = finite(held?.acquiredAt);
    if (held && heldAt != null && o.now - heldAt < o.lockStaleMs && o.isAlive(held.pid)) {
      return { ok: false, reason: 'locked', holder: held };
    }
    const lock = { token: randomUUID(), pid: o.pid, acquiredAt: o.now, priorCompletedAt: lastCompletedAt };
    setState(db, KEYS.lock, lock, o.now);
    return { ok: true, lock, reclaimed: Boolean(held) };
  });
}

// Inside a transaction. A completed run keeps the acquire time as its completion time, so records added while it ran count
// for the next period. Without completion the lock is only released: the previous completion time stays and nothing is postponed.
function releaseDreamLock(db, lock, { completedAt = null, cursor = null } = {}, now = Date.now()) {
  if (getState(db, KEYS.lock, null)?.token === lock.token) setState(db, KEYS.lock, null, now);
  if (completedAt != null) setState(db, KEYS.lastCompleted, completedAt, now);
  if (cursor) setState(db, KEYS.cursor, cursor, now);
}

function ensureDreamColumn(db) {
  if (rowStatement(db, "SELECT 1 FROM pragma_table_info('consolidation_runs') WHERE name='detail_json'").get()) return;
  runInTx(db, () => db.exec('ALTER TABLE consolidation_runs ADD COLUMN detail_json TEXT'));
}

function layerCounts(db) {
  const row = rowStatement(db, `SELECT
    (SELECT count(*) FROM memory_extractions WHERE status='active') AS extractions,
    (SELECT count(*) FROM memory_extractions WHERE status='active' AND category='open_commitment') AS commitments,
    (SELECT count(*) FROM memory_digests WHERE status='active') AS digests`).get();
  return { extractions: row.extractions, commitments: row.commitments, digests: row.digests };
}

const IN_LIST = values => values.map(() => '?').join(',');

function activeExtractions(db, categories, now, limit) {
  return rowStatement(db, `SELECT id,category,authority,title,summary,verbatim_quote,source_type,source_id,source_at
    FROM memory_extractions WHERE status='active' AND category IN (${IN_LIST(categories)}) AND (expires_at IS NULL OR expires_at>?)
    ORDER BY coalesce(source_at,updated_at) DESC,id LIMIT ?`).all(...categories, now, limit);
}

// Extractions in priority order: the owner's and open commitments, then project facts.
function loadLayerRows(db, now) {
  return {
    extractions: [
      ...activeExtractions(db, OWNER_EXTRACTION_CATEGORIES, now, LAYER_LIMITS.extractions),
      ...activeExtractions(db, FACT_CATEGORIES, now, LAYER_LIMITS.facts),
    ],
    digests: rowStatement(db, `SELECT id,kind,title,body FROM memory_digests WHERE status='active' AND kind IN (${IN_LIST(DREAM_DIGEST_KINDS)})
      ORDER BY updated_at DESC,id LIMIT ?`).all(...DREAM_DIGEST_KINDS, LAYER_LIMITS.digests),
  };
}

function extractionItem(row, scrub) {
  return {
    id: row.id, category: row.category, authority: row.authority, title: scrub(row.title, TEXT_MAX.title),
    summary: scrub(row.summary, TEXT_MAX.summary),
    ...(row.authority === 'owner_said' ? { quote: scrub(row.verbatim_quote, TEXT_MAX.quote) } : {}),
    source: { type: row.source_type, id: row.source_id }, source_at: isoDate(row.source_at),
  };
}

function isoDate(ms) {
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().slice(0, 10) : null;
}

// The period a run covers: from the end of the last completed run's period (the first run: the last 7 days) to now.
function dreamPeriod(db, o) {
  const saved = getState(db, KEYS.cursor, null);
  const lastCompletedAt = finite(getState(db, KEYS.lastCompleted, null));
  const since = finite(saved?.periodEnd) ?? lastCompletedAt ?? o.now - DREAM_FIRST_PERIOD_MS;
  return { since: Math.min(since, o.now), until: o.now };
}

// Within the budget, by priority: owner extractions and open commitments, then project facts, then handoff digests,
// then the period's non-empty role reports and owner records, spread over its days and sent newest first.
// What does not fit is left out, not carried over.
function buildDreamInput(db, o) {
  const scrub = (value, max) => clip(applyScrub(value, o.scrubText, o.scrubContext), max);
  const period = dreamPeriod(db, o);
  const layer = { extractions: [], digests: [], memories: [] };
  const shown = { extraction: new Set(), digest: new Set(), memory: new Map() };
  const records = [], sent = new Set();
  let left = o.budget;
  const fits = item => {
    const size = JSON.stringify(item).length + 1;
    if (size > left) return false;
    left -= size;
    return true;
  };
  const rows = loadLayerRows(db, o.now);
  for (const item of rows.extractions.map(row => extractionItem(row, scrub))) {
    if (fits(item)) { layer.extractions.push(item); shown.extraction.add(item.id); }
  }
  for (const row of dreamKeyRows(db, o.now, LAYER_LIMITS.extractions)) {
    const item = { id: row.key, summary: scrub(row.summary, TEXT_MAX.summary), text: scrub(row.body, TEXT_MAX.body),
      quote: scrub(row.quote, TEXT_MAX.quote), aliases: JSON.parse(row.aliases_json).map(alias => scrub(alias, 80)),
      authority: row.authority, source_at: isoDate(row.source_at), ...(row.expires_at != null && { expires_at: isoDate(row.expires_at) }) };
    if (fits(item)) { layer.memories.push(item); shown.memory.set(item.id, row); }
  }
  for (const row of rows.digests) {
    const item = { id: row.id, kind: row.kind, title: scrub(row.title, TEXT_MAX.title), body: scrub(row.body, TEXT_MAX.body) };
    if (fits(item)) { layer.digests.push(item); shown.digest.add(item.id); }
  }
  const kept = [];
  for (const entry of spreadByDay(periodRecords(db, period, scrub), period.until)) if (fits(entry.item)) kept.push(entry);
  for (const { item } of kept.sort((a, b) => b.at - a.at)) { records.push(item); sent.add(item.type + '\0' + item.id); }
  return { layer, shown, sent, records, period, inputItems: shown.extraction.size + shown.digest.size + shown.memory.size + records.length };
}

// The order records claim the budget in: each day of the period in turn, newest day first, gives its newest record
// not yet taken, so one busy day cannot use up the budget the rest of the period needs.
function spreadByDay(entries, until) {
  const days = new Map();
  for (const entry of entries) {
    const day = Math.floor((until - entry.at) / DAY_MS);
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(entry);
  }
  const queues = [...days].sort((a, b) => a[0] - b[0]).map(([, list]) => list);
  const order = [];
  for (let round = 0; order.length < entries.length; round++) {
    for (const list of queues) if (round < list.length) order.push(list[round]);
  }
  return order;
}

function runReport(row) {
  let findings = [];
  try { findings = JSON.parse(row.findings_json || '[]'); } catch {}
  return [row.answer_text, ...(Array.isArray(findings) ? findings : [])]
    .map(item => (typeof item === 'string' ? item.trim() : item == null ? '' : JSON.stringify(item))).filter(Boolean).join(' | ');
}

// Owner records and role runs that left an answer or findings, in the period, newest first, each with its time.
function periodRecords(db, { since, until }, scrub) {
  const timeline = rowStatement(db, `SELECT id,kind,task_id,body,coalesce(occurred_at,recorded_at) AS at FROM timeline
    WHERE speaker_kind='owner' AND trim(coalesce(body,''))<>'' AND coalesce(occurred_at,recorded_at)>? AND coalesce(occurred_at,recorded_at)<=?
    ORDER BY at DESC,seq DESC LIMIT ?`).all(since, until, RECORD_LIMIT)
    .map(row => ({ at: row.at, item: { type: 'timeline', id: row.id, kind: row.kind, task_id: row.task_id ?? undefined, at: isoDate(row.at),
      body: scrub(row.body, TEXT_MAX.record) } }));
  const runs = rowStatement(db, `SELECT id,task_id,seat,answer_text,findings_json,ended_at AS at FROM runs
    WHERE ended_at>? AND ended_at<=? AND (trim(coalesce(answer_text,''))<>'' OR coalesce(findings_json,'') NOT IN ('','[]','null'))
    ORDER BY ended_at DESC,id LIMIT ?`).all(since, until, RECORD_LIMIT)
    .map(row => ({ at: row.at, report: runReport(row), row }))
    .filter(entry => entry.report)
    .map(({ at, report, row }) => ({ at, item: { type: 'run', id: row.id, task_id: row.task_id, seat: row.seat ?? undefined, at: isoDate(at),
      report: scrub(report, TEXT_MAX.record) } }));
  return [...timeline, ...runs].sort((a, b) => b.at - a.at);
}

const SYSTEM_PROMPT = [
  'You consolidate one project\'s memory layer. Work in four phases over ONLY the JSON input:',
  '1 orient: read layer.extractions (the owner\'s decisions, requirements and corrections, open commitments, then project facts) and layer.digests.',
  '2 gather: scan records (the owner\'s messages and role reports spread over the period, newest first) for items they show drifted,'
    + ' contradicted, duplicated or done.',
  '3 consolidate: merge duplicates, correct stale statements, rewrite relative dates as absolute YYYY-MM-DD dates.',
  '4 prune: drop from the handoff view what is no longer relevant.',
  'Return ONLY strict JSON {"operations":[...]} using these shapes, and {"operations":[]} when nothing needs changing:',
  '{"op":"merge","target":"extraction|digest","keep":"id","merge":["id"],"summary":"optional merged text","reason":"..."}',
  '{"op":"supersede","target":"extraction|digest","id":"old id","by":"newer id","reason":"..."}',
  '{"op":"correct","id":"extraction id","summary":"corrected statement","source":{"type":"timeline|run","id":"record id"},"reason":"..."}',
  '{"op":"absolute_date","id":"extraction id","summary":"same statement with the absolute date","source":{"type":"timeline|run","id":"record id"}}',
  '{"op":"close_commitment","id":"open_commitment extraction id","source":{"type":"timeline|run","id":"later record showing it done"},"reason":"..."}',
  '{"op":"drop","target":"extraction|digest","id":"id","reason":"..."}',
  'For layer.memories use merge or supersede with target "memory" and the shown keys, or:',
  '{"op":"summarize","target":"memory","id":"key","summary":"one short sentence"}',
  'A memory summary is a catalog label. Preserve the statement and any owner quote exactly. Only merge entries that say the same thing.',
  'Supersede an outdated memory with a newer key that replaces it.',
  'Rules: reference only ids present in the input; cite a record from records for every correction and closed commitment;',
  'a commitment is closed only by a record later than the one it came from, never by its own source;',
  'never change the wording of an owner_said statement or quote. Only a later owner_said item may replace it;',
  'never touch records, tasks, runs, checks, bugs, changes or rules; never invent facts; never output secrets or personal data.',
].join('\n');

function buildDreamPrompt(input, now) {
  const { since, until } = input.period;
  return JSON.stringify({ today: isoDate(now), period: { from: isoDate(since), to: isoDate(until) }, layer: input.layer, records: input.records });
}

function parseOperations(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'invalid_json' };
  let text = raw.trim();
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
  if (fenced) text = fenced[1].trim();
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.operations)) return { ok: false, error: 'invalid_json' };
    return { ok: true, operations: parsed.operations };
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
}

// Records the run with its operation log, then releases the lock. complete marks the period consolidated and moves the
// cursor to the period's end; without it the lock is released and the previous completion time stays.
function finishRun(db, o, run) {
  const endedAt = Math.trunc(o.clock());
  runInTx(db, () => {
    recordConsolidationRun(db, {
      id: run.id, jobKind: DREAM_JOB, receipt: run.receipt ?? {}, status: run.status, skipReason: run.skipReason ?? null,
      inputItems: run.inputItems, outputItems: run.outputItems ?? 0, startedAt: run.startedAt, endedAt,
    });
    const { period } = run.input;
    const detail = {
      before: run.before, after: layerCounts(db), applied: run.applied ?? {}, rejected: run.rejected ?? {},
      records: run.input.records.length, period: { since: period.since, until: period.until }, operations: run.log ?? [],
    };
    updateRow(db, 'consolidation_runs', run.id, { detail_json: JSON.stringify(detail) });
    const cursor = { periodEnd: period.until };
    releaseDreamLock(db, run.lock, run.complete ? { completedAt: run.lock.acquiredAt, cursor } : {}, endedAt);
  });
}

function applyDream(db, o, run, operations) {
  const ctx = {
    shown: run.input.shown, sent: run.input.sent, touched: new Set(), scrubText: o.scrubText, scrubContext: o.scrubContext,
    now: Math.trunc(o.clock()), runId: run.id, modelId: normalizeObservedModel(run.receipt),
  };
  const applied = {}, rejected = {}, log = [];
  const reasonOf = op => (op && typeof op.reason === 'string' ? clip(applyScrub(op.reason, o.scrubText, o.scrubContext), LOG_REASON_MAX) : undefined);
  runInTx(db, () => {
    operations.forEach((op, index) => {
      const checked = index >= DREAM_MAX_OPERATIONS ? { reject: 'too_many' } : validateOperation(db, op, ctx);
      if (checked.reject) {
        countBy(rejected, checked.reject);
        log.push({ index, op: typeof op?.op === 'string' ? op.op.slice(0, 40) : null, status: 'rejected', reason: checked.reject });
        return;
      }
      touch(ctx, checked.plan);
      log.push({ index, status: 'applied', ...applyPlan(db, checked.plan, ctx), model_reason: reasonOf(op) });
      countBy(applied, checked.plan.kind);
    });
    const outputItems = Object.values(applied).reduce((sum, n) => sum + n, 0);
    finishRun(db, o, { ...run, status: 'succeeded', outputItems, applied, rejected, log, complete: true });
  });
  const total = Object.values(applied).reduce((sum, n) => sum + n, 0);
  return { ok: true, runId: run.id, applied: total, appliedByKind: applied, rejected };
}

async function dreamWithLock(db, o, lock) {
  const input = buildDreamInput(db, o);
  const run = { id: 'dream-run:' + randomUUID(), lock, startedAt: o.now, inputItems: input.inputItems, before: layerCounts(db), input };
  if (!input.inputItems) {
    finishRun(db, o, { ...run, status: 'skipped', skipReason: 'no_candidates', complete: true });
    return { ok: true, skipped: true, runId: run.id, reason: 'no_candidates', applied: 0 };
  }
  if (typeof o.runModel !== 'function') {
    finishRun(db, o, { ...run, status: 'skipped', skipReason: 'no_model_available' });
    return { ok: true, skipped: true, runId: run.id, reason: 'no_model_available', applied: 0 };
  }
  let result;
  try {
    result = await o.runModel({
      jobKind: DREAM_JOB, systemPrompt: SYSTEM_PROMPT, prompt: buildDreamPrompt(input, o.now), itemsCount: input.inputItems, timeoutMs: o.timeoutMs,
    });
  } catch (error) {
    finishRun(db, o, { ...run, status: 'failed', skipReason: error?.message || 'model_error' });
    return { ok: false, runId: run.id, reason: 'model_error', error: String(error?.message ?? error), applied: 0 };
  }
  if (!result || result.ok === false) {
    const { status, skipped, skipReason } = classifyModelFailure(result);
    finishRun(db, o, { ...run, receipt: result?.receipt, status, skipReason });
    return { ok: skipped, skipped, runId: run.id, reason: skipReason, applied: 0 };
  }
  const parsed = parseOperations(result.text);
  if (!parsed.ok) {
    // The model answered, so the batch is spent: the period counts as consolidated and the same batch is never resent.
    finishRun(db, o, { ...run, receipt: result.receipt, status: 'failed', skipReason: parsed.error, complete: true });
    return { ok: false, runId: run.id, reason: parsed.error, applied: 0 };
  }
  return applyDream(db, o, { ...run, receipt: result.receipt }, parsed.operations);
}

async function runDream(db, options = {}) {
  if (isUnavailable(db) || db.readOnly) return { ok: false, reason: 'db_unavailable', applied: 0 };
  ensureConsolidationSchema(db);
  ensureExtractionSchema(db);
  ensureDreamColumn(db);
  const o = dreamOptions(options);
  const acquired = acquireDreamLock(db, o);
  if (!acquired.ok) return { ok: true, skipped: true, reason: acquired.reason, applied: 0 };
  try {
    return await dreamWithLock(db, o, acquired.lock);
  } catch (error) {
    try { runInTx(db, () => releaseDreamLock(db, acquired.lock, {}, Math.trunc(o.clock()))); } catch {}
    return { ok: false, reason: 'dream_error', error: String(error?.message ?? error), applied: 0 };
  }
}

// A rebuild keeps the model's run log and, once the layer is derived again from evidence, makes each logged decision
// again in run order through the same checks, so the layer stays rebuildable and decisions the period cursor will not
// resend are kept. A decision whose items no longer exist, are no longer active or changed shape is skipped.
function reapplyDreamDecisions(db, { now = Date.now() } = {}) {
  if (isUnavailable(db) || db.readOnly) return { ok: false, reapplied: 0, skipped: 0 };
  ensureConsolidationSchema(db);
  ensureExtractionSchema(db);
  ensureDreamColumn(db);
  const runs = rowStatement(db, `SELECT id,observed_model,detail_json FROM consolidation_runs
    WHERE job_kind=? AND status='succeeded' AND detail_json IS NOT NULL ORDER BY started_at,rowid`).all(DREAM_JOB);
  let reapplied = 0, skipped = 0;
  runInTx(db, () => {
    for (const run of runs) {
      let detail;
      try { detail = JSON.parse(run.detail_json); } catch { continue; }
      const ctx = { shown: null, sent: null, touched: new Set(), now: Math.trunc(now), runId: run.id, modelId: run.observed_model };
      for (const entry of Array.isArray(detail?.operations) ? detail.operations : []) {
        if (entry?.status !== 'applied' || entry.target === 'memory') continue;
        const checked = validateOperation(db, operationFromLog(entry), ctx);
        if (checked.reject) { skipped++; continue; }
        touch(ctx, checked.plan);
        applyPlan(db, checked.plan, ctx);
        reapplied++;
      }
    }
  });
  return { ok: true, reapplied, skipped };
}

module.exports = {
  DREAM_MIN_GAP_MS, DREAM_MIN_SESSIONS, DREAM_LOCK_STALE_MS, DREAM_SCAN_INTERVAL_MS, DREAM_INPUT_BUDGET, DREAM_FIRST_PERIOD_MS, DREAM_JOB,
  DREAM_STATE_PREFIX, checkDreamDue, countLeadSessionsSince, parseOperations, reapplyDreamDecisions, runDream,
};
