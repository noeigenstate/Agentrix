const { createHash, randomUUID } = require('node:crypto');
const {
  currentRepoHead, ensureExtractionSchema, getRow, hasExtractions, insertRow, isUnavailable,
  posixPath, prefixBytes, projectPath, rowStatement, runInTx,
} = require('./db.cjs');
const {
  OWNER_PROVEN_KINDS, charLength, isDecisionPrompt, isVerbatimSubstring,
  normalizeWhitespace, parseJsonArray, quoteHash, selectOwnerCandidates, selectRoleCandidates,
} = require('./extract-filter.cjs');
const { createMemoryWriter } = require('./write.cjs');
const { scrubText: defaultScrubText } = require('../../shared/privacy-scrub.cjs');

const OWNER_BATCH_LIMIT = 18;
const ROLE_BATCH_LIMIT = 12;
const SHORT_DECISION_MAX_CHARS = 12;
const EXISTING_CONTEXT_LIMIT = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const COMMITMENT_TTL_MS = 14 * DAY_MS;
const DEFAULT_PROJECT_DAILY_LIMIT = 10;
const TIER2_DAILY_RATIO = 0.4;
const CATCHUP_RESERVE = 1;
const JOB_KINDS = new Set(['extract_owner', 'extract_role', 'consolidate_tier2']);

const CATEGORIES = new Set(['owner_decision', 'owner_requirement', 'owner_correction', 'project_fact', 'open_commitment']);
const OWNER_CATEGORIES = new Set(['owner_decision', 'owner_requirement', 'owner_correction']);
const SCOPE_TYPES = new Set(['project', 'module', 'seat', 'workflow']);
const SOURCE_TYPES = new Set(['timeline', 'run', 'task', 'bug']);
const DEFAULT_TTL = {
  owner_decision: 'until_superseded',
  owner_requirement: 'permanent',
  owner_correction: 'until_superseded',
  project_fact: 'until_code_changed_or_superseded',
  open_commitment: 'until_done',
};

const STATE_OWNER_CURSOR = 'extract.owner.last_seq';
const STATE_ROLE_PROCESSED = 'extract.role.processed_run_ids';

const PLACEHOLDER_RE = /<(?:private-key|secret|user|email|phone|id-number|ip|home|host|redacted)>/gi;
const SENSITIVE_FILLER_RE = new RegExp([
  '\\b(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|client[_-]?secret',
  '|bearer|private\\s*key|credentials?|key|email|phone|host|ip|user|home|my|the|is|use|here|login)\\b',
  '|密码|口令|令牌|密钥|私钥|账号|邮箱|手机号|手机|凭据|如下|登录|联系|我的|记住|是|为|用|叫|的',
].join(''), 'gi');

function applyScrub(value, scrubText, scrubContext = {}) {
  const input = String(value ?? '');
  if (!input) return '';
  const fn = typeof scrubText === 'function' ? scrubText : defaultScrubText;
  const result = fn(input, scrubContext);
  return typeof result === 'string' ? result : String(result?.text ?? input);
}

function scrubDeep(value, scrubText, scrubContext) {
  if (typeof value === 'string') return applyScrub(value, scrubText, scrubContext);
  if (Array.isArray(value)) return value.map(item => scrubDeep(item, scrubText, scrubContext));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v, scrubText, scrubContext)]));
  }
  return value;
}

function isPlaceholderOnly(text) {
  const str = String(text ?? '');
  PLACEHOLDER_RE.lastIndex = 0;
  if (!PLACEHOLDER_RE.test(str)) return false;
  PLACEHOLDER_RE.lastIndex = 0;
  const remainder = str
    .replace(PLACEHOLDER_RE, ' ')
    .replace(SENSITIVE_FILLER_RE, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '');
  return [...remainder].length < 3;
}

function cleanScopePaths(paths) {
  if (!Array.isArray(paths)) return [];
  const cleaned = [];
  for (const raw of paths) {
    const normalized = posixPath(raw)?.replace(/\/+$/, '');
    if (!normalized) continue;
    const candidate = normalized.endsWith('/**') ? normalized.slice(0, -3) : normalized;
    const safe = projectPath(candidate);
    if (safe && !safe.includes('*') && !cleaned.includes(safe)) cleaned.push(safe);
  }
  return cleaned;
}

function makeTopicKey(raw, title) {
  const base = normalizeWhitespace(raw || title || 'general').toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
  return prefixBytes(base || 'general', 80);
}

function extractionId(sourceType, sourceId, category, quote) {
  const digest = createHash('sha1').update([sourceType, sourceId, category, quoteHash(quote)].join(':')).digest('hex').slice(0, 20);
  return 'ext:' + digest;
}

function retractionKey({ source_type, source_id, category, quote_hash }) {
  return [source_type, source_id, category, quote_hash].join('\0');
}

function getState(db, key, fallback = null) {
  const row = rowStatement(db, 'SELECT value FROM consolidation_state WHERE key=?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return row.value; }
}

function setState(db, key, value, now) {
  rowStatement(db, `INSERT INTO consolidation_state(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
    .run(key, JSON.stringify(value), now);
}

function loadRetractedKeys(db) {
  const rows = rowStatement(db, `
    SELECT metadata_json FROM timeline
    WHERE kind='decision' AND speaker_kind='owner'
      AND json_valid(metadata_json)
      AND json_extract(metadata_json, '$.memoryFeedback.action')='retract_extraction'
  `).all();
  const keys = new Set();
  for (const row of rows) {
    try {
      const fb = JSON.parse(row.metadata_json)?.memoryFeedback;
      if (fb?.source_type && fb?.source_id && fb?.category && fb?.quote_hash) {
        keys.add(retractionKey(fb));
      }
    } catch {}
  }
  return keys;
}

function loadActiveExtractions(db, limit = EXISTING_CONTEXT_LIMIT) {
  return rowStatement(db, `
    SELECT id, category, authority, scope_type, scope_seat, scope_paths_json, topic_key, title, summary, source_at
    FROM memory_extractions
    WHERE status='active'
    ORDER BY updated_at DESC
    LIMIT ?
  `).all(limit);
}

function parseModelJson(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'invalid_json' };
  let trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  if (fenced) trimmed = fenced[1].trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.extractions)) {
      return { ok: false, error: 'invalid_json' };
    }
    return { ok: true, extractions: parsed.extractions };
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
}

function buildOwnerPrompt(candidates, existing, scrubText, scrubContext) {
  const sourceMap = new Map();
  const items = candidates.map(({ row, previousOrchestratorReply }) => {
    const scrubbedBody = applyScrub(row.body, scrubText, scrubContext);
    const scrubbedPrev = previousOrchestratorReply ? applyScrub(previousOrchestratorReply.body, scrubText, scrubContext) : null;
    sourceMap.set(row.id, { sourceType: 'timeline', row, scrubbedBody, previousOrchestratorReply, scrubbedPrev });
    return {
      source_type: 'timeline',
      source_id: row.id,
      kind: row.kind,
      speaker_kind: row.speaker_kind,
      occurred_at: row.occurred_at,
      body: scrubbedBody,
      ...(previousOrchestratorReply && {
        previous_orchestrator_reply: { id: previousOrchestratorReply.id, occurred_at: previousOrchestratorReply.occurred_at, body: scrubbedPrev },
      }),
    };
  });
  const activeContext = existing.map(item => ({
    id: item.id, category: item.category, scope_type: item.scope_type, scope_seat: item.scope_seat,
    topic_key: item.topic_key, summary: applyScrub(item.summary, scrubText, scrubContext),
  }));
  const systemPrompt = [
    'Extract durable owner decisions, requirements, corrections, project facts, and open commitments.',
    'Return ONLY strict JSON: {"extractions":[...]}. Never extract secrets, keys, passwords, tokens, or personal data.',
    'verbatim_quote MUST be an exact substring copied from the provided item body.',
    'For short decisions (<=12 chars), include the preceding reply id in context_source_ids.',
    'If a new statement overrides an existing active item, list its id in supersedes.',
  ].join('\n');
  const prompt = JSON.stringify({ existing_active: activeContext, turns: items });
  return { systemPrompt, prompt, sourceMap };
}

function formatRunText(run, scrubText, scrubContext) {
  const parts = [];
  for (const finding of parseJsonArray(run.findings_json)) {
    parts.push(applyScrub(typeof finding === 'string' ? finding : JSON.stringify(finding), scrubText, scrubContext));
  }
  for (const item of parseJsonArray(run.unverified_json)) {
    parts.push(applyScrub(String(item), scrubText, scrubContext));
  }
  if (run.answer_text) parts.push(applyScrub(run.answer_text, scrubText, scrubContext));
  return parts.filter(Boolean).join('\n');
}

function buildRolePrompt(candidates, existing, scrubText, scrubContext) {
  const sourceMap = new Map();
  const items = candidates.map(({ run }) => {
    const scrubbedBody = formatRunText(run, scrubText, scrubContext);
    const findings = parseJsonArray(run.findings_json).map(f => applyScrub(typeof f === 'string' ? f : JSON.stringify(f), scrubText, scrubContext));
    const unverified = parseJsonArray(run.unverified_json).map(u => applyScrub(String(u), scrubText, scrubContext));
    const answer = run.answer_text ? applyScrub(run.answer_text, scrubText, scrubContext) : null;
    sourceMap.set(run.id, { sourceType: 'run', row: run, scrubbedBody });
    return {
      source_type: 'run',
      source_id: run.id,
      task_id: run.task_id,
      task_title: applyScrub(run.task_title || '', scrubText, scrubContext),
      seat: run.seat,
      agent: run.agent,
      ended_at: run.ended_at,
      findings,
      unverified,
      answer,
    };
  });
  const activeContext = existing.map(item => ({
    id: item.id, category: item.category, scope_type: item.scope_type, scope_seat: item.scope_seat,
    topic_key: item.topic_key, summary: applyScrub(item.summary, scrubText, scrubContext),
  }));
  const systemPrompt = [
    'Extract durable project_fact and open_commitment items from role handback reports.',
    'Return ONLY strict JSON: {"extractions":[...]}. Never extract secrets, keys, passwords, tokens, or personal data.',
    'Role reports are never owner_said; always set authority to model_inferred and copy verbatim_quote from the report.',
  ].join('\n');
  const prompt = JSON.stringify({ existing_active: activeContext, runs: items });
  return { systemPrompt, prompt, sourceMap };
}

function resolveSourceRecord(db, sourceType, sourceId, sourceMap, scrubText, scrubContext) {
  const cached = sourceMap.get(sourceId);
  if (cached && cached.sourceType === sourceType) return cached;
  const table = { timeline: 'timeline', run: 'runs', task: 'tasks', bug: 'bugs' }[sourceType];
  if (!table) return null;
  const row = getRow(db, table, sourceId);
  if (!row) return null;
  const rawBody = sourceType === 'timeline' ? row.body
    : sourceType === 'run' ? formatRunText(row, scrubText, scrubContext)
    : sourceType === 'task' ? [row.title, row.description].filter(Boolean).join('\n')
    : [row.title, row.description].filter(Boolean).join('\n');
  const scrubbedBody = sourceType === 'run' ? rawBody : applyScrub(rawBody, scrubText, scrubContext);
  return { sourceType, row, scrubbedBody, previousOrchestratorReply: null };
}

function sourceMetadata(sourceType, row) {
  if (sourceType === 'timeline') {
    return { sourceAt: row.occurred_at ?? row.recorded_at ?? null, turnId: row.turn_id ?? null, seat: row.speaker_seat ?? null, agent: row.speaker_agent ?? null };
  }
  if (sourceType === 'run') {
    return { sourceAt: row.ended_at ?? row.started_at ?? null, turnId: null, seat: row.seat ?? null, agent: row.agent ?? null };
  }
  if (sourceType === 'task') {
    return { sourceAt: row.updated_at ?? row.created_at ?? null, turnId: null, seat: row.seat ?? null, agent: null };
  }
  return { sourceAt: row.updated_at ?? row.created_at ?? null, turnId: null, seat: row.found_by_seat ?? null, agent: null };
}

function resolveContextSources(db, item, sourceEntry, sourceAt) {
  const contexts = [];
  const seen = new Set();
  const addReply = reply => {
    if (!reply || seen.has(reply.id) || reply.kind !== 'orchestrator_reply') return;
    if (reply.occurred_at != null && sourceAt != null && reply.occurred_at > sourceAt) return;
    seen.add(reply.id);
    contexts.push({ source_type: 'timeline', source_id: reply.id, role: 'context', source_at: reply.occurred_at ?? null });
  };
  if (Array.isArray(item.context_source_ids)) {
    for (const id of item.context_source_ids) {
      if (typeof id !== 'string' || !id.trim()) continue;
      addReply(getRow(db, 'timeline', id.trim()));
    }
    return contexts;
  }
  if (sourceEntry.previousOrchestratorReply && isDecisionPrompt(sourceEntry.previousOrchestratorReply)) {
    addReply(sourceEntry.previousOrchestratorReply);
  }
  return contexts;
}

function verifyAuthority(requested, category, sourceType, sourceEntry, verbatimQuote, contextSources) {
  if (requested !== 'owner_said') return { authority: 'model_inferred', downgradeReason: null };
  const provenOwner = sourceType === 'timeline'
    && sourceEntry.row.speaker_kind === 'owner'
    && OWNER_PROVEN_KINDS.has(sourceEntry.row.kind);
  if (!provenOwner) return { authority: 'model_inferred', downgradeReason: 'unproven_source' };
  if (!OWNER_CATEGORIES.has(category)) return { authority: 'model_inferred', downgradeReason: 'non_owner_category' };
  if (!isVerbatimSubstring(verbatimQuote, sourceEntry.scrubbedBody)) return { drop: 'non_verbatim' };
  if (category === 'owner_decision' && charLength(verbatimQuote) <= SHORT_DECISION_MAX_CHARS && !contextSources.length) {
    return { authority: 'model_inferred', downgradeReason: 'short_decision_no_context' };
  }
  return { authority: 'owner_said', downgradeReason: null };
}

function validateExtraction(db, item, ctx) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return { drop: 'invalid_item' };
  const category = item.category;
  if (!CATEGORIES.has(category)) return { drop: 'invalid_category' };
  const sourceType = item.source_type || ctx.defaultSourceType;
  const sourceId = typeof item.source_id === 'string' ? item.source_id.trim() : '';
  if (!SOURCE_TYPES.has(sourceType) || !sourceId) return { drop: 'unknown_source' };

  const sourceEntry = resolveSourceRecord(db, sourceType, sourceId, ctx.sourceMap, ctx.scrubText, ctx.scrubContext);
  if (!sourceEntry) return { drop: 'unknown_source' };

  const title = normalizeWhitespace(applyScrub(item.title, ctx.scrubText, ctx.scrubContext));
  const summary = normalizeWhitespace(applyScrub(item.summary, ctx.scrubText, ctx.scrubContext));
  const verbatimQuote = normalizeWhitespace(applyScrub(item.verbatim_quote, ctx.scrubText, ctx.scrubContext));
  if (!title || !summary || !verbatimQuote) return { drop: 'empty_field' };
  if (isPlaceholderOnly(summary) || isPlaceholderOnly(verbatimQuote)) return { drop: 'skipped_sensitive' };

  const qHash = quoteHash(verbatimQuote);
  if (ctx.retractedKeys.has(retractionKey({ source_type: sourceType, source_id: sourceId, category, quote_hash: qHash }))) {
    return { drop: 'retracted' };
  }

  const srcMeta = sourceMetadata(sourceType, sourceEntry.row);
  const contextSources = resolveContextSources(db, item, sourceEntry, srcMeta.sourceAt);
  const auth = verifyAuthority(item.authority, category, sourceType, sourceEntry, verbatimQuote, contextSources);
  if (auth.drop) return { drop: auth.drop };

  const scopeType = SCOPE_TYPES.has(item.scope_type) ? item.scope_type : 'project';
  const scopeSeat = typeof item.scope_seat === 'string' && item.scope_seat.trim() ? item.scope_seat.trim() : null;
  const scopePaths = cleanScopePaths(item.scope_paths);
  const meta = item.meta && typeof item.meta === 'object' && !Array.isArray(item.meta)
    ? scrubDeep(item.meta, ctx.scrubText, ctx.scrubContext) : {};
  const confidence = typeof item.confidence === 'number' && Number.isFinite(item.confidence)
    ? Math.max(0, Math.min(1, item.confidence)) : null;
  const ttlPolicy = typeof item.ttl_policy === 'string' && item.ttl_policy.trim()
    ? item.ttl_policy.trim() : DEFAULT_TTL[category];
  const expiresAt = Number.isSafeInteger(item.expires_at) ? item.expires_at
    : category === 'open_commitment' ? (srcMeta.sourceAt ?? ctx.now) + COMMITMENT_TTL_MS : null;
  const supersedes = Array.isArray(item.supersedes)
    ? item.supersedes.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()) : [];

  return {
    record: {
      id: extractionId(sourceType, sourceId, category, verbatimQuote),
      category, authority: auth.authority, status: 'active', scope_type: scopeType, scope_seat: scopeSeat,
      scope_paths_json: JSON.stringify(scopePaths), topic_key: makeTopicKey(item.topic_key, title),
      title: prefixBytes(title, 200), summary: prefixBytes(summary, 1000),
      verbatim_quote: prefixBytes(verbatimQuote, 1000), source_type: sourceType, source_id: sourceId,
      source_turn_id: srcMeta.turnId, source_at: srcMeta.sourceAt, source_seat: srcMeta.seat,
      source_agent: srcMeta.agent, repo_head: ctx.repoHead, meta_json: JSON.stringify(meta),
      confidence, ttl_policy: ttlPolicy, expires_at: expiresAt,
      superseded_by: null, promoted_rule_id: null, extraction_run_id: ctx.runId,
      model_id: ctx.modelId, created_at: ctx.now, updated_at: ctx.now,
    },
    sources: [
      { source_type: sourceType, source_id: sourceId, role: 'primary', source_at: srcMeta.sourceAt },
      ...contextSources,
    ],
    supersedes,
    downgradeReason: auth.downgradeReason,
  };
}

function normalizeObservedModel(receipt) {
  const raw = receipt?.actual?.observedModel ?? receipt?.actual?.observed_model
    ?? receipt?.observedModel ?? receipt?.observed_model ?? null;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || 'unreported';
}

function recordConsolidationRun(db, run) {
  const receipt = run.receipt ?? {};
  const actual = receipt.actual ?? {};
  const usage = receipt.usage ?? {};
  const fastVal = actual.fast ?? receipt.fast;
  const startedAt = Number.isFinite(receipt.startedAt) ? receipt.startedAt : run.startedAt;
  const endedAt = Number.isFinite(receipt.endedAt) ? receipt.endedAt : run.endedAt;
  insertRow(db, 'consolidation_runs', {
    id: run.id,
    job_kind: run.jobKind,
    configured_primary_json: receipt.configuredPrimary ? JSON.stringify(receipt.configuredPrimary) : receipt.configured_primary_json ?? null,
    actual_agent: actual.agent ?? receipt.actualAgent ?? receipt.actual_agent ?? null,
    actual_model: actual.model ?? receipt.actualModel ?? receipt.actual_model ?? null,
    observed_model: normalizeObservedModel(receipt),
    effort: actual.effort ?? receipt.effort ?? null,
    fast: fastVal == null ? null : (fastVal ? 1 : 0),
    billing_path: actual.billingPath ?? actual.billing_path ?? receipt.billingPath ?? receipt.billing_path ?? null,
    fallback_index: receipt.fallbackIndex ?? receipt.fallback_index ?? null,
    attempts_json: Array.isArray(receipt.attempts) ? JSON.stringify(receipt.attempts) : receipt.attempts_json ?? null,
    status: run.status,
    skip_reason: run.skipReason ?? null,
    input_items: run.inputItems ?? 0,
    output_items: run.outputItems ?? 0,
    input_tokens: usage.inputTokens ?? usage.input_tokens ?? receipt.inputTokens ?? receipt.input_tokens ?? null,
    cached_tokens: usage.cachedTokens ?? usage.cached_tokens ?? receipt.cachedTokens ?? receipt.cached_tokens ?? null,
    output_tokens: usage.outputTokens ?? usage.output_tokens ?? receipt.outputTokens ?? receipt.output_tokens ?? null,
    reported_cost_usd: usage.reportedCostUsd ?? usage.reported_cost_usd ?? receipt.reportedCostUsd ?? receipt.reported_cost_usd ?? null,
    started_at: startedAt,
    ended_at: endedAt,
  });
}

function localDayBounds(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  const start = d.getTime();
  return { start, end: start + DAY_MS };
}

function countDailyModelCalls(db, now = Date.now()) {
  if (isUnavailable(db) || !hasExtractions(db)) {
    return { extractOwner: 0, extractRole: 0, extract: 0, tier2: 0, total: 0 };
  }
  const { start, end } = localDayBounds(now);
  const rows = rowStatement(db, `
    SELECT job_kind, count(*) AS cnt FROM consolidation_runs
    WHERE started_at >= ? AND started_at < ? AND status <> 'skipped'
    GROUP BY job_kind
  `).all(start, end);
  let extractOwner = 0, extractRole = 0, tier2 = 0;
  for (const row of rows) {
    if (row.job_kind === 'extract_owner') extractOwner = row.cnt;
    else if (row.job_kind === 'extract_role') extractRole = row.cnt;
    else if (row.job_kind === 'consolidate_tier2') tier2 = row.cnt;
  }
  const extract = extractOwner + extractRole;
  return { extractOwner, extractRole, extract, tier2, total: extract + tier2 };
}

function checkDailyBudget(db, {
  jobKind, catchUp = false, dailyLimit = DEFAULT_PROJECT_DAILY_LIMIT, hasPendingExtraction = false, now = Date.now(),
} = {}) {
  const counts = countDailyModelCalls(db, now);
  const limit = Number.isFinite(dailyLimit) ? Math.max(0, Math.trunc(dailyLimit)) : DEFAULT_PROJECT_DAILY_LIMIT;
  const tier2Cap = Math.floor(limit * TIER2_DAILY_RATIO);
  const backgroundLimit = Math.max(0, limit - CATCHUP_RESERVE);
  if (limit <= 0 || counts.total >= limit) {
    return { allowed: false, reason: 'daily_limit_reached', counts, limit, tier2Cap, backgroundLimit };
  }
  if (catchUp) return { allowed: true, reason: null, counts, limit, tier2Cap, backgroundLimit };
  if (jobKind === 'consolidate_tier2') {
    if (hasPendingExtraction) {
      return { allowed: false, reason: 'extraction_priority', counts, limit, tier2Cap, backgroundLimit };
    }
    if (counts.tier2 >= tier2Cap) {
      return { allowed: false, reason: 'tier2_quota_reached', counts, limit, tier2Cap, backgroundLimit };
    }
  }
  if (counts.total >= backgroundLimit) {
    return { allowed: false, reason: 'catchup_reserved', counts, limit, tier2Cap, backgroundLimit };
  }
  return { allowed: true, reason: null, counts, limit, tier2Cap, backgroundLimit };
}

function pendingExtractionStats(db, { ownerLimit = OWNER_BATCH_LIMIT, roleLimit = ROLE_BATCH_LIMIT } = {}) {
  if (isUnavailable(db)) return { ownerCount: 0, earliestOwnerAt: null, roleCount: 0 };
  if (!db.readOnly) ensureExtractionSchema(db);
  if (!hasExtractions(db)) return { ownerCount: 0, earliestOwnerAt: null, roleCount: 0 };
  const sinceSeq = Number(getState(db, STATE_OWNER_CURSOR, 0)) || 0;
  const ownerSel = selectOwnerCandidates(db, { limit: ownerLimit, sinceSeq });
  let earliestOwnerAt = null;
  for (const item of ownerSel.candidates) {
    const at = item.row.occurred_at;
    if (Number.isFinite(at) && (earliestOwnerAt == null || at < earliestOwnerAt)) earliestOwnerAt = at;
  }
  const storedProcessed = getState(db, STATE_ROLE_PROCESSED, []);
  const processedSet = new Set(Array.isArray(storedProcessed) ? storedProcessed : []);
  const roleSel = selectRoleCandidates(db, { limit: roleLimit, excludeIds: processedSet });
  return {
    ownerCount: ownerSel.candidates.length,
    earliestOwnerAt,
    roleCount: roleSel.candidates.length,
  };
}

function persistExtractions(db, validated, runAudit, cursorUpdate) {
  let inserted = 0;
  let supersededCount = 0;
  const insertedIds = [];
  const updateOld = rowStatement(db, "UPDATE memory_extractions SET status='superseded', superseded_by=?, updated_at=? WHERE id=?");
  const selectOld = rowStatement(db, 'SELECT id, status, source_type, source_id, source_at FROM memory_extractions WHERE id=?');

  runInTx(db, () => {
    recordConsolidationRun(db, runAudit);
    for (const entry of validated) {
      const { record, sources, supersedes } = entry;
      const changes = insertRow(db, 'memory_extractions', record, { duplicate: true });
      if (changes) {
        inserted++;
        insertedIds.push(record.id);
      }
      for (const src of sources) {
        insertRow(db, 'memory_extraction_sources', { extraction_id: record.id, ...src }, { duplicate: true });
      }
      for (const oldId of supersedes) {
        if (oldId === record.id) continue;
        const old = selectOld.get(oldId);
        if (!old || !['active', 'stale'].includes(old.status)) continue;
        if (old.source_at != null && (record.source_at == null || record.source_at < old.source_at)) continue;
        updateOld.run(record.id, record.updated_at, oldId);
        insertRow(db, 'memory_extraction_sources', {
          extraction_id: oldId, source_type: record.source_type, source_id: record.source_id,
          role: 'invalidated_by', source_at: record.source_at,
        }, { duplicate: true });
        insertRow(db, 'memory_extraction_sources', {
          extraction_id: record.id, source_type: old.source_type, source_id: old.source_id,
          role: 'supersedes', source_at: old.source_at,
        }, { duplicate: true });
        supersededCount++;
      }
    }
    if (cursorUpdate) setState(db, cursorUpdate.key, cursorUpdate.value, runAudit.endedAt);
  });
  return { inserted, insertedIds, supersededCount };
}

function recordNonSuccessRun(db, { id, jobKind, receipt, status, skipReason, inputItems, startedAt, endedAt }) {
  runInTx(db, () => recordConsolidationRun(db, {
    id, jobKind, receipt, status, skipReason, inputItems, outputItems: 0, startedAt, endedAt,
  }));
}

function classifyModelFailure(modelResult) {
  const receiptStatus = modelResult?.receipt?.status;
  const skipped = modelResult?.status === 'skipped'
    || receiptStatus === 'skipped'
    || (modelResult?.skipped === true && receiptStatus !== 'failed');
  const skipReason = modelResult?.skipReason || modelResult?.reason || modelResult?.error || 'model_unavailable';
  return { status: skipped ? 'skipped' : 'failed', skipped, skipReason };
}

async function runExtractionBatch(db, {
  jobKind, candidates, buildPrompt, defaultSourceType, runModel, scrubText, timeoutMs,
  scrubContext = {}, repoHead, skipGit = false, now = () => Date.now(), cursorUpdate = null, retractedKeys = null,
}) {
  if (isUnavailable(db) || db.readOnly) return { ok: false, reason: 'db_unavailable', inserted: 0 };
  ensureExtractionSchema(db);
  if (!candidates.length) return { ok: true, skipped: true, reason: 'no_candidates', inserted: 0 };

  const startedAt = now();
  const runId = 'ext-run:' + randomUUID();
  if (typeof runModel !== 'function') {
    recordNonSuccessRun(db, {
      id: runId, jobKind, status: 'skipped', skipReason: 'no_model_available',
      inputItems: candidates.length, startedAt, endedAt: now(),
    });
    return { ok: true, skipped: true, runId, reason: 'no_model_available', inserted: 0 };
  }

  const existing = loadActiveExtractions(db, EXISTING_CONTEXT_LIMIT);
  const { systemPrompt, prompt, sourceMap } = buildPrompt(candidates, existing, scrubText, scrubContext);

  let modelResult;
  try {
    modelResult = await runModel({ jobKind, systemPrompt, prompt, itemsCount: candidates.length, timeoutMs });
  } catch (error) {
    recordNonSuccessRun(db, {
      id: runId, jobKind, status: 'failed', skipReason: error?.message || 'model_error',
      inputItems: candidates.length, startedAt, endedAt: now(),
    });
    return { ok: false, runId, reason: 'model_error', error: error?.message || String(error), inserted: 0 };
  }

  const endedAt = now();
  const receipt = modelResult?.receipt ?? {};
  if (!modelResult || modelResult.ok === false) {
    const { status, skipped, skipReason } = classifyModelFailure(modelResult);
    recordNonSuccessRun(db, { id: runId, jobKind, receipt, status, skipReason, inputItems: candidates.length, startedAt, endedAt });
    return { ok: skipped, skipped, runId, reason: skipReason, inserted: 0 };
  }

  const parsed = parseModelJson(modelResult.text);
  if (!parsed.ok) {
    recordNonSuccessRun(db, { id: runId, jobKind, receipt, status: 'failed', skipReason: parsed.error, inputItems: candidates.length, startedAt, endedAt });
    return { ok: false, runId, reason: parsed.error, inserted: 0 };
  }

  const activeRetracted = retractedKeys ?? loadRetractedKeys(db);
  const resolvedHead = repoHead !== undefined ? repoHead : (skipGit ? null : currentRepoHead(db));
  const modelId = normalizeObservedModel(receipt);
  const ctx = {
    defaultSourceType, sourceMap, scrubText, scrubContext,
    retractedKeys: activeRetracted, repoHead: resolvedHead, runId, modelId, now: endedAt,
  };

  const validated = [], dropped = {}, downgraded = {};
  for (const item of parsed.extractions) {
    const res = validateExtraction(db, item, ctx);
    if (res.drop) { dropped[res.drop] = (dropped[res.drop] || 0) + 1; continue; }
    if (res.downgradeReason) downgraded[res.downgradeReason] = (downgraded[res.downgradeReason] || 0) + 1;
    validated.push(res);
  }

  const persisted = persistExtractions(db, validated, {
    id: runId, jobKind, receipt, status: 'succeeded',
    inputItems: candidates.length, outputItems: validated.length, startedAt, endedAt,
  }, cursorUpdate);

  return {
    ok: true, runId, inputItems: candidates.length, inserted: persisted.inserted,
    insertedIds: persisted.insertedIds, superseded: persisted.supersededCount, dropped, downgraded,
  };
}

async function extractOwnerBatch(db, options = {}) {
  if (isUnavailable(db) || db.readOnly) return { ok: false, reason: 'db_unavailable', inserted: 0 };
  ensureExtractionSchema(db);
  const limit = Math.min(OWNER_BATCH_LIMIT, Math.max(1, options.limit ?? OWNER_BATCH_LIMIT));
  const sinceSeq = options.sinceSeq ?? Number(getState(db, STATE_OWNER_CURSOR, 0)) ?? 0;
  const selection = selectOwnerCandidates(db, { limit, sinceSeq, excludeIds: options.excludeIds });
  const cursorUpdate = options.updateCursor !== false && selection.lastScannedSeq > sinceSeq
    ? { key: STATE_OWNER_CURSOR, value: selection.lastScannedSeq } : null;
  const result = await runExtractionBatch(db, {
    ...options, jobKind: 'extract_owner', candidates: selection.candidates,
    buildPrompt: buildOwnerPrompt, defaultSourceType: 'timeline', cursorUpdate,
  });
  return { ...result, prefilterSkipped: selection.skipped, scannedCount: selection.scannedCount };
}

async function extractRoleBatch(db, options = {}) {
  if (isUnavailable(db) || db.readOnly) return { ok: false, reason: 'db_unavailable', inserted: 0 };
  ensureExtractionSchema(db);
  const limit = Math.min(ROLE_BATCH_LIMIT, Math.max(1, options.limit ?? ROLE_BATCH_LIMIT));
  const storedProcessed = getState(db, STATE_ROLE_PROCESSED, []);
  const processedSet = new Set([...(Array.isArray(storedProcessed) ? storedProcessed : []), ...(options.excludeIds || [])]);
  const selection = selectRoleCandidates(db, { limit, excludeIds: processedSet });
  const nextProcessed = [...new Set([...processedSet, ...selection.candidates.map(c => c.run.id)])];
  const cursorUpdate = options.updateCursor !== false && selection.candidates.length
    ? { key: STATE_ROLE_PROCESSED, value: nextProcessed } : null;
  const result = await runExtractionBatch(db, {
    ...options, jobKind: 'extract_role', candidates: selection.candidates,
    buildPrompt: buildRolePrompt, defaultSourceType: 'run', cursorUpdate,
  });
  return { ...result, prefilterSkipped: selection.skipped, scannedCount: selection.scannedCount };
}

function retractExtraction(db, { extractionId: id, reason = null, appendTimeline = null, now = Date.now() } = {}) {
  if (isUnavailable(db) || db.readOnly) return { ok: false, reason: 'db_unavailable' };
  ensureExtractionSchema(db);
  const row = getRow(db, 'memory_extractions', id);
  if (!row) return { ok: false, reason: 'not_found' };

  const qHash = quoteHash(row.verbatim_quote);
  const feedback = {
    action: 'retract_extraction',
    extraction_id: row.id,
    source_type: row.source_type,
    source_id: row.source_id,
    category: row.category,
    quote_hash: qHash,
    reason: reason ?? null,
  };
  const timelineEntry = {
    id: 'extraction-retract:' + randomUUID(),
    kind: 'decision',
    speaker_kind: 'owner',
    provenance: 'ipc_send',
    title: row.title,
    body: reason && String(reason).trim() ? String(reason).trim() : 'Retracted extraction: ' + row.title,
    occurred_at: now,
    metadata: { memoryFeedback: feedback },
  };
  const writeTimeline = typeof appendTimeline === 'function'
    ? appendTimeline
    : entry => createMemoryWriter(db, { spoolDir: db.spoolDir }).appendTimeline(entry);
  const written = writeTimeline(timelineEntry);

  runInTx(db, () => {
    rowStatement(db, "UPDATE memory_extractions SET status='retracted', updated_at=? WHERE id=?").run(now, row.id);
  });
  return { ok: true, extractionId: row.id, status: 'retracted', timelineId: written?.id ?? timelineEntry.id, feedback };
}

function wipeExtractionTablesInTx(db, { includeTier2Runs = false } = {}) {
  const runsWhere = includeTier2Runs ? '' : " WHERE job_kind IN ('extract_owner','extract_role')";
  db.exec(`
    UPDATE memory_extractions SET superseded_by=NULL WHERE superseded_by IS NOT NULL;
    DELETE FROM memory_extraction_sources;
    DELETE FROM memory_extractions;
    DELETE FROM extraction_search_index;
    DELETE FROM consolidation_runs${runsWhere};
    DELETE FROM consolidation_state WHERE key LIKE 'extract.%';
  `);
}

function wipeExtractions(db) {
  if (isUnavailable(db) || db.readOnly) return { ok: false, reason: 'db_unavailable' };
  ensureExtractionSchema(db);
  runInTx(db, () => wipeExtractionTablesInTx(db));
  return { ok: true };
}

module.exports = {
  OWNER_BATCH_LIMIT,
  ROLE_BATCH_LIMIT,
  SHORT_DECISION_MAX_CHARS,
  COMMITMENT_TTL_MS,
  DEFAULT_PROJECT_DAILY_LIMIT,
  TIER2_DAILY_RATIO,
  CATCHUP_RESERVE,
  JOB_KINDS,
  CATEGORIES,
  OWNER_CATEGORIES,
  SCOPE_TYPES,
  SOURCE_TYPES,
  applyScrub,
  checkDailyBudget,
  countDailyModelCalls,
  extractOwnerBatch,
  extractRoleBatch,
  isPlaceholderOnly,
  loadRetractedKeys,
  normalizeObservedModel,
  parseModelJson,
  pendingExtractionStats,
  recordConsolidationRun,
  retractExtraction,
  retractionKey,
  wipeExtractionTablesInTx,
  wipeExtractions,
};
