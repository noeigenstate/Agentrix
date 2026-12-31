const { TASK_KINDS } = require('../dashboard/records-routing.cjs');
const { workerOf } = require('../cli-adapters/workers.cjs');
const { scrubText } = require('../../shared/privacy-scrub.cjs');
const { createHash, createHmac, timingSafeEqual } = require('node:crypto');
const { homedir, userInfo } = require('node:os');
const path = require('node:path');
const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const REFUSAL_LIMIT = 20, STEP_LIMIT = 50, STEP_ITEMS_LIMIT = 20, STEP_COUNT_LIMIT = 50;
const STEP_PHASE = Object.freeze({
  read: 'learn', search: 'learn', list: 'learn', web: 'research', edit: 'edit',
  run: 'command', check: 'check', look: 'look', say: null, report: 'report', tool: 'command',
});
const line = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value);
const nullableLine = (value, limit) => value === null || line(value, limit);
const stepText = (value, limit) => typeof value === 'string' && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value);
const nullableCount = value => value === null || Number.isSafeInteger(value) && value >= 0;
const number = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const SEAT_REPLICA_PATTERN = /^([a-z][a-z0-9-]{0,31}(?:\/[a-z][a-z0-9-]{0,23})?)(?:#([2-9]))?$/;
const validSeat = value => typeof value === 'string' && SEAT_REPLICA_PATTERN.test(value);
const routing = value => line(value?.model, 160) && (value.effort === null || line(value.effort, 32))
  && (value.fast === null || typeof value.fast === 'boolean' || value.fast === 'ultrafast');
const totals = event => Number.isSafeInteger(event.outputTokens) && event.outputTokens >= 0 && number(event.activeMs);
const optionalCount = value => value == null || Number.isSafeInteger(value) && value >= 0;
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const percent = value => value === null || Number.isFinite(value) && value >= 0 && value <= 100;
// An observation time: never later than a minute past this clock.
const observed = value => number(value) && value <= Date.now() + 60000;
const NOTICES = ['credits_required', 'spend_limit', 'rate_limited'];
const RATE_LIMIT_REACHED_TYPES = new Set([
  'rate_limit_reached', 'workspace_owner_credits_depleted', 'workspace_member_credits_depleted',
  'workspace_owner_usage_limit_reached', 'workspace_member_usage_limit_reached',
]);
// How a run can end. 'no-result' is a clean exit without the role's handback (finish_role), a failure.
const END_REASONS = Object.freeze(['exit', 'no-result', 'killed', 'capacity', 'error', 'unconfirmed', 'scope', 'permission', 'restart-interrupted']);
// What became of a role's work, from how its run ended, so the lead can tell without a second call. Only a clean exit
// means the role handed back.
// A stop's source: the lead, the owner, or (SSH) the connection the run's worker went away with (remote-worker.py hang_up).
const STOP_SOURCES = Object.freeze(['lead', 'owner', 'connection']);
const ROLE_OUTCOMES = Object.freeze(['handed back', 'not handed back (failure)', 'stopped by the lead', 'stopped by the owner',
  'stopped because the SSH connection went away', 'stopped', 'failed', 'handed back, a step needs a decision']);
// A role that handed back and left a refused step open ends with the reason permission, as one refused without a result does.
// Its saved result tells them apart; an SSH end names no source and carries an answer only when the role gave one.
const leftOpenStep = ({ reason, source, answer, needsApproval }) => reason === 'permission'
  && (source === undefined ? !!answer?.trim() : source === 'finish-role' && needsApproval?.length > 0);
function roleOutcome(end) {
  const { reason, stoppedBy } = end;
  if (reason === 'exit') return ROLE_OUTCOMES[0];
  if (reason === 'no-result') return ROLE_OUTCOMES[1];
  if (reason === 'killed') return stoppedBy === 'connection' ? ROLE_OUTCOMES[4] : ['lead', 'owner'].includes(stoppedBy) ? `stopped by the ${stoppedBy}` : 'stopped';
  return leftOpenStep(end) ? ROLE_OUTCOMES[7] : 'failed';
}
const dispatchDirectory = bootstrapFile => path.join(path.dirname(bootstrapFile), 'dispatch-outbox', path.basename(bootstrapFile));
const dispatchKeyId = key => createHash('sha256').update(key).digest('hex');
// Sort object keys so JSON encoding and field order never change a signed fact. Credentials travel only on the pipe.
function signedBytes(frame) {
  const { mac, sessionKey, sequence, ...body } = frame;
  return JSON.stringify(body, (_key, value) => object(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value);
}
function dispatchFrame(event, { projectId, sessionKey, seq }) {
  const { mac, sessionKey: ignored, ...body } = event;
  // A signed frame belongs to a run's sequence. The room entry keeps its own ID.
  if (body.type === 'room-message' && body.messageId === undefined) {
    body.messageId = body.id;
    body.id = body.runId;
  }
  const frame = { ...body, projectId, version: 1, seq, keyId: dispatchKeyId(sessionKey) };
  frame.mac = createHmac('sha256', sessionKey).update(signedBytes(frame)).digest('hex');
  return frame;
}
function verifyDispatchFrame(frame, key) {
  if (!key || frame?.version !== 1 || !uuid(frame.id) || !line(frame.projectId, 200) || !Number.isSafeInteger(frame.seq) || frame.seq < 1
    || frame.keyId !== dispatchKeyId(key) || typeof frame.mac !== 'string' || !/^[a-f\d]{64}$/.test(frame.mac)
    || Buffer.byteLength(JSON.stringify(frame)) > 16384) return false;
  return timingSafeEqual(Buffer.from(frame.mac, 'hex'), createHmac('sha256', key).update(signedBytes(frame)).digest());
}

// A role's reply to the owner is the only room message: roles do not talk to each other.
function roomMessageOf(event) {
  if (event?.type !== 'room-message') return null;
  const { type, id: wireId, messageId, runId, at, kind, from, to, replyTo, text } = event;
  const id = messageId ?? wireId;
  if (!uuid(id) || (messageId !== undefined && wireId !== runId) || !uuid(runId) || from?.runId !== runId || !validSeat(from.seat)
    || kind !== 'owner-reply' || to?.kind !== 'owner' || !uuid(replyTo)
    || !Number.isSafeInteger(at) || at < 0 || typeof text !== 'string' || !text.trim() || text.length > 3800
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return null;
  return { type, id, runId, at, kind, from: { runId, seat: from.seat }, to: { kind: 'owner' }, replyTo, text,
    ...(event.recorded === true && { recorded: true }) };
}

// A quota window as the worker's app-server merged it (mergeLimits); undefined when it is not one.
function quotaWindow(value) {
  if (value === null) return null;
  if (!object(value) || !percent(value.usedPercent) || !optionalCount(value.windowDurationMins) || !optionalCount(value.resetsAtMs)) return undefined;
  return { usedPercent: value.usedPercent, windowDurationMins: value.windowDurationMins ?? null, resetsAtMs: value.resetsAtMs ?? null };
}
const validNotice = notice => notice == null
  || object(notice) && NOTICES.includes(notice.code) && optionalCount(notice.resetsAtMs) && line(notice.message, 200);
function quotaCredits(value) {
  if (value === null) return null;
  if (!object(value) || typeof value.hasCredits !== 'boolean' && typeof value.unlimited !== 'boolean') return undefined;
  let balance = null;
  if (value.balance !== null && value.balance !== undefined) {
    if (typeof value.balance !== 'string' || value.balance.length > 64) return undefined;
    const trimmed = value.balance.trim();
    if (!trimmed || !Number.isFinite(Number(trimmed))) return undefined;
    balance = trimmed;
  }
  return { hasCredits: value.hasCredits === true, unlimited: value.unlimited === true, balance };
}
function quota(value) {
  if (!object(value) || !['ready', 'unavailable'].includes(value.state) || !observed(value.observedAtMs) || !object(value.limitsById)) return undefined;
  const buckets = Object.entries(value.limitsById), limitsById = {};
  if (buckets.length > 8) return undefined;
  for (const [id, bucket] of buckets) {
    if (!/^[\w.-]{1,64}$/.test(id) || !object(bucket)) return undefined;
    limitsById[id] = {};
    for (const name of ['primary', 'secondary']) if (name in bucket) {
      const parsed = quotaWindow(bucket[name]);
      if (parsed === undefined) return undefined;
      limitsById[id][name] = parsed;
    }
  }
  const { resetCredits: resets, credits: rawCredits, spendControlReached, rateLimitReachedType, notice, ordinaryUsageAllowed, providerStatus } = value;
  if (!(resets === null || object(resets) && optionalCount(resets.availableCount))) return undefined;
  const credits = rawCredits === undefined ? undefined : quotaCredits(rawCredits);
  if (rawCredits !== undefined && credits === undefined) return undefined;
  if (!(spendControlReached === undefined || spendControlReached === null || typeof spendControlReached === 'boolean')) return undefined;
  if (!(rateLimitReachedType === undefined || rateLimitReachedType === null || RATE_LIMIT_REACHED_TYPES.has(rateLimitReachedType))) return undefined;
  if (!(ordinaryUsageAllowed === null || typeof ordinaryUsageAllowed === 'boolean')) return undefined;
  if (!(providerStatus === undefined || providerStatus === 'rejected') || !validNotice(notice)) return undefined;
  return { state: value.state, observedAtMs: value.observedAtMs, limitsById, ordinaryUsageAllowed,
    resetCredits: resets && { availableCount: resets.availableCount ?? null },
    ...(credits !== undefined ? { credits } : {}),
    ...(spendControlReached !== undefined ? { spendControlReached } : {}),
    ...(rateLimitReachedType !== undefined ? { rateLimitReachedType } : {}),
    ...(providerStatus ? { providerStatus } : {}),
    ...(notice ? { notice: { code: notice.code, resetsAtMs: notice.resetsAtMs ?? null, message: notice.message } } : {}) };
}

// A dispatched Codex worker's account and quota as its own app-server read them, rebuilt from known fields only, as the
// limits payload an account read gives (subscriptionLimits). The account's name was made with main's key (a local
// helper receives it at control registration), so it is used as given; the connection goes with the payload as
// host-only evidence. null when the report is not one.
function dispatchAccount(event) {
  const { connection: reported, limits: read } = event;
  if (!object(reported) || !['api', 'subscription', 'none', 'unknown'].includes(reported.kind)) return null;
  if (!(reported.observedAt === null || observed(reported.observedAt))) return null;
  if (!(reported.scopeId === undefined || typeof reported.scopeId === 'string' && /^[a-f\d]{64}$/.test(reported.scopeId))) return null;
  const limits = read === null ? null : quota(read), named = reported.kind !== 'unknown';
  if (limits === undefined) return null;
  const connection = { kind: reported.kind, active: false, source: 'codex-app-server account/read', observedAt: named ? reported.observedAt : null,
    ...(named && reported.scopeId ? { scopeId: reported.scopeId } : {}) };
  const observedAtMs = limits?.observedAtMs ?? connection.observedAt;
  if (observedAtMs === null) return null;
  const payload = { state: 'unavailable', limitsById: {}, resetCredits: null, ordinaryUsageAllowed: null, ...limits,
    scopeId: connection.scopeId ? `codex-dispatch:${connection.scopeId}` : 'codex-dispatch', accountScopeId: connection.scopeId || null,
    billingRoute: 'subscription', observedAtMs, source: 'codex-app-server' };
  return Object.defineProperty(payload, 'accountConnection', { value: connection });
}
const envelope = event => !!event && uuid(event.id) && Buffer.byteLength(JSON.stringify(event)) <= 16384;

const isDispatchAgent = agent => !!workerOf(agent);

function validDispatch(event) {
  if (!envelope(event)) return false;
  if (event.type === 'room-message') return event.id === event.runId && uuid(event.messageId) && !!roomMessageOf(event);
  if (event.type === 'dispatch-declared') return isDispatchAgent(event.agent) && ['执行', '调查', '审查', '圆桌'].includes(event.role)
    && line(event.title, 1024) && line(event.cwd, 4096) && line(event.worktree, 4096) && routing(event.requested)
    && (event.expected == null || routing(event.expected) && event.expected.effort !== null && event.expected.fast !== null)
    && Number.isSafeInteger(event.helperPid) && event.helperPid > 0 && ['dispatch', 'intercepted'].includes(event.source)
    && (event.parentId == null) && (event.leadMode == null || ['native', 'terminal', 'codex', 'native-independent'].includes(event.leadMode))
    && (event.resumed == null || typeof event.resumed === 'boolean') && number(event.at)
    && (event.kind == null || TASK_KINDS.includes(event.kind)) && (event.seat == null || validSeat(event.seat))
    && (event.meeting == null || typeof event.meeting === 'string' && /^[\w.-]{1,64}$/.test(event.meeting))
    && (event.readOnly == null || typeof event.readOnly === 'boolean') && (event.allowDigest == null || /^[a-f\d]{64}$/.test(event.allowDigest))
    && (event.toOwner == null || event.toOwner === true);
  if (event.type === 'dispatch-notice') return number(event.at) && (event.controlFailure === null
    || line(event.controlFailure, 160) && /^[\w.-]+\/[\w.-]+$/.test(event.controlFailure));
  if (event.type === 'dispatch-rate') return totals(event) && event.activeMs > 0;
  if (event.type === 'dispatch-input') return line(event.sessionId, 160) && line(event.entryId, 200)
    && event.entryId.startsWith('u:') && (event.inputId == null || line(event.inputId, 160)) && ['owner', 'planner'].includes(event.origin)
    && (event.ownerMessageIds == null || Array.isArray(event.ownerMessageIds) && event.ownerMessageIds.length <= 32 && event.ownerMessageIds.every(uuid));
  if (event.type === 'dispatch-receipt') return typeof event.messageId === 'string' && /^[\w-]{1,160}$/.test(event.messageId)
    && ['queued', 'delivered', 'consumed', 'rejected', 'unknown'].includes(event.status)
    && (event.at === undefined || Number.isSafeInteger(event.at) && event.at >= 0)
    && (event.reason === undefined || line(event.reason, 160));
  if (event.type === 'dispatch-account') return !!dispatchAccount(event);
  if (event.type === 'dispatch-steps') {
    if (!number(event.at) || !Array.isArray(event.steps) || event.steps.length > STEP_LIMIT) return false;
    const ids = new Set(event.steps.map(step => step?.id));
    if (ids.size !== event.steps.length || !event.steps.every(validStep)) return false;
    return validRemovedSteps(event.removed, ids) && (event.steps.length > 0 || (event.removed?.length ?? 0) > 0);
  }
  if (!routing(event)) return false;
  if (event.type === 'dispatch-routing') return true;
  if (event.type === 'dispatch-start') return isDispatchAgent(event.agent) && ['执行', '调查', '审查', '圆桌'].includes(event.role) &&
    line(event.title, 1024) && ['cwd', 'brief', 'out'].every(key => line(event[key], 4096)) &&
    (event.seat == null || validSeat(event.seat)) && (event.log == null || line(event.log, 4100) && event.log === `${event.out}.log`) &&
    (event.unconfirmed === undefined || typeof event.unconfirmed === 'boolean') &&
    (line(event.sessionId, 160) || event.unconfirmed === true && event.sessionId === null) &&
    number(event.startedAt) && (event.declared === undefined || routing(event.declared)) && (event.requestedModel == null || line(event.requestedModel, 160)) &&
    (event.kind == null || TASK_KINDS.includes(event.kind)) &&
    (event.taskId == null || uuid(event.taskId)) &&
    (event.meeting == null || typeof event.meeting === 'string' && /^[\w.-]{1,64}$/.test(event.meeting)) &&
    (event.skipMeeting == null || line(event.skipMeeting, 1024));
  return event.type === 'dispatch-end' && END_REASONS.includes(event.reason) &&
    (event.needsDecision === undefined || typeof event.needsDecision === 'boolean') &&
    (event.mentionsOwner === undefined || typeof event.mentionsOwner === 'boolean') &&
    (event.answer === undefined || typeof event.answer === 'string' && event.answer.length <= 3800 && !event.answer.includes('\0')) &&
    (event.ownerMentionExcerpt === undefined || typeof event.ownerMentionExcerpt === 'string' && event.ownerMentionExcerpt.length <= 300 && !/[\0\r\n]/.test(event.ownerMentionExcerpt)) &&
    (event.refused === undefined || validRefusals(event.refused)) &&
    (event.refusal === undefined || event.reason === 'permission' && validRefusalReason(event.refusal)) &&
    (event.checks === undefined || validChecks(event.checks)) &&
    (event.treeStopFailure === undefined || event.reason === 'killed' && line(event.treeStopFailure, 160)) &&
    (event.stoppedBy === undefined || event.reason === 'killed' && STOP_SOURCES.includes(event.stoppedBy)) &&
    (event.detail === undefined || line(event.detail, 300)) &&
    (event.outOfScope === undefined || Array.isArray(event.outOfScope) && event.outOfScope.length <= 50 && event.outOfScope.every(file => line(file, 4096))) &&
    (event.exitCode === null || Number.isSafeInteger(event.exitCode) && Math.abs(event.exitCode) <= 0xffffffff) && number(event.endedAt) &&
    (event.outputTokens === null || Number.isSafeInteger(event.outputTokens) && event.outputTokens >= 0) &&
    (event.activeMs === null || number(event.activeMs)) && optionalCount(event.inputTokens) && optionalCount(event.cachedTokens) && optionalCount(event.totalOutputTokens) &&
    (event.filesChanged === undefined || Array.isArray(event.filesChanged) && event.filesChanged.length <= 50
      && event.filesChanged.every(file => line(file, 4096))) && optionalCount(event.filesChangedCount) &&
    optionalCount(event.outOfScopeCount) && (event.reportedCostUsd == null || number(event.reportedCostUsd)) &&
    (event.verdict === undefined || ['ok', 'mismatch', 'unverified'].includes(event.verdict));
}

const validRefusalReason = value => typeof value === 'string' && (value === 'needs approval' || /^[a-z_]{1,40}$/.test(value));
const validRefusal = entry => line(entry?.action, 160) && validRefusalReason(entry.reason) && Object.keys(entry).length === 2;
const validRefusals = value => Array.isArray(value) && value.length <= REFUSAL_LIMIT && value.every(validRefusal);
// The role's own checks by result (finish_role verification), as the dashboard records them.
const validChecks = value => object(value) && Object.keys(value).sort().join() === 'failed,passed,skipped'
  && Object.values(value).every(count => Number.isSafeInteger(count) && count >= 0);
// atEnd: the end of the run cut the check off (run-steps.mjs cutAtEnd).
function validStepCheck({ check, status }) {
  if (!object(check)) return false;
  const atEnd = Object.hasOwn(check, 'atEnd');
  return Object.keys(check).length === 3 + Number(atEnd) && (!atEnd || check.atEnd === true && status === 'interrupted')
    && stepText(check.key, 240) && nullableCount(check.passed) && nullableCount(check.failed);
}

const stepPrivacy = (() => {
  try { const user = userInfo(); return { homes: [user.homedir], users: [user.username] }; }
  catch { return { homes: [homedir()] }; }
})();
const safeMemoryLine = (value, limit) => line(value, limit * 2) && [...value].length <= limit && value.trim() !== ''
  && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) && scrubText(value, stepPrivacy).text === value;
function validStepMemory(step) {
  const value = step.memory;
  if (step.act !== 'tool' || !object(value)) return false;
  const keys = Object.keys(value).length;
  if (value.call === 'recall') return keys === 2 && safeMemoryLine(value.key, 80);
  return value.call === 'remember' && keys === 4 && typeof value.updated === 'boolean'
    && safeMemoryLine(value.key, 80) && safeMemoryLine(value.summary, 240);
}

const COMMAND_STEP_ACTS = new Set(['read', 'search', 'list', 'web', 'edit', 'run', 'check']);
const validStepCommandAt = step => step.status === 'running' && COMMAND_STEP_ACTS.has(step.act)
  && number(step.at) && number(step.commandAt) && step.commandAt >= step.at;

function validStep(step) {
  if (!object(step) || !line(step.id, 200) || !number(step.at)) return false;
  const memory = Object.hasOwn(step, 'memory'), commandAt = Object.hasOwn(step, 'commandAt');
  if (Object.keys(step).length !== 13 + Number(memory) + Number(commandAt)) return false;
  if (memory && !validStepMemory(step) || commandAt && !validStepCommandAt(step)) return false;
  if (!Object.hasOwn(STEP_PHASE, step.act) || step.phase !== STEP_PHASE[step.act]) return false;
  const statuses = step.act === 'run' || step.act === 'check' ? ['running', 'ok', 'failed', 'interrupted', 'done'] : ['running', 'done', 'failed', 'interrupted'];
  if (!statuses.includes(step.status)) return false;
  if (step.status === 'running' ? step.endedAt !== null : !number(step.endedAt) || step.endedAt < step.at) return false;
  if (!Number.isSafeInteger(step.count) || step.count < 1 || step.count > STEP_COUNT_LIMIT) return false;
  if (!nullableLine(step.area, 240) || !nullableLine(step.phrase, 240) || !nullableLine(step.said, 240) || !nullableLine(step.detail, 240)) return false;
  if (step.act === 'check' ? !validStepCheck(step) : step.check !== null) return false;
  return Array.isArray(step.items) && step.items.length <= STEP_ITEMS_LIMIT && step.items.every(item => line(item, 240));
}

// The fields main can do without. A signed event whose optional field fails its check is admitted without that field:
// the field is not trusted, and one bad value never costs the event or the run's later events.
const OPTIONAL_FIELDS = Object.freeze({
  'dispatch-declared': ['expected', 'leadMode', 'resumed', 'kind', 'seat', 'meeting', 'readOnly', 'allowDigest', 'toOwner'],
  'dispatch-start': ['seat', 'log', 'declared', 'requestedModel', 'kind', 'taskId', 'meeting', 'skipMeeting'],
  'dispatch-end': ['needsDecision', 'mentionsOwner', 'ownerMentionExcerpt', 'answer', 'refused', 'refusal', 'checks', 'treeStopFailure', 'stoppedBy',
    'detail', 'outOfScope', 'inputTokens', 'cachedTokens', 'totalOutputTokens', 'filesChanged', 'filesChangedCount', 'outOfScopeCount',
    'reportedCostUsd', 'verdict'],
});
// A run's end always reaches the lead: an end whose own required field fails its check keeps a stand-in for that field.
const END_STAND_IN = Object.freeze({ reason: 'error', model: 'unreported', effort: null, fast: null, exitCode: null, outputTokens: null, activeMs: null });

// The event as main admits it and the fields it dropped or replaced; null when a required field fails and the event
// cannot be admitted at all. The signature is checked before this and stays strict.
function admitDispatch(event) {
  if (validDispatch(event)) return { event, dropped: [] };
  if (event?.type === 'dispatch-steps') return admitStepBatch(event);
  const optional = OPTIONAL_FIELDS[event?.type];
  if (!optional) return null;
  const standIn = event.type === 'dispatch-end' ? { ...END_STAND_IN, endedAt: Date.now() } : {};
  let admitted = { ...Object.fromEntries(Object.entries(event).filter(([key]) => !optional.includes(key))), ...standIn };
  if (!validDispatch(admitted)) return null;
  const dropped = [];
  for (const key of [...Object.keys(standIn), ...optional]) {
    if (!Object.hasOwn(event, key)) continue;
    const trial = { ...admitted, [key]: event[key] };
    if (validDispatch(trial)) admitted = trial; else dropped.push(key);
  }
  return { event: admitted, dropped };
}

const validRemovedSteps = (removed, stepIds) => removed === undefined
  || Array.isArray(removed) && removed.length <= STEP_LIMIT && new Set(removed).size === removed.length
    && removed.every(id => line(id, 200) && !stepIds.has(id));

function admitStepBatch(event) {
  if (!envelope(event) || !Array.isArray(event.steps) || event.steps.length > STEP_LIMIT) return null;
  const dropped = [];
  const steps = event.steps.map((step, index) => {
    if (!object(step)) return step;
    let next = step;
    for (const [key, ok] of [['memory', validStepMemory], ['commandAt', validStepCommandAt]]) {
      if (!Object.hasOwn(next, key) || ok(next)) continue;
      const { [key]: _invalid, ...rest } = next;
      next = rest;
      dropped.push(`steps.${index}.${key}`);
    }
    return next;
  });
  const ids = new Set(steps.map(step => step?.id));
  let admitted = { ...event, steps };
  if (Object.hasOwn(event, 'removed') && !validRemovedSteps(event.removed, ids)) {
    const kept = [], seen = new Set(), bad = [];
    if (Array.isArray(event.removed)) event.removed.forEach((id, index) => {
      if (kept.length < STEP_LIMIT && line(id, 200) && !ids.has(id) && !seen.has(id)) { seen.add(id); kept.push(id); }
      else bad.push(`removed.${index}`);
    });
    if (kept.length) { admitted = { ...admitted, removed: kept }; dropped.push(...bad); }
    else { delete admitted.removed; dropped.push('removed'); }
  }
  return dropped.length && validDispatch(admitted) ? { event: admitted, dropped } : null;
}

// calls: the session's called models (AgentCalls), present whether or not an agent runs in that terminal.
// observe: handles a Codex call's account report (dispatch-account) or a running call's steps (dispatch-steps).
function acceptDispatch(session, event, calls, observe, admissionKey = session?.sessionKey) {
  if (!session || event.sessionKey !== admissionKey || event.projectId !== session.terminalId) return false;
  if (event.type === 'dispatch-account') {
    const call = envelope(event) && calls?.byId(`dispatch:${event.id}`), payload = call?.sourceAgent === 'codex' && !call.done && dispatchAccount(event);
    return !!payload && (observe?.(payload) || false);
  }
  if (event.type === 'dispatch-steps') {
    const admitted = admitDispatch(event);
    if (!admitted) return false;
    const call = calls?.byId(`dispatch:${event.id}`);
    return !!call?.dispatch && !call.done && (observe?.(admitted.event.steps, call, admitted.event) || false);
  }
  if (!validDispatch(event)) return false;
  const agent = isDispatchAgent(session.agent) ? session.agent : null;
  const model = session.nativeStructured ? session.nativeObservedModel : session.usage?.rates?.model;
  const planner = { kind: 'planner', agent, model: line(model, 160) && model !== '<synthetic>' ? model : null };
  return calls?.dispatch(['dispatch-declared', 'dispatch-start'].includes(event.type) ? { ...event, planner } : event) || false;
}

const fields = (required, optional = '') => Object.freeze({
  required: Object.freeze(required.split(' ')),
  optional: Object.freeze(optional ? optional.split(' ') : []),
});
const dispatchFields = (required = '', optional) => fields(`v type id at${required && ' ' + required}`, optional);
const shellFields = optional => fields('v type projectId sessionKey sequence', `sentAt ${optional}`);
const fileFields = (required = '', optional, version = 1) => Object.freeze({ ...fields(`format version${required && ' ' + required}`, optional), version });

// Field names for the unsigned channels. Signed frames retain their own admission and version checks above.
const WIRE_FIELDS = Object.freeze({
  dispatch: Object.freeze({
    'dispatch.started': dispatchFields('agent model effort fast routing pid session', 'fallback autoAllowedTests autoTestsSkipped effective modelSource taskId'),
    'dispatch.waiting': dispatchFields('kind message', 'reason freePercent'),
    'dispatch.start-failed': dispatchFields('code message', 'exitCode exitSignal helperLogTail'),
    'dispatch.ended': dispatchFields('agent model effort fast exitCode reason rate scope refused needsDecision result routing',
      'interventions stops treeStopFailure warnings fallback stoppedBy detail audit'),
    'dispatch.running': dispatchFields('seconds lastActivityAt', 'waiting'),
    'dispatch.unknown-run': dispatchFields(),
    'dispatch.detached': dispatchFields(),
    'dispatch.intervention': dispatchFields('messageId status', 'reason'),
    'dispatch.transport': dispatchFields('path reason'),
    'dispatch.request': dispatchFields('requestId resolution'),
    'dispatch.resume': dispatchFields('state message'),
    'dispatch.notice': dispatchFields('code', 'detail'),
    'dispatch.blocked': dispatchFields('blockedBy'),
    'dispatch.failed': dispatchFields('message'),
  }),
  shell: Object.freeze({
    'shell-ready': shellFields('codexAvailable codexHome cwd'),
    'shell-prompt': shellFields('codexAvailable codexHome cwd'),
  }),
  journal: Object.freeze({
    end: fields('v type id time agent title session role kind model reason outputTokens totalOutputTokens activeMs',
      'exitCode at effort fast requested verdict seat source parentId meeting outcome filesChanged outOfScope'),
    intervention: fields('v type id messageId at time text'),
    stop: fields('v type id messageId at time', 'reason noResume'),
    withdrawn: fields('v type id messageId at time'),
    'control-receipt': fields('v type id messageId status at time', 'reason'),
    'dispatch-input': fields('v type id sessionId entryId inputId origin ownerMessageIds at time'),
    // Historical dashboard rows can carry either time or at.
    meeting: fields('v type', 'id time at meeting agent session title status confirmation'),
    skip: fields('v type id reason', 'time at meeting'),
    consolidate: fields('v type', 'id time at meeting'),
    incident: fields('v type', 'id time at meeting model kind cause fix lead weight'),
    finding: fields('v type', 'id time at meeting author category title fixed'),
    issues: fields('v type issues', 'id time at meeting'),
  }),
  inbox: Object.freeze({
    // In 1.6.4 the intervention row has no type; 1.6.5 writes the explicit type.
    intervention: fields('v id at text', 'type room'),
    stop: fields('v type id at', 'reason noResume'),
    withdrawn: fields('v type id at'),
  }),
  memory: Object.freeze({ 'memory.entry': fields('v type at title text', 'runId source') }),
  files: Object.freeze({
    'agentrix.detached-run': fileFields('id argv source cwd out createdAt',
      'roleFallback roleArtifacts helperPid helperStartedAt lease admitted activityAt startedAt confirmedAt endedAt settled exitCode refused routing needsDecision'
      + ' launchRuntime fenced started waiting startFailed ended startedLine waitingLine failedLine endedLine helperLog exitSignal helperLogTail', 2),
    'agentrix.bootstrap': fileFields('projectId projectPath sessionKey pipeName', 'roleProjectPath controlAddress controlCapability shims nodePath claudeEnvFile teamFolder teamRoot'),
    'agentrix.background-policy': fileFields('claudeBackgroundTasks'),
    'agentrix.seat-map': fileFields('seats'),
    'agentrix.board': fileFields('id pid title role agent model cwd allow startedAt', 'session controls closing room seat readOnly'),
    'agentrix.role-result': fileFields('runId source answer needsDecision needsApproval findings calls at', 'verification warnings deadEnds'),
    'agentrix.lead-seat': fileFields('model effort fast ultracode seats'),
    'agentrix.session-mode': fileFields('mode'),
  }),
});

const KEY_VALUE_LIMIT = 16 * 1024;
const KEY = /^[a-z][a-z0-9_]*$/;
const VERSION = /^[1-9][0-9]*$/;
const WIRE_FORMAT = /^agentrix\.[a-z][a-z0-9-]*$/;

function wireError(code, channel, detail) {
  return Object.assign(new Error(`${channel}: ${detail}`), { code: `wire.${code}` });
}

function checkVersion(channel, received, version, versions) {
  if (!Number.isSafeInteger(version) || version < 1 || !versions.includes(version)) {
    const label = received && typeof received === 'object' ? Object.prototype.toString.call(received)
      : String(received).slice(0, 80).replace(/[\r\n\0]/g, ' ');
    throw wireError('unsupported_version', channel, `unsupported version ${label}`);
  }
}

// Parsing the envelope leaves payload validation to the channel owner and keeps the original legacy record intact.
function readEnvelope(input, { format, channel = format ?? 'JSONL', versions = [WIRE_FIELDS.files[format]?.version ?? 1], legacy: allowLegacy = true } = {}) {
  const value = typeof input === 'string' ? JSON.parse(input) : input;
  if (!object(value)) throw wireError('invalid', channel, 'expected a JSON object');
  const key = format ? 'version' : 'v';
  const legacy = !Object.hasOwn(value, key);
  if (!legacy || !allowLegacy) checkVersion(channel, legacy ? '0 (missing)' : value[key], legacy ? 0 : value[key], versions);
  if (format && (!legacy || Object.hasOwn(value, 'format')) && value.format !== format) {
    throw wireError('invalid', channel, `expected format ${format}`);
  }
  return { value, version: legacy ? 0 : value[key], legacy };
}

function readKeyValue(text, { format, versions = [1] } = {}) {
  const channel = format ?? 'key=value';
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > KEY_VALUE_LIMIT) {
    throw wireError('invalid', channel, 'expected UTF-8 text up to 16 KiB');
  }
  const lines = text.replace(/^\uFEFF/, '').split('\n'), values = {};
  if (lines.at(-1) === '') lines.pop();
  for (const row of lines) {
    const equals = row.indexOf('='), key = row.slice(0, equals), value = row.slice(equals + 1);
    if (equals < 1 || !KEY.test(key) || /[\r\0]/.test(value) || Object.hasOwn(values, key)) {
      throw wireError('invalid', channel, 'invalid or repeated key=value record');
    }
    values[key] = value;
  }
  if (!WIRE_FORMAT.test(values.format) || (format !== undefined && values.format !== format) || !Object.hasOwn(values, 'version')) {
    throw wireError('invalid', channel, 'expected format and version');
  }
  checkVersion(format ?? values.format, values.version, VERSION.test(values.version) ? Number(values.version) : NaN, versions);
  return values;
}

function writeKeyValue(values, { format, versions = [1] } = {}) {
  const channel = format ?? 'key=value';
  if (!object(values)) throw wireError('invalid', channel, 'expected key=value fields');
  const rows = Object.entries(values).map(([key, value]) => {
    if (!KEY.test(key) || typeof value !== 'string' || /[\r\n\0]/.test(value)) {
      throw wireError('invalid', channel, 'invalid key=value field');
    }
    return `${key}=${value}\n`;
  });
  const text = rows.join('');
  readKeyValue(text, { format, versions });
  return text;
}

function readRoleResult(input) {
  const format = 'agentrix.role-result';
  const { value } = readEnvelope(input, { format, legacy: false });
  const { required, optional } = WIRE_FIELDS.files[format];
  if (required.some(key => !Object.hasOwn(value, key)) || !uuid(value.runId) || typeof value.answer !== 'string'
    || !['finish-role', 'final-text', 'legacy-heading'].includes(value.source) || !optionalCount(value.calls) || value.calls == null
    || !number(value.at) || !(value.needsDecision === null || Array.isArray(value.needsDecision))
    || !Array.isArray(value.needsApproval) || !Array.isArray(value.findings) || value.deadEnds !== undefined && !Array.isArray(value.deadEnds)
    || value.warnings !== undefined && (!Array.isArray(value.warnings) || value.warnings.length > 4 || !value.warnings.every(warning => line(warning, 240)))) {
    throw wireError('invalid', format, 'invalid role result');
  }
  return Object.fromEntries([...required, ...optional].filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
}

// The place of a team memory note, as the file anchor it is stored as.
const placeAnchor = ({ file, line_text }) => ({ type: 'file', ref: file, detail: line_text });

function readSessionMode(text) {
  const format = 'agentrix.session-mode';
  const { mode } = readKeyValue(text, { format });
  if (!['native', 'conductor'].includes(mode)) throw wireError('invalid', format, 'invalid mode');
  return mode;
}

function readLeadSeat(text) {
  const format = 'agentrix.lead-seat';
  const { model, effort, fast, ultracode, seats } = readKeyValue(text, { format });
  if (!line(model, 160) || model.startsWith('-') || !line(effort, 32) || effort.startsWith('-')
    || !['0', '1'].includes(fast) || !['0', '1'].includes(ultracode) || seats === undefined) {
    throw wireError('invalid', format, 'invalid lead seat');
  }
  const seatsMap = JSON.parse(seats);
  if (seatsMap !== null && !object(seatsMap)) throw wireError('invalid', format, 'invalid seat map');
  return { model, effort, fast: fast === '1', ultracode: ultracode === '1', seatsMap };
}

module.exports = {
  SEAT_REPLICA_PATTERN,
  REFUSAL_LIMIT, validRefusal, validRefusals, validStep, acceptDispatch, validDispatch, admitDispatch, validSeat, dispatchAccount, dispatchDirectory, dispatchKeyId, dispatchFrame, verifyDispatchFrame,
  WIRE_FIELDS, ROLE_OUTCOMES, STOP_SOURCES, roleOutcome, leftOpenStep, readEnvelope, readKeyValue, writeKeyValue, readRoleResult, placeAnchor, readSessionMode, readLeadSeat, isDispatchAgent, roomMessageOf,
};
