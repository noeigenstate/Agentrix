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
  if (event.type === 'input.receipt') return id(value.clientMessageId) && receiptStatuses.has(value.status) && (value.reason == null || text(value.reason, 2000));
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
    && (value.toPermissions == null || ['full', 'risky', 'config', 'ask'].includes(value.toPermissions))
    && (value.toFast == null || typeof value.toFast === 'boolean' || value.toFast === 'ultrafast');
  if (event.type === 'mode.updated') return exact(value, ['changeId', 'requestId', 'phase', 'background', 'reason']) && count(value.changeId)
    && nullableId(value.requestId) && ['stable', 'awaiting-choice', 'waiting-background'].includes(value.phase)
    && object(value.background) && typeof value.background.known === 'boolean' && nullableCount(value.background.count)
    && [null, 'stop_unconfirmed'].includes(value.reason);
  return true;
}
// The CLI and access the window showed for a message sent during a move. An access nobody can promise ('config') is never shown as one.
const validShown = value => exact(value, ['agent', 'permissions']) && typeof value.agent === 'string' && !!adapterOf(value.agent)?.nativePolicy
  && ['full', 'risky', 'ask'].includes(value.permissions);
function assert(value) { if (!value) throw new Error('无效的原生会话请求。'); }
const IMAGE_LIMIT = 10 * 1024 * 1024, IMAGE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
function validImages(images) { return images === undefined || Array.isArray(images) && images.length <= 8 && images.every(value => typeof value === 'string' && value.length <= IMAGE_LIMIT && IMAGE.test(value)); }
// What the owner can put right in a message that is refused, in words; null where there is nothing of the kind.
function messageProblem(value, images) {
  if (typeof value !== 'string') return null;
  if (value.length > 262144) return '消息连同引用的内容太长，没有发出。请缩短到 262144 个字符以内再发送。';
  if (value.includes('\0')) return '消息里有无法发送的控制字符。请删掉后再发送。';
  if (images !== undefined && !Array.isArray(images)) return null;
  if (!value && !images?.length) return '消息是空的。请输入文字或附上图片再发送。';
  if (images?.length > 8) return '图片太多，一条消息最多附 8 张。请移除几张再发送。';
  for (const image of images ?? []) {
    if (typeof image !== 'string') return null;
    if (image.length > IMAGE_LIMIT) return '有一张图片太大。请压缩到 5 MB 以内再发送。';
    if (!image || /^data:[^,]*,?$/.test(image)) return '有一张图片是空的，没有读到内容。请移除后重新附上。';
    if (!IMAGE.test(image)) return '有一张图片的格式不支持。请换成 PNG、JPEG 或 WebP 图片。';
  }
  return null;
}
function assertMessage(value, images) {
  const problem = messageProblem(value, images);
  if (problem) throw new Error(problem);
  assert(text(value, 262144, !!images?.length) && validImages(images));
}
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
// Why a draft came back, by whom it was for: '' is the lead, a role goes by its seat or its run.
const validReasons = why => object(why) && Object.keys(why).length <= 100
  && Object.entries(why).every(([who, reason]) => (who === '' || id(who)) && text(reason, 2000));
// The video of a draft as the window has it: main reads nothing in it, but its pictures are pictures.
const QUIET = ['none', 'no-audio', 'no-model', 'failed', 'too-long'];
const validClip = clip => exact(clip, ['name', 'seconds', 'width', 'height', 'poster', 'sheets', 'path', 'said', 'quiet']) && text(clip.name, undefined, true)
  && [clip.seconds, clip.width, clip.height].every(value => Number.isFinite(value) && value >= 0) && Array.isArray(clip.sheets) && clip.sheets.length <= 4
  && validImages([clip.poster, ...clip.sheets]) && [clip.path, clip.said].every(value => value === null || text(value, undefined, true)) && QUIET.includes(clip.quiet);
const validFile = file => exact(file, ['name', 'size', 'path', 'folder']) && text(file.name) && text(file.path) && (file.size === null || count(file.size))
  && (file.folder === undefined || file.folder === true);
function validRoomDraft(draft) {
  return exact(draft, ['key', 'text', 'quote', 'clip', 'files', 'seats', 'withLead', 'runs', 'resendOf', 'images', 'missingImages', 'reading', 'stands', 'box', 'unsure', 'why'])
    && id(draft.key) && text(draft.text, undefined, true)
    && (draft.quote === undefined || exact(draft.quote, ['who', 'excerpt']) && [draft.quote.who, draft.quote.excerpt].every(value => text(value, undefined, true)))
    && (draft.clip === undefined || validClip(draft.clip))
    && (draft.files === undefined || Array.isArray(draft.files) && draft.files.length <= 10 && draft.files.every(validFile))
    && recipients(draft) && (draft.runs === undefined || ids(draft.runs)) && (draft.unsure === undefined || exact(draft.unsure, ['seats', 'withLead']) && recipients(draft.unsure))
    && (draft.resendOf === undefined || id(draft.resendOf)) && Array.isArray(draft.images) && validImages(draft.images)
    && (draft.missingImages === undefined || count(draft.missingImages))
    // So many of its videos, pictures or files are not read whole; stands: why it did not go.
    && (draft.reading === undefined || count(draft.reading) && draft.reading > 0) && (draft.stands === undefined || text(draft.stands, 200))
    && (draft.box === undefined || typeof draft.box === 'boolean')
    && (draft.why === undefined || validReasons(draft.why));
}
function validHandoff(answer) {
  if (!exact(answer, ['handoff']) || !exact(answer.handoff, ['changeId', 'draft']) || !count(answer.handoff.changeId)) return false;
  const draft = answer.handoff.draft;
  return exact(draft, ['version', 'text', 'images', 'undelivered', 'rooms']) && count(draft.version) && (draft.text === '' || text(draft.text))
    && Array.isArray(draft.images) && validImages(draft.images) && Array.isArray(draft.undelivered) && draft.undelivered.length <= 100
    && draft.undelivered.every(input => exact(input, ['clientMessageId', 'text', 'images', 'reason']) && id(input.clientMessageId) && text(input.text, 262144, !!input.images?.length) && validImages(input.images)
      && (input.reason === undefined || text(input.reason, 2000)))
    && (draft.rooms === undefined || Array.isArray(draft.rooms) && draft.rooms.length <= 100 && draft.rooms.every(validRoomDraft))
    // Four 5 MiB images each grow by one third in base64.
    && JSON.stringify(answer).length <= 32 * 1024 * 1024;
}
function validHistoryPageRequest(request) {
  return exact(request, ['cursor', 'limit']) && id(request.cursor)
    && (request.limit === undefined || Number.isSafeInteger(request.limit) && request.limit >= 1 && request.limit <= 100);
}
module.exports = { exact, id, text, assert, assertMessage, validImages, validEvent, validShown, validSwitchAnswer, validModeAnswer, validHandoff, validHistoryPageRequest };
