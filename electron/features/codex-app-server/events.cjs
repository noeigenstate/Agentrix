const { randomUUID } = require('node:crypto');
const { tokenUsage } = require('./account.cjs');
const { commandPhrase } = require('../../command-phrase.cjs');
const { isGeneratedImage } = require('../../generated-image-path.cjs');
const { TokenRates } = require('../agents/token-rate.cjs');
const { typedCommand } = require('../../shared/agentrix-shims.cjs');
const { secretCleaner } = require('../../shared/readable-text.cjs');
const { diagnosticLine } = require('../agents/start-failure.cjs');
/** @typedef {import('../../../src/shared/agent-events').AgentEvent} AgentEvent */
const KINDS = { userMessage: 'user-message', agentMessage: 'agent-message', reasoning: 'reasoning-summary', commandExecution: 'command',
  fileChange: 'file-change', mcpToolCall: 'tool', dynamicToolCall: 'tool', plan: 'plan', webSearch: 'web', imageGeneration: 'agent-message' };
const TEXT_LIMIT = 256 * 1024;
const USAGE_THROTTLE_MS = 750;
function detachPrefix(value, limit = TEXT_LIMIT) {
  // A slice can keep the entire provider output alive. Copy the prefix, including any lone surrogate at the cut.
  return Buffer.from(value.slice(0, limit), 'utf16le').toString('utf16le');
}
function bounded(value, limit = TEXT_LIMIT) {
  if (typeof value !== 'string') return null;
  return value.length <= limit ? value : detachPrefix(value, limit);
}
function appendSummary(summaries, index, delta) {
  let before = index;
  for (let i = 0; i < index; i++) before += summaries[i]?.length || 0;
  if (before >= TEXT_LIMIT) return '';
  const room = TEXT_LIMIT - before - (summaries[index]?.length || 0);
  if (room <= 0) return '';
  const chunk = delta.length > room ? detachPrefix(delta, room) : delta;
  summaries[index] = (summaries[index] || '') + chunk;
  let used = 0;
  for (let i = 0; i < summaries.length; i++) {
    if (i > 0) used += 1;
    if (used >= TEXT_LIMIT) { summaries.length = i; break; }
    const part = summaries[i];
    if (!part) continue;
    if (used + part.length > TEXT_LIMIT) {
      summaries[i] = detachPrefix(part, TEXT_LIMIT - used);
      summaries.length = i + 1;
      break;
    }
    used += part.length;
  }
  return chunk;
}
const word = value => typeof value === 'string' && value.trim() ? value : null;
const asItIs = value => value;
// A call's arguments with their shape kept: long texts are cut and what is over the limit is left out, so a title after a brief still names the step.
const ARGUMENTS_LIMIT = 65536, ARGUMENT_LIMIT = 16000;
function boundedArguments(value, clean = asItIs) {
  let room = ARGUMENTS_LIMIT;
  const cut = (text, limit) => { const kept = bounded(clean(text), Math.max(0, Math.min(room, limit))); room -= kept.length; return kept; };
  const visit = (part, depth) => {
    room -= 8;
    if (typeof part === 'string') return cut(part, ARGUMENT_LIMIT);
    if (!part || typeof part !== 'object') return part ?? null;
    if (depth > 8 || room <= 0) return null;
    if (Array.isArray(part)) return part.slice(0, 100).map(entry => visit(entry, depth + 1));
    return Object.fromEntries(Object.entries(part).slice(0, 100).map(([key, entry]) => [cut(key, 200), visit(entry, depth + 1)]));
  };
  return visit(value, 0);
}
// A provider's own sentence as one cleaned line; of an error sent as JSON, its message.
function sentence(value, clean, limit) {
  let text = word(value);
  try { const said = JSON.parse(text); text = word(said?.error?.message) ?? word(said?.message) ?? text; } catch { }
  return diagnosticLine(text, { limit, mask: clean });
}
// Both sides come from tokenUsage, so their keys always stand in the same order.
const sameUsage = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function materialize(payload) {
  if (!payload?.content?.summaries) return payload;
  const { summaries, ...content } = payload.content;
  return { ...payload, content: { ...content, text: bounded(summaries.join('\n')) } };
}
const inlineImage = value => typeof value === 'string' && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value);
const UNFINISHED = ['running', 'in-progress', 'pending'];
const COMPLETED_BYTES = 4 * 1024 * 1024;
// An owner's ! command shows as typed, without the line that takes the planner's shims out (ownerShellCommand).
const shownCommand = item => (item.commandActions?.length === 1 && typedCommand(item.commandActions[0]?.command)) || typedCommand(item.command) || item.command;
// The command line a role ran, as the check observer judges it: Codex runs each line through a shell (powershell -Command '…',
// bash -lc '…') and states the line inside as the item's one action. Without exactly one action that line is unknown: null.
const ranCommand = item => item.commandActions?.length === 1 && typeof item.commandActions[0]?.command === 'string' ? item.commandActions[0].command : null;
// History replays into an idle thread: an item it left unfinished ran in an earlier process and is no work of this one.
// Only a turn recorded as interrupted proves the outcome; any other result is unknown, never running and never done.
const settleReplayed = (payload, turnStatus) => UNFINISHED.includes(payload.status)
  ? { ...payload, status: turnStatus === 'interrupted' ? 'interrupted' : 'unknown' } : payload;
// A role's finish_role call its result server accepted: the handback is saved, so the helper need not wait for the turn's last reply.
const handedBack = (spec, item) => spec.owner === 'dispatch' && item.type === 'mcpToolCall' && item.server === 'agentrix_role'
  && item.tool === 'finish_role' && item.status === 'completed' && !item.error && item.result?.isError !== true;
// What happened alone: for a role, an error Codex tries again after, and one of a compaction. The owner's turn end has the next step too (failure-words.cjs).
const ERRORS = {
  contextWindowExceeded: '输入超过上下文长度，本轮未能完成。', sessionBudgetExceeded: 'Codex 本轮预算已用完。',
  usageLimitExceeded: 'Codex 用量已达上限。', apiKeySpendLimitExceeded: '这个 API 密钥的花费上限已到。',
  projectSpendLimitExceeded: '所在项目的花费上限已到。', organizationSpendLimitExceeded: '所在组织的花费上限已到。',
  gatewaySpendLimitExceeded: '网关的花费上限已到。', bioPolicy: '生物安全策略阻止了本轮执行。',
  inferenceHookDenied: '管理方设置的检查拒绝了本轮请求。', rateLimitExceeded: 'Codex 请求受到限流。', unauthorized: 'Codex 身份验证失败。',
  sandboxError: 'Codex 执行环境拒绝了本轮操作。', flexUnavailable: '弹性服务暂不可用。', serverOverloaded: '服务繁忙，本轮未能完成。',
  modelNotFound: '找不到请求的模型。', policyCapacityUnavailable: '当前策略下没有可用容量。', cyberPolicy: '安全策略阻止了本轮执行。',
  misalignmentPolicyViolation: '策略检查阻止了本轮执行。', tooManyDenials: '操作多次被拒绝，本轮已停止。',
  internalServerError: '服务内部出错，本轮未能完成。', badRequest: '请求无效，本轮未能完成。', threadRollbackFailed: '会话回退失败。',
  httpConnectionFailed: '无法连接服务。', responseStreamConnectionFailed: '无法连接回复流。', responseStreamDisconnected: '回复连接已断开。',
  responseTooManyFailedAttempts: '回复重试次数已用完。', activeTurnNotSteerable: '当前回合不能接收追加消息。', other: 'Codex 本轮执行失败',
};
// While Codex tries again, the turn has not failed yet.
const RETRYING = { serverOverloaded: '服务繁忙。', internalServerError: '服务内部出错。' };
const errorCode = info => typeof info === 'string' ? info : info && Object.keys(info)[0];
function errorCause(code, willRetry) {
  if (code === 'other' || !Object.hasOwn(ERRORS, code)) return 'Codex 报告了错误';
  return willRetry && RETRYING[code] || ERRORS[code];
}
// The limit notice a failed turn's reason raises (restrictedLimits' code), or null.
const SPENT = new Set(['usageLimitExceeded', 'apiKeySpendLimitExceeded', 'projectSpendLimitExceeded', 'organizationSpendLimitExceeded', 'gatewaySpendLimitExceeded']);
const limitNotice = reason => SPENT.has(reason) ? 'spend_limit' : reason === 'rateLimitExceeded' ? 'rate_limited' : null;
// failure(error): the owner's sentence for a turn that failed; without it the class alone is told.
function turnCompletion(turn, usage, failure) {
  const status = ['completed', 'failed', 'interrupted'].includes(turn.status) ? turn.status : 'failed';
  const code = errorCode(turn.error?.codexErrorInfo);
  const reason = Object.hasOwn(ERRORS, code) ? code : turn.error ? 'unknown' : status;
  const message = failure && (turn.error || status === 'failed') ? failure(turn.error)
    : ERRORS[reason] || (status === 'completed' ? '本轮已完成。' : status === 'interrupted' ? '本轮已中断。' : 'Codex 本轮执行失败');
  return { status, error: status === 'failed' || turn.error ? message : null, terminalReason: reason, message,
    durationMs: Number.isSafeInteger(turn.durationMs) && turn.durationMs >= 0 ? turn.durationMs : null, apiDurationMs: null,
    costUsdMicros: null, costEstimated: null, tokens: usage?.round || null };
}

// A generated picture's content: what the host shows of it (shown: images, else a note, deferred while it waits for the
// reader to ask for it, and the project copy's copied or copyNote), or the host notice when it shows nothing.
function imageContent(item, shown, translate) {
  const images = shown?.images || [];
  return { text: images.length ? '' : shown?.note || translate('图片已保存，请在运行 Codex 的主机查看。'),
    generated: { path: item.savedPath, prompt: bounded(item.revisedPrompt) || '', ...shown?.copy, ...(shown?.deferred && !images.length ? { deferred: true } : {}) }, images };
}

// Bound images before the history page is sized. A single large picture must not displace its message or the rest of the page.
// Only inline pictures can travel with the message. A path belongs to the host that ran Codex.
function userContent(text, clientMessageId, images) {
  const content = { text, clientMessageId };
  if (!images?.length) return content;
  let remaining = 1024 * 1024;
  content.images = [];
  for (const src of images) {
    if (content.images.length >= 8 || src?.length > remaining || !inlineImage(src)) {
      content.imagesOmitted = true;
      continue;
    }
    content.images.push(src);
    remaining -= src.length;
  }
  return content;
}

// What a web step looked for: the search words, the page, or the words looked for in a page.
function webQuery({ query, action }) {
  const queries = Array.isArray(action?.queries) ? action.queries.filter(word).join('、') : '';
  const found = action?.type === 'findInPage' ? [action.pattern, action.url].filter(word).join(' · ') : word(action?.query) ?? word(queries) ?? word(action?.url);
  return word(found) ?? word(query);
}
// A helper is named by the last part of its path (/root/fix_tests).
const helperName = path => (word(path)?.split('/').filter(Boolean).at(-1) ?? '').replace(/[_-]+/g, ' ').trim();
// What a helper step is about: its task where Codex or this session knows it, else the helper's name.
function helperArguments({ type, kind, prompt, agentPath }) {
  const about = word(prompt) ? { prompt } : helperName(agentPath) ? { description: helperName(agentPath) } : {};
  return type === 'subAgentActivity' ? { kind, ...about } : about;
}
function toolContent(item, clean) {
  const error = sentence(item.error?.message ?? item.error, clean, 2000);
  return { name: item.tool, tool: item.tool, server: item.server ?? null, ...(item.arguments != null && { arguments: boundedArguments(item.arguments, clean) }),
    output: bounded((item.result?.content || item.contentItems || []).filter(block => block.type === 'text').map(block => block.text).join('\n')
      || (typeof item.result === 'string' ? item.result : '')), ...(error && { error }) };
}
// An item type of Codex's own, with what its step is about.
function providerContent(item, clean) {
  const content = { text: bounded(item.text), providerType: item.type };
  if (item.type === 'webSearch') return { ...content, query: bounded(clean(webQuery(item) ?? ''), 2000) };
  if (item.type === 'imageView') return { ...content, path: bounded(item.path, 4096) };
  if (['enteredReviewMode', 'exitedReviewMode'].includes(item.type)) return { ...content, text: bounded(item.review) };
  if (item.type === 'collabAgentToolCall') return { ...content, name: item.tool, arguments: boundedArguments(helperArguments(item), clean) };
  return item.type === 'subAgentActivity' ? { ...content, arguments: boundedArguments(helperArguments(item), clean) } : content;
}
const actionsOf = ({ commandActions }, clean) => boundedArguments(commandActions.map(action =>
  typeof action?.command === 'string' ? { ...action, command: typedCommand(action.command) || action.command } : action), clean);

function itemPayload(item, completed, renderImage = () => null, translate = asItIs, clean = asItIs) {
  const kind = KINDS[item.type] || 'other';
  let content;
  if (item.type === 'agentMessage' || item.type === 'plan') content = { text: bounded(item.text), phase: item.phase ?? null };
  else if (item.type === 'userMessage') {
    const parts = item.content || [];
    const text = bounded(parts.filter(x => x.type === 'text').map(x => x.text).join('\n'));
    const images = parts.filter(x => x.type === 'image' || x.type === 'localImage').map(x => x.type === 'image' ? x.url : null);
    content = userContent(text, item.clientId ?? null, images);
  } else if (item.type === 'reasoning') content = { text: bounded((item.summary || []).join('\n')) };
  else if (item.type === 'commandExecution') content = { command: bounded(shownCommand(item)), ran: bounded(ranCommand(item)),
    phrase: commandPhrase(shownCommand(item)).phrase, cwd: item.cwd ?? null, output: bounded(item.aggregatedOutput), exitCode: item.exitCode ?? null,
    durationMs: item.durationMs ?? null, ...(item.commandActions?.length && { commandActions: actionsOf(item, clean) }) };
  else if (item.type === 'fileChange') content = { changes: (item.changes || []).slice(0, 100).map(x => ({ path: x.path, kind: x.kind, diff: bounded(x.diff) })) };
  else if (kind === 'tool') content = toolContent(item, clean);
  else if (item.type === 'imageGeneration' && completed && isGeneratedImage(item.savedPath)) content = imageContent(item, renderImage(item), translate);
  else content = providerContent(item, clean);
  const status = { inProgress: 'in-progress', pending: 'pending', completed: 'completed', failed: 'failed', declined: 'failed', interrupted: 'interrupted' }[item.status]
    || (completed ? 'completed' : 'running');
  return { kind, status, content };
}

// The warnings Codex addresses to its user. The one about unfinished features is about those Agentrix itself turns on.
const WARNINGS = new Set(['warning', 'guardianWarning', 'configWarning']), OWN_WARNING = /^Under-development features enabled/;

// renderImage(item, mode) gives what is shown of a generated picture at once; settleImage(item, mode), when given,
// resolves to what is known later (shown's fields), published under the same item. mode is 'live' for a picture
// generated in this process; history replayed on resume says 'history' or 'later' (features/generated-images).
// What Codex says of a helper in the lead's own steps: the calls that give it work, and the states of one that works no more.
const HELPER_WORK = ['spawnAgent', 'sendInput', 'resumeAgent'], HELPER_OVER = ['completed', 'failed', 'errored', 'shutdown', 'notFound'];
function createEvents(spec, emit, now, renderImage, translate = value => value, settleImage = null, captureReply, timers = globalThis, explain = null) {
  const rates = new TokenRates('codex');
  let sequence = 0, dropped = false, compacting = false, compactionFailed = false, turnClientId = null, turnClientItemId = null;
  const events = [], items = new Map(), itemEvents = new Map(), completed = new Set(), children = new Set();
  const clean = secretCleaner(spec), helpers = new Map(), ended = new Set(), helperTurns = new Map(), warned = new Set();
  const completedSizes = new Map(), activeTools = new Set();
  let completedBytes = 0, lastUsageAt = -Infinity, usageTimer = null, pendingUsage = null, lastPublishedUsage = null;
  const binding = { connectionEpoch: randomUUID(), providerSessionId: null, turnId: null };
  let cumulative = spec.providerSessionId ? null : { input: 0, cachedInput: 0, cacheWrite: 0, output: 0, reasoning: 0 }, baseline = cumulative;
  const clearUsageTimer = () => { if (usageTimer) { timers.clearTimeout(usageTimer); usageTimer = null; } };
  const emitUsage = usage => {
    clearUsageTimer(); pendingUsage = null; lastUsageAt = now(); lastPublishedUsage = usage;
    publish('usage.updated', usage);
  };
  function flushUsage() {
    clearUsageTimer();
    const next = pendingUsage; pendingUsage = null;
    if (next && !sameUsage(lastPublishedUsage, next)) emitUsage(next);
  }
  function scheduleUsage(usage) {
    if (!pendingUsage && sameUsage(lastPublishedUsage, usage)) return;
    const elapsed = now() - lastUsageAt;
    if (elapsed >= USAGE_THROTTLE_MS || elapsed < 0) return emitUsage(usage);
    pendingUsage = usage;
    if (usageTimer) return;
    usageTimer = timers.setTimeout(flushUsage, USAGE_THROTTLE_MS - elapsed);
    usageTimer.unref?.();
  }
  const clearTimers = () => { clearUsageTimer(); pendingUsage = null; };
  function retainItem(event) {
    const { itemId, type, payload } = event;
    itemEvents.set(itemId, event);
    if (type === 'item.upsert') {
      if (['command', 'tool'].includes(payload.kind) && UNFINISHED.includes(payload.status)) activeTools.add(itemId);
      else activeTools.delete(itemId);
      items.set(itemId, payload);
      completedBytes -= completedSizes.get(itemId) || 0;
      if (UNFINISHED.includes(payload.status)) completedSizes.delete(itemId);
      else {
        const bytes = Buffer.byteLength(JSON.stringify(event));
        completedSizes.set(itemId, bytes);
        completedBytes += bytes;
      }
    }
    // Only finished items can leave. Keep their provider IDs to reject late duplicates.
    while (completedSizes.size && (items.size > 400 || completedBytes > COMPLETED_BYTES)) {
      const [id, bytes] = completedSizes.entries().next().value;
      completedBytes -= bytes;
      completedSizes.delete(id);
      items.delete(id);
      itemEvents.delete(id);
    }
  }
  function publish(type, payload, extra = {}) {
    if (type === 'routing.updated') rates.setModel(payload.observed?.model || payload.effective?.model || rates.model, now());
    if (type === 'turn.started') {
      rates.nativeBegin(now());
      turnClientId = typeof payload.clientMessageId === 'string' ? payload.clientMessageId : null;
      turnClientItemId = null;
    }
    if (type === 'turn.completed') { rates.nativeEnd(); turnClientId = null; turnClientItemId = null; }
    if (type === 'item.dropped') dropped = true;
    if (type === 'item.upsert' && extra.replay) {
      // What this process saw live is newer than its own copy in the history read meanwhile.
      if (completed.has(extra.itemId) || itemEvents.get(extra.itemId)?.replay === false) return null;
      payload = settleReplayed(payload);
    }
    const event = { schemaVersion: 1, eventId: randomUUID(), sequence: ++sequence, ...binding, provider: 'codex', transport: 'codex-app-server',
      projectId: spec.projectId, terminalId: spec.terminalId, runtimeSessionId: spec.runtimeSessionId, runId: spec.runId ?? null,
      itemId: null, receivedAtMs: now(), occurredAtMs: null, replay: false, type, payload, ...extra };
    // Count item updates in the event window without keeping old deltas or evicted outputs alive.
    const isItem = type === 'item.upsert' || type === 'item.delta';
    events.push(isItem ? null : event);
    if (isItem && event.itemId) retainItem(event);
    if (events.length > 400) events.shift();
    emit(event); return event;
  }
  // A generated picture's later facts replace its first content, unless a newer copy of the item came meanwhile.
  function settle(itemId, mode) {
    const first = items.get(itemId), generated = first?.content.generated;
    if (!settleImage || !generated) return;
    const item = { savedPath: generated.path, revisedPrompt: generated.prompt };
    Promise.resolve().then(() => settleImage(item, mode)).then(later => {
      if (!later || items.get(itemId) !== first) return;
      const { turnId, replay } = itemEvents.get(itemId);
      publish('item.upsert', { ...first, content: imageContent(item, { images: first.content.images, ...later }, translate) }, { itemId, turnId, replay });
    }, () => {});
  }
  // A line of the host's own among the steps. A role's messages have no reader.
  function notice(text) {
    if (spec.owner !== 'dispatch') publish('item.upsert', { kind: 'other', status: 'completed', content: { text, providerType: 'notice', name: text } }, { itemId: randomUUID() });
  }
  function warn(text) {
    if (typeof text !== 'string' || OWN_WARNING.test(text)) return;
    const line = sentence(text, clean, 500);
    if (!line || warned.has(line) || warned.size >= 200) return;
    warned.add(line);
    notice(translate('Codex 提醒：') + line);
  }
  // The sub-agent threads of this conversation, with the name and the task known of each.
  function meet(threadId, { name, task } = {}) {
    const known = helpers.get(threadId) ?? { number: helpers.size + 1 };
    helpers.set(threadId, { number: known.number, name: known.name || clean(name || '').slice(0, 80), task: known.task || word(task) });
    if (helpers.size > 1000) helpers.delete(helpers.keys().next().value);
  }
  function meetThread({ id, parentThreadId, agentNickname, agentRole, source } = {}) {
    if (typeof id !== 'string' || !parentThreadId || parentThreadId !== binding.providerSessionId && !helpers.has(parentThreadId)) return;
    meet(id, { name: helperName(source?.subAgent?.thread_spawn?.agent_path) || agentNickname || agentRole });
  }
  // Remembers the helpers an item names; a helper's own step gets the task it was sent out with.
  function withHelper(item) {
    if (item.type === 'collabAgentToolCall') for (const id of item.receiverThreadIds || []) meet(id, item.tool === 'spawnAgent' ? { task: item.prompt } : {});
    if (item.type !== 'subAgentActivity' || typeof item.agentThreadId !== 'string') return item;
    meet(item.agentThreadId, { name: helperName(item.agentPath) });
    return { ...item, prompt: helpers.get(item.agentThreadId).task };
  }
  function captureCompletedReply(item, turnId) {
    if (item?.type === 'agentMessage' && typeof item.id === 'string' && typeof item.text === 'string') {
      captureReply?.(turnId, item.id, { text: item.text, final: true });
    }
  }
  function applyDelta(method, params) {
    if (typeof params.itemId !== 'string' || !params.itemId || completed.has(params.itemId) || typeof params.delta !== 'string' || !params.delta) return;
    const channel = method.includes('outputDelta') ? 'output' : method.includes('reasoning') ? 'reasoning-summary' : method.includes('plan') ? 'plan' : 'text';
    if (channel === 'text') captureReply?.(params.turnId ?? binding.turnId, params.itemId, { text: params.delta });
    const kind = channel === 'output' ? 'command' : channel === 'reasoning-summary' ? 'reasoning-summary' : channel === 'plan' ? 'plan' : 'agent-message';
    const previous = items.get(params.itemId) || { kind, status: 'running', content: {} };
    const current = { ...previous, content: { ...previous.content } };
    const field = channel === 'output' ? 'output' : 'text';
    let chunk;
    if (channel === 'reasoning-summary' && Number.isSafeInteger(params.summaryIndex)) {
      if (params.summaryIndex < 0 || params.summaryIndex > 64) return;
      const summaries = current.content.summaries ? [...current.content.summaries] : current.content.text ? [current.content.text] : [];
      chunk = appendSummary(summaries, params.summaryIndex, params.delta);
      if (!chunk) return;
      current.content.summaries = summaries;
      delete current.content.text;
    } else {
      const before = current.content[field] || '', room = TEXT_LIMIT - before.length;
      if (room <= 0) return;
      chunk = params.delta.length > room ? detachPrefix(params.delta, room) : params.delta;
      current.content[field] = before + chunk;
    }
    items.set(params.itemId, current);
    if (channel === 'output' && UNFINISHED.includes(current.status)) activeTools.add(params.itemId);
    publish('item.delta', { channel, text: chunk, ...(Number.isSafeInteger(params.summaryIndex) ? { index: params.summaryIndex } : {}) }, { itemId: params.itemId });
  }
  function notification(method, params) {
    if (!params.turnId || params.turnId === binding.turnId) rates.nativeCodex(method, params, now());
    if (method === 'item/started' || method === 'item/completed') {
      const item = params.item;
      if (!item || typeof item.id !== 'string' || !item.id || completed.has(item.id)) return;
      if (item.type === 'contextCompaction') {
        const done = method === 'item/completed';
        compacting = !done;
        publish('context.compacting', { active: !done });
        if (done) {
          completed.add(item.id);
          publish('context.compacted', { trigger: item.trigger === 'manual' ? 'manual' : 'auto',
            preTokens: Number.isSafeInteger(item.preTokens) && item.preTokens >= 0 ? item.preTokens : null,
            postTokens: Number.isSafeInteger(item.postTokens) && item.postTokens >= 0 ? item.postTokens : null });
        }
        return;
      }
      // Codex names a sub-agent's start and end by its thread; older builds named the same in the collab tool call.
      // A message to a sub-agent (interacted) neither starts nor ends it.
      if (item.type === 'subAgentActivity' && typeof item.agentThreadId === 'string' && item.kind !== 'interacted') {
        children[item.kind === 'started' ? 'add' : 'delete'](item.agentThreadId);
        if (item.kind !== 'started') toldEnded(item.agentThreadId);
      }
      if (item.type === 'collabAgentToolCall') for (const id of item.receiverThreadIds || []) {
        const over = HELPER_OVER.includes(item.agentsStates?.[id]?.status);
        if (item.tool === 'closeAgent' || over) children.delete(id);
        else if (HELPER_WORK.includes(item.tool)) children.add(id);
        // A call that gives work can still report the state before it.
        if (item.tool === 'closeAgent' && method === 'item/completed' && item.status !== 'failed') ended.add(id);
        if (item.tool === 'wait' && over) toldEnded(id);
      }
      const live = method === 'item/completed';
      if (live) captureCompletedReply(item, params.turnId ?? binding.turnId);
      const payload = itemPayload(withHelper(item), live, image => renderImage?.(image, 'live'), translate, clean);
      if (item.type === 'userMessage' && (params.turnId ?? binding.turnId) === binding.turnId) {
        if (payload.content.clientMessageId) {
          if (payload.content.clientMessageId === turnClientId) turnClientItemId = item.id;
        } else if (turnClientId && (!turnClientItemId || turnClientItemId === item.id)) {
          turnClientItemId = item.id;
          payload.content.clientMessageId = turnClientId;
        }
      }
      if (!live && ['agentMessage', 'plan', 'reasoning'].includes(item.type) && !payload.content.text) return;
      if (live) completed.add(item.id);
      if (live && spec.owner === 'dispatch' && item.status === 'declined') payload.providerStatus = 'declined';
      if (publish('item.upsert', payload, { itemId: item.id, turnId: params.turnId ?? binding.turnId }) && live) settle(item.id, 'live');
      if (live && handedBack(spec, item)) publish('role.handed_back', { callId: item.id, tool: 'finish_role' }, { turnId: params.turnId ?? binding.turnId });
    } else if (['item/agentMessage/delta', 'item/commandExecution/outputDelta', 'item/reasoning/summaryTextDelta', 'item/plan/delta'].includes(method)) {
      applyDelta(method, params);
    } else if (method === 'turn/diff/updated') publish('turn.diff', { diff: bounded(params.diff) });
    else if (method === 'turn/plan/updated') publish('plan.updated', { explanation: bounded(params.explanation), steps: (params.plan || []).map(x => ({ step: x.step, status: x.status === 'inProgress' ? 'in-progress' : x.status })) });
    else if (method === 'thread/tokenUsage/updated') { const usage = tokenUsage(params.tokenUsage, baseline); cumulative = usage; scheduleUsage(usage); }
    else if (method === 'model/rerouted') {
      const model = typeof params.toModel === 'string' && params.toModel ? params.toModel : null;
      const mismatch = spec.model != null && model != null && model !== spec.model;
      publish('routing.updated', {
        declared: { model: spec.model ?? null, effort: spec.effort ?? null, fast: spec.fast ?? null },
        effective: { model, effort: null, fast: null }, observed: { model: null, effort: null, fast: null },
        reason: mismatch ? 'model_mismatch' : spec.model == null ? params.reason ?? null : null,
      });
    }
    else if (method === 'thread/started') meetThread(params.thread);
    else if (WARNINGS.has(method)) warn(params.message ?? params.summary);
    else if (method === 'error') {
      let code = errorCode(params.error?.codexErrorInfo), message = errorCause(code, params.willRetry);
      if (compacting) {
        // Providers may put an API error object in message. Classify its type,
        // never publish raw JSON, credentials, endpoints or arbitrary server text.
        if ((!code || code === 'other') && typeof params.error?.message === 'string' && params.error.message.length <= 8192) {
          try { code = ({ invalid_request_error: 'badRequest', authentication_error: 'unauthorized', rate_limit_error: 'rateLimitExceeded', api_error: 'internalServerError' })[JSON.parse(params.error.message)?.error?.type]; } catch { }
        }
        message = translate('上下文压缩失败。') + translate(Object.hasOwn(ERRORS, code) ? ERRORS[code] : '服务未能完成压缩。');
        compactionFailed ||= !params.willRetry;
      } else if (!params.willRetry && code !== 'serverOverloaded') {
        // A busy service, or an error without a reason, stays short here: the turn's end follows with the next step.
        message = explain?.(params.error, compactionFailed) ?? message;
      }
      if (!compacting || !params.willRetry) { compacting = false; publish('context.compacting', { active: false }); }
      publish('error', { code: 'provider_error', message, retryable: !!params.willRetry, willRetry: !!params.willRetry, stage: 'turn' });
    }
  }
  // helper(threadId): the name of a sub-agent thread of this conversation, or null for any other thread.
  const helper = threadId => { const known = helpers.get(threadId); return known ? known.name || `#${known.number}` : null; };
  // helperEnded(threadId): it works no more, until its own next turn. helperNotice: a notice of a thread other than the lead's; true for an end.
  const helperEnded = threadId => ended.has(threadId);
  function helperNotice(method, threadId, turnId) {
    const known = helperTurns.get(threadId);
    if (method === 'turn/started') { ended.delete(threadId); helperTurns.set(threadId, { running: turnId, again: !!known }); }
    // The end of another turn than the one that runs came late.
    const over = method === 'thread/closed' || method === 'turn/completed' && !(turnId && known?.running && known.running !== turnId);
    if (over) { ended.add(threadId); helperTurns.set(threadId, { again: true }); }
    return over;
  }
  // The lead's word of an end names no turn of the helper's. While a later turn of it runs, that may be the end of the one before: the
  // helper's own notice tells when this one is over.
  function toldEnded(threadId) {
    const known = helperTurns.get(threadId);
    if (!(known?.running && known.again)) ended.add(threadId);
  }
  return { binding, publish, notification, notice, helper, helperEnded, helperNotice, clean, translate, settle, flushUsage, clearTimers, tokenRate: () => ({ ...rates.snapshot(), model: rates.model }),
    finishTurn(status = 'interrupted', turnItems) {
      flushUsage();
      if (captureReply && Array.isArray(turnItems)) {
        for (const item of turnItems) if (!completed.has(item?.id)) captureCompletedReply(item, binding.turnId);
      }
      compacting = false;
      publish('context.compacting', { active: false });
      for (const [itemId, payload] of items) if (['command', 'tool', 'file-change'].includes(payload.kind) && UNFINISHED.includes(payload.status)
        && itemEvents.get(itemId)?.turnId === binding.turnId) {
        // The drained frame has no trustworthy nested item identity. Missing tool results
        // stay unknown even if the turn failed elsewhere; actual interruption retains its meaning.
        const final = { ...payload, status: dropped && status !== 'interrupted' ? 'unknown' : 'interrupted' };
        completed.add(itemId); publish('item.upsert', final, { itemId });
      }
    },
    // compaction: the turn is a /compact, whose error can come before its item.
    beginTurn(compaction = false) {
      dropped = false; compacting = false; compactionFailed = compaction; baseline = cumulative;
      clearTimers(); lastUsageAt = -Infinity; lastPublishedUsage = null;
      for (let i = events.length - 1; i >= 0; i--) if (['plan.updated', 'turn.diff'].includes(events[i]?.type)) events.splice(i, 1);
    },
    // The process that ran the sub-agents is gone, and they with it.
    forgetChildren() { children.clear(); helpers.clear(); ended.clear(); },
    compacting: () => compacting,
    // Whether an error of this turn is a compaction's, so none of its text may be shown.
    compactionFailed: () => compacting || compactionFailed,
    activity: () => ({ known: true, count: children.size + activeTools.size }),
    snapshot: () => ({ runtimeSessionId: spec.runtimeSessionId, lastSequence: sequence,
      events: [...events.filter(Boolean), ...[...items].map(([itemId, payload]) => ({ ...itemEvents.get(itemId), type: 'item.upsert', payload: materialize(payload) }))]
        .sort((a, b) => a.sequence - b.sequence).map(x => ({ ...x, replay: true })),
      items: [...items].map(([itemId, payload]) => ({ itemId, ...materialize(payload) })) }),
  };
}

module.exports = { createEvents, itemPayload, settleReplayed, turnCompletion, errorCode, limitNotice, inlineImage, userContent };
