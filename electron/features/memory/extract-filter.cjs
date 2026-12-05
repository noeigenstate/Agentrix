const { createHash } = require('node:crypto');
const { rowStatement } = require('./db.cjs');

const OWNER_PROVEN_KINDS = new Set(['owner_ask', 'owner_intervention', 'owner_stop', 'owner_acceptance']);
const OWNER_CANDIDATE_KINDS = new Set([...OWNER_PROVEN_KINDS, 'session_input']);
const ABORTED_END_REASONS = new Set(['killed', 'error', 'capacity', 'unconfirmed', 'lost', 'restart-interrupted']);
const TRIVIAL_FINDING_RE = /^(?:none|n\/a|ok|无|暂无|没有|无发现)$/i;

const INTERNAL_LEGACY_PREFIXES = [
  '[Agentrix] Role run ',
  '[Agentrix] CI watch ',
  "Agentrix: the owner has just switched this conversation's mode",
  '<task-notification',
  '<scheduled-task',
  '<cron-trigger',
  '<scheduled-prompt',
  '<wake-up',
];
const AGENTRIX_NOTICE_RE = /^\s*(?:\[Agentrix notice [\da-f-]{36}\]\s*)?\[Agentrix\]\s*(?:Role run|CI watch)\s/i;
const PASTED_INTERNAL_RE = /^\s*<pasted_content[^>]*>\r?\n\[Agentrix\] (?:Role run|CI watch) /;
const CLAUDE_UNPAIRED_QUEUE_RE = /^terminal-in:claude:.*:queue-operation:/;

const DECISION_PROMPT_RE = /@主人|@owner|拍板|选项|选\s*[A-D]|方案|是否|建议|请确认/i;
const TRAILING_QUESTION_RE = /[?？][”"’'）)\]]*$/;
const DIRECTIVE_KEYWORD_RE = new RegExp([
  '必须|不要|不能|禁止|以后|记住|改成|删掉|取消|缺陷|不对|错了|规则|要求|偏好|顺位|对比|数字|发版前|记得',
  "\\b(?:must|never|don't|do not|forbid|always|remember|rule|prefer|wrong|revert|delete|remove|cancel)\\b",
].join('|'), 'i');
const SLASH_STATUS_RE = /^\/(?:status|usage|help|cost|context|clear|compact|model|stats|version|doctor|history|ls|pwd|ps)(?:\s+\S{1,24})?$/i;

const CHITCHAT_PREFIX = '(?:(?:嗯|好|好的|行|ok)[，,\\s]+)?';
const CHITCHAT_CORES = [
  '你好|您好|嗨|哈喽|早|早安|晚安|在吗|在不在|好的|好吧|好|行|可以|嗯|嗯嗯|哦|收到|明白|了解|知道了',
  '谢谢|多谢|感谢|辛苦了|辛苦|没问题|继续|接着|接着做|继续吧|开始吧|开始|动手吧|去吧',
  '发布了吗|发布了没|发版了吗|发了吗|如何了|怎么样了|怎么了|进度|进度如何|进度怎么样|查一下进度|看下进度',
  '好了吗|好了没|好没|完成没|完成了吗|搞定了吗|搞定没|到哪了|到哪一步了|还有多久|快了吗|有结果了吗|有进展吗|怎么样|看看|看下|查一下',
  'ok|okay|yes|yep|yeah|sure|got it|thanks|thank you|thx|hi|hello|hey|ping|nice|great|cool|good|done|lgtm',
  'continue|go on|keep going|proceed|status|any update|updates|how is it going|done yet|ready',
].join('|');
const CHITCHAT_OR_PROGRESS_RE = new RegExp(`^${CHITCHAT_PREFIX}(?:${CHITCHAT_CORES})$`, 'i');

const URL_RE = /\b(?:https?|file|ssh):\/\/\S+/gi;
const LOG_LINE_RE = new RegExp([
  '^\\s*at\\s+(?:\\S+\\s*\\(.*:\\d+:\\d+\\)|.*:\\d+:\\d+)',
  '^\\s*\\[?\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}',
  '^\\s*\\[(?:INFO|DEBUG|WARN|WARNING|ERROR|TRACE|LOG)\\]\\b',
  '^\\s*(?:npm\\s+(?:WARN|ERR!|notice)|node:internal\\/)',
  '^\\s*(?:0x)?[0-9a-f]{24,}\\s*$',
  '^\\s*\\^+\\s*$',
].join('|'), 'i');
const MEANINGFUL_CHAR_RE = /[\p{L}\p{N}]/u;

function parseMeta(row) {
  if (!row) return {};
  if (row.metadata && typeof row.metadata === 'object') return row.metadata;
  if (typeof row.metadata_json !== 'string' || !row.metadata_json) return {};
  try {
    const parsed = JSON.parse(row.metadata_json);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function normalizeWhitespace(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function charLength(text) {
  return [...normalizeWhitespace(text)].length;
}

function isVerbatimSubstring(quote, sourceBody) {
  const normQuote = normalizeWhitespace(quote);
  const normSource = normalizeWhitespace(sourceBody);
  return Boolean(normQuote && normSource && normSource.includes(normQuote));
}

function quoteHash(quote) {
  return createHash('sha256').update(normalizeWhitespace(quote)).digest('hex').slice(0, 24);
}

function stripUrlsAndLogs(text) {
  const lines = String(text ?? '').replace(URL_RE, ' ').split(/\r?\n/);
  const kept = lines.filter(line => {
    const trimmed = line.trim();
    return trimmed && !LOG_LINE_RE.test(trimmed);
  });
  return normalizeWhitespace(kept.join(' '));
}

function isInternalNotice(row) {
  if (!row || typeof row !== 'object') return true;
  if (row.kind === 'system_notice') return true;
  const meta = parseMeta(row);
  if (meta.internalKind != null) return true;
  if (meta.suppressedNoChange === 1 || meta.suppressedNoChange === true) return true;
  if (row.kind === 'decision' && meta.memoryFeedback?.action === 'retract_extraction') return true;
  if (row.kind === 'session_input' && row.turn_id == null && CLAUDE_UNPAIRED_QUEUE_RE.test(row.id || '')) return true;
  const body = String(row.body ?? '');
  if (INTERNAL_LEGACY_PREFIXES.some(prefix => body.startsWith(prefix))) return true;
  return AGENTRIX_NOTICE_RE.test(body) || PASTED_INTERNAL_RE.test(body);
}

function isDecisionPrompt(reply) {
  const body = typeof reply === 'string' ? reply : reply?.body;
  const trimmed = String(body ?? '').trim();
  if (!trimmed) return false;
  if (DECISION_PROMPT_RE.test(trimmed) || TRAILING_QUESTION_RE.test(trimmed)) return true;
  const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.slice(-3).some(line => TRAILING_QUESTION_RE.test(line));
}

function isChitchatOrProgress(text) {
  const cleaned = normalizeWhitespace(text).replace(/^[，,。.!！?？~～…\s]+|[，,。.!！?？~～…\s]+$/g, '');
  if (!cleaned) return true;
  return [...cleaned].length <= 16 && CHITCHAT_OR_PROGRESS_RE.test(cleaned);
}

function filterOwnerTurn(row, context = {}) {
  if (!row || typeof row !== 'object') return { keep: false, reason: 'empty' };
  const body = String(row.body ?? '').trim();
  if (!body) return { keep: false, reason: 'empty' };
  if (context.isSuperseded) return { keep: false, reason: 'superseded' };
  if (context.alreadyExtracted) return { keep: false, reason: 'already_extracted' };
  if (isInternalNotice(row)) return { keep: false, reason: 'internal_notice' };
  if (!OWNER_CANDIDATE_KINDS.has(row.kind)) return { keep: false, reason: 'non_owner_kind' };

  if (row.kind === 'owner_stop' || row.kind === 'owner_intervention') {
    return { keep: true, reason: 'stop_or_intervention', hasDecisionContext: isDecisionPrompt(context.previousOrchestratorReply) };
  }
  const hasDecisionContext = isDecisionPrompt(context.previousOrchestratorReply);
  if (hasDecisionContext) {
    return { keep: true, reason: 'reply_to_question', hasDecisionContext: true };
  }
  if (SLASH_STATUS_RE.test(body)) return { keep: false, reason: 'slash_command' };
  if (DIRECTIVE_KEYWORD_RE.test(body)) return { keep: true, reason: 'directive_keyword', hasDecisionContext: false };

  const stripped = stripUrlsAndLogs(body);
  if (!MEANINGFUL_CHAR_RE.test(stripped)) return { keep: false, reason: 'url_or_log_only' };
  if ([...stripped].length > 20) return { keep: true, reason: 'substantive_length', hasDecisionContext: false };
  if (isChitchatOrProgress(stripped)) return { keep: false, reason: 'chitchat_or_progress' };
  return { keep: true, reason: 'short_non_noise', hasDecisionContext: false };
}

function substantiveFindings(findingsJson) {
  return parseJsonArray(findingsJson).filter(item => {
    const text = normalizeWhitespace(typeof item === 'string' ? item : JSON.stringify(item ?? ''));
    return [...text].length >= 4 && !TRIVIAL_FINDING_RE.test(text);
  });
}

function filterRoleRun(run, context = {}) {
  if (!run || typeof run !== 'object') return { keep: false, priority: 0, reason: 'empty' };
  if (context.alreadyExtracted) return { keep: false, priority: 0, reason: 'already_extracted' };
  if (run.ended_at == null) return { keep: false, priority: 0, reason: 'still_running' };

  const findings = substantiveFindings(run.findings_json);
  const unverified = parseJsonArray(run.unverified_json).filter(item => normalizeWhitespace(item).length > 0);
  const strippedAnswer = stripUrlsAndLogs(run.answer_text);
  const hasAnswer = MEANINGFUL_CHAR_RE.test(strippedAnswer);

  if (!findings.length && !unverified.length && !hasAnswer) {
    return { keep: false, priority: 0, reason: 'empty' };
  }
  if (ABORTED_END_REASONS.has(run.end_reason) && !findings.length && !hasAnswer) {
    return { keep: false, priority: 0, reason: 'aborted_without_output' };
  }
  if (run.small && !findings.length) {
    return { keep: false, priority: 0, reason: 'small_without_findings' };
  }

  const priority = findings.length && unverified.length ? 3
    : findings.length || unverified.length ? 2 : 1;
  const reason = findings.length ? 'has_findings' : unverified.length ? 'has_unverified' : 'has_answer';
  return { keep: true, priority, reason, findingsCount: findings.length, unverifiedCount: unverified.length };
}

function findPrecedingOrchestratorReply(db, row) {
  const sessionClause = row.provider_session_id != null ? 'provider_session_id=?' : 'provider_session_id IS NULL';
  const params = row.provider_session_id != null
    ? [row.provider_session_id, row.occurred_at ?? 0, row.seq]
    : [row.occurred_at ?? 0, row.seq];
  const recent = rowStatement(db, `
    SELECT id, seq, kind, speaker_kind, body, metadata_json, occurred_at, turn_id
    FROM timeline
    WHERE ${sessionClause}
      AND kind IN ('orchestrator_reply','owner_ask','owner_intervention','owner_stop','owner_acceptance','session_input')
      AND (COALESCE(occurred_at, 0), seq) < (?, ?)
      AND NOT EXISTS (SELECT 1 FROM timeline newer WHERE newer.supersedes_id=timeline.id)
    ORDER BY COALESCE(occurred_at, 0) DESC, seq DESC
    LIMIT 8
  `).all(...params);
  for (const prior of recent) {
    if (isInternalNotice(prior)) continue;
    return prior.kind === 'orchestrator_reply' && String(prior.body ?? '').trim() ? prior : null;
  }
  return null;
}

// notBefore: the earliest time a candidate may come from; older rows after the cursor are not scanned.
function selectOwnerCandidates(db, { limit = 18, sinceSeq = 0, notBefore = null, excludeIds = null } = {}) {
  const rows = rowStatement(db, `
    SELECT t.id, t.seq, t.kind, t.speaker_kind, t.speaker_seat, t.speaker_agent, t.provider_session_id,
      t.turn_id, t.task_id, t.run_id, t.title, t.body, t.files_json, t.metadata_json, t.provenance, t.occurred_at
    FROM timeline t
    WHERE t.seq > ? AND coalesce(t.occurred_at, t.recorded_at) >= ?
      AND NOT EXISTS (SELECT 1 FROM timeline newer WHERE newer.supersedes_id=t.id)
    ORDER BY t.seq ASC
  `).all(sinceSeq, notBefore ?? Number.MIN_SAFE_INTEGER);

  const extracted = new Set(
    rowStatement(db, "SELECT source_id FROM memory_extraction_sources WHERE source_type='timeline' AND role='primary'")
      .all().map(item => item.source_id),
  );
  const candidates = [];
  const skipped = {};
  let scannedCount = 0;
  let lastScannedSeq = sinceSeq;

  for (const row of rows) {
    if (candidates.length >= limit) break;
    scannedCount++;
    lastScannedSeq = row.seq;
    const alreadyExtracted = extracted.has(row.id) || Boolean(excludeIds?.has(row.id));
    const previousOrchestratorReply = !alreadyExtracted && OWNER_CANDIDATE_KINDS.has(row.kind)
      ? findPrecedingOrchestratorReply(db, row) : null;
    const verdict = filterOwnerTurn(row, { alreadyExtracted, previousOrchestratorReply });
    if (!verdict.keep) {
      skipped[verdict.reason] = (skipped[verdict.reason] || 0) + 1;
      continue;
    }
    candidates.push({ row, previousOrchestratorReply, filter: verdict });
  }
  return { candidates, skipped, scannedCount, lastScannedSeq };
}

function selectRoleCandidates(db, { limit = 12, excludeIds = null, notBefore = null } = {}) {
  const rows = rowStatement(db, `
    SELECT r.id, r.task_id, r.seat, r.role_type, r.agent, r.observed_model, r.small,
      r.allow_globs_json, r.answer_text, r.findings_json, r.unverified_json, r.end_reason,
      r.started_at, r.ended_at, t.title AS task_title, t.status AS task_status
    FROM runs r
    LEFT JOIN tasks t ON t.id=r.task_id
    WHERE r.ended_at IS NOT NULL AND r.ended_at >= ?
    ORDER BY r.ended_at ASC, r.rowid ASC
  `).all(notBefore ?? Number.MIN_SAFE_INTEGER);

  const extracted = new Set(
    rowStatement(db, "SELECT source_id FROM memory_extraction_sources WHERE source_type='run' AND role='primary'")
      .all().map(item => item.source_id),
  );
  const kept = [];
  const skipped = {};
  for (const run of rows) {
    const alreadyExtracted = extracted.has(run.id) || Boolean(excludeIds?.has(run.id));
    const verdict = filterRoleRun(run, { alreadyExtracted });
    if (!verdict.keep) {
      skipped[verdict.reason] = (skipped[verdict.reason] || 0) + 1;
      continue;
    }
    kept.push({ run, filter: verdict });
  }
  kept.sort((a, b) => b.filter.priority - a.filter.priority || (a.run.ended_at ?? 0) - (b.run.ended_at ?? 0));
  return { candidates: kept.slice(0, limit), skipped, scannedCount: rows.length };
}

module.exports = {
  OWNER_PROVEN_KINDS,
  OWNER_CANDIDATE_KINDS,
  ABORTED_END_REASONS,
  charLength,
  filterOwnerTurn,
  filterRoleRun,
  findPrecedingOrchestratorReply,
  isChitchatOrProgress,
  isDecisionPrompt,
  isInternalNotice,
  isVerbatimSubstring,
  normalizeWhitespace,
  parseJsonArray,
  parseMeta,
  quoteHash,
  selectOwnerCandidates,
  selectRoleCandidates,
  stripUrlsAndLogs,
};
