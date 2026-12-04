const { getRow, insertRow, prefixBytes, updateRow } = require('./db.cjs');
const { applyScrub, isPlaceholderOnly } = require('./extract.cjs');
const { normalizeWhitespace } = require('./extract-filter.cjs');
const { keyRow, SUMMARY_LIMIT } = require('./keyed.cjs');

// Operations the memory model may propose. Each one is checked against the database before it is applied, and every
// write stays in the rebuildable layer: extraction status, supersession and summaries, and digest status.
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_WINDOW_MS = 400 * DAY_MS;
const OPS = new Set(['merge', 'supersede', 'correct', 'absolute_date', 'close_commitment', 'drop']);
const TEXT_OPS = new Set(['correct', 'absolute_date', 'close_commitment']);
const TARGET_TABLES = { extraction: 'memory_extractions', digest: 'memory_digests' };
const EVIDENCE_TARGETS = new Set(['task', 'run', 'change', 'check', 'bug', 'timeline', 'run_fact', 'evidence', 'record']);
const SOURCE_TABLES = { timeline: 'timeline', run: 'runs', task: 'tasks', bug: 'bugs', check: 'checks', change: 'changes' };
const ISO_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
const META_HISTORY = 5;

const str = value => (typeof value === 'string' && value.trim() ? value.trim() : null);
const later = (a, b) => Number.isFinite(a.source_at) && Number.isFinite(b.source_at) && a.source_at > b.source_at;

function sourceTime(type, row) {
  if (type === 'timeline') return row.occurred_at ?? row.recorded_at ?? null;
  if (type === 'run') return row.ended_at ?? row.started_at ?? null;
  if (type === 'check') return row.finished_at ?? row.started_at ?? row.recorded_at ?? null;
  if (type === 'change') return row.recorded_at ?? null;
  return row.updated_at ?? row.created_at ?? null;
}

function resolveTarget(op, kind) {
  const raw = str(op.target)?.toLowerCase() ?? (TEXT_OPS.has(kind) ? 'extraction' : '');
  if (raw === 'rule' || raw === 'rules') return { reject: 'touches_rules' };
  if (EVIDENCE_TARGETS.has(raw)) return { reject: 'touches_evidence' };
  if (!TARGET_TABLES[raw]) return { reject: 'invalid_target' };
  if (raw === 'digest' && TEXT_OPS.has(kind)) return { reject: 'digest_text_readonly' };
  return { target: raw };
}

// ctx.shown is null only when a rebuild re-applies logged decisions, whose ids were checked against the input when made.
function loadTargets(db, ctx, target, ids) {
  const rows = [];
  for (const id of ids) {
    if (!id || (ctx.shown && !ctx.shown[target].has(id))) return { reject: 'unknown_id' };
    const row = getRow(db, TARGET_TABLES[target], id);
    if (!row) return { reject: 'unknown_id' };
    if (row.status !== 'active') return { reject: 'not_active' };
    if (ctx.touched.has(target + '\0' + id)) return { reject: 'conflict' };
    if (target === 'extraction' && row.memory_key && ctx.shown?.memory.has(row.memory_key)) {
      if (ctx.touched.has('memory\0' + row.memory_key)) return { reject: 'conflict' };
      if (keyRow(db, row.memory_key)?.status === 'superseded') return { reject: 'not_active' };
    }
    rows.push(row);
  }
  return { rows };
}

// A cited source must be one of the records the model was sent; a replayed decision (no sent set) was checked when made.
function resolveSource(db, source, ctx) {
  if (source == null) return { reject: 'missing_source' };
  const type = str(source?.type)?.toLowerCase(), id = str(source?.id);
  if (!type || !id) return { reject: 'missing_source' };
  const table = SOURCE_TABLES[type];
  const row = table ? getRow(db, table, id) : null;
  if (!row) return { reject: 'unknown_source' };
  if (ctx.sent && !ctx.sent.has(type + '\0' + id)) return { reject: 'source_not_sent' };
  return { source: { type, id, at: sourceTime(type, row) } };
}

function cleanText(value, ctx) {
  const text = normalizeWhitespace(applyScrub(value, ctx.scrubText, ctx.scrubContext));
  if (!text) return { reject: 'empty_text' };
  if (isPlaceholderOnly(text)) return { reject: 'skipped_sensitive' };
  return { text: prefixBytes(text, 1000) };
}

function validateMerge(db, ctx, kind, target, keepId, mergeIds, summary) {
  if (!keepId || !mergeIds.length || mergeIds.some(id => !id || id === keepId) || new Set(mergeIds).size !== mergeIds.length) {
    return { reject: 'invalid_op' };
  }
  const loaded = loadTargets(db, ctx, target, [keepId, ...mergeIds]);
  if (loaded.reject) return loaded;
  const [keep, ...merged] = loaded.rows;
  let text;
  if (target === 'digest') {
    if (merged.some(row => row.kind !== keep.kind)) return { reject: 'mixed_kind' };
    if (summary != null) return { reject: 'digest_text_readonly' };
  } else {
    if (merged.some(row => row.category !== keep.category)) return { reject: 'mixed_category' };
    // An owner statement gives way only to a later owner statement, and its wording is never rewritten.
    if (merged.some(row => row.authority === 'owner_said' && !(keep.authority === 'owner_said' && later(keep, row)))) {
      return { reject: 'owner_said_protected' };
    }
    if (summary != null) {
      if (keep.authority === 'owner_said') return { reject: 'owner_said_wording' };
      const cleaned = cleanText(summary, ctx);
      if (cleaned.reject) return cleaned;
      text = cleaned.text;
    }
  }
  return { plan: { kind, target, keep, merged, text } };
}

function datesSupported(text, baseAt) {
  const dates = [...text.matchAll(ISO_DATE_RE)].map(m => Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (!dates.length) return 'no_absolute_date';
  if (dates.some(at => !Number.isFinite(at) || Math.abs(at - baseAt) > DATE_WINDOW_MS)) return 'date_unsupported';
  return null;
}

function validateText(db, ctx, kind, row, op) {
  if (row.authority === 'owner_said') return { reject: 'owner_said_wording' };
  const needsSource = kind !== 'absolute_date' || op.source != null;
  const resolved = needsSource ? resolveSource(db, op.source, ctx) : { source: null };
  if (resolved.reject) return resolved;
  const cleaned = cleanText(op.summary, ctx);
  if (cleaned.reject) return cleaned;
  if (cleaned.text === row.summary) return { reject: 'unchanged' };
  if (kind === 'absolute_date') {
    const baseAt = resolved.source?.at ?? row.source_at;
    if (!Number.isFinite(baseAt)) return { reject: 'missing_source' };
    const problem = datesSupported(cleaned.text, baseAt);
    if (problem) return { reject: problem };
  }
  return { plan: { kind, target: 'extraction', row, text: cleaned.text, source: resolved.source } };
}

function validateSingle(db, ctx, kind, target, op) {
  const loaded = loadTargets(db, ctx, target, [str(op.id)]);
  if (loaded.reject) return loaded;
  const [row] = loaded.rows;
  if (kind === 'drop') {
    if (target === 'extraction' && row.authority === 'owner_said') return { reject: 'owner_said_protected' };
    return { plan: { kind, target, row } };
  }
  if (kind !== 'close_commitment') return validateText(db, ctx, kind, row, op);
  if (row.category !== 'open_commitment') return { reject: 'not_commitment' };
  const resolved = resolveSource(db, op.source, ctx);
  if (resolved.reject) return resolved;
  // The record a promise came from cannot prove it kept, and neither can anything from before it.
  if (resolved.source.type === row.source_type && resolved.source.id === row.source_id) return { reject: 'own_source' };
  if (!Number.isFinite(resolved.source.at) || !Number.isFinite(row.source_at) || resolved.source.at <= row.source_at) {
    return { reject: 'source_not_later' };
  }
  return { plan: { kind, target, row, source: resolved.source } };
}

function validateOperation(db, op, ctx) {
  if (!op || typeof op !== 'object' || Array.isArray(op)) return { reject: 'invalid_op' };
  const kind = str(op.op);
  if (op.target === 'memory') return validateKeyOperation(db, op, kind, ctx);
  if (!OPS.has(kind)) return { reject: 'unknown_op' };
  const resolved = resolveTarget(op, kind);
  if (resolved.reject) return resolved;
  if (kind === 'merge') {
    const mergeIds = Array.isArray(op.merge) ? op.merge.map(str) : [];
    return validateMerge(db, ctx, kind, resolved.target, str(op.keep), mergeIds, op.summary ?? null);
  }
  if (kind === 'supersede') return validateMerge(db, ctx, kind, resolved.target, str(op.by), [str(op.id)], null);
  return validateSingle(db, ctx, kind, resolved.target, op);
}

function validateKeyOperation(db, op, kind, ctx) {
  if (!['merge', 'supersede', 'summarize'].includes(kind)) return { reject: 'unknown_op' };
  if ('quote' in op || 'text' in op) return { reject: 'touches_evidence' };
  const merged = kind === 'merge' && Array.isArray(op.merge) ? op.merge.map(str) : kind === 'supersede' ? [str(op.id)] : [];
  const head = str(kind === 'merge' ? op.keep : kind === 'supersede' ? op.by : op.id);
  const ids = [head, ...merged];
  if ((kind === 'merge' && !merged.length) || ids.some(id => !id) || new Set(ids).size !== ids.length) return { reject: 'invalid_op' };
  const rows = [];
  for (const id of ids) {
    const shown = ctx.shown?.memory.get(id);
    if (!shown) return { reject: 'unknown_id' };
    const row = keyRow(db, id);
    if (ctx.touched.has('memory\0' + id)) return { reject: 'conflict' };
    if (!row || row.status !== 'active' || row.revision !== shown.revision || row.updated_at !== shown.updated_at || row.summary !== shown.summary) {
      return { reject: 'memory_changed' };
    }
    rows.push({ ...row, id });
  }
  const [keep, ...old] = rows;
  if (old.some(row => row.authority === 'owner_said' && !(keep.authority === 'owner_said' && later(keep, row)))) {
    return { reject: 'owner_said_protected' };
  }
  if (kind === 'supersede' && !later(keep, old[0])) return { reject: 'source_not_later' };
  let text;
  if (kind === 'summarize' || (kind === 'merge' && op.summary != null)) {
    const cleaned = cleanText(op.summary, ctx);
    if (cleaned.reject) return cleaned;
    text = [...cleaned.text].slice(0, SUMMARY_LIMIT).join('');
    if (kind === 'summarize' && text === keep.summary) return { reject: 'unchanged' };
  }
  return { plan: { kind, target: 'memory', keep, merged: old, text } };
}

function applyKeyPlan(db, { kind, keep, merged, text }, ctx) {
  const base = { edited_at: ctx.now };
  for (const row of merged) {
    insertRow(db, 'memory_key_edits', { ...base, id: ctx.runId + ':link:' + row.key, key: row.key,
      revision: null, summary: null, replacement: keep.key });
  }
  if (text) insertRow(db, 'memory_key_edits', { ...base, id: ctx.runId + ':summary:' + keep.key, key: keep.key,
    revision: keep.revision, summary: text, replacement: null });
  return { op: kind, target: 'memory', keep: keep.key, merged: merged.map(row => row.key),
    ...(text && { summary: text, previous_summary: keep.summary }) };
}

function parseMeta(raw) {
  try { const meta = JSON.parse(raw || '{}'); return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {}; } catch { return {}; }
}

function noteChange(row, ctx, change) {
  const meta = parseMeta(row.meta_json);
  meta.dream = [...(Array.isArray(meta.dream) ? meta.dream : []), { run: ctx.runId, ...change }].slice(-META_HISTORY);
  return JSON.stringify(meta);
}

function linkSource(db, extractionId, source, role) {
  insertRow(db, 'memory_extraction_sources', {
    extraction_id: extractionId, source_type: source.type, source_id: source.id, role, source_at: source.at ?? null,
  }, { duplicate: true });
}

function supersede(db, target, old, keep, ctx) {
  if (target === 'digest') {
    // model_id marks the decision as the memory model's, so the rule-only pass keeps it while the digest text is unchanged.
    updateRow(db, 'memory_digests', old.id, { status: 'superseded', superseded_by: keep.id, model_id: ctx.modelId, updated_at: ctx.now });
    return;
  }
  updateRow(db, 'memory_extractions', old.id, { status: 'superseded', superseded_by: keep.id, updated_at: ctx.now });
  linkSource(db, old.id, { type: keep.source_type, id: keep.source_id, at: keep.source_at }, 'invalidated_by');
  linkSource(db, keep.id, { type: old.source_type, id: old.source_id, at: old.source_at }, 'supersedes');
}

function rewriteSummary(db, row, text, kind, ctx) {
  updateRow(db, 'memory_extractions', row.id, {
    summary: text, meta_json: noteChange(row, ctx, { op: kind, previous_summary: row.summary }), updated_at: ctx.now,
  });
}

// Inside the run's transaction. Returns the log entry that explains the change, what it replaced and, through
// operationFromLog, what a rebuild needs to make the same decision again.
function applyPlan(db, plan, ctx) {
  const { kind, target } = plan;
  if (target === 'memory') return applyKeyPlan(db, plan, ctx);
  if (kind === 'merge' || kind === 'supersede') {
    for (const old of plan.merged) supersede(db, target, old, plan.keep, ctx);
    if (plan.text) rewriteSummary(db, plan.keep, plan.text, kind, ctx);
    return {
      op: kind, target, keep: plan.keep.id, merged: plan.merged.map(row => row.id),
      ...(plan.text ? { summary: plan.text, previous_summary: plan.keep.summary } : {}),
    };
  }
  const { row } = plan;
  if (kind === 'drop') {
    const patch = target === 'digest' ? { status: 'stale', model_id: ctx.modelId, updated_at: ctx.now }
      : { status: 'stale', meta_json: noteChange(row, ctx, { op: kind, previous_status: row.status }), updated_at: ctx.now };
    updateRow(db, TARGET_TABLES[target], row.id, patch);
    return { op: kind, target, id: row.id, previous_status: row.status };
  }
  if (kind === 'close_commitment') {
    updateRow(db, 'memory_extractions', row.id, { status: 'fulfilled', updated_at: ctx.now });
    linkSource(db, row.id, plan.source, 'fulfilled_by');
    return { op: kind, target, id: row.id, previous_status: row.status, source: { type: plan.source.type, id: plan.source.id } };
  }
  rewriteSummary(db, row, plan.text, kind, ctx);
  if (plan.source) linkSource(db, row.id, plan.source, 'corroborates');
  return {
    op: kind, target, id: row.id, summary: plan.text, previous_summary: row.summary,
    ...(plan.source ? { source: { type: plan.source.type, id: plan.source.id } } : {}),
  };
}

// The operation an applied log entry records, for a rebuild to validate and apply again.
function operationFromLog(entry) {
  const { op, target, keep, merged, id, summary, source } = entry ?? {};
  if (op === 'merge') return { op, target, keep, merge: merged, ...(summary ? { summary } : {}) };
  if (op === 'supersede') return { op, target, id: Array.isArray(merged) ? merged[0] : null, by: keep };
  if (op === 'drop') return { op, target, id };
  return { op, target, id, summary, source };
}

function touch(ctx, plan) {
  const rows = plan.keep ? [plan.keep, ...plan.merged] : [plan.row];
  for (const row of rows) {
    ctx.touched.add(plan.target + '\0' + row.id);
    if (plan.target === 'extraction' && row.memory_key) ctx.touched.add('memory\0' + row.memory_key);
  }
}

module.exports = { OPS, applyPlan, operationFromLog, touch, validateOperation };
