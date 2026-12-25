const { adapterOf } = require('../cli-adapters/registry.cjs');

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const id = value => typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value);
const text = (value, limit = 262144, allowEmpty = false) => typeof value === 'string' && (allowEmpty || value.length > 0) && value.length <= limit && !value.includes('\0');
const count = value => Number.isSafeInteger(value) && value >= 0;
const nullableCount = value => value === null || count(value);
const optionalAgent = value => value === undefined || !!adapterOf(value)?.nativePolicy;
function validPreviousSession(value) {
  return value === undefined || value === null || exact(value, ['agent', 'providerSessionId'])
    && !!adapterOf(value.agent)?.nativePolicy && (value.providerSessionId === null || id(value.providerSessionId));
}
const eventTypes = new Set(['context.compacting', 'context.compacted', 'item.dropped', 'session.notice', 'switch.updated', 'mode.updated', 'session.state',
  'turn.started', 'turn.completed', 'item.upsert', 'item.delta', 'turn.diff', 'plan.updated', 'request.opened', 'request.resolved', 'input.receipt',
  'usage.updated', 'limits.updated', 'routing.updated', 'path.changed', 'error']);
const deltaChannels = new Set(['text', 'output', 'reasoning-summary', 'plan']);
const sessionStates = new Set(['starting', 'idle', 'running', 'waiting', 'stopping', 'stopped', 'disconnected', 'failed']);
const turnOrigins = new Set(['user', 'automatic', 'resume']);
const turnStatuses = new Set(['completed', 'failed', 'interrupted', 'unknown']);
const receiptStatuses = new Set(['queued', 'delivered', 'consumed', 'rejected', 'unknown']);
const nullableId = value => value === null || id(value);
function validTokens(value) {
  return nullableCount(value.input) && nullableCount(value.cachedInput) && nullableCount(value.cacheWrite)
    && nullableCount(value.output) && nullableCount(value.reasoning);
}
function validEvent(event) {
  if (!object(event) || event.schemaVersion !== 1 || !eventTypes.has(event.type) || !object(event.payload)
    || !id(event.eventId) || !id(event.connectionEpoch) || !id(event.projectId) || !id(event.terminalId) || !id(event.runtimeSessionId)
    || !nullableId(event.providerSessionId) || !nullableId(event.runId) || !nullableId(event.turnId) || !nullableId(event.itemId)
    || !count(event.sequence) || !count(event.receivedAtMs) || !nullableCount(event.occurredAtMs) || typeof event.replay !== 'boolean') return false;
  const transport = adapterOf(event.provider)?.nativePolicy?.transport;
  if (!transport || event.transport !== transport) return false;
  const value = event.payload;
  if (event.type === 'item.delta') return deltaChannels.has(value.channel) && typeof value.text === 'string' && value.text.length <= 262144;
  if (event.type === 'usage.updated') return validTokens(value) && nullableCount(value.contextWindow) && nullableCount(value.costUsdMicros)
    && (value.costEstimated === null || typeof value.costEstimated === 'boolean')
    && (value.contextTokens === undefined || nullableCount(value.contextTokens))
    && (value.round == null || validTokens(value.round));
  if (event.type === 'session.state') return sessionStates.has(value.state);
  if (event.type === 'turn.started') return turnOrigins.has(value.origin) && nullableId(value.clientMessageId);
  if (event.type === 'turn.completed') return turnStatuses.has(value.status)
    && (value.durationMs === undefined || nullableCount(value.durationMs))
    && (value.apiDurationMs === undefined || nullableCount(value.apiDurationMs))
    && (value.costUsdMicros === undefined || nullableCount(value.costUsdMicros))
    && (value.terminalReason == null || text(value.terminalReason, 160)) && (value.message == null || text(value.message, 2000))
    && (value.tokens == null || validTokens(value.tokens));
  if (event.type === 'input.receipt') return id(value.clientMessageId) && receiptStatuses.has(value.status);
  if (event.type === 'request.opened' || event.type === 'request.resolved') return id(value.requestId);
  if (event.type === 'context.compacting') return exact(value, ['active']) && typeof value.active === 'boolean';
  if (event.type === 'context.compacted') return exact(value, ['trigger', 'preTokens', 'postTokens']) && ['auto', 'manual'].includes(value.trigger) && nullableCount(value.preTokens) && nullableCount(value.postTokens);
  if (event.type === 'item.dropped') return exact(value, ['reason', 'bytes']) && value.reason === 'too_large' && count(value.bytes);
  if (event.type === 'session.notice') return value.code === 'host_rules' ? exact(value, ['code', 'path']) && text(value.path, 4096)
    : value.code === 'conversation_missing' ? exact(value, ['code'])
      : exact(value, ['code', 'reason']) && value.code === 'sign_in_route'
        && ['invalid_key', 'key_forbidden', 'credits_exhausted', 'account_limit'].includes(value.reason);
  if (event.type === 'switch.updated') return count(value.changeId) && (value.revision === undefined || count(value.revision))
    && ['api', 'native', 'terminal'].includes(value.current)
    && ['api', 'native', 'terminal'].includes(value.target)
    && ['stable', 'waiting-turn', 'awaiting-choice', 'waiting-background', 'preparing', 'switching', 'rolling-back'].includes(value.phase)
    && object(value.background) && typeof value.background.known === 'boolean' && nullableCount(value.background.count)
    && nullableId(value.requestId) && (value.reason === null || text(value.reason))
    && (value.outcome === undefined || ['switched', 'failed', 'restored', 'stopped'].includes(value.outcome))
    && (value.cause === undefined || text(value.cause, 200))
    && optionalAgent(value.fromAgent) && optionalAgent(value.toAgent) && validPreviousSession(value.previousSession)
    && (value.toModel == null || text(value.toModel, 200))
    && (value.toEffort == null || text(value.toEffort, 200))
    && (value.toFast == null || typeof value.toFast === 'boolean' || value.toFast === 'ultrafast');
  if (event.type === 'mode.updated') return exact(value, ['changeId', 'requestId', 'phase', 'background', 'reason']) && count(value.changeId)
    && nullableId(value.requestId) && ['stable', 'awaiting-choice', 'waiting-background'].includes(value.phase)
    && object(value.background) && typeof value.background.known === 'boolean' && nullableCount(value.background.count)
    && [null, 'stop_unconfirmed'].includes(value.reason);
  return true;
}
function assert(value) { if (!value) throw new Error('无效的原生会话请求。'); }
function validImages(images) { return images === undefined || Array.isArray(images) && images.length <= 8 && images.every(value => typeof value === 'string' && value.length <= 10 * 1024 * 1024 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)); }
function validSwitchAnswer(answer) {
  return exact(answer, ['switch']) && exact(answer.switch, ['changeId', 'requestId', 'action']) && count(answer.switch.changeId)
    && id(answer.switch.requestId) && ['wait', 'now', 'retry'].includes(answer.switch.action);
}
function validModeAnswer(answer) {
  return exact(answer, ['mode']) && exact(answer.mode, ['changeId', 'requestId', 'action']) && count(answer.mode.changeId)
    && id(answer.mode.requestId) && ['wait', 'now'].includes(answer.mode.action);
}
// A draft of a message to the roles, or of one the lead's inputs cannot say whole: main keeps it and gives it back as it is, and reads nothing in it.
const ids = value => Array.isArray(value) && value.length <= 100 && value.every(id);
const recipients = value => ids(value.seats) && typeof value.withLead === 'boolean';
function validRoomDraft(draft) {
  return exact(draft, ['key', 'text', 'quote', 'seats', 'withLead', 'runs', 'resendOf', 'images', 'missingImages', 'box', 'unsure'])
    && id(draft.key) && text(draft.text, undefined, true)
    && (draft.quote === undefined || exact(draft.quote, ['who', 'excerpt']) && [draft.quote.who, draft.quote.excerpt].every(value => text(value, undefined, true)))
    && recipients(draft) && (draft.runs === undefined || ids(draft.runs)) && (draft.unsure === undefined || exact(draft.unsure, ['seats', 'withLead']) && recipients(draft.unsure))
    && (draft.resendOf === undefined || id(draft.resendOf)) && Array.isArray(draft.images) && validImages(draft.images)
    && (draft.missingImages === undefined || count(draft.missingImages)) && (draft.box === undefined || typeof draft.box === 'boolean');
}
function validHandoff(answer) {
  if (!exact(answer, ['handoff']) || !exact(answer.handoff, ['changeId', 'draft']) || !count(answer.handoff.changeId)) return false;
  const draft = answer.handoff.draft;
  return exact(draft, ['version', 'text', 'images', 'undelivered', 'rooms']) && count(draft.version) && (draft.text === '' || text(draft.text))
    && Array.isArray(draft.images) && validImages(draft.images) && Array.isArray(draft.undelivered) && draft.undelivered.length <= 100
    && draft.undelivered.every(input => exact(input, ['clientMessageId', 'text', 'images']) && id(input.clientMessageId) && text(input.text, 262144, !!input.images?.length) && validImages(input.images))
    && (draft.rooms === undefined || Array.isArray(draft.rooms) && draft.rooms.length <= 100 && draft.rooms.every(validRoomDraft))
    // Four 5 MiB images each grow by one third in base64.
    && JSON.stringify(answer).length <= 32 * 1024 * 1024;
}
function validHistoryPageRequest(request) {
  return exact(request, ['cursor', 'limit']) && id(request.cursor)
    && (request.limit === undefined || Number.isSafeInteger(request.limit) && request.limit >= 1 && request.limit <= 100);
}
module.exports = { exact, id, text, assert, validImages, validEvent, validSwitchAnswer, validModeAnswer, validHandoff, validHistoryPageRequest };
