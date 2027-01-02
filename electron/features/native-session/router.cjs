const { randomUUID } = require('node:crypto');
const { statSync } = require('node:fs');
const { validEvent, validHistoryPageRequest, id: validId } = require('./validate.cjs');
const { createEventStream } = require('./events.cjs');
const { createStartGate, createStartRoom } = require('./start-gate.cjs');
const { createMessageLog, readRuntimeDiagnostics } = require('./diagnostics.cjs');
const { nextPath, hasMeasuredWindows } = require('./usage.cjs');
const { createSwitches, withinDeadline } = require('./switches.cjs');
const { createModeChanges } = require('./mode-change.cjs');
const { IDLE_PARK_MS, createIdleParker, hasHandoffDraft, isParkCapableRuntime, runtimeParkable } = require('./idle-park.cjs');
const { captureRoomSnapshot, modelOf, rememberRoomInput, SNAPSHOT_ENTRIES } = require('./room-snapshot.cjs');
const { adapters, adapterOf, bindNativeAdapters, defaultNativeAgent, support, supportsNative } = require('../cli-adapters/registry.cjs');
const { locate, writtenIds, savedIds } = require('./arrivals.cjs');
const { retainLimits } = require('../agents/agent-usage.cjs');
const { programWhy, whyText } = require('../../shared/program-refused.cjs');
const { routingOwned, routingPatch, routingText } = require('../agents/agent-command.cjs');
const { hasOwnerMention } = require('../agents/owner-mention.mjs');
const { isLetterText, isNoticeText, rememberOwnerInput, trackLeadTurn, writeLeadPosition, writeLeadTurn } = require('../agents/lead-runs.cjs');
const { letterPlaces } = require('./kept-letters.cjs');
const { processAlive: runningProcess } = require('../team/run-liveness.cjs');
const TAIL_VISIBLE = 20, TAIL_RAW = 80, INITIAL_REPLAY_LIMIT = 40, MAX_HISTORY_CURSORS = 256, MAX_INPUT_RECEIPTS = 2048, MAX_DOUBTS = 100;
const DELTA_COALESCE_MS = 20, DELTA_TEXT_LIMIT = 262144;
const ROUTER_MANAGED = Symbol.for('agentrix.routerManagedStream');
const DEFAULT_SSH_RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 15000];
const DEFAULT_SSH_RECONNECT_STABLE_MS = 60_000;
// How long a message that waited is kept for the CLI's reading of its account. One not known by then is compared with nothing.
const ACCOUNT_READ_MS = 2000;
const FATAL_RECONNECT_CODES = new Set([
  'ssh_auth_cancelled', 'ssh_worker_outdated', 'ENOENT', 'native_cli_required', 'native_cli_outdated',
  'claude_cli_required', 'claude_cli_outdated', 'claude_login_required',
  'codex_cli_required', 'unsupported_codex_version', 'unsupported_codex_capabilities', 'codex_auth_required', 'thread_in_use',
  'agy_cli_required', 'agy_cli_outdated', 'agy_auth_required', 'agy_session_in_use', 'agy_session_not_found', 'agy_role_server_conflict',
]);
// A lost reply to a written request can already mean a new or resumed conversation.
const isFatalReconnectError = (error, nativePolicy) => !!error?.uncertain || ['auth', 'unsupported'].includes(error?.category)
  || FATAL_RECONNECT_CODES.has(error?.code) || !!nativePolicy?.invalidateResume?.(error);
const RESTORE_DELAYS = [1000, 2000];
const START_METHODS = new Set(['initialize', 'config/read', 'skills/list', 'thread/start', 'thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt']);
const START_STAGES = new Set(['initialize', 'capability_probe', 'host_setup', 'thread_start', 'thread_resume']);
const TRANSIENT_START = new Set([
  'timeout', 'rpc_timeout', 'probe_timeout', 'native_ready_timeout', 'sdk_initialization_timeout', 'ETIMEDOUT',
  'process_exited', 'process_failed', 'disconnected', 'connection_reset', 'ECONNRESET',
]);
function transientStartCode(error, nativePolicy) {
  if (error?.missingThread || isFatalReconnectError(error, nativePolicy)) return null;
  const code = error?.code || error?.message;
  if (code === 'write_failed') return ['ECONNRESET', 'EPIPE'].includes(error.cause) ? code : null;
  if (TRANSIENT_START.has(code)) return code;
  return error?.stage === 'capability_probe' && TRANSIENT_START.has(error.category) ? error.category : null;
}
// The codes the page has words for (native-words.ts), so one may stand where nobody wrote a sentence.
const TOLD_CODES = new Set([...FATAL_RECONNECT_CODES, ...TRANSIENT_START, 'write_failed', 'EPIPE', 'EACCES', 'EPERM', 'process_stop_timeout',
  'codex_start_failed', 'agy_start_failed', 'api_unavailable'].filter(code => !['probe_timeout', 'connection_reset'].includes(code)));
const BARE_CODE = /^[a-z][\w.-]*$/i, GENERIC_START = '没有启动成功。', REASON_LIMIT = 2000;
const START_FAILED = '会话没有启动成功，这条消息没有发出。请重新启动后再发一次。';
const CHANGE_LOST = '切换没有完成，会话也没能恢复，这条消息没有发出。请重新连接后再发一次。';
const MOVED_ON = '对话已换成另一段，这条消息没有发出。请确认后再发一次。';
const LOOSER_PERMISSIONS = '权限在切换期间放宽了，这条消息没有发出。请确认后再发一次。';
const OTHER_ACCOUNT = '账号或计费方式在切换期间变了，这条消息没有发出。请确认后再发一次。';
const NOT_AS_SHOWN = '新的 CLI 或它的权限和发送时显示的不一样，这条消息没有发出。请确认后再发一次。';
const NOT_SHOWN = '发送时还没有显示新的 CLI 和它的权限，这条消息没有发出。请确认后再发一次。';
const PICTURES_LEFT_OUT = '(This CLI takes no pictures, so those of the owner are not attached. Where one matters, ask the Researcher what it shows.)';
const NO_PICTURES = '新的 CLI 收不了图片，这条消息没有发出。请去掉图片后再发一次。';
const OTHER_COMMAND = '这是换 CLI 之前输入的命令，没有发给新的 CLI。请确认新的 CLI 有这个命令后再发一次。';
const CHANGED = '会话已变化，请刷新后重试。', SWITCHING = '会话正在切换，请稍后重试。', STARTING = '会话正在启动，请稍后重试。';
const RECONNECTING = '会话正在重新连接，消息尚未发送，请稍后重试。', RECONNECTING_SSH = 'SSH 连接已断开，正在尝试自动重连，消息尚未发送，请等待重连后再试。';
const DISCONNECTED = '会话已断开，消息尚未发送。请先重新连接后再发。', DISCONNECTED_SSH = 'SSH 连接已断开，消息尚未发送。请先重新连接后再发。';
const SLASH_COMMAND = /^\s*\/[a-z][\w:.-]*(?:\s|$)/i;
const UNDELIVERED = '还有消息没有送达。请等它送达，或先按停止，再开始新对话。';
// A CLI cannot be started in a folder that is gone. Each fails with the system's ENOENT, as for a program that is missing, and says so in its
// own way; what is missing is looked at only then. An SSH project's folder is not on this computer, and a role has its own words.
const FOLDER_GONE = '对话所在的文件夹不存在，可能已被移动或删除。请把它放回原处，或从新位置重新添加项目。';
function folderGone({ kind, owner, cwd }, ...said) {
  if (kind === 'ssh' || owner === 'dispatch' || !cwd || !said.some(text => /\bENOENT\b/.test(text))) return false;
  try { return !statSync(cwd, { throwIfNoEntry: false })?.isDirectory(); } catch (error) { return error.code === 'ENOTDIR'; }
}
// A program file on this computer that the system refused to run, which a CLI's own words tell as a failed connection. A Codex failure of a
// later stage has lost what it was about, so its code proves nothing of the program.
function programRefused(error, spec) {
  if (!spec || spec.kind === 'ssh' || !['spawn', 'initialize'].includes(error?.stage ?? 'spawn')) return null;
  const why = programWhy(adapterOf(spec.agent)?.manifest.label, error);
  return why && whyText(why);
}
const startWords = (nativePolicy, error, spec) => error?.message === FOLDER_GONE ? FOLDER_GONE
  : programRefused(error, spec) ?? nativePolicy?.startupMessage?.(error, spec);
// What a failure itself says to the owner of a message it stopped: its sentence, else a code the page can word.
function ownReason(error, { nativePolicy, spec }, fallback) {
  const { code, message, syscall } = error ?? {};
  const stopped = ['interrupted', 'session_closed'].find(known => code === known || message === known);
  if (stopped) return stopped;
  // One written for the owner stands before a CLI's general words for a start that failed.
  const sentence = [/[\u4e00-\u9fff]/.test(message) ? message : null, startWords(nativePolicy, error, spec), syscall ? null : message]
    .find(text => typeof text === 'string' && text.trim() && !BARE_CODE.test(text.trim()) && text.trim() !== GENERIC_START);
  if (sentence) return sentence.trim().slice(0, REASON_LIMIT);
  return [code, message, nativePolicy.startupCode].find(known => TOLD_CODES.has(known)) ?? fallback;
}
// A page of earlier conversations, and how many pages of the provider one request looks through for it.
const EARLIER_ROWS = 30, EARLIER_READS = 20, EARLIER_CURSORS = 32;
const HISTORY_BUSY = '请等当前工作结束后再切换对话。', HISTORY_KEPT = '无法打开这段对话，当前对话已保留。', HISTORY_UNREAD = '没能读取以前的对话。';
const HISTORY_REFUSALS = new Set(['history_busy', 'history_gone', 'history_failed']);
const MISSING_HISTORY = new Set(['resume_unavailable', 'resume_history_unavailable', 'agy_session_not_found']);
const historyRefusal = (code, message) => Object.assign(new Error(message), { code });
// Every refusal of the earlier conversations has one of these codes, and words for the owner where the failure has any.
function asHistoryRefusal(error, record, message) {
  if (HISTORY_REFUSALS.has(error?.code)) return error;
  const gone = MISSING_HISTORY.has(error?.code) || MISSING_HISTORY.has(error?.message) || !!record?.nativePolicy.invalidateResume?.(error);
  const told = gone ? message : startWords(record?.nativePolicy, error, record?.spec) || error?.message || message;
  return Object.assign(historyRefusal(gone ? 'history_gone' : 'history_failed', BARE_CODE.test(told) ? message : told), { cause: error });
}
// How much a permission setting lets a session do without asking.
const PERMISSION_RANK = { ask: 0, risky: 1, config: 1, full: 2 };
// A message that waits with main instead of going out or coming back.
const HOLD = Symbol('hold'), HELD = Symbol('held');
const UNFINISHED_STATUS = new Set(['running', 'in-progress', 'pending']);
const initialReplayPatch = (spec, nativePolicy) => nativePolicy?.structuredHistory && spec.owner !== 'dispatch' && spec.initialReplayLimit === undefined
  ? { initialReplayLimit: INITIAL_REPLAY_LIMIT } : {};
const remoteNative = spec => spec.kind === 'ssh' && supportsNative(spec.agent, spec.kind);
const wirePath = path => path === 'native' ? 'subscription' : path;
// What a replay leaves in the runtime's snapshot alone, for the pane to be given once the start is over (flushBuffered).
const REPLAYED = new Set(['item.upsert', 'context.compacted', 'item.dropped', 'session.notice', 'plan.updated', 'turn.completed']);
// What history says of its last turn, how it ended and its list of steps: nothing of a turn that runs now.
const ofPastTurn = event => event.replay === true && (event.type === 'turn.completed' || event.type === 'plan.updated');
const turnBoundary = event => event.type === 'turn.started' || event.type === 'turn.completed';
const acceptedInput = status => ['queued', 'delivered', 'consumed'].includes(status);
// Only a seat that can have Ultracode names it (a Claude lead's); a missing one is off.
const routeOptions = ({ model = null, effort = null, fast, ultracode } = {}) => ({ model, effort, fast: fast ?? false,
  ...(ultracode !== undefined && { ultracode }) });
const sameRoute = (left, right) => (left.model ?? null) === (right.model ?? null) && (left.effort ?? null) === (right.effort ?? null)
  && (left.fast ?? false) === (right.fast ?? false) && (left.ultracode ?? false) === (right.ultracode ?? false);
// Whether a report from the CLI is about this seat. A seat that names no model or depth takes the CLI's own, and some CLIs have no speed.
const aboutRoute = (declared, target) => !!declared && ['model', 'effort'].every(key => target[key] == null || declared[key] === target[key])
  && (declared.fast == null || declared.fast === (target.fast ?? false));
const asSession = record => ({ identity: record, record, path: record.nativePolicy.path,
  spec: { ...record.spec, providerSessionId: record.providerSessionId ?? record.spec.providerSessionId ?? null } });
// Resolves when the record's running turn or its session ends, and after `ms` in any case: a provider that never confirms a
// stop must not hold whoever waits for it. `settle` ends the wait early and takes it off the record.
function turnEnd(record, ms = 30000) {
  let settle;
  const done = new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    settle = () => {
      clearTimeout(timer); resolve();
      const at = record.turnEnds?.indexOf(settle) ?? -1;
      if (at >= 0) record.turnEnds.splice(at, 1);
    };
  });
  (record.turnEnds ||= []).push(settle);
  return Object.assign(done, { settle });
}
const settleTurnEnds = record => { for (const settle of record.turnEnds?.splice(0) || []) settle(); };
// Provider history replays without Agentrix's own sender flag. Only there are complete system envelopes recognised
// by their text, matched strictly so owner prose is never hidden; role and CI notices have one reader in lead-runs.cjs.
const INTERNAL_ENVELOPES = [
  new RegExp("^Agentrix: the owner has just switched this conversation's mode, which replaces the mode you were told before\\. "
    + 'Agentrix runs this session in (?:native|conductor) mode[:,] [^\\r\\n]+$'),
  // A team change, in its current words and in those of earlier releases, whose conversations can still be replayed.
  new RegExp("^Agentrix: (?:the owner changed (?:this team's roles|model routing)|this is your team as it stands now)\\. These seats replace (?:the ones|any) you were told before, "
    + 'including the table in the routing guide: [^\\r\\n]+$'),
];
const isInternalEnvelope = text => isNoticeText(text) || typeof text === 'string' && INTERNAL_ENVELOPES.some(pattern => pattern.test(text.trim()));
function boundMap(map, key, value) {
  map.set(key, value);
  while (map.size > SNAPSHOT_ENTRIES) map.delete(map.keys().next().value);
}
// A live receipt can settle delivery as unknown on stop. A late send reply or replay cannot undo that receipt.
const inputEvidence = { queued: 1, delivered: 2, unknown: 2, rejected: 3, consumed: 4 };
function inputStatus(previous, next, live = false) {
  const before = inputEvidence[previous] ?? 0, after = inputEvidence[next] ?? 0;
  return after > before || live && after === before ? next : previous;
}
function recordInputStatus(record, clientMessageId, status, reason) {
  if (status === 'rejected') (record.refusals ||= new Map()).set(clientMessageId, reason || record.refusals?.get(clientMessageId) || 'input_rejected');
  const prior = record.inputs.get(clientMessageId);
  if (prior === 'queued' && status !== 'queued') record.queuedCount = Math.max(0, (record.queuedCount || 0) - 1);
  else if (prior !== 'queued' && status === 'queued') record.queuedCount = (record.queuedCount || 0) + 1;
  record.inputs.set(clientMessageId, status);
  if (record.inputs.size <= MAX_INPUT_RECEIPTS) return;
  for (const [id, value] of record.inputs) {
    if (value === 'queued') continue;
    if (['delivered', 'consumed', 'unknown'].includes(value)) record.hasHistory = true;
    record.inputs.delete(id);
    record.leadInputs?.delete(id);
    record.notices?.delete(id);
    record.refusals?.delete(id);
    if (record.inputs.size <= MAX_INPUT_RECEIPTS) break;
  }
}
// What a message that was already answered is told again, with the reason it came back for.
function answered(record, clientMessageId) {
  const status = record.inputs.get(clientMessageId);
  return { clientMessageId, status, ...(status === 'rejected' && { reason: record.refusals.get(clientMessageId) }) };
}
// A message sent again to the runtime that gave it back goes under a new id, for that runtime refuses one it has seen. Everybody else
// knows it by its own: null drops a late event about a sending that is over.
function ownName(record, event) {
  if (!record.aliases?.size) return event;
  const { payload } = event, named = payload.content?.clientMessageId ?? payload.clientMessageId ?? event.itemId;
  const id = record.aliases.get(named) ?? named, wire = record.wires?.get(id);
  if (wire && wire !== named && !event.replay) return null;
  if (id === named) return event;
  return { ...event, itemId: event.itemId === named ? id : event.itemId, payload: { ...payload,
    ...(payload.clientMessageId === named && { clientMessageId: id }),
    ...(payload.content?.clientMessageId === named && { content: { ...payload.content, clientMessageId: id } }) } };
}
const EXTERNAL_CURSOR = /^ext:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function registerExternalCursor(record, providerCursor) {
  if (typeof providerCursor !== 'string' || !providerCursor) return null;
  const byToken = record.historyCursors ||= new Map();
  const byValue = record.historyCursorByValue ||= new Map();
  const existing = byValue.get(providerCursor);
  if (existing) {
    byToken.delete(existing);
    byToken.set(existing, providerCursor);
    return existing;
  }
  if (byToken.size >= MAX_HISTORY_CURSORS) {
    const oldest = byToken.keys().next().value;
    byValue.delete(byToken.get(oldest));
    byToken.delete(oldest);
  }
  const token = `ext:${randomUUID()}`;
  byToken.set(token, providerCursor);
  byValue.set(providerCursor, token);
  return token;
}
const letterItem = ({ id, at, notice: _notice, ...letter }) =>
  [{ kind: 'letter', status: 'completed', content: {}, letter: { ...letter, at } }, { itemId: `letter:${id}`, occurredAtMs: at }];
const isLetterItem = itemId => typeof itemId === 'string' && itemId.startsWith('letter:');
// The provider's pages go on from what this stream still holds, so that nothing it dropped is skipped.
function providerHistoryCursor(record) {
  const held = record.stream.held();
  const cursor = record.runtime?.historyCursor?.({ ...held, items: held.items.filter(({ itemId }) => !isLetterItem(itemId)) });
  return typeof cursor === 'string' && cursor ? cursor : null;
}
function settleHistoryEvent(event) {
  if (event.type !== 'item.upsert' || !UNFINISHED_STATUS.has(event.payload?.status)) return event;
  return { ...event, payload: { ...event.payload, status: 'unknown' } };
}
// The messages Agentrix itself sent to this session, kept within the room snapshot's bound.
function rememberInternal(record, { clientMessageId, text }) {
  const body = typeof text === 'string' ? text : '';
  boundMap(record.internalInputs ||= new Map(), clientMessageId, body);
  boundMap(record.pendingInternals ||= new Map(), clientMessageId, body);
}
function clearPendingInternal(record, clientMessageId) {
  record.automaticInputs?.delete(clientMessageId);
  record.pendingInternals?.delete(clientMessageId);
}
function markInternalItem(record, event) {
  if (event.type !== 'item.upsert' || event.payload.kind !== 'user-message') return event;
  const content = event.payload.content;
  if (!content) return event;
  const itemId = event.itemId;
  const directId = content.clientMessageId || itemId;
  let matchedId = record.internalInputs?.has(directId) ? directId : itemId && record.internalItems?.get(itemId) || null;
  let internal = content.internal === true || !!matchedId || !!(itemId && record.internalItems?.has(itemId));
  if (!internal && !event.replay && !content.clientMessageId && typeof content.text === 'string') {
    const turnClientId = event.turnId && record.internalTurns?.get(event.turnId);
    if (turnClientId && record.internalInputs?.get(turnClientId) === content.text) {
      matchedId = turnClientId;
      internal = true;
    } else if (record.pendingInternals?.size) {
      for (const [id, text] of record.pendingInternals) {
        if (text === content.text) { matchedId = id; internal = true; break; }
      }
    }
  }
  // Agentrix sends pictures with a letter alone: any other message with some is the owner's, though its only words are a note main added to it.
  const pictured = !!content.images?.length || content.imagesOmitted === true;
  if (!internal && (pictured ? isLetterText : isInternalEnvelope)(content.text)) internal = true;
  if (!internal) return event;
  if (matchedId) record.pendingInternals?.delete(matchedId);
  if (itemId) boundMap(record.internalItems ||= new Map(), itemId, matchedId);
  if (content.internal === true && (content.clientMessageId || !matchedId)) return event;
  return {
    ...event,
    payload: {
      ...event.payload,
      content: { ...content, ...(!content.clientMessageId && matchedId && { clientMessageId: matchedId }), internal: true },
    },
  };
}
function markOwnerMentionItem(event) {
  if (event.type !== 'item.upsert' || !['agent-message', 'plan'].includes(event.payload?.kind)) return event;
  const content = event.payload.content;
  if (!content || content.discarded === true) return event;
  const mentions = hasOwnerMention(content.text);
  if (mentions === (content.mentionsOwner === true)) return event;
  const next = { ...content };
  if (mentions) next.mentionsOwner = true;
  else delete next.mentionsOwner;
  return { ...event, payload: { ...event.payload, content: next } };
}
const switchStartReasons = {
  cli_not_installed: '本机未安装目标命令行工具。',
  api_unavailable: 'Claude API 路径当前不可用，请检查 API 密钥和额度。',
  codex_auth_required: '请先登录 Codex。',
  switch_target_unavailable: '当前安装不支持目标运行方式。',
  native_ready_timeout: '目标命令行工具握手超时。',
  rpc_timeout: '目标命令行工具握手超时。',
  timeout: '目标命令行工具握手超时。',
  resume_not_idle: '目标会话连接后未进入空闲状态。',
};
// The router's own sentences a message can come back with, which the diagnostic log may hold (createMessageLog).
const OWN_WORDS = [START_FAILED, CHANGE_LOST, MOVED_ON, LOOSER_PERMISSIONS, OTHER_ACCOUNT, NOT_AS_SHOWN, NOT_SHOWN, NO_PICTURES, OTHER_COMMAND, CHANGED,
  SWITCHING, STARTING, RECONNECTING, RECONNECTING_SSH, DISCONNECTED, DISCONNECTED_SSH, routingOwned().message, ...Object.values(switchStartReasons)];
function startupError(error, message, fallback) {
  const result = Object.assign(new Error(message), { code: error.code ?? fallback });
  for (const key of ['stage', 'method', 'category', 'exitCode', 'signal', 'uncertain']) {
    if (error[key] !== undefined) result[key] = error[key];
  }
  return result;
}
// The failure of a CLI's start as the owner is told it.
function launchFailure(spec, error) {
  if (!folderGone(spec, error?.code, error?.message)) return error;
  return Object.assign(startupError(error, FOLDER_GONE), { beforeInput: true, cause: error });
}
function switchStartupError(error, spec) {
  // The owner's stop is no failure of the CLI.
  if (error.code === 'interrupted') return error;
  const code = error.code ?? (/^[a-z][\w.-]+$/.test(error.message) ? error.message : 'switch_start_failed');
  const policy = adapterOf(spec.agent)?.nativePolicy;
  const reason = (Object.hasOwn(switchStartReasons, code) && switchStartReasons[code]) || (error.beforeInput ? error.message : null)
    || startWords(policy, error, spec);
  return Object.assign(startupError(error, reason || code, code), { beforeInput: !!reason, confirmed: error.confirmed });
}
function waitReconnectDelay(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  if (!(ms > 0)) return Promise.resolve(true);
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(true); }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
const ABORTED = Symbol('aborted');
// The step's outcome, or ABORTED once the signal aborts: a provider step that ignores close() never holds a reconnect's cancel.
function untilAborted(step, signal) {
  if (signal.aborted) {
    // The step can have ended the wait itself: its own failure is then nobody's to hear.
    Promise.resolve(step).catch(() => {});
    return Promise.resolve(ABORTED);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(step).then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); });
  });
}
function reconnectFailureReason(error, spec, nativePolicy, isSsh, attempts, fallback) {
  // A stop ended the reconnect: what is left to tell is why the session closed.
  if (!isSsh) return error?.code !== 'interrupted' && startWords(nativePolicy, error, spec) || fallback || null;
  if (error?.code === 'ssh_auth_cancelled') return '已取消 SSH 连接，自动重连已停止。请点击重新连接重试。';
  const raw = typeof error?.message === 'string' ? error.message.trim() : '';
  const detail = nativePolicy.startupMessage?.(error, spec) || (raw && !/^[a-z][\w.-]*$/i.test(raw) ? raw : null);
  if (isFatalReconnectError(error, nativePolicy) && detail) return detail;
  return detail ? `SSH 自动重连失败（已重试 ${attempts} 次）：${detail}`
    : `SSH 连接已断开，自动重连 ${attempts} 次均失败，请检查网络或服务器后重试。`;
}
// One shared coalescing timer flushes every streaming session together instead of arming one timer per session.
function createDeltaScheduler(delayMs) {
  const queue = new Set();
  let timer = null;
  function tick() {
    timer = null;
    const ready = [...queue];
    queue.clear();
    for (const flush of ready) flush();
  }
  return {
    schedule(flush) {
      queue.add(flush);
      if (timer) return;
      timer = setTimeout(tick, delayMs);
      timer.unref?.();
    },
    cancel(flush) {
      queue.delete(flush);
      if (!queue.size && timer) { clearTimeout(timer); timer = null; }
    },
    clear() {
      queue.clear();
      if (timer) { clearTimeout(timer); timer = null; }
    },
  };
}

function createCoalescedStream(spec, onEvent, now, scheduler) {
  const stream = createEventStream({ ...spec, [ROUTER_MANAGED]: false }, onEvent, now);
  let pending = null, providerId = spec.providerSessionId || null, turnId = null, coalescing = true;

  function flush() {
    scheduler.cancel(flush);
    if (!pending) return null;
    const batch = pending;
    pending = null;
    const text = batch.chunks.length === 1 ? batch.chunks[0] : batch.chunks.join('');
    stream.provider(batch.providerId);
    stream.turn(batch.turnId);
    return stream.publish('item.delta', { ...batch.payload, text }, {
      itemId: batch.itemId, replay: false, occurredAtMs: batch.occurredAtMs, silent: false,
    });
  }

  function canCoalesce(batch, payload, itemId) {
    return batch.itemId === itemId
      && batch.payload.channel === payload.channel
      && (batch.payload.index ?? null) === (payload.index ?? null)
      && batch.providerId === providerId
      && batch.turnId === turnId
      && batch.length + payload.text.length <= DELTA_TEXT_LIMIT;
  }

  function publish(type, payload, options = {}) {
    if (type === 'item.delta' && !options.replay && !options.silent && typeof payload?.text === 'string') {
      if (!payload.text.length) return null;
      if (coalescing) {
        const itemId = options.itemId ?? null;
        if (pending && canCoalesce(pending, payload, itemId)) {
          pending.chunks.push(payload.text);
          pending.length += payload.text.length;
          return null;
        }
        if (pending) flush();
        pending = {
          itemId, payload, chunks: [payload.text], length: payload.text.length,
          providerId, turnId, occurredAtMs: options.occurredAtMs ?? null,
        };
        scheduler.schedule(flush);
        return null;
      }
    }
    if (pending) {
      // Meter ticks carry no item content; let them pass without shattering the active delta batch.
      if ((type === 'usage.updated' || type === 'limits.updated') && !options.replay && !options.silent
        && pending.providerId === providerId && pending.turnId === turnId) {
        stream.provider(providerId);
        stream.turn(turnId);
        return stream.publish(type, payload, options);
      }
      flush();
    }
    stream.provider(providerId);
    stream.turn(turnId);
    return stream.publish(type, payload, options);
  }

  return {
    runtimeSessionId: stream.runtimeSessionId,
    publish, flush,
    drain() { coalescing = false; return flush(); },
    discard() { coalescing = false; scheduler.cancel(flush); pending = null; },
    historyEvent: stream.historyEvent,
    provider(id) { providerId = id; if (!pending) stream.provider(id); },
    turn(id) { turnId = id; if (!pending) stream.turn(id); },
    snapshot(options) { flush(); return stream.snapshot(options); },
    historyPage(options) { flush(); return stream.historyPage(options); },
    held() { flush(); return stream.held(); },
  };
}

function createRouter({
  settings, resolveSpec, emit, changed = () => {}, now = Date.now,
  ownerTime = now, onOwnerRead = () => {},
  saveSession = () => {}, saveModelOptions = () => {}, invalidateSession = () => {}, saveInterrupted = () => {}, readHistory = async (_, { agent }) => ({ [agent]: null }),
  earlierConversations = async () => [], listEarlier = async () => ({ sessions: [], nextCursor: null }),
  readCommands = async () => [],
  activateNative = () => {}, routingApplied, bindRouting,
  prepareConversation = () => {}, conversationChanged, refreshHandoff, rememberNativeInput, observeNativeMemory,
  chooseSwitchTarget, checkSwitchTarget, prepareHandoff, reserveLeadHandoff, sendSwitchHandoff, reopenHistory, settleLeadSwitch, savePendingLeadSwitch = () => {},
  rooms, roomRoles = () => [], roomError = () => {}, claimRoomNote = () => null, onOwnerReply, onOwnerStop, staysStopped = () => false, observeSubagents = null,
  settleStart = () => {}, programStarts = () => {}, isStartupRestore, pendingStartupRestore, refreshProxy, sessionProxy, leadTurnEnded = () => {},
  keptLetters = () => [], membersWorking = () => 0, stopMembers = async () => {}, ownerPermissions = () => undefined,
  isFocused = () => false, hasDraft = () => false, hasOpenDispatch = () => false, hasWaitingRoomMail = () => false, hasPendingMode = () => false,
  onForgetProject = null, onClose = null, processAlive = runningProcess,
  heldMessages = null, diagnosticLog = null, processBudget = null, switchOptions = {}, reconnectOptions = {}, parkOptions = {}, ...providers
}) {
  const reconnectDelays = Array.isArray(reconnectOptions.delays) && reconnectOptions.delays.length ? reconnectOptions.delays : DEFAULT_SSH_RECONNECT_DELAYS;
  const reconnectStableMs = Number.isFinite(reconnectOptions.stableMs) ? reconnectOptions.stableMs : DEFAULT_SSH_RECONNECT_STABLE_MS;
  const idleParkMs = Number.isFinite(parkOptions.idleMs) ? parkOptions.idleMs : IDLE_PARK_MS.idle;
  const startupRestoredParkMs = Number.isFinite(parkOptions.startupRestoredMs) ? parkOptions.startupRestoredMs : IDLE_PARK_MS.startupRestored;
  const parkSweepMs = Number.isFinite(parkOptions.sweepMs) ? parkOptions.sweepMs : IDLE_PARK_MS.sweep;
  const nativeAdapterOf = bindNativeAdapters(providers);
  // The existing key and billing endpoints belong to the API provider.
  const { native: api } = nativeAdapterOf(defaultNativeAgent);
  // Closed sessions whose process would not stop and still runs. Each keeps its conversation reserved until that process has gone.
  const lingering = new Set();
  // Ends the waits for a process that is slow to exit when the router closes.
  const quitting = Promise.withResolvers();
  quitting.promise.catch(() => {});
  const sessions = new Map(), busy = new Map(), occupied = new Set(), closing = new Map(), reconnecting = new Map();
  // The pane's own start() in flight, settled once busy is released; a send that arrives meanwhile waits for it.
  const starting = new Map(), forgotten = new Map(), resolvingSpec = new Set();
  const redirecting = new Map(), finishingReconnect = new Map();
  // Panes whose /new still looks at, or stops, the members at work. Their notices wait as they do while a conversation starts.
  const leaving = new Set();
  const startingPane = id => starting.has(id) || busy.has(id) || redirecting.has(id) || leaving.has(id);
  const reconnectingPane = id => reconnecting.has(id) || finishingReconnect.has(id);
  const changingPane = id => startingPane(id) || reconnectingPane(id) || closing.has(id) || conversations.has(id);
  function isOwnerStopped(id, runtimeSessionId) {
    const record = sessions.get(id);
    return !!(record && (!runtimeSessionId || record.spec.runtimeSessionId === runtimeSessionId)
      && !record.stopping && !record.disposed && record.ownerInterrupted);
  }
  // Whether this notice was given to the session before the owner's stop, and the owner has sent it nothing since: one that came back is the stop's.
  const stopTookBack = (id, clientMessageId) => sessions.get(id)?.stopTook?.has(clientMessageId) === true;
  function canFlushRecord(id, record) {
    return !closed && !!record && sessions.get(id) === record && !record.retiring && !record.releasing
      && !record.stopping && !record.disposed && !record.ownerInterrupted
      && !startingPane(id) && !reconnectingPane(id)
      && !ended.has(record.lastState) && !ended.has(runtimeStatus(record).state);
  }
  const enterStart = createStartGate(), failedStarts = new Map();
  const startRoom = createStartRoom(processBudget, id => { if (!closed) changed(id); });
  const startupBlocked = id => failedStarts.get(id) === 'blocked';
  // A cancelled SSH shell login and a refused native start wait for the same owner action.
  function setStartupBlocked(id, blocked) {
    if (blocked) failedStarts.set(id, 'blocked');
    else if (startupBlocked(id)) failedStarts.delete(id);
  }
  // The record a pane's /new starts and has not taken yet: closing the pane or the router closes it too.
  const conversations = new Map(), routes = new Map();
  const revision = id => routes.get(id)?.version ?? 0;
  // The owner's messages on their way in each pane (underWay: from send() to its answer), and those that wait for a change of its session to end (items, in the order
  // they were sent, and current, the one being given out). `reads`: what ends the wait for each account reading before a release.
  // commands: the `!` commands no session has yet.
  const panes = new Map(), commands = new Set();
  let sendOrder = 0, accountEpoch = 0;
  // While the app is about to close for an update (pauseTurns): settled once it stays after all, or closes. kept: the owner's messages and commands
  // no session has, on the disk too: those on their way as it begins, and all sent since. asked: the owner asked for that update, which is then a quit.
  let pause = null;
  // unsure: its CLI was given it and may have read it. One the session gave back it has not.
  const isUnsure = ({ taken, said }) => !taken && ['delivered', 'unknown'].includes(said);
  const rowOf = item => {
    const { id, command = false, at, message: { clientMessageId, text, images } } = item;
    return { terminalId: id, command, ...(at && { at }), ...(isUnsure(item) && { unsure: true }), message: { clientMessageId, text, images } };
  };
  function keepOver(item) {
    if (!pause) return;
    const { message: { clientMessageId } } = item;
    heldMessages?.keep({ ...rowOf(item), ...(pause.asked && { unsent: true }) });
    pause.kept.add(clientMessageId);
  }
  // Off the disk again: its session is about to have it, or the owner has it back. The app's end leaves it there, for the next start.
  function letGo({ message: { clientMessageId } }) {
    if (!closed && pause?.kept.has(clientMessageId) && heldMessages?.drop([clientMessageId]) !== false) pause.kept.delete(clientMessageId);
  }
  // What the owner sent and no session has, in the order it was sent.
  const undeliveredItems = () => [...commands, ...[...panes.values()].flatMap(({ underWay, items, current }) =>
    [...new Set([...items, ...[...underWay, current].filter(item => item && !item.handed)])])].sort((a, b) => a.order - b.order);
  // The owner's messages this pane's session was given and its CLI has not read, whole, whatever became of their events (item.said). Where the runtime does not
  // say readsLater, a CLI has begun on what was delivered to it.
  function untakenItems(id) {
    const record = sessions.get(id), { unread, runtime } = record ?? {};
    const waits = [...unread?.values() ?? []].filter(({ taken, said }) => !taken && (!said || said === 'queued' || said === 'delivered' && runtime?.readsLater));
    const wireId = ({ message: { clientMessageId } }) => record.wires?.get(clientMessageId) ?? clientMessageId;
    const written = waits.length ? writtenIds(record, waits.filter(({ said }) => said === 'delivered').map(wireId)) : null;
    // One the CLI wrote in its conversation is read, however long its receipt takes.
    return waits.filter(item => {
      if (!written.has(wireId(item))) return true;
      item.said = 'consumed'; unread.delete(item.message.clientMessageId);
      recordInputStatus(record, item.message.clientMessageId, 'consumed');
      tellRead(item);
      return false;
    });
  }
  const waitsIn = id => [...new Set([...undeliveredItems().filter(item => item.id === id), ...untakenItems(id)])].sort((a, b) => a.order - b.order);
  heldMessages?.readWaiting?.(waitsIn);
  // The owner's messages nobody can tell the arrival of, by pane, as this start of the app heard it; those of the last start are heldMessages'.
  const doubted = new Map();
  function doubt({ spec: { terminalId } }, { id, source, at, told, message: { clientMessageId } }) {
    const items = doubted.get(terminalId) ?? new Map();
    doubted.set(terminalId, items.set(clientMessageId, { id, source, at, told }));
    if (items.size > MAX_DOUBTS) items.delete(items.keys().next().value);
  }
  const doubtsIn = id => new Set([...doubted.get(id)?.keys() ?? [], ...heldMessages?.unsure?.(id) ?? []]);
  // It is in the agent's own saved conversation, so it arrived: off the disk first, and then the window is told. It belongs to no turn of this session.
  function arrived(record, clientMessageId) {
    const { terminalId: id } = record.spec;
    tellRead(doubted.get(id)?.get(clientMessageId));
    doubted.get(id)?.delete(clientMessageId); heldMessages?.arrived?.(id, clientMessageId);
    recordInputStatus(record, clientMessageId, 'consumed');
    record.stream.turn(null);
    record.stream.publish('input.receipt', { clientMessageId, status: 'consumed' }, { replay: true });
    record.stream.turn(record.turnActive ? record.liveTurnId ?? null : null);
  }
  // Read once more where a doubt came up meanwhile. A conversation that cannot be read leaves every doubt as it is, and one whose process is gone is read once
  // it is open again: reading starts none.
  async function settleDoubts(record) {
    const { terminalId: id } = record.spec;
    const isCurrent = () => !closed && sessions.get(id) === record && !record.releasing && !isParked(record) && !ended.has(runtimeStatus(record).state);
    if (record.settling) { record.settleAgain = true; return; }
    record.settling = true;
    try {
      do {
        record.settleAgain = false;
        const sentAs = new Map([...doubtsIn(id)].map(clientMessageId => [record.wires?.get(clientMessageId) ?? clientMessageId, clientMessageId]));
        if (!sentAs.size || !isCurrent()) return;
        const saved = await savedIds(record.runtime, sentAs.keys());
        if (isCurrent()) for (const wire of saved) arrived(record, sentAs.get(wire));
      } while (record.settleAgain);
    } catch (error) { recordDiagnostic('history_unavailable', record, { error }); } finally { record.settling = false; }
  }
  // Those of these ids, as they were sent, that the pane's saved conversation has; null where it cannot be read, which proves nothing.
  async function savedInputs(id, ids) {
    const record = sessions.get(id);
    if (!record) return new Set();
    try { return await savedIds(record.runtime, ids); }
    catch (error) { recordDiagnostic('history_unavailable', record, { error }); return null; }
  }
  // What no CLI has read as the app ends, in the order it was sent. An automatic update sends by itself what no session had (keepOver), so that is not among it then.
  const goesOut = () => !!pause && !pause.asked;
  function waitingItems() {
    const undelivered = undeliveredItems(), untaken = [...sessions.keys()].flatMap(untakenItems).filter(item => !undelivered.includes(item));
    return [...goesOut() ? [] : undelivered, ...untaken].sort((a, b) => a.order - b.order);
  }
  const leaveRows = (items = waitingItems()) => heldMessages?.leaveUnsent(items.map(rowOf), !goesOut()) ?? { count: 0 };
  async function untilUnpaused() { while (pause && !closed) await pause.promise; }
  const holding = id => !!(panes.get(id)?.items.length || panes.get(id)?.current);
  function pendingRoute(id) {
    const version = busy.get(id) ?? reconnecting.get(id)?.version;
    return version !== undefined && version !== revision(id) ? routes.get(id) : null;
  }
  const routeTimeout = switchOptions.routingTimeoutMs ?? 5000;
  const leadCandidates = new WeakSet(), restoredPanes = new Map(), emptySegments = new Map();
  const roomSegmentIdOf = record => record?.roomSegmentId ?? record?.spec.runtimeSessionId;
  const providerId = record => record?.providerSessionId ?? record?.spec.providerSessionId ?? null;
  // A fresh SSH thread can have an id before its first turn, even after repeated reconnects.
  const historyId = record => {
    const { spec } = record;
    if (!remoteNative(spec) || record.nativePolicy.rememberModelOptions) return providerId(record);
    if (!spec.providerSessionId && !record.turnRevision && !record.ownerInput) return null;
    return record.savedId ?? null;
  };
  function retainedSegment(id, agent, previous, requestedResume, sessionId, providerSessionId) {
    if (!requestedResume || sessionId) return null;
    if (previous?.spec.agent === agent && historyId(previous) === (providerSessionId ?? null)) {
      return { segmentId: roomSegmentIdOf(previous), startedAt: previous.roomStartedAt };
    }
    const kept = !providerSessionId && emptySegments.get(id);
    return kept?.agent === agent ? kept : null;
  }
  const agents = Object.fromEntries(adapters().map(({ manifest: { id } }) => [id, { path: null, reason: null, limits: null }]));
  // `accountLimits`: per project and agent, the account reading that usage() or holdLimits() was last given.
  const projectLimits = new Map(), accountLimits = new Map(), historyReads = new Map(), draftPanes = new Set();
  let closed = false, focusedId = null;
  const ended = new Set(['stopped', 'failed', 'disconnected']);
  const isParked = record => record?.runtime?.parked === true;
  const isCardFocused = id => focusedId === id || isFocused(id) === true;
  const hasCardDraft = (id, record) => draftPanes.has(id) || hasDraft(id) === true
    || hasHandoffDraft(record?.handoff) || hasHandoffDraft(switches.handoff(id));
  function isParkCandidate(id, record) {
    if (closed || !record || sessions.get(id) !== record) return false;
    if (record.disposed || record.stopping || record.releasing || record.retiring || record.staged) return false;
    if (record.spec.owner === 'dispatch' || record.spec.kind === 'ssh' || remoteNative(record.spec)) return false;
    if (!isParkCapableRuntime(record.runtime) || isParked(record) || record.parking || record.waking) return false;
    return !ended.has(record.lastState) && !ended.has(runtimeStatus(record).state);
  }
  function canParkRecord(id, record) {
    if (!isParkCandidate(id, record)) return false;
    if (startingPane(id) || reconnectingPane(id) || closing.has(id) || conversations.has(id)) return false;
    const status = runtimeStatus(record);
    if (record.turnActive || (record.lastState && record.lastState !== 'idle') || status.state !== 'idle') return false;
    if (status.requests?.length || record.openRequests?.size) return false;
    if ((record.ownerSends || 0) > 0 || (record.queuedCount || 0) > 0 || (record.activeSends || 0) > 0) return false;
    if (modeChanges.state(record) || record.modeFlight || hasPendingMode(id)) return false;
    if (!settledPhase(id) || record.routing || record.routingTarget || pendingRoute(id) || holding(id)
      || leadCandidates.has(record) || restoredPanes.has(id) || switches.recovering(id)) return false;
    if (hasOpenDispatch(id) || hasWaitingRoomMail(id) || isCardFocused(id) || hasCardDraft(id, record)) return false;
    return runtimeParkable(record.runtime);
  }
  const parkDueAt = record => record.turnActive || record.idleSince == null ? null
    : record.idleSince + (record.restoredUntouched ? startupRestoredParkMs : idleParkMs);
  async function parkRecord(id, record) {
    if (!canParkRecord(id, record)) return false;
    let parked = false;
    const task = (async () => {
      try { parked = await record.runtime.park() === true; }
      catch (error) { recordDiagnostic('park_failed', record, { error }); parked = false; }
    })().finally(() => {
      if (record.parking === task) record.parking = null;
      parker.sync();
    });
    record.parking = task;
    await task;
    if (parked) { record.wakeFailure = null; freeRoom(record); }
    return parked;
  }
  const parker = createIdleParker({
    entries: () => sessions.entries(), isCandidate: isParkCandidate, canPark: canParkRecord,
    park: parkRecord, dueAt: parkDueAt, now, sweepMs: parkSweepMs,
  });
  processBudget?.setFreeIdle(parker.freeNow);
  function touchRecord(record, { clearRestored = true, idle = !record?.turnActive } = {}) {
    if (!record) return;
    if (clearRestored) record.restoredUntouched = false;
    record.idleSince = idle ? now() : null;
    parker.sync();
  }
  const interrupted = () => Object.assign(new Error('本轮已中断。'), { code: 'interrupted' });
  function freeRoom(record) {
    const release = record.room;
    record.room = null;
    release?.();
  }
  const roomWaits = new Set();
  // Closing the record, or the owner's stop, ends the wait.
  async function takeRoom(record) {
    if (record.room) return;
    const wait = record.roomWait = new AbortController();
    roomWaits.add(record);
    try {
      record.room = await startRoom.acquire(record.spec, wait.signal, () => {
        const id = record.spec.terminalId;
        if (starting.has(id) && sessions.get(id) === record) announceStart(record);
      });
    } catch (error) {
      // The budget's own error is not worded for the owner.
      throw wait.signal.aborted ? interrupted() : error;
    } finally { record.roomWait = null; roomWaits.delete(record); }
    if (wait.signal.aborted) { freeRoom(record); throw interrupted(); }
  }
  async function launchWithRoom(record, open) {
    await takeRoom(record);
    if (record.releasing) throw interrupted();
    try { return await open(); }
    catch (error) { freeRoom(record); throw error; }
  }
  // Every start, resume and wake of a conversation's process. It holds its room until the process ends or is released.
  function launch(record, method, ...args) {
    const open = () => { programStarts(record.spec.terminalId); return record.runtime[method](...args); };
    const opening = startRoom.guards(record.spec) ? launchWithRoom(record, open) : open();
    return opening?.catch ? opening.catch(error => { throw launchFailure(record.spec, error); }) : opening;
  }
  // The same of what the runtime itself tells of that failure, in the order it does: its error, and the state and receipts that name only a code.
  function toldFailure(record, event) {
    const { type, payload } = event, startup = type === 'error' && payload.stage === 'startup';
    if (event.replay || !startup && !(type === 'session.state' && ended.has(payload.state)) && !(type === 'input.receipt' && payload.status === 'rejected')) return event;
    const gone = folderGone(record.spec, payload.code, payload.message, payload.reason);
    if (startup) record.goneCode = gone ? payload.code : null;
    if (!gone && !(payload.reason && payload.reason === record.goneCode)) return event;
    return { ...event, payload: { ...payload, [startup ? 'message' : 'reason']: FOLDER_GONE } };
  }
  function announceStart(record) {
    if (record.announced) return;
    record.announced = true;
    record.stream.publish('session.state', { state: 'starting', reason: null });
  }
  // A session whose wake failed stays released: its reason is told once, by the runtime or else here, and the owner's next order
  // tries again. One that cannot go on is disconnected and waits for Reconnect.
  function failWake(record, error) {
    const id = record.spec.terminalId, told = error?.message || 'wake_failed';
    // A provider's numeric code says nothing to the owner: its start failure has a code of its own.
    const code = typeof error?.code === 'number' ? record.nativePolicy.startupCode || 'wake_failed' : error?.code || 'wake_failed';
    const reason = startWords(record.nativePolicy, error, record.spec) || told;
    // A bare code (rpc_timeout) is no reason for the owner.
    const message = BARE_CODE.test(reason) ? GENERIC_START : reason;
    // `reason`: what the owner's messages that waited for this wake come back with.
    const failure = record.wakeFailure = Object.assign(new Error(message), { code, cause: error, reason: ownReason(error, record, 'wake_failed') });
    record.wakeFailures++;
    if (closed || record.disposed || record.stopping || record.releasing || sessions.get(id) !== record) return failure;
    recordDiagnostic('wake_failed', record, { error, reason });
    if (isParked(record)) {
      if (!record.wakeTold) record.stream.publish('error', { code, message, retryable: true, willRetry: false, stage: 'startup' });
    } else if (!ended.has(record.lastState)) {
      record.lastState = 'disconnected';
      record.stream.provider(providerId(record));
      record.stream.publish('session.state', { state: 'disconnected', reason });
    }
    return failure;
  }
  // A wake that fails for a passing reason is tried once more, for every order that waits for it: none has been written yet. What the runtime
  // told of the first try is kept back until that is known.
  async function launchWake(record, stops) {
    const { terminalId: id } = record.spec;
    record.wakeErrors = [];
    try { await launch(record, 'wake'); return; }
    catch (error) {
      const again = transientStartCode(error, record.nativePolicy) && isParked(record) && record.stops === stops && !closed && !record.disposed
        && !record.stopping && !record.releasing && !record.retiring && sessions.get(id) === record;
      if (!again) {
        for (const event of record.wakeErrors) publishEvent(record, event);
        throw error;
      }
      recordDiagnostic('startup_retry', record, { error });
    } finally { record.wakeErrors = null; }
    await launch(record, 'wake');
  }
  function wakeRecord(record) {
    if (!record || closed || record.disposed || record.stopping || record.releasing) return Promise.resolve(false);
    if (record.waking) return record.waking;
    if (!record.parking && !isParked(record)) return Promise.resolve(false);
    const { stops } = record;
    record.wakeTold = false;
    const task = (async () => {
      if (record.parking) await record.parking.catch(() => {});
      const id = record.spec.terminalId;
      if (closed || record.disposed || record.stopping || record.releasing || sessions.get(id) !== record) return false;
      if (!isParked(record) || typeof record.runtime.wake !== 'function') return false;
      if (record.stops !== stops) throw interrupted();
      try { await launchWake(record, stops); }
      catch (error) { throw error?.code === 'interrupted' ? error : failWake(record, error); }
      if (closed || record.disposed || record.stopping || record.releasing || sessions.get(id) !== record) return false;
      const status = runtimeStatus(record);
      if (ended.has(record.lastState) || ended.has(status.state)) {
        throw failWake(record, Object.assign(new Error(status.reason || 'wake_failed'), { code: 'wake_failed' }));
      }
      // Notices do not wake a session whose wake failed: they are held, and go now.
      if (record.wakeFailure) flushHeld(record);
      record.wakeFailure = null;
      record.restoredUntouched = false;
      record.idleSince = now();
      return true;
    })().finally(() => {
      if (record.waking === task) record.waking = null;
      parker.sync();
    });
    record.waking = task;
    return task;
  }
  // An order that waits for a wake is lost to a stop, or to a failed wake, that came after the order did.
  const arrival = ({ stops, wakeFailures }) => ({ stops, wakeFailures });
  function assertWanted(record, arrived) {
    if (record.stops !== arrived.stops) throw interrupted();
    if (isParked(record) && record.wakeFailure && record.wakeFailures !== arrived.wakeFailures) throw record.wakeFailure;
  }
  async function wakeFor(record, arrived) {
    assertWanted(record, arrived);
    try { await wakeRecord(record); }
    catch (error) {
      assertWanted(record, arrived);
      if (error.code !== 'interrupted') throw error;
      // The stop came before this order, which had only joined the wake it ended.
      await wakeRecord(record);
    }
    assertWanted(record, arrived);
  }
  function warm(id) {
    if (closed) return Promise.resolve(false);
    const record = sessions.get(id);
    if (!record || record.disposed || record.stopping || record.releasing) return Promise.resolve(false);
    if (!record.parking && !isParked(record) && !record.waking) {
      if (!ended.has(record.lastState) && !ended.has(runtimeStatus(record).state)) touchRecord(record);
      return Promise.resolve(false);
    }
    return wakeRecord(record).catch(() => false);
  }
  function focusChanged(id) {
    const next = typeof id === 'string' && id ? id : null;
    focusedId = next;
    const record = next ? sessions.get(next) : null;
    if (record && !record.disposed && !record.stopping && !record.releasing) {
      record.restoredUntouched = false;
      if (record.parking || isParked(record) || record.waking) void warm(next);
    }
    parker.sync();
  }
  function draftChanged(id, active) {
    if (typeof id !== 'string' || !id) return;
    if (active) draftPanes.add(id);
    else draftPanes.delete(id);
    parker.sync();
  }
  const deltaScheduler = createDeltaScheduler(DELTA_COALESCE_MS);
  const eventStream = spec => createCoalescedStream(spec, event => { emit(event); changed(spec.terminalId, event); }, now, deltaScheduler);
  function lookupHistory(id, agent, list, env) {
    return readOnce(id, [agent, list], signal => readHistory(id, { signal, agent, list, env }));
  }
  // A read of the provider's history, shared while it is on its way. Closing the pane ends it.
  function readOnce(id, about, read) {
    if (closed) return Promise.reject(new Error('session_closed'));
    const key = JSON.stringify([id, ...about]);
    if (historyReads.has(key)) return historyReads.get(key).task;
    const entry = { terminalId: id, abort: new AbortController() };
    entry.task = Promise.resolve().then(() => {
      if (entry.abort.signal.aborted) throw new Error('session_closed');
      return read(entry.abort.signal);
    }).finally(() => { if (historyReads.get(key) === entry) historyReads.delete(key); });
    historyReads.set(key, entry); return entry.task;
  }
  // The conversations before this one that are this pane's lead's own and that no session has open.
  async function ownEarlier({ spec }) {
    const ids = await earlierConversations(spec);
    return new Set(ids.filter(id => !occupied.has(`${spec.agent}:${id}`)));
  }
  // The provider's pages from `cursor` on. One it gave before ends them.
  async function* providerPages(record, signal, cursor) {
    const { runtimeSessionId, terminalId } = record.spec, visited = new Set();
    for (let reads = 0; reads < EARLIER_READS; reads++) {
      const page = await listEarlier(record.spec, { signal, ...(cursor && { cursor }) });
      signal.throwIfAborted();
      if (current(terminalId, runtimeSessionId) !== record) throw new Error(CHANGED);
      visited.add(cursor);
      const next = page?.nextCursor && !visited.has(page.nextCursor) ? page.nextCursor : null;
      yield { from: cursor, next, sessions: Array.isArray(page?.sessions) ? page.sessions : [] };
      if (!next) return;
      cursor = next;
    }
  }
  const earlierRow = ({ id, title, at }) => ({ id, title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 240) : null,
    at: Number.isSafeInteger(at) && at >= 0 ? at : null });
  // One page for the window. Its cursors belong to this session alone, and one asked for again gives the same page.
  async function earlierPage(record, token, signal) {
    const pages = record.earlierPages ??= new Map(), begin = token ? pages.get(token) : { rows: [], listed: [], more: true };
    if (!begin) throw historyRefusal('history_failed', CHANGED);
    const owned = await ownEarlier(record), listed = new Set(begin.listed), rows = begin.rows.filter(({ id }) => owned.has(id));
    const unseen = () => [...owned].some(id => !listed.has(id));
    let { more, next } = begin;
    if (more && rows.length < EARLIER_ROWS && unseen()) for await (const page of providerPages(record, signal, next)) {
      for (const session of page.sessions) {
        if (!owned.has(session?.id) || listed.has(session.id)) continue;
        listed.add(session.id);
        boundMap(record.earlierFrom ??= new Map(), session.id, page.from);
        rows.push(earlierRow(session));
      }
      more = !!page.next; next = page.next;
      if (rows.length >= EARLIER_ROWS || !unseen()) break;
    }
    more &&= unseen();
    const left = rows.splice(EARLIER_ROWS);
    if (!more && !left.length) return { sessions: rows, nextCursor: null };
    const nextCursor = randomUUID();
    if (pages.size >= EARLIER_CURSORS) pages.delete(pages.keys().next().value);
    pages.set(nextCursor, { rows: left, listed: [...listed], more, next });
    return { sessions: rows, nextCursor };
  }
  // The chosen conversation as its provider has it now: looked for where it was listed, then from the newest on.
  async function findEarlier(record, id, signal) {
    if (!(await ownEarlier(record)).has(id)) throw historyRefusal('history_gone', HISTORY_KEPT);
    for (const cursor of new Set([record.earlierFrom?.get(id), undefined])) {
      for await (const { sessions } of providerPages(record, signal, cursor)) {
        const found = sessions.find(session => session?.id === id);
        if (found) return earlierRow(found);
      }
    }
    throw historyRefusal('history_gone', HISTORY_KEPT);
  }
  // A running session's path.
  function selection(spec) {
    const { native, nativePolicy } = nativeAdapterOf(spec.agent);
    const { path, wire } = nativePolicy.select?.(native, spec, spec.terminalId, settings.get(), { running: true })
      ?? { path: nativePolicy.path, wire: null };
    return { path, reason: wire };
  }
  function pathChanged(agent, path, reason) {
    agents[agent] = { ...agents[agent], path, reason };
  }
  const runtimeStatus = record => record.runtime.status ? record.runtime.status() : record.runtime.snapshot();
  function publishPath(record, payload) {
    record.lastPathReason = payload.reason ?? null;
    return record.stream.publish('path.changed', payload);
  }
  function trackStreamMeta(record, event) {
    if (event.type === 'path.changed') record.lastPathReason = event.payload?.reason ?? null;
    else if (event.type === 'request.opened' && event.payload?.requestId) (record.openRequests ??= new Set()).add(event.payload.requestId);
    else if (event.type === 'request.resolved' && event.payload?.requestId) record.openRequests?.delete(event.payload.requestId);
    else if (event.type === 'error' && event.payload?.stage === 'startup') record.wakeTold = true;
  }
  function current(id, runtimeSessionId) {
    if (closed) throw new Error('session_closed');
    const record = sessions.get(id);
    if (!record || record.spec.runtimeSessionId !== runtimeSessionId) throw new Error(CHANGED);
    // Resolve again: a removed project must not leave an accessible runtime.
    resolveSpec(id, record.spec.agent, false, true);
    return record;
  }
  // The session a message for `runtimeSessionId` goes to. The window hears a moment late that a session was replaced to keep its conversation
  // (a lead move that failed, a seat its process could not take): what it sends meanwhile is for that same conversation.
  function addressed(id, runtimeSessionId) {
    const record = sessions.get(id);
    return record?.replaced?.has(runtimeSessionId) ? record.spec.runtimeSessionId : runtimeSessionId;
  }
  function requireStarted(record) {
    if (reconnecting.has(record.spec.terminalId)) throw new Error('SSH 连接已断开，正在尝试自动重连，请等待重连后再试。');
    if (busy.has(record.spec.terminalId)) throw new Error(STARTING);
  }
  function requireStable(record) {
    if (!settledPhase(record.spec.terminalId) || record.retiring) throw new Error(SWITCHING);
  }
  // `code`: of the failure behind the reason, for the diagnostic log alone.
  function unsent(record, message, reason, code) {
    messages?.end(record.spec.terminalId, message.clientMessageId, 'rejected', { reason, code }, record);
    recordInputStatus(record, message.clientMessageId, 'rejected', reason);
    record.stream.publish('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: message.text, images: message.images, clientMessageId: message.clientMessageId, unsent: true } }, { itemId: message.clientMessageId });
    record.stream.publish('input.receipt', { clientMessageId: message.clientMessageId, status: 'rejected', reason });
    return { status: 'rejected', reason };
  }
  // What a conversation may do as it opens: what Settings say now or, on the thread the owner chose it for, a stricter choice (/permissions).
  // One that only goes on in a new process keeps what it has.
  function openingPermissions(spec) {
    const settled = nativeAdapterOf(spec.agent).nativePolicy.permissions && ownerPermissions(spec.agent);
    if (!settled) return;
    const kept = spec.providerSessionId && spec.permissionChoices?.get(spec.providerSessionId);
    const stricter = kept && PERMISSION_RANK[kept] < PERMISSION_RANK[settled] ? kept : null;
    spec.chosenPermissions = kept || null;
    // How much 'config' allows only the runtime can read: it opens with the kept choice where that is the stricter one, and tells which it took.
    spec.keptPermissions = settled === 'config' ? stricter : null;
    spec.permissions = spec.keptPermissions ? settled : stricter ?? settled;
  }
  // A choice looser than Settings ends with the session, so no later start opens wider than Settings by itself.
  function choosePermissions(record, value) {
    const { spec } = record, rank = PERMISSION_RANK[value];
    spec.chosenPermissions = rank < PERMISSION_RANK.full && rank <= PERMISSION_RANK[ownerPermissions(spec.agent)] ? value : null;
    spec.keptPermissions = null;
    spec.permissionChoices?.keep(providerId(record), spec.chosenPermissions);
  }
  function makeRecord(spec, staged = false, onStageLost) {
    const { nativePolicy } = nativeAdapterOf(spec.agent);
    const record = { spec, nativePolicy, runtime: null, lock: null, inputs: new Map(), staged, buffered: [], roomStartedAt: now(),
      stops: 0, wakeFailures: 0 };
    record.stream = eventStream(spec);
    attachRuntime(record, onStageLost);
    return record;
  }
  function attachRuntime(record, onStageLost) {
    const { spec, nativePolicy } = record, { native } = nativeAdapterOf(spec.agent);
    const receive = (event, memoryOnly = false) => {
      if (record.receive !== receive) return;
      event = toldFailure(record, event);
      if (!event.replay && event.type === 'session.state' && ended.has(event.payload.state)) freeRoom(record);
      if (nativePolicy.structuredHistory && !memoryOnly && !event.replay && event.providerSessionId !== (record.providerSessionId ?? null)) {
        confirmThread(record, event);
      }
      if (record.announced && event.type === 'session.state' && event.payload.state === 'starting') return;
      if (record.staged) {
        record.buffered.push([event, memoryOnly]);
        if (event.type === 'session.state' && ended.has(event.payload.state)) onStageLost?.(event.payload.state);
        return;
      }
      forward(record, event, memoryOnly);
    };
    // The runtimes hand off assistant text before building the bounded renderer event.
    if (observeNativeMemory && spec.owner === 'gui') receive.captureReply = (turnId, itemId, payload) =>
      receive({ type: 'reply.capture', turnId, itemId, payload }, true);
    nativePolicy.configure?.(spec, () => settings.get(), () => selection(spec).path === nativePolicy.path);
    record.receive = receive;
    spec[ROUTER_MANAGED] = true;
    // What a freed conversation does itself (a !command's output, older history, a permission change) waits for room as a message does.
    spec.requestWake = () => wakeFor(record, arrival(record));
    spec.accountScope = () => accountScope(spec);
    spec.openedPermissions = value => { spec.permissions = value; };
    record.runtime = native.create(spec, receive);
    record.runtimeClose = null;
  }
  function bindHost(record, fresh) {
    record.runtime.bindHost?.();
    bindRouting?.(record.spec, providerId(record), fresh, (id, receipt) => trackNotice(record, id, { receipt }));
  }
  function rememberSession(record, providerSessionId) {
    if (providerSessionId === (record.savedId ?? null)) return;
    record.savedId = providerSessionId;
    saveSession(record.spec.terminalId, { agent: record.spec.agent, providerSessionId, ...(record.nativePolicy.historyList && { cwd: record.spec.cwd }) });
    observeRoom(record);
  }
  function opened(record, startup, resume, restoredUntouched = false) {
    const { spec, nativePolicy } = record;
    if (record.providerSessionId === undefined) record.providerSessionId = startup?.providerSessionId ?? spec.providerSessionId;
    if (record.providerSessionId && (nativePolicy.structuredHistory || remoteNative(spec) && resume)) rememberSession(record, record.providerSessionId);
    if (record.staged) { record.staged = false; flushBuffered(record); }
    record.roomReady = true;
    record.restoredUntouched = restoredUntouched === true;
    if (!record.turnActive && record.idleSince == null) record.idleSince = now();
    parker.sync();
    void settleDoubts(record);
  }
  function rememberRuntimeEvent(spec, event) {
    try { observeNativeMemory?.(spec, event); } catch {}
  }
  function rememberRuntimeInput(spec, message, source) {
    try { rememberNativeInput?.(spec, message, source); } catch {}
  }
  function observeRoom(record, selected = false) {
    if (!rooms || !record.roomReady || record.spec.owner !== 'gui') return;
    const { spec, roomModel, roomStartedAt } = record;
    const providerSessionId = historyId(record);
    if (record.roomBinding?.id === providerSessionId && record.roomBinding.model === roomModel) return;
    let segmentId = roomSegmentIdOf(record);
    record.roomBinding = { id: providerSessionId, model: roomModel };
    try {
      rooms.observe({ ...spec, runtimeSessionId: segmentId, providerSessionId }, roomStartedAt, { model: roomModel, roles: roomRoles(spec), selected });
      if (!providerSessionId && !record.savedId && !record.roomSegmentId && rooms.context) {
        try {
          const activeId = rooms.context(spec.projectId, spec.terminalId)?.segmentId;
          if (activeId && activeId !== segmentId) { segmentId = activeId; record.roomSegmentId = segmentId; }
        } catch {}
      }
    } catch (error) { roomError(error); }
    if (providerSessionId) emptySegments.delete(spec.terminalId);
    else emptySegments.set(spec.terminalId, { agent: spec.agent, segmentId, startedAt: roomStartedAt });
  }
  function commitExplicitNewConversation(previous, priorRoom, record) {
    if (!rooms?.commit || record.spec.owner !== 'gui') return;
    const { spec } = record;
    if (!previous && (!priorRoom?.segmentId || priorRoom.segmentId === spec.runtimeSessionId)) return;
    const source = previous
      ? { spec: { ...previous.spec, runtimeSessionId: roomSegmentIdOf(previous), providerSessionId: historyId(previous) }, record: previous }
      : { spec: { ...spec, agent: priorRoom.lead?.agent || spec.agent, runtimeSessionId: priorRoom.segmentId, providerSessionId: null } };
    const target = { ...spec, runtimeSessionId: roomSegmentIdOf(record), providerSessionId: historyId(record) };
    try {
      rooms.commit(source, target, record.roomStartedAt, {
        sourceRoles: previous ? roomRoles(previous.spec) : [], targetRoles: roomRoles(spec), targetModel: record.roomModel, newConversation: true,
      });
    } catch (error) { roomError(error); }
    emptySegments.delete(spec.terminalId);
  }
  function roomEvent(record, event) {
    if (!rooms || record.spec.owner !== 'gui') return;
    if (!event.replay && event.type === 'routing.updated') record.roomModel = modelOf(event) ?? record.roomModel;
    if (record.roomModel && event.itemId && !event.replay && (event.type === 'item.upsert' || event.type === 'item.delta')) {
      const models = record.roomModels ||= new Map();
      if (models.get(event.itemId) !== record.roomModel) {
        models.set(event.itemId, record.roomModel);
        if (models.size > SNAPSHOT_ENTRIES) models.delete(models.keys().next().value);
      }
    }
    observeRoom(record);
  }
  const diagnosticFields = record => ({ agent: record.spec.agent, kind: record.spec.kind || 'local', terminalId: record.spec.terminalId,
    runtimeSessionId: record.spec.runtimeSessionId, providerSessionId: providerId(record), hosts: record.runtime?.connection?.hosts });
  function recordDiagnostic(eventName, record, { code = null, reason = null, error = null, diagnostics = null } = {}) {
    if (!diagnosticLog || !record) return;
    const fields = diagnosticFields(record);
    const pending = diagnostics ? Promise.resolve(diagnostics) : readRuntimeDiagnostics(record.runtime, error);
    void pending.then(info => diagnosticLog.record({
      event: eventName, ...fields,
      code: code ?? error?.code ?? error?.message ?? null, reason: reason ?? error?.message ?? null,
      exitCode: info?.exitCode ?? null, signal: info?.signal ?? null, stderr: info?.stderr ?? null,
      hosts: record.runtime?.connection?.hosts,
    })).catch(() => {});
  }
  // What an owner's message meets as it is sent; null for a session that has ended, or none.
  function stateMet(id) {
    const record = sessions.get(id);
    if (changing(id) || switches.moving(id) || !settledPhase(id) || record?.retiring) return 'switching';
    if (reconnectingPane(id)) return 'reconnecting';
    if (startingPane(id)) return 'starting';
    if (!record || ended.has(record.lastState)) return null;
    if (record.parking || record.waking || isParked(record)) return 'waking';
    const { state } = runtimeStatus(record);
    if (record.turnActive || state === 'waiting') return 'running';
    return ['starting', 'running', 'idle'].includes(state) ? state : null;
  }
  const messages = diagnosticLog && createMessageLog({ now, words: OWN_WORDS, describe: diagnosticFields, state: stateMet,
    write: line => { Promise.resolve().then(() => diagnosticLog.record(line)).catch(() => {}); } });
  function canAutoReconnectIdle(id, record, previousState) {
    if (closed || record.releasing || record.retiring || busy.has(id) || reconnecting.has(id)) return false;
    if (record.spec.owner === 'dispatch') return false;
    const isSsh = remoteNative(record.spec);
    if (!isSsh) {
      if (!record.nativePolicy.historyList || !providerId(record)) return false;
    }
    if (record.reconnectedAt != null && (!isSsh || now() - record.reconnectedAt < reconnectStableMs)) return false;
    if (previousState !== 'idle' || record.turnActive || record.lastTurnStatus === 'unknown') return false;
    if (record.ownerSends || (record.queuedCount || 0) > 0 || runtimeStatus(record).requests?.length) return false;
    const switchPhase = switches.state(id)?.phase;
    return !switchPhase || switchPhase === 'stable';
  }
  const neededNow = (id, record) => remoteNative(record.spec) || isCardFocused(id) || hasOpenDispatch(id) || hasWaitingRoomMail(id)
    || hasCardDraft(id, record);
  // A local pane nobody needed when its process ended stays down. The first notice for it is that need: a role's end can still be on
  // its way when the process goes, and no longer counts as an open role. A lead whose seat moved to another CLI waits for the owner.
  function reconnectForNotice(id, record) {
    const event = record.leftDown;
    if (!event || !canAutoReconnectIdle(id, record, 'idle')) return false;
    const target = leadTarget(asSession(record));
    if (target && target.agent !== record.spec.agent) return false;
    record.leftDown = null;
    reconnectIdle(id, record, event);
    return true;
  }
  async function prepareRemoteResume(id, record, startup) {
    const { spec, nativePolicy, runtime } = record;
    const prepared = await nativePolicy.prepareResume(runtime, { allowFresh: false, silent: spec.owner !== 'dispatch' });
    return adoptPrepared(id, record, startup, prepared);
  }
  // A started resume reads its earlier messages from the transcript alone: waiting for the CLI here left the pane blank.
  async function replaySavedHistory(id, record, startup) {
    const { spec, nativePolicy, runtime } = record;
    let replayed;
    try { replayed = await nativePolicy.replayHistory(runtime, { silent: spec.owner !== 'dispatch' }); }
    catch (error) {
      if (remoteNative(spec)) throw error;
      // A transcript this computer cannot read costs the pane its earlier messages, never the session.
      recordDiagnostic('history_unavailable', record, { error });
      return startup;
    }
    return adoptPrepared(id, record, startup, replayed);
  }
  function adoptPrepared(id, record, startup, prepared) {
    const { spec } = record;
    record.preparedResume = true;
    // One the server no longer has: the runtime said so and went on in a new one, so the pane forgets it. A record closed
    // meanwhile is no longer the pane's and changes nothing saved.
    if (!prepared?.providerSessionId && !record.releasing) {
      invalidateSession(id, spec.providerSessionId, spec.agent);
      spec.providerSessionId = record.savedId = record.providerSessionId = null;
      record.roomSegmentId = null;
      releaseLock(record);
    }
    return { ...startup, providerSessionId: prepared?.providerSessionId ?? null };
  }
  async function attemptReconnect(id, record, entry, isSsh, signal) {
    const { spec, nativePolicy } = record, { agent } = spec, { providerSessionId } = entry;
    const lock = providerSessionId ? `${agent}:${providerSessionId}` : null;
    if (lock && occupied.has(lock)) throw Object.assign(new Error('该会话正在其他终端运行。'), { code: 'agy_session_in_use' });
    const nextSpec = { ...spec, runtimeSessionId: randomUUID(), providerSessionId, ...(providerSessionId ? initialReplayPatch(spec, nativePolicy) : {}) };
    delete nextSpec.onSubagent;
    observeSubagents?.(nextSpec, nativePolicy);
    const next = makeRecord(nextSpec, true);
    next.savedId = record.savedId;
    next.handoff = record.handoff;
    next.roomSegmentId = roomSegmentIdOf(record);
    next.roomStartedAt = record.roomStartedAt;
    next.aliases = record.aliases;
    next.lock = lock;
    if (lock) occupied.add(lock);
    entry.attempt = next;
    let connected = false;
    try {
      let startup = await untilAborted(launch(next, providerSessionId ? 'resume' : 'start', nextSpec), signal);
      if (startup !== ABORTED && isSsh && providerSessionId && nativePolicy.prepareResume) {
        startup = await untilAborted(prepareRemoteResume(id, next, startup), signal);
      }
      if (closed || signal.aborted || sessions.get(id) !== record || record.stopping) return null;
      if (record.ownerInterrupted) next.ownerInterrupted = true;
      next.reconnectedAt = now();
      sessions.set(id, next);
      opened(next, startup, !!providerSessionId);
      observeRoom(next);
      bindHost(next, !providerSessionId);
      const selected = wirePath(nativePolicy.path);
      publishPath(next, { previous: selected, selected, reason: null });
      pathChanged(agent, nativePolicy.path, null);
      if (switches.rebindFailure(record, asSession(next))) {
        leadCandidates.add(next);
        next.stream.publish('switch.updated', switches.state(id));
      }
      changed(id);
      connected = true;
      return next;
    } catch (error) {
      const failDiag = diagnosticLog ? readRuntimeDiagnostics(next.runtime, error) : null;
      recordDiagnostic('reconnect_failed', next, { error, diagnostics: failDiag });
      throw error;
    } finally {
      entry.attempt = null;
      if (!connected) await closeBeforeReuse(record, next);
    }
  }
  async function finishReconnect(id, record, next, entry, isSsh, signal) {
    // A saved change cancels the unbound channel. If takeover fails, only then resume the original conversation.
    const live = () => !closed && !signal.aborted && sessions.get(id) === (next ?? record)
      && !(next ?? record).stopping && !(next ?? record).disposed;
    const sameRouteTarget = currentRecord => {
      const target = routes.get(id)?.target ?? null;
      if (target) return { target, sameAgent: true };
      const desired = leadTarget(asSession(currentRecord));
      return { target: desired, sameAgent: !desired || desired.agent === currentRecord.spec.agent };
    };
    while (live() && revision(id) !== entry.version && routes.has(id)) {
      if (!next) record.retiring = true;
      const activeRecord = next ?? record;
      const { target, sameAgent } = sameRouteTarget(activeRecord);
      if (sameAgent) {
        await applyRouting(id, target ?? activeRecord.spec).catch(() => {});
        while (!closed && !signal.aborted && sessions.get(id)?.routing) await sessions.get(id).routing.catch(() => {});
        next = sessions.get(id) === record ? null : sessions.get(id);
        break;
      }
      await reconcileLead(activeRecord.spec.projectId, new Set([id]));
      if (next || !live() || record.stopError) break;
      if (switches.state(id)?.outcome !== 'failed') {
        const latest = sameRouteTarget(record);
        if (!latest.sameAgent) break;
        await applyRouting(id, latest.target ?? record.spec).catch(() => {});
        while (!closed && !signal.aborted && sessions.get(id)?.routing) await sessions.get(id).routing.catch(() => {});
        next = sessions.get(id) === record ? null : sessions.get(id);
        break;
      }
      entry.version = revision(id);
      entry.opening = new AbortController();
      entry.refreshRouting = null;
      reconnecting.set(id, entry);
      try { next = await attemptReconnect(id, record, entry, isSsh, AbortSignal.any([signal, entry.opening.signal])); }
      catch (error) {
        if (!closed && !signal.aborted && sessions.get(id) === record) {
          record.reconnecting = false;
          if (!record.stopError) record.retiring = false;
          record.lastState = 'disconnected';
          record.stream.provider(entry.providerSessionId);
          record.stream.publish('session.state', { state: 'disconnected', reason: reconnectFailureReason(error, record.spec, record.nativePolicy, isSsh, 1, null) });
        }
        return;
      } finally { if (reconnecting.get(id) === entry) reconnecting.delete(id); }
    }
    // A failed write died with its channel. Recheck even without a save during this reconnect.
    const refresh = entry.refreshRouting ?? record.checkRouting;
    if (next && live() && refresh) await refresh(id);
    while (!closed && !signal.aborted && sessions.get(id)?.routing) await sessions.get(id).routing.catch(() => {});
    if (finishingReconnect.get(id) === entry) finishingReconnect.delete(id);
    const active = sessions.get(id);
    if ((next || active !== record) && !closed && !signal.aborted && canFlushRecord(id, active)
      && settledPhase(id) && switches.state(id)?.outcome !== 'stopped' && !switches.awaitingLeadInput(id, active.spec.runtimeSessionId)) {
      return settleLeadSwitch?.(id);
    }
  }
  function reconnectIdle(id, record, disconnectEvent) {
    const { spec, nativePolicy } = record, isSsh = remoteNative(spec);
    const providerSessionId = historyId(record);
    const delays = isSsh ? reconnectDelays : [0];
    const disconnectDiag = diagnosticLog ? readRuntimeDiagnostics(record.runtime) : null;
    recordDiagnostic('disconnected', record, { code: disconnectEvent.payload.reason, reason: disconnectEvent.payload.reason, diagnostics: disconnectDiag });
    record.reconnecting = true;
    record.releasing = true;
    if (isSsh) {
      record.stream.provider(providerSessionId);
      record.stream.publish('session.state', { state: 'disconnected', reason: 'SSH 连接已断开，正在尝试自动重连…' });
    }
    const abort = new AbortController();
    const entry = {
      providerSessionId, version: revision(id), opening: new AbortController(),
      async cancel() {
        abort.abort();
        await entry.task;
        if (record.stopError) throw record.stopError;
      },
    };
    const task = (async () => {
      let lastError = null, tried = 0;
      try {
        await closeBeforeReuse(record, record);
        const signal = AbortSignal.any([abort.signal, entry.opening.signal]);
        for (let attempt = 0; attempt < delays.length; attempt++) {
          if (!await waitReconnectDelay(delays[attempt], signal)) return;
          if (closed || signal.aborted || sessions.get(id) !== record) return;
          if (isSsh && attempt > 0) {
            record.stream.publish('session.state', { state: 'disconnected', reason: `SSH 连接已断开，正在自动重连（第 ${attempt + 1}/${delays.length} 次）…` });
          }
          tried = attempt + 1;
          // An empty SSH pane may start fresh once. A failed start that already named a thread gets one exact resume.
          const resumeFresh = !providerSessionId && !!entry.providerSessionId;
          try {
            const next = await attemptReconnect(id, record, entry, isSsh, signal);
            if (next || signal.aborted || closed) return next;
          } catch (error) {
            if (record.stopError) throw error;
            lastError = error;
            if (!error?.code) recordDiagnostic('reconnect_failed', record, { error });
            if (signal.aborted || closed || sessions.get(id) !== record) return;
            if (isSsh && providerSessionId && nativePolicy.invalidateResume?.(error)) invalidateSession(id, providerSessionId, spec.agent);
            if (resumeFresh || isFatalReconnectError(error, nativePolicy)) break;
          }
        }
        if (closed || abort.signal.aborted || sessions.get(id) !== record || !record.reconnecting) return;
        record.reconnecting = false;
        const reason = reconnectFailureReason(lastError, spec, nativePolicy, isSsh, tried || delays.length, disconnectEvent.payload.reason);
        record.stream.provider(entry.providerSessionId);
        record.stream.publish('session.state', { state: 'disconnected', reason });
      } catch (error) {
        if (!record.stopError) throw error;
        record.reconnecting = false;
        if (!closed && !abort.signal.aborted && sessions.get(id) === record) {
          recordDiagnostic('reconnect_failed', record, { error });
          record.stream.publish('session.state', { state: 'disconnected', reason: error.code || error.message });
        }
      } finally {
        if (reconnecting.get(id) === entry) {
          finishingReconnect.set(id, entry);
          reconnecting.delete(id);
        }
      }
    })().then(next => finishReconnect(id, record, next, entry, isSsh, abort.signal))
      .finally(() => { if (finishingReconnect.get(id) === entry) finishingReconnect.delete(id); })
      .catch(roomError);
    entry.task = task;
    reconnecting.set(id, entry);
  }
  // A new event of this session's runtime that the checks accept. One they refuse is dropped, but a refused turn end still ends the
  // lead's turn, and is logged: the role tools and the batch of the roles the turn started wait on that end (role-batches.cjs).
  function ownEvent(record, event) {
    const { spec } = record;
    if (event?.projectId !== spec.projectId || event.terminalId !== spec.terminalId || event.runtimeSessionId !== spec.runtimeSessionId
      || record.epoch && event.connectionEpoch !== record.epoch || !(event.sequence > (record.sequence || 0))) return false;
    if (validEvent(event)) return true;
    if (event.type === 'turn.completed' && event.replay !== true && sessions.get(spec.terminalId) === record && !record.reconnecting) {
      recordDiagnostic('turn_end_refused', record, { code: 'invalid_event', reason: String(event.payload?.status ?? '').slice(0, 40) });
      endLeadTurn(record);
    }
    return false;
  }
  // Background work that asks while the lead moves gets no card, and no answer would leave it waiting: it is denied and the owner told.
  async function denyWhileMoving(record, { requestId, title }) {
    // The runtime tells of a request while it still opens it.
    await Promise.resolve();
    try { await record.runtime.answer(requestId, { decision: 'deny', reason: 'lead-moving' }); }
    catch { return; /* The stop or the process's end took it back first. */ }
    record.stream.publish('error', { code: 'switch_request_denied', message: `换总指挥期间已自动拒绝：${title || '操作'}`,
      retryable: false, willRetry: false, stage: 'switch' });
  }
  // The change is over and this session goes on: once a stop under way has ended, what its CLI starts or asks is its own again.
  function endSwitchStop(record) {
    const end = () => { if (settledPhase(record.spec.terminalId)) record.switchStop = false; };
    if (record.interrupting) record.interrupting.then(end, end); else end();
  }
  function afterSwitchStop(record, event) {
    if (event.replay) return event;
    if (event.type === 'turn.completed' && event.turnId && record.liveTurnId && (event.turnId !== record.liveTurnId || !record.turnActive)) return;
    if (record.switchStop) {
      if (event.type === 'turn.started') return;
      if (event.type === 'request.opened' && (!settledPhase(record.spec.terminalId) || record.routingTarget)) {
        void denyWhileMoving(record, event.payload);
        return;
      }
      if (event.type === 'turn.completed') return { ...event, payload: { ...event.payload, status: 'interrupted' } };
    }
    if (event.type === 'routing.updated') {
      // A report about a superseded seat says nothing of this one. One about this seat is told, above all where it differs.
      const seat = record.routingTarget ?? record.confirmedRoute;
      if (seat && !aboutRoute(event.payload.declared, seat)) return;
    }
    return event;
  }
  function forwardRetiringReceipt(record, event) {
    if (closed || record.reconnecting || event.replay || event.type !== 'input.receipt'
      || event.provider !== record.spec.agent || !ownEvent(record, event)) return;
    record.epoch = event.connectionEpoch; record.sequence = event.sequence;
    event = ownName(record, event);
    if (!event || takeBack(record, event)) return;
    event = receiveInput(record, event);
    if (!event) return;
    rememberRuntimeEvent(record.spec, event);
    record.stream.provider(event.providerSessionId); record.stream.turn(event.turnId);
    record.stream.publish(event.type, event.payload, { itemId: event.itemId, replay: false, occurredAtMs: event.occurredAtMs, silent: false });
  }
  // A receipt that goes no further, its session being closed or replaced, is still the last word on its message: the diagnostic log has it.
  // One about a message that waits here again, or went to another session, is of a sending that is over.
  function droppedReceipt(record, event) {
    if (!event || event.replay || event.type !== 'input.receipt') return;
    const { clientMessageId, status, reason } = event.payload, item = record.unread?.get(clientMessageId);
    if (item && (item.taken || item.given !== record)) return;
    if (item) item.said = status;
    messages?.end(record.spec.terminalId, clientMessageId, inputStatus(record.inputs.get(clientMessageId), status, true), { reason }, record);
  }
  function publishKept(record, letters) {
    for (const [payload, options] of letters.map(letterItem)) record.stream.publish('item.upsert', payload, { ...options, replay: true, silent: true });
  }
  function publishEvent(record, event) {
    trackStreamMeta(record, event);
    const placed = event.replay && event.type === 'item.upsert' && record.spec.owner === 'gui' && (record.letters ??= letterPlaces(keptLetters(record.spec))).around(event);
    if (placed) publishKept(record, placed.before);
    record.stream.provider(event.providerSessionId); record.stream.turn(event.turnId);
    record.stream.publish(event.type, event.payload, { itemId: event.itemId, replay: event.replay, occurredAtMs: event.occurredAtMs, silent: event.replay === true });
    if (placed) publishKept(record, placed.after);
  }
  // An Agentrix wake-up must not be shown or remembered as the owner's message.
  function markOwnWords(record, event) {
    if (event.type === 'turn.started') {
      if (record.automaticInputs?.delete(event.payload.clientMessageId)) {
        event = { ...event, payload: { ...event.payload, origin: 'automatic' } };
      }
      if (event.turnId && record.internalInputs?.has(event.payload.clientMessageId)) {
        boundMap(record.internalTurns ||= new Map(), event.turnId, event.payload.clientMessageId);
      }
    }
    return markOwnerMentionItem(markInternalItem(record, event));
  }
  // The local lead's turn, as its role tools read it: the owner's words that started it and the batch of the roles it starts
  // (lead-runs.cjs). A turn that ends, or that a new one replaces, lists that batch.
  function followLeadTurn(record, event) {
    const { spec, nativePolicy } = record, turn = record.leadTurn?.id;
    if (event.replay || spec.owner !== 'gui' || !spec.bootstrapFile || !trackLeadTurn(record, event, { steered: nativePolicy.steersTurn === true })) return;
    writeLeadTurn(spec.bootstrapFile, record);
    if (turn && record.leadTurn?.id !== turn) void leadTurnEnded(spec, turn);
  }
  // Tells main, once, that the CLI has read a message of the owner's, with when they sent it.
  function tellRead(item) {
    if (item?.source !== 'owner' || item.told) return;
    item.told = true;
    onOwnerRead(item.id, item.at);
  }
  // A message is read once its receipt says so, or once the agent puts out anything in the turn that began with it: until then the CLI may still refuse it,
  // and Antigravity's receipt comes only as the turn ends.
  function followRead(record, event) {
    const { type, payload, replay } = event;
    if (replay) return;
    if (turnBoundary(event)) record.begunWith = payload.clientMessageId;
    const isOutput = type === 'item.delta' || type === 'item.upsert' && payload.kind !== 'user-message';
    const isTaken = type === 'input.receipt'
      && (payload.status === 'consumed' || payload.status === 'delivered' && record.nativePolicy.steersTurn === true);
    if (isOutput || isTaken) tellRead(record.unread?.get(isTaken ? payload.clientMessageId : record.begunWith));
  }
  function followTurn(record, event) {
    if (!turnBoundary(event) || ofPastTurn(event)) return;
    if (event.type === 'turn.started') {
      if (!event.replay) { record.liveTurnId = event.turnId; record.restoredUntouched = false; record.idleSince = null; }
      record.turnActive = true; record.lastTurnStatus = null; record.confirmedRoute = null;
      return;
    }
    record.turnActive = false; record.lastTurnStatus = event.payload.status; settleTurnEnds(record);
    record.restoredUntouched = false;
    record.idleSince = now();
    if (event.payload.status === 'completed') record.reconnectedAt = null;
  }
  // False when the state goes no further: a move to another CLI that failed, or an idle session that is reconnected, tells its own.
  function followState(record, event) {
    const { terminalId: id, runtimeSessionId } = record.spec, { state, reason } = event.payload;
    if (ended.has(state) && switches.failed(id, runtimeSessionId)) return false;
    const previousState = record.lastState;
    record.lastState = state;
    if (state === 'idle' && !record.turnActive && record.idleSince == null) record.idleSince = now();
    // A turn the saved API key refused is carried on, once the session is idle, with the sign-in it now runs on: the owner
    // asked once. A lead switch decides for its own sessions, and a session the owner stopped stays stopped.
    if (state === 'idle' && !event.replay && record.runtime.leftKey?.() && !record.ownerStopped && settledPhase(id)) {
      carryOn(record).catch(error => recordDiagnostic('sign_in_continue_failed', record, { error }));
    }
    if (ended.has(state)) settleTurnEnds(record);
    if (state !== 'disconnected') return true;
    if (canAutoReconnectIdle(id, record, previousState)) {
      if (neededNow(id, record)) { reconnectIdle(id, record, event); return false; }
      record.leftDown = event;
    }
    recordDiagnostic('disconnected', record, { code: reason, reason });
    return true;
  }
  // What the pane keeps of a session's events: its conversation, the seat it runs on and its account's windows.
  function followIdentity(record, event) {
    const { spec, nativePolicy } = record, { agent, terminalId: id } = spec;
    if (record.providerSessionId && !record.lock && !record.releasing) {
      record.lock = `${agent}:${record.providerSessionId}`; occupied.add(record.lock);
    }
    if (nativePolicy.rememberModelOptions && !event.replay && event.type === 'routing.updated' && event.providerSessionId) {
      rememberSession(record, event.providerSessionId);
      const { model = null, effort = null } = event.payload.declared ?? {};
      saveModelOptions(id, { model, effort });
    }
    if (event.type === 'limits.updated') {
      const limits = projectLimits.get(spec.projectId) || {};
      limits[agent] = retainLimits(limits[agent], event.payload); projectLimits.set(spec.projectId, limits);
      if (spec.kind !== 'ssh') agents[agent].limits = limits[agent];
    }
    if (!event.replay && event.type === 'limits.updated' && nativePolicy.select && !unsubscribeAvailability) reconcile();
    if (!event.replay && event.type === 'routing.updated') record.toldRoute = event.payload;
  }
  function forward(record, event, memoryOnly = false) {
    const { spec, nativePolicy } = record, { agent, terminalId: id } = spec, active = sessions.get(id) === record;
    if (record.retiring) {
      if (memoryOnly) return;
      if (active && !closed) forwardRetiringReceipt(record, event);
      else if (ownEvent(record, event)) droppedReceipt(record, ownName(record, event));
      return;
    }
    if (!active && !record.releasing) return;
    if (memoryOnly) { rememberRuntimeEvent(spec, event); return; }
    if (!ownEvent(record, event)) return;
    event = ownName(record, event);
    event = event && afterSwitchStop(record, event);
    if (!event || ofPastTurn(event) && record.turnActive || active && takeBack(record, event)) return;
    event = markOwnWords(record, event);
    record.epoch = event.connectionEpoch; record.sequence = event.sequence;
    if (!nativePolicy.structuredHistory && event.providerSessionId) record.providerSessionId = event.providerSessionId;
    if (event.provider === agent) rememberRuntimeEvent(spec, event);
    if (closed || !active || record.reconnecting || record.retiring) { droppedReceipt(record, event); return; }
    followLeadTurn(record, event);
    followRead(record, event);
    if (turnBoundary(event) && !ofPastTurn(event)) record.turnRevision = (record.turnRevision || 0) + 1;
    trackStoppedWork(record, event);
    if (event.provider === agent) roomEvent(record, event);
    if (event.providerSessionId && !nativePolicy.structuredHistory && !nativePolicy.rememberModelOptions
      && (!remoteNative(spec) || !event.replay && (event.type === 'turn.started' || record.turnActive))) rememberSession(record, event.providerSessionId);
    if (nativePolicy.canContinueInterrupted && !event.replay && turnBoundary(event)) {
      saveInterrupted(id, !record.ownerStopped && (event.type === 'turn.started' || ['interrupted', 'unknown'].includes(event.payload.status)));
    }
    followTurn(record, event);
    if (event.type === 'session.state' && !followState(record, event)) return;
    followIdentity(record, event);
    if (record.wakeErrors && !event.replay && event.type === 'error' && event.payload.stage === 'startup') { record.wakeErrors.push(event); return; }
    if (event.type === 'input.receipt') event = receiveInput(record, event);
    if (!event) return;
    publishEvent(record, event);
    endUnwanted(record, event);
    if (record.unread?.size) locate(record, providerId(record));
    // What the runtime replays is read from the saved conversation.
    const { kind, content } = event.replay && event.type === 'item.upsert' ? event.payload : {};
    if (kind === 'user-message' && !content?.unsent && doubtsIn(id).has(content?.clientMessageId)) arrived(record, content.clientMessageId);
    if (!event.replay && event.type !== 'item.delta') {
      switches.observe(id); modeChanges.observe(record);
      if (['session.state', 'turn.started', 'turn.completed', 'request.opened', 'request.resolved', 'input.receipt'].includes(event.type)) parker.sync();
    }
  }
  // A turn the owner's stop came too early for, as its input was with the CLI already, or one the CLI began by itself, ends at once in a
  // conversation that stays stopped. The owner's own message there does not.
  function endUnwanted(record, { type, payload, turnId, replay }) {
    if (replay || type !== 'turn.started' || payload.origin === 'user' && payload.clientMessageId || !staysStopped(record.spec.terminalId)) return;
    ownerStop(record);
    Promise.resolve().then(() => record.turnActive && record.liveTurnId === turnId ? record.runtime.interrupt({ keepQueue: false }) : null).catch(roomError);
  }
  function releaseLock(record) {
    if (record.lock) occupied.delete(record.lock);
    record.lock = null;
  }
  // A closed session's turn is over: its stop, failure or replacement sends no turn end the lead's role tools would see.
  function endLeadTurn(record) {
    const turn = record.leadTurn?.id;
    if (!turn) return;
    record.leadTurn = null;
    writeLeadTurn(record.spec.bootstrapFile, record);
    void leadTurnEnded(record.spec, turn);
  }
  // Whether the process of a close that failed still runs, or null where nobody can tell: what a server runs cannot be looked at. The
  // runtime knows its own process. The system gives a process id out again, so it is asked only where the runtime cannot tell.
  function processLives({ runtime, unstopped, spec }) {
    if (spec.kind === 'ssh') return null;
    const exited = runtime.exited?.() ?? null;
    if (exited !== null) return !exited;
    return unstopped?.pid ? processAlive(unstopped.pid) !== false : null;
  }
  function closeRuntime(record) {
    if (record.runtimeClose) return record.runtimeClose;
    const { runtime, unstopped } = record, pid = unstopped ? unstopped.pid : record.spec.kind === 'ssh' ? null : runtime.pid ?? null;
    const closing = Promise.resolve().then(async () => {
      try { await runtime.close(); }
      catch (error) { if (!unstopped || processLives(record) !== false) throw error; }
      if (unstopped && processLives(record)) throw unstopped.error;
    }).catch(error => {
      if (record.runtimeClose === closing) record.runtimeClose = null;
      record.unstopped = { pid, error };
      throw error;
    });
    const free = () => freeRoom(record);
    closing.then(free, free);
    return record.runtimeClose = closing;
  }
  function clearTransientRecord(record) {
    record.buffered.length = 0;
    record.pendingInternals?.clear();
    record.internalTurns?.clear();
    record.automaticInputs?.clear();
    record.leadInputs?.clear();
    record.openRequests?.clear();
    record.cancelledRequests?.clear();
    record.ownerInputs?.clear();
    record.lastOwnerInput = null;
  }
  // A process that would not close can still report: what tells its late events apart goes only once nothing listens to it.
  function releaseRecord(record) {
    if (!record || record.receive) return;
    clearTransientRecord(record);
    record.roomInputs?.clear();
    record.roomModels?.clear();
    record.internalInputs?.clear();
    record.internalItems?.clear();
    record.inputs.clear();
    record.refusals?.clear();
    record.unread?.clear();
    record.queuedCount = 0;
    record.handoff = null;
    record.notices?.clear();
    record.historyCursors?.clear();
    record.historyCursorByValue?.clear();
    record.earlierPages?.clear();
    record.stream.discard();
  }
  async function closeRecord(record, forReuse = false) {
    record.releasing = true;
    if (!forReuse) record.disposed = true;
    record.roomWait?.abort();
    const left = record.releaseQuarantine?.();
    record.releaseQuarantine = null;
    parker.sync();
    if (closed) record.stream.discard();
    else { record.stream.drain(); emit.flush?.(); }
    for (const id of record.notices?.keys() ?? []) settleNotice(record, id, 'unknown');
    modeChanges.observe(record);
    endLeadTurn(record);
    // A closed record forwards no more turn or state events, so nothing else ends a wait for its turn.
    settleTurnEnds(record);
    if (!record.closing) {
      const closing = closeRuntime(record).finally(() => {
        if (closed) record.stream.discard();
        else { record.stream.drain(); emit.flush?.(); }
      }).then(() => {
        record.receive = null;
        clearTransientRecord(record);
        record.closeSettled = true;
        const free = () => { releaseLock(record); lingering.delete(record); };
        // A close can be done before a process that is slow to exit: until then it keeps its conversation, though nobody waits.
        const leaving = processLives(record) ? record.runtime.whenExited?.() : null;
        if (!leaving) return free();
        lingering.add(record);
        record.leaving = leaving.then(free);
      }, error => {
        if (record.closing === closing) record.closing = null;
        if (processLives(record)) lingering.add(record);
        else releaseLock(record);
        throw error;
      });
      record.closing = closing;
    }
    // The source may already have closed before it took over a failed resume's reservation.
    if (left) {
      const chained = record.closing.finally(() => left).catch(error => {
        if (record.closing === chained) record.closing = null;
        throw error;
      });
      record.closing = chained;
    }
    return record.closing;
  }
  // Closed for the next start of its conversation: the process itself has to be gone.
  async function closeProcess(record, forReuse) {
    await closeRecord(record, forReuse);
    if (record.leaving) await Promise.race([record.leaving, quitting.promise]);
  }
  // The next start of the pane, or of the conversation in any pane, asks a lingering process again and is refused while it lives. The
  // target of a lead move that failed holds another conversation than the pane's.
  async function endLingering(id, lock) {
    for (const record of [...lingering]) {
      const own = record.spec.terminalId === id;
      if (!(own && !record.spec.switchStaged) && !(lock && [record.lock, record.renewed?.lock].includes(lock))) continue;
      try {
        await withinDeadline(() => closeProcess(record), routeTimeout, 'process_stop_timeout');
        record.renewed?.release();
      }
      catch (error) { if (own) throw record.unstopped?.error ?? error; }
    }
  }
  // A start that fails leaves no session on the pane: main drops it with the reason, so the pane is the conversation with its message box
  // again. A failed session kept there shut the box and left the owner only a separate button.
  async function failStart(id, record, error, resume) {
    const { spec, nativePolicy, stream } = record;
    // Some runtimes publish the actionable error themselves, including the CLI upgrade warning.
    const message = startWords(nativePolicy, error, spec);
    if (record.staged && !message) {
      for (const [event] of record.buffered) {
        if (event.type === 'error' || event.type === 'session.state' && event.payload.state === 'failed') forward(record, event);
      }
    }
    const blocked = remoteNative(spec) ? isFatalReconnectError(error, nativePolicy) : record.restored || error.stage === 'history' || !transientStartCode(error, nativePolicy);
    failedStarts.set(id, blocked ? 'blocked' : 'start');
    const failDiag = diagnosticLog ? readRuntimeDiagnostics(record.runtime, error) : null;
    record.releasing = true;
    recordDiagnostic('startup_failed', record, { error, diagnostics: failDiag });
    if (remoteNative(spec) && resume && nativePolicy.invalidateResume?.(error)) invalidateSession(id, spec.providerSessionId, spec.agent);
    // Drop the active slot before closing so teardown's stopped event cannot clear saved restore state.
    if (sessions.get(id) === record) sessions.delete(id);
    await closeRecord(record).catch(() => {});
    if (message) {
      const code = typeof error.code === 'string' ? error.code : nativePolicy.startupCode;
      stream.publish('error', { code, message, retryable: true, willRetry: false, stage: 'startup' });
      if (record.lastState !== 'failed') stream.publish('session.state', { state: 'failed', reason: message });
    }
    // A bare code (rpc_timeout) is no reason for the owner.
    settleStart(spec, message ?? (/^[a-z][a-z0-9_.-]*$/i.test(error.message || '') ? '没有启动成功。' : error.message));
    throw message ? startupError(error, message, nativePolicy.startupCode) : error;
  }
  async function cancelReconnect(id) {
    const pending = reconnecting.get(id);
    if (!pending) return false;
    await pending.cancel();
    return true;
  }
  function resolveStartSpec(id, run, resume, launch, nativePolicy) {
    const { agent, sessionId } = run;
    let resolved;
    resolvingSpec.add(id);
    try { resolved = resolveSpec(id, agent, resume, false, nativePolicy.launchOptions ? launch : null); }
    finally { resolvingSpec.delete(id); }
    const spec = { ...resolved, terminalId: id, agent, runtimeSessionId: randomUUID(), ...(resume ? initialReplayPatch(resolved, nativePolicy) : {}) };
    if (resume && !spec.providerSessionId && launch?.providerSessionId) spec.providerSessionId = launch.providerSessionId;
    if (sessionId && spec.providerSessionId !== sessionId) {
      // Change the host binding only after the pane and thread are free, before the runtime can publish any event.
      run.join = run.automatic = false;
      spec.providerSessionId = sessionId;
      if (nativePolicy.rememberModelOptions) Object.assign(spec, resolved.launchModelOptions);
      run.changeConversation = () => {
        conversationChanged?.(id, { thread: sessionId });
        spec.leadScope = resolved.leadScope;
        spec.leadScopePending = resolved.leadScopePending;
      };
    }
    return spec;
  }
  async function resolveHistoryResume(run, nativePolicy, checkAlive) {
    const { spec, agent } = run, { terminalId: id } = spec;
    for (;;) {
      // The lookup launches its own process. Keep the pane's place through the following open.
      run.slot = run.takeSlot();
      if (run.slot?.wait) { await run.slot.wait; checkAlive(); }
      let latest;
      try {
        // The session proxy can replace the launch environment without changing the host's original binding.
        run.syncProxy?.();
        latest = (await lookupHistory(id, agent, false, spec.env))?.[agent];
        if (latest !== null && !validId(latest?.id)) throw Object.assign(new Error('没有启动成功。'), { code: 'invalid_history' });
      } catch (cause) {
        const error = launchFailure(spec, cause);
        run.slot?.release();
        if (await retryStartup(run, nativePolicy, error)) continue;
        checkAlive();
        failedStarts.set(id, !run.automatic && transientStartCode(error, nativePolicy) ? 'lookup' : 'blocked');
        settleStart(spec, error.message);
        throw error;
      }
      checkAlive();
      spec.providerSessionId = latest?.id || null;
      if (Number.isSafeInteger(latest?.at) && latest.at >= 0) spec.historyAt = latest.at;
      return resolveSpec(id, agent, false, true);
    }
  }
  // A start's hold on the pane: closing the pane releases it at once, and a start that ends late releases only its own.
  function holdPane(id, agent, automatic, join, sessionId) {
    const run = { ...Promise.withResolvers(), agent, automatic, sessionId, join: join || !!sessionId, version: revision(id),
      attempt: automatic && failedStarts.has(id) ? 1 : 0, controller: new AbortController() };
    run.release = (cancel = false) => {
      if (starting.get(id) !== run) return;
      if (cancel) run.controller.abort();
      run.slot?.release();
      busy.delete(id); starting.delete(id); run.resolve();
    };
    busy.set(id, run.version);
    starting.set(id, run);
    return run;
  }
  // The window may request the same resume before main schedules it. Both callers follow the original binding.
  async function joinStart(id, run, automatic) {
    if (automatic && run.join) run.automatic = true;
    await run.promise;
    const reopened = await run.reopening?.catch(() => null);
    if (automatic && (run.controller.signal.aborted || run.sessionId && !run.join)) return;
    if (run.error) throw run.error;
    const runtimeSessionId = (reopened ?? run.spec)?.runtimeSessionId;
    current(id, runtimeSessionId);
    return { runtimeSessionId };
  }
  // Follow the runtime's live binding even before the reply. Replaying buffered startup events must never
  // restore a released thread. A switch or /new keeps its binding private until commit.
  function confirmThread(record, event) {
    const { spec } = record, id = event.providerSessionId;
    if (closed || record.releasing || event.provider !== spec.agent || !ownEvent(record, event)) return;
    // A resume emits unbound startup events before it attaches to the requested thread.
    if (!id && spec.providerSessionId) return;
    record.providerSessionId = id;
    if (id && id === spec.providerSessionId) return;
    // A conversation without a message can go on in a new thread: the owner's choice goes with it.
    if (id && spec.chosenPermissions) spec.permissionChoices?.keep(id, spec.chosenPermissions);
    const entry = reconnecting.get(spec.terminalId), current = sessions.get(spec.terminalId);
    if (current !== record && !(current?.reconnecting && entry?.attempt === record)) return;
    releaseLock(record);
    const lock = id && `${spec.agent}:${id}`;
    if (lock && occupied.has(lock)) return;
    record.lock = lock;
    if (lock) occupied.add(lock);
    rememberSession(record, id);
    if (entry?.attempt === record) {
      entry.providerSessionId = id;
      current.providerSessionId = current.savedId = id;
    }
  }
  // Looking up a conversation and opening it share the pane's one retry budget and scheduled restore.
  async function retryStartup(run, nativePolicy, error, record) {
    const { signal } = run.controller, { terminalId: id } = run.spec;
    const code = transientStartCode(error, nativePolicy);
    const canJoin = run.join && !failedStarts.has(id) && (pendingStartupRestore || record && isStartupRestore);
    if (!code || run.attempt >= RESTORE_DELAYS.length || !run.automatic && !canJoin) return false;
    if (record) {
      record.receive = null;
      await closeRuntime(record);
      if (processLives(record)) await withinDeadline(() => record.runtime.whenExited?.(), routeTimeout, 'process_stop_timeout', signal);
    }
    if (!await waitReconnectDelay(RESTORE_DELAYS[run.attempt++], signal)) throw new Error('session_closed');
    if (!run.automatic) {
      const timer = pendingStartupRestore?.(id);
      if (timer && await untilAborted(timer, signal) === ABORTED) throw new Error('session_closed');
      if (!run.automatic) return false;
    }
    const { method, stage, exitCode, signal: exitSignal } = error;
    const stderr = START_STAGES.has(stage) && START_METHODS.has(method) ? `${stage}: ${method} ${code}` : null;
    recordDiagnostic('startup_retry', record || run, { code, diagnostics: { exitCode, signal: exitSignal, stderr } });
    if (refreshProxy && await untilAborted(refreshProxy(), signal) === ABORTED) throw new Error('session_closed');
    return true;
  }
  // A send waits for the whole start. Only the successful attempt's buffered events reach the pane.
  async function openRuntime(record, resume, run) {
    const { spec, nativePolicy } = record, signal = AbortSignal.any([run.controller.signal, run.opening.signal]);
    // Buffer a window-first resume too, so a scheduled restore joining mid-attempt can retry it quietly.
    const shared = (run.automatic || run.join) && spec.kind !== 'ssh' && spec.owner !== 'dispatch';
    const replays = resume && !!spec.providerSessionId && !!nativePolicy.replayHistory;
    record.staged = replays || shared;
    for (;;) {
      const slot = run.slot ?? run.takeSlot();
      run.slot = null;
      let failure;
      try {
        if (record.staged || slot?.wait) announceStart(record);
        if (slot?.wait) await slot.wait;
        if (signal.aborted || record.releasing) throw new Error('session_closed');
        run.syncProxy?.();
        if (!record.receive) attachRuntime(record);
        const opening = launch(record, resume ? 'resume' : 'start', spec);
        let startup = await untilAborted(opening, signal);
        if (replays && !signal.aborted && !record.releasing) startup = await untilAborted(replaySavedHistory(spec.terminalId, record, startup), signal);
        return startup;
      } catch (error) {
        // A history read here follows an accepted resume. Only the earlier lookup can be retried.
        if (!shared || error.stage === 'history' || signal.aborted || record.releasing || record.ownerStopped) throw error;
        if (!resume && record.providerSessionId) {
          if (!record.lock) throw new Error('该会话正在其他终端运行。');
          resume = true;
          spec.providerSessionId = record.providerSessionId;
          Object.assign(spec, initialReplayPatch(spec, nativePolicy));
        }
        failure = error;
      } finally {
        if (shared && (run.automatic || run.join && resume)) record.restored = run.automatic;
        slot?.release();
      }
      if (!await retryStartup(run, nativePolicy, failure, record)) throw failure;
      record.buffered.length = 0;
    }
  }
  function ownerStop(record) {
    record.ownerStopped = true;
    if (record.nativePolicy.canContinueInterrupted) saveInterrupted(record.spec.terminalId, false);
  }
  // The pane stays isolated if a process it was replacing could still own the conversation. `renewed`: the pane goes on in another
  // conversation (/new), so it does not wait for a slow exit, and any pane may open the old one once its process has gone.
  function closeBeforeReuse(owner, outgoing, renewed = false) {
    if (outgoing.retirement) return outgoing.retirement;
    // Keep the reservation across a rejected close and a late exit after the deadline alike.
    const lock = outgoing.lock;
    outgoing.lock = null;
    const closing = renewed ? closeRecord(outgoing, true) : closeProcess(outgoing, true);
    let held = !!lock;
    // Another pane can take the conversation once it is free, so it is given back only once.
    const release = () => { if (held) occupied.delete(lock); held = false; };
    if (renewed) outgoing.renewed = { lock, release };
    // The pane goes. On this computer the process is asked again and keeps its conversation itself while it lives.
    const leave = () => {
      if (outgoing.spec.kind === 'ssh' || outgoing.closeSettled && !lingering.has(outgoing)) return closing.then(release, release);
      if (held) outgoing.lock = lock;
      held = false;
      return outgoing === owner ? null : closeRecord(outgoing, true).catch(() => {});
    };
    return outgoing.retirement = withinDeadline(() => closing, routeTimeout, 'process_stop_timeout').then(() => {
      if (lingering.has(outgoing)) outgoing.leaving.then(release);
      else release();
    }, error => {
      owner.retiring = true;
      owner.stopError = error;
      owner.stuck = { outgoing, release };
      // The owner's close may have settled before the outgoing process even started.
      if (!owner.disposed && sessions.get(owner.spec.terminalId) === owner) owner.releaseQuarantine = leave;
      else leave();
      throw error;
    });
  }
  // The isolation ends with that process: the next order asks the close again.
  function regain(record) {
    return record.regaining ||= (async () => {
      const { stopError, releaseQuarantine, stuck: { outgoing, release } } = record;
      // Closing the pane gives the reservation up; asking again must not.
      record.releaseQuarantine = null;
      try {
        // A server's process cannot be looked at from here.
        if (outgoing.unstopped && outgoing.spec.kind === 'ssh') throw stopError;
        await withinDeadline(() => closeProcess(outgoing, true), routeTimeout, 'process_stop_timeout');
      } catch {
        if (record.disposed || sessions.get(record.spec.terminalId) !== record) releaseQuarantine?.();
        else record.releaseQuarantine = releaseQuarantine;
        throw stopError;
      }
      release();
      outgoing.retirement = Promise.resolve();
      record.stopError = record.stuck = null;
      if (outgoing === record) return;
      releaseRecord(outgoing);
      // The process was one this session replaced, or its replacement: a session that still runs goes on.
      if (!record.releasing && !ended.has(runtimeStatus(record).state)) { record.retiring = false; flushHeld(record); }
    })().finally(() => { record.regaining = null; });
  }
  // A message, a notice or /new opens the isolated conversation again, on the seat saved last. A lead move that failed on the process
  // keeps its failure and its retry.
  function recoverPane(id, record) {
    return record.recovering ||= (async () => {
      if (record.stopError) await regain(record);
      if (record.routing) await record.routing;
      if (closed || sessions.get(id) !== record || record.stopping || record.disposed || !record.retiring) return;
      if (!settledPhase(id)) throw new Error('switch_in_progress');
      if (!await switches.restore(id)) await applyRouting(id, routes.get(id)?.target ?? record.spec);
      if (sessions.get(id) === record) throw new Error('switch_in_progress');
    })().finally(() => { record.recovering = null; });
  }
  const isolated = record => !!record.stopError || !!record.recovering;
  const runningWork = record => record.runtime.activity?.().count || 0;
  const startedSince = (record, { laterTurn, count }) => laterTurn && runningWork(record) > count;
  // The owner's Stop covers the work that runs once the turn it met is over. More than that is work a later turn started, however its
  // steps were told.
  function trackStoppedWork(record, event) {
    if (event.type === 'turn.started' && !event.replay) record.renewAsked = null;
    const { stoppedWork } = record;
    if (!stoppedWork || event.replay || event.type === 'item.delta') return;
    if (startedSince(record, stoppedWork)) { record.stoppedWork = null; return; }
    stoppedWork.count = runningWork(record);
    if (event.type === 'turn.started') stoppedWork.laterTurn = true;
  }
  // Why /new has to wait for what this session runs, or null. A background task's end may never be seen: the owner's Stop is enough, and with
  // no turn to stop, asking for /new again after the refusal said what it ends. A repeat within a second is a held key, not an answer.
  function unfinishedWork(record) {
    const { state } = runtimeStatus(record), background = runningWork(record) > 0;
    if (background && !record.turnActive && ['idle', 'waiting'].includes(state)) {
      if (state !== 'idle') return '后台任务还在运行，请先按停止，再开始新对话。';
      if (record.stoppedWork && !startedSince(record, record.stoppedWork) || record.renewAsked != null && now() - record.renewAsked >= 1000) return null;
      record.renewAsked ??= now();
      return '后台任务还在运行。再新建一次对话，就会停止它并开始新对话。';
    }
    return background || state !== 'idle' ? '请等待当前任务结束后再开始新对话。' : null;
  }
  // A message still on its way would vanish with the conversation it was sent to.
  const undelivered = (id, record) => (panes.get(id)?.underWay.size || holding(id) || record.queuedCount > 0 ? UNDELIVERED : null);
  // /new ends the members at work in the conversation it leaves, so only on the owner's word. Without it nothing is done and the refusal
  // carries their count. `working`: that count, on its way. `renew` takes the pane at once (busy), so no notice and no second /new comes between.
  async function leaveMembers({ spec: { terminalId: id } }, working, stop, renew) {
    leaving.add(id);
    let renewed = null;
    try {
      const count = await working;
      if (count && !stop) throw Object.assign(new Error('members_working'), { code: 'members-working', count });
      if (count) await stopMembers(id);
      renewed = renew();
    } finally {
      leaving.delete(id);
      if (!busy.has(id) && sessions.has(id)) flushHeld(sessions.get(id));
    }
    return renewed;
  }
  // Nothing runs, waits or was given that a further message would join.
  function atRest(record) {
    const { state, requests } = runtimeStatus(record);
    return state === 'idle' && !record.turnActive && !record.interrupting && !requests?.length && !(record.openRequests?.size > 0)
      && !(record.ownerSends > 0) && !(record.queuedCount > 0) && record.givenAt !== (record.turnRevision || 0);
  }
  // Whether the end or the replacement of this pane's session now would cut something off, or lose a message it does not have yet.
  function working(id) {
    const record = sessions.get(id), pane = panes.get(id);
    if (pane?.underWay.size || pane?.flushing || holding(id)) return true;
    if (!settledPhase(id) || pendingRoute(id) || hasPendingMode(id) || record?.stopping) return true;
    if (!record) return false;
    const { state, requests } = runtimeStatus(record), work = record.runtime.activity?.();
    if (ended.has(state)) return false;
    return state !== 'idle' || !!record.turnActive || !!requests?.length || record.openRequests?.size > 0 || work?.known === false || work?.count > 0
      || record.ownerSends > 0 || record.queuedCount > 0 || record.activeSends > 0 || !!modeChanges.state(record) || !!record.modeFlight || !!record.routing;
  }
  // The pane goes on in `next`, a session started beside the one it has. Until that one starts closing, the pane can still be given back.
  function takePane(next, previous, captured, transition) {
    const { spec } = next, id = spec.terminalId, selected = wirePath(next.nativePolicy.path);
    sessions.set(id, next);
    if (!transition.reroute) switches.forget(id);
    onOwnerReply?.(id, { projectId: previous.spec.projectId, runtimeSessionId: previous.spec.runtimeSessionId, forget: true });
    commitRoom(captured, spec, transition, next);
    next.staged = false;
    next.roomReady = true;
    next.restoredUntouched = false;
    if (!next.turnActive && next.idleSince == null) next.idleSince = now();
    flushBuffered(next);
    observeRoom(next);
    bindHost(next, !transition.selected);
    publishPath(next, { previous: selected, selected, reason: null });
  }
  // Only an idle conversation is left for an earlier one: nothing of it runs, asks or waits, no member works, and no update holds the turns.
  async function requireLeavable(record) {
    const { terminalId: id, runtimeSessionId } = record.spec, members = await membersWorking(id);
    if (current(id, runtimeSessionId) !== record || record.stopping || record.disposed) throw new Error(CHANGED);
    if (ended.has(record.lastState) || ended.has(runtimeStatus(record).state)) throw historyRefusal('history_failed', HISTORY_KEPT);
    if (pause || members || hasOpenDispatch(id) || hasWaitingRoomMail(id) || [...commands].some(item => item.id === id) || working(id)
      || record.waking || record.retiring || record.releasing || isolated(record) || switches.recovering(id)) throw historyRefusal('history_busy', HISTORY_BUSY);
  }
  // The conversation the pane has stays until the chosen one is open, and nothing began meanwhile. A failure closes the chosen one's session alone.
  async function reopenEarlier(previous, { id: threadId, at }) {
    const { terminalId: id } = previous.spec, version = revision(id), transition = { newConversation: true, selected: true };
    if (changingPane(id)) throw historyRefusal('history_busy', HISTORY_BUSY);
    const spec = { ...previous.spec, runtimeSessionId: randomUUID(), providerSessionId: threadId, threadId: null, leadScope: randomUUID(),
      allowFreshResume: false, historyAt: at ?? undefined, handoffFile: undefined, takeover: undefined, ...initialReplayPatch(previous.spec, previous.nativePolicy) };
    openingPermissions(spec);
    let next, finishPreparation, bound = false;
    busy.set(id, version);
    try {
      finishPreparation = prepareStart(spec, previous.spec, prepareConversation(spec, transition));
      if (refreshHandoff) await refreshHandoff(spec);
      if (version !== revision(id) || current(id, previous.spec.runtimeSessionId) !== previous || previous.stopping) throw new Error('session_changed');
      next = makeRecord(spec, true);
      const { signal } = next.abort = new AbortController();
      conversations.set(id, next);
      if (await untilAborted(startStagedNative(next, { signal, restoreId: threadId }), signal) === ABORTED) throw new Error('session_changed');
      await requireLeavable(previous);
      const captured = captureRoom({ spec: previous.spec, record: previous }, transition);
      next.committed = bound = true;
      await activateNative(spec, null, transition);
      const failure = previous.stopping || sessions.get(id) !== previous || next.releasing ? new Error('session_changed') : nativeStageFailure(next);
      if (failure) throw failure;
      next.savedId = threadId;
      // It is open as itself: a later reconnect goes by the rules of any other conversation.
      delete spec.allowFreshResume;
      // A turn cut off in either conversation is not gone on with by itself at the next start of the app.
      saveSession(id, { agent: spec.agent, providerSessionId: threadId, cwd: spec.cwd, interrupted: false });
      takePane(next, previous, captured, transition);
    } catch (error) {
      if (next && sessions.get(id) === next && !previous.releasing) {
        commitRoom(captureRoom({ spec, record: next }, transition), { ...previous.spec, providerSessionId: historyId(previous) }, transition, previous);
        sessions.set(id, previous);
      }
      if (bound && sessions.get(id) === previous) {
        saveSession(id, { agent: previous.spec.agent, providerSessionId: historyId(previous), cwd: previous.spec.cwd });
        try { await activateNative(previous.spec, null, transition); } catch (failure) { roomError(failure); }
      }
      // One that does not stop isolates the pane as after a failed /new; the reason told stays the first.
      if (next && sessions.get(id) !== next) await closeBeforeReuse(previous, next, true).catch(() => {});
      throw error;
    } finally {
      if (conversations.get(id) === next) conversations.delete(id);
      finishPreparation?.(!!next && sessions.get(id) === next);
      busy.delete(id);
      settleConversationStart(id, false, version);
    }
    return next;
  }
  // The pane is in the chosen conversation. The process of the one before can be slow to go: the next message asks again.
  async function leaveEarlier(next, previous) {
    await closeBeforeReuse(next, previous, true).catch(error => {
      if (!previous.unstopped) throw error;
      return regain(next);
    }).catch(error => recordDiagnostic('close_failed', previous, { error }));
    releaseRecord(previous);
    parker.sync();
  }
  // A seat saved while the pane changed goes to the conversation it ended up in.
  async function applySavedRoute(id, version) {
    const record = sessions.get(id);
    if (!record || version === revision(id) || !routes.has(id)) return;
    const { target } = routes.get(id);
    if (target) await applyRouting(id, target); else await reconcileLead(record.spec.projectId, new Set([id]));
  }
  async function retireForSwitch(record) {
    if (record.stopError) await regain(record);
    record.retiring = true;
    // A fallback starts only after the source exits. Until commit, every later save still sees that same source.
    await closeBeforeReuse(record, record.resuming ?? record);
  }
  // Nothing of the conversation's own runs or is on its way: a change of its seat has only background work to leave alone.
  const onlyBackground = record => !record.retiring && !record.interrupting && !record.turnActive && !record.ownerSends
    && !(record.queuedCount > 0) && record.runtime.onlyBackground?.() === true;
  // Cut off approvals and automatic continuation before interrupt can synchronously publish a late turn end.
  async function stopSource(record) {
    ownerStop(record);
    record.switchStop = true;
    if (record.parking) await record.parking.catch(() => {});
    if (record.retiring || record.waking) return retireForSwitch(record);
    if (record.interrupting) return record.interrupting;
    const { runtime, stream } = record, { state, requests } = runtimeStatus(record);
    const pending = record.openRequests?.size ? [...record.openRequests] : [];
    record.openRequests?.clear();
    for (const requestId of pending) {
      (record.cancelledRequests ??= new Set()).add(requestId);
      stream.publish('request.resolved', { requestId, resolution: 'cancelled', reason: null });
    }
    if (!record.turnActive && state === 'idle' && !requests?.length && !pending.length && !record.ownerSends && !(record.queuedCount > 0)) return;
    record.interrupting = (async () => {
      try {
        const interrupted = runtime.interrupt({ keepQueue: false });
        await withinDeadline(() => interrupted, routeTimeout, 'stop_unconfirmed');
        if (runtimeStatus(record).state === 'idle' && !record.turnActive) return;
      } catch { /* An unconfirmed interrupt requires a full shutdown. */ }
      return retireForSwitch(record);
    })();
    try { await record.interrupting; } finally { record.interrupting = null; }
  }
  // A start, also one that opens the conversation once more for a seat saved meanwhile (redirectOpening).
  const openingRun = id => starting.get(id) ?? redirecting.get(id);
  async function stopOpening(record) {
    const id = record.spec.terminalId, reopens = redirecting.has(id);
    openingRun(id).controller.abort();
    if (reopens) record.stopping = true;
    // The program of that change is no session of the pane yet: it goes with the change.
    const changed = reopens ? switches.forget(id) : null;
    sessions.delete(id);
    record.stream.publish('session.state', { state: 'stopped', reason: null });
    await Promise.all([closeRecord(record), changed]);
  }
  async function start(id, options) {
    if (closed) throw new Error('session_closed');
    const { agent, sessionId, launch, join } = options;
    const automatic = isStartupRestore?.(id) ?? options.restoring === true;
    if (sessions.get(id)?.stopError) {
      await regain(sessions.get(id));
      if (closed) throw new Error('session_closed');
    }
    const pending = starting.get(id), active = sessions.get(id);
    if (pending && !launch && pending.agent === agent) {
      if (sessionId && sessionId !== (pending.sessionId ?? pending.spec?.providerSessionId)) throw new Error('会话正在启动。');
      if (join || sessionId || automatic || pending.automatic) return joinStart(id, pending, automatic);
    }
    // A late timer still owes a successful window resume its interrupted-turn check, once.
    if (automatic) {
      if (busy.has(id)) return;
      if (active) {
        if (active.restored !== false || active.spec.agent !== agent || active.releasing || runtimeStatus(active).state !== 'idle') return;
        active.restored = true;
        return { runtimeSessionId: active.spec.runtimeSessionId };
      }
      if (startupBlocked(id)) return;
    }
    if (active && active.spec.agent === agent && !active.releasing && !ended.has(runtimeStatus(active).state)
      && (sessionId ? sessionId === historyId(active) : join && active.restored)) {
      current(id, active.spec.runtimeSessionId);
      return { runtimeSessionId: active.spec.runtimeSessionId };
    }
    if (busy.has(id)) throw new Error('会话正在启动。');
    return startPane(id, options, automatic);
  }
  async function redirectOpening(id, run, record) {
    if (closed || record.disposed || record.stopping) throw new Error('session_closed');
    redirecting.set(id, run);
    try {
      const liveRecord = () => record.roomReady && !record.releasing && !ended.has(runtimeStatus(record).state);
      const desiredRoute = () => {
        const target = routes.get(id)?.target ?? null;
        if (target) return { target, sameAgent: true };
        const next = leadTarget(asSession(record));
        return { target: next, sameAgent: !next || next.agent === record.spec.agent };
      };
      const initial = desiredRoute();
      if (!record.announced && !record.lastState) record.stream.publish('session.state', { state: 'starting', reason: null });
      record.retiring = !liveRecord();
      run.release();
      if (initial.sameAgent) await applyRouting(id, initial.target ?? record.spec);
      else await reconcileLead(record.spec.projectId, new Set([id]));
      let current = sessions.get(id);
      while (!closed && !busy.has(id) && !reconnecting.has(id) && current
        && !current.disposed && !current.stopping && !record.stopping) {
        if (current.routing) {
          await current.routing;
          current = sessions.get(id);
          continue;
        }
        if (current !== record || current.stopError || !settledPhase(id) || switches.state(id)?.outcome === 'stopped') break;
        const latest = desiredRoute();
        if (!latest.sameAgent) break;
        const desired = latest.target ?? record.spec;
        if (liveRecord() && sameRoute(record.spec, desired)) {
          record.retiring = false;
          break;
        }
        const before = revision(id);
        record.retiring = !liveRecord();
        await applyRouting(id, desired);
        current = sessions.get(id);
        if (current === record && !current.routing && revision(id) <= before + 1 && !(liveRecord() && sameRoute(record.spec, desired))) break;
      }
      if (closed || !current || current.disposed || current.stopping || record.stopping) throw new Error('session_closed');
      if (redirecting.get(id) === run) redirecting.delete(id);
      settleStart(current.spec, null);
      return { runtimeSessionId: current.spec.runtimeSessionId };
    } finally {
      if (redirecting.get(id) === run) redirecting.delete(id);
    }
  }
  function registerStart(run, lock, keptSegment) {
    const { spec } = run;
    run.changeConversation?.();
    if (run.version !== revision(spec.terminalId) && routes.get(spec.terminalId)?.target) {
      Object.assign(spec, routes.get(spec.terminalId).target);
      run.version = revision(spec.terminalId);
      run.rerouted = true;
    }
    run.opening = new AbortController();
    openingPermissions(spec);
    const record = makeRecord(spec);
    record.lock = lock;
    // No turn has begun: a file an earlier session or app run left is no turn of this one.
    if (spec.owner === 'gui' && spec.bootstrapFile) writeLeadTurn(spec.bootstrapFile, record);
    if (keptSegment) { record.roomSegmentId = keptSegment.segmentId; record.roomStartedAt = keptSegment.startedAt; }
    if (lock) occupied.add(lock);
    sessions.set(spec.terminalId, record);
    return record;
  }
  async function startPane(id, { agent, resume = false, launch = null, sessionId, restoring = false, join = false }, automatic) {
    if (automatic && failedStarts.get(id) === 'lookup') resume = true;
    const requestedResume = resume === true;
    const startGen = forgotten.get(id) || 0;
    const run = holdPane(id, agent, automatic, join, sessionId);
    const isAlive = () => !closed && !run.controller.signal.aborted && (forgotten.get(id) || 0) === startGen;
    const checkAlive = () => { if (!isAlive()) throw new Error('session_closed'); };
    run.takeSlot = () => {
      checkAlive();
      return enterStart(run.spec, run.opening ? AbortSignal.any([run.controller.signal, run.opening.signal]) : run.controller.signal);
    };
    try {
      if (reconnecting.has(id)) await cancelReconnect(id);
      checkAlive();
      if (closing.has(id)) { await closing.get(id).catch(() => {}); checkAlive(); }
      const { native, nativePolicy } = nativeAdapterOf(agent);
      const spec = run.spec = resolveStartSpec(id, run, resume, launch, nativePolicy);
      // The host can return the running pane's environments, which a history lookup would update in place.
      const previous = sessions.get(id);
      if (previous && !ended.has(runtimeStatus(previous).state)) throw new Error('请先停止当前会话。');
      if (spec.kind !== 'ssh') run.syncProxy = sessionProxy?.(spec);
      if (spec.kind !== 'ssh' && refreshProxy && failedStarts.has(id)) { await untilAborted(refreshProxy(), run.controller.signal); checkAlive(); }
      // Resolving may dispose the pane's old record; its lock is free only once that close settles.
      if (closing.has(id)) { await closing.get(id).catch(() => {}); checkAlive(); }
      // SSH continues only its own saved conversation, never the last one in the folder.
      if (resume && !spec.providerSessionId && spec.kind !== 'ssh') await resolveHistoryResume(run, nativePolicy, checkAlive);
      if (resume && !spec.providerSessionId && nativePolicy.missingResume && launch?.resume) throw new Error(nativePolicy.missingResume);
      resume = resume && !!spec.providerSessionId;
      const cleanup = switches.forget(id);
      if (previous?.resuming) { await cleanup; checkAlive(); if (previous.stopError) throw previous.stopError; }
      if (!restoring) { restoredPanes.delete(id); savePendingLeadSwitch(id, null); }
      if (previous) { sessions.delete(id); if (!previous.closeSettled) await closeRecord(previous); checkAlive(); }
      const lock = spec.providerSessionId ? `${agent}:${spec.providerSessionId}` : null;
      if (lingering.size) { await endLingering(id, lock); checkAlive(); }
      if (nativePolicy.refresh) { await nativePolicy.refresh(native); checkAlive(); }
      nativePolicy.claimTrial?.(native, spec);
      const decision = nativePolicy.select?.(native, spec, id, settings.get(), {}) ?? { path: nativePolicy.path, wire: null };
      if (!decision.path) throw new Error(decision.message || nativePolicy.unavailable);
      if (lock && occupied.has(lock)) throw new Error('该会话正在其他终端运行。');
      if (refreshHandoff) {
        await refreshHandoff(spec);
        checkAlive();
        resolveSpec(id, agent, false, true);
        if (lock && occupied.has(lock)) throw new Error('该会话正在其他终端运行。');
      }
      let priorRoom = null;
      if (!requestedResume && !previous && rooms?.context) { try { priorRoom = rooms.context(spec.projectId, id); } catch {} }
      const keptSegment = retainedSegment(id, agent, previous, requestedResume, sessionId, spec.providerSessionId);
      const record = registerStart(run, lock, keptSegment);
      const superseded = () => !isAlive() || sessions.get(id) !== record || record.releasing;
      let startup;
      try { if (revision(id) === run.version) startup = await openRuntime(record, resume, run); }
      catch (error) {
        if (!superseded() && revision(id) === run.version) return await failStart(id, record, error, resume);
      }
      if (superseded()) { await closeRecord(record).catch(() => {}); throw new Error('session_closed'); }
      if (revision(id) !== run.version) return await (run.reopening = redirectOpening(id, run, record));
      opened(record, startup, resume, automatic && !isCardFocused(id));
      record.announced = false;
      failedStarts.delete(id);
      if (!requestedResume) commitExplicitNewConversation(previous, priorRoom, record);
      observeRoom(record, !!sessionId);
      // The pane's record is made from the start's events, which a replaying resume held until now: an SSH channel becomes the
      // pane's here (native-session/host.cjs launchRemote).
      bindHost(record, !resume);
      if (run.rerouted) {
        ownerStop(record);
        routingApplied?.(spec);
      }
      if (revision(id) !== run.version) return await (run.reopening = redirectOpening(id, run, record));
      const reason = startup?.reason || decision.wire;
      publishPath(record, { previous: null, selected: wirePath(decision.path), reason });
      pathChanged(agent, decision.path, reason); run.release(); settleStart(spec, null); changed(requestedResume && remoteNative(spec) ? id : undefined);
      return { runtimeSessionId: spec.runtimeSessionId };
    } catch (error) {
      run.error = error;
      // A scheduled launch feeds startupErrors. Its cancellation is a quiet return, even at app shutdown.
      if (automatic && run.controller.signal.aborted && (!closed || isStartupRestore)) return;
      throw error;
    } finally { run.release(); }
  }
  function localSessions() {
    return [...sessions.values()].filter(record => {
      if (record.disposed || record.stopping) return false;
      const state = switches.state(record.spec.terminalId);
      return record.retiring || state?.fromAgent && state.phase !== 'stable' || switches.recovering(record.spec.terminalId)
        || !ended.has(runtimeStatus(record).state);
    })
      .map(asSession);
  }
  function carryHistory(source, record) {
    const target = record.stream;
    // Its letters come along in their places.
    record.letters = letterPlaces([]);
    for (const event of source?.snapshot().events || []) {
      if (!['item.upsert', 'input.receipt', 'usage.updated', 'plan.updated', 'turn.diff'].includes(event.type)) continue;
      if (event.type === 'input.receipt') recordInputStatus(record, event.payload.clientMessageId, event.payload.status, event.payload.reason);
      target.turn(event.turnId);
      target.publish(event.type, event.payload, { itemId: event.itemId, replay: true, occurredAtMs: event.occurredAtMs ?? event.receivedAtMs, silent: true });
    }
    target.turn(null);
  }
  // A cross-CLI start uses the pane's control binding with a fresh provider configuration and identity: the seat's model, effort and speed.
  function freshSwitchSpec(source, target, handoffFile) {
    const { owner, kind, projectId, terminalId, cwd, sessionId, sessionKey, controlCapability, bootstrapFile, skillSessionId, leadScope, leadScopePending } = source;
    return { owner, kind, projectId, terminalId, cwd, sessionId, sessionKey, controlCapability, bootstrapFile, skillSessionId, leadScope, leadScopePending,
      agent: target.agent, model: target.model ?? null, effort: target.effort ?? null, fast: target.fast ?? false,
      runtimeSessionId: randomUUID(), providerSessionId: null, handoffFile,
      takeover: { fromAgent: source.agent, fromModel: source.model } };
  }
  function addSwitchContext(spec) {
    const file = spec.handoffFile?.replace(/\\/g, '/');
    const note = file && !spec.context?.includes(file) ? `Before your first reply, read the lead handoff in ${file}.` : null;
    if (note) spec.context = [spec.context, note].filter(Boolean).join('\n\n');
  }
  function resumedSwitchSpec(session, original, previousStream) {
    const { record } = original;
    const providerSessionId = original.spec.providerSessionId ?? record?.providerSessionId
      ?? previousStream?.snapshot().events.findLast(event => event.providerSessionId)?.providerSessionId
      ?? record?.runtime.snapshot().events.findLast(event => event.providerSessionId)?.providerSessionId ?? null;
    const hasHistory = original.spec.hasHistory || record?.hasHistory || [...(record?.inputs.values() || [])].some(status => ['delivered', 'consumed', 'unknown'].includes(status))
      || previousStream?.snapshot().events.some(event => event.type === 'item.upsert' && event.payload.content?.unsent !== true);
    if (!providerSessionId && hasHistory) throw new Error('missing_resume_identity');
    return { ...original.spec, sessionId: session.spec.sessionId, providerSessionId, runtimeSessionId: randomUUID(), allowFreshResume: !hasHistory,
      ...initialReplayPatch(original.spec, adapterOf(original.spec.agent)?.nativePolicy) };
  }
  async function prepareSwitch(session, selected, handoff, currentChange, restoring, transition) {
    const target = typeof selected === 'string' ? { agent: session.spec.agent, path: selected } : selected;
    const original = restoring || session, old = session.record;
    if (restoring?.retirement) await restoring.retirement;
    transition.signal?.throwIfAborted();
    const previousStream = transition.crossProvider ? null : old?.stream;
    const spec = transition.crossProvider && !restoring ? freshSwitchSpec(session.spec, target, transition.handoffFile)
      : resumedSwitchSpec(session, original, previousStream);
    // The user may have saved a new seat for the previous thread before warmup began.
    if (transition.crossProvider && restoring) {
      const seat = leadTarget(session);
      if (seat?.agent === spec.agent) Object.assign(spec, { model: seat.model ?? null, effort: seat.effort ?? null, fast: seat.fast ?? false,
        ultracode: seat.ultracode === true });
    }
    try {
      return await stageNative({ session, target, spec, handoff, currentChange, restoring, transition, previousStream });
    } catch (error) {
      throw transition.crossProvider ? switchStartupError(error, spec) : error;
    }
  }
  function captureRoom(session, transition) {
    if (!rooms || session.spec.owner !== 'gui' || !transition.crossProvider && !transition.newConversation) return null;
    const providerSessionId = historyId(session.record) ?? session.spec.providerSessionId ?? null;
    const spec = { ...session.spec, runtimeSessionId: roomSegmentIdOf(session.record) ?? session.spec.runtimeSessionId, providerSessionId };
    const source = { ...session, spec }, at = now();
    let snapshot, sourceRoles;
    try {
      snapshot = transition.recovering ? null : captureRoomSnapshot(source, session.record.stream);
      sourceRoles = roomRoles(spec, session.identity);
    } catch (error) { roomError(error); }
    return { source, at, snapshot, sourceRoles };
  }
  function commitRoom(captured, spec, transition, record, host) {
    if (!captured) return;
    const { source, at, snapshot, sourceRoles } = captured;
    try {
      const routing = record?.buffered.findLast(([event]) => !event.replay && event.type === 'routing.updated')?.[0];
      const targetSpec = record ? { ...spec, runtimeSessionId: roomSegmentIdOf(record) } : spec;
      rooms.commit(source, targetSpec, at, { snapshot, sourceRoles, targetRoles: roomRoles(spec, host), targetHost: host,
        targetModel: routing ? modelOf(routing) : null, recovering: transition.recovering,
        runIds: transition.roomRunIds?.(), newConversation: transition.newConversation, selected: transition.selected });
    } catch (error) { roomError(error); }
  }
  async function startStagedNative(record, transition) {
    const { runtime, spec, nativePolicy } = record, { signal, crossProvider, restoreId } = transition;
    if (restoreId) {
      // Closing the source released its lock. Another pane could have taken that conversation during warmup.
      const lock = `${spec.agent}:${restoreId}`;
      if (lingering.size) { await endLingering(spec.terminalId, lock); signal?.throwIfAborted(); }
      if (occupied.has(lock)) throw new Error('该会话正在其他终端运行。');
      record.lock = lock;
      occupied.add(lock);
    }
    // A session that names no conversation (a move to another CLI) starts one: there is no history its preparation could miss.
    const resumes = !!spec.providerSessionId;
    const initialized = await launch(record, resumes ? 'resume' : 'start', spec);
    signal?.throwIfAborted();
    if (initialized?.providerSessionId) spec.providerSessionId = initialized.providerSessionId;
    if (nativePolicy.prepareResume) {
      const prepared = await nativePolicy.prepareResume(runtime, { allowFresh: !resumes || spec.allowFreshResume === true, silent: spec.owner !== 'dispatch' });
      if (prepared && Object.hasOwn(prepared, 'providerSessionId')) spec.providerSessionId = prepared.providerSessionId;
      record.preparedResume = true;
    }
    if (restoreId && spec.providerSessionId !== restoreId) throw new Error('resume_unavailable');
    if (crossProvider) await nativePolicy.checkSwitchReady?.(runtime);
    const failure = nativeStageFailure(record);
    if (failure) throw failure;
  }
  function flushBuffered(record) {
    const pending = record.buffered;
    record.buffered = [];
    if (!record.preparedResume) {
      for (const [event, memoryOnly] of pending) forward(record, event, memoryOnly);
      return;
    }
    const seen = new Set(pending.filter(([, memoryOnly]) => !memoryOnly).map(([event]) => event.sequence));
    const archived = (record.runtime.snapshot().events || [])
      .filter(event => !seen.has(event.sequence) && REPLAYED.has(event.type));
    const live = pending.filter(([, memoryOnly]) => !memoryOnly).map(([event]) => event);
    for (const event of [...live, ...archived].sort((a, b) => a.sequence - b.sequence)) forward(record, event, false);
    for (const [event, memoryOnly] of pending) if (memoryOnly) forward(record, event, true);
  }
  function nativeStageFailure(record) {
    const { state, reason } = runtimeStatus(record);
    if (state === 'idle') return null;
    if (state === 'disconnected' || state === 'stopped') return new Error('switch_target_exited');
    return new Error(state === 'failed' && typeof reason === 'string' ? reason : 'resume_not_idle');
  }
  function retainRoomSegment(record, old, commit, restoring) {
    if (!commit.crossProvider && !commit.newConversation && old?.spec.agent === record.spec.agent) {
      record.roomSegmentId = roomSegmentIdOf(old);
      record.roomStartedAt = old.roomStartedAt;
    } else if (commit.recovering && restoring) {
      record.roomSegmentId = roomSegmentIdOf(restoring.record) ?? restoring.spec.runtimeSessionId;
      record.roomStartedAt = restoring.record?.roomStartedAt ?? record.roomStartedAt;
    }
  }
  // Which tools a CLI lists is read as it starts (lead-runs.cjs writeLeadPosition), so the file is there first. A start that comes to nothing
  // gives it back to the session before.
  function prepareStart(spec, previous, finish) {
    const write = to => { if (to?.owner === 'gui' && to.bootstrapFile) writeLeadPosition(to.bootstrapFile, to); };
    try { write(spec); } catch (error) { finish?.(false); throw error; }
    return committed => {
      try { finish?.(committed); }
      finally { if (!committed) try { write(previous); } catch (error) { roomError(error); } }
    };
  }
  async function stageNative({ session, target, spec, restoring, transition, previousStream }) {
    const { crossProvider, signal } = transition, id = spec.terminalId;
    const { renew = false } = transition;
    const finishPreparation = prepareStart(spec, session.spec, restoring || transition.routing && !renew ? null : prepareConversation(spec, transition));
    if (crossProvider && !restoring) addSwitchContext(spec);
    let record, closing, startFailure;
    // App-server owns the deadlines of its individual startup requests. Its rejection, unlike an early disconnect
    // event or a timer spanning several successful requests, says whether creation was already written.
    const checksReady = crossProvider && !!adapterOf(spec.agent).nativePolicy.checkSwitchReady;
    const lost = crossProvider && !checksReady ? Promise.withResolvers() : null;
    const confirmed = () => checksReady && !restoring && (spec.providerSessionId || record?.providerSessionId);
    const cancel = () => closing ||= Promise.resolve().then(() => record && (transition.routing ? closeBeforeReuse(session.record, record) : closeRecord(record)))
      .finally(() => finishPreparation?.(false));
    const open = async () => {
      if (!crossProvider && (!transition.routing || renew) && refreshHandoff) await refreshHandoff(spec);
      signal?.throwIfAborted();
      if (crossProvider) spec.switchStaged = true;
      record = makeRecord(spec, true, state => {
        if (state === 'disconnected') lost?.reject(new Error('switch_target_exited'));
        transition.onStageLost?.();
      });
      if (transition.routing) session.record.resuming = record;
      // Waiting for room is no part of the time the CLI has to answer.
      if ((crossProvider || transition.routing) && startRoom.guards(spec)) await untilAborted(takeRoom(record), signal);
    };
    const start = async () => {
      try { await startStagedNative(record, transition); }
      catch (error) { startFailure = error; throw error; }
    };
    try {
      const timeout = switchOptions.nativeReadyTimeoutMs ?? 35000 * Math.max(1, Number(process.env.AGENTRIX_TEST_TIMEOUT_SCALE) || 1);
      await open();
      signal?.throwIfAborted();
      if (!crossProvider && !transition.routing) await start();
      else if (checksReady && switchOptions.nativeReadyTimeoutMs == null) {
        await untilAborted(start(), signal);
        signal.throwIfAborted();
      } else await withinDeadline(() => lost ? Promise.race([start(), lost.promise]) : start(), timeout, 'native_ready_timeout', signal);
    } catch (error) {
      if (transition.routing) await cancel();
      else await cancel().catch(() => {});
      if (confirmed()) error.confirmed = true;
      // Closing interrupts the outstanding request. An outer deadline alone cannot say whether it was written.
      if (error.code === 'native_ready_timeout' && (!checksReady || startFailure)) error.uncertain = !!startFailure?.uncertain;
      throw error;
    }
    const ready = () => runtimeStatus(record).state === 'idle';
    const failure = () => Object.assign(switchStartupError(nativeStageFailure(record) || new Error('resume_not_idle'), spec), { confirmed: !!confirmed() });
    return { session: { identity: record, record, spec, path: target.path }, cancel, ready, failure, async commit(handoff, commit) {
      const old = session.record;
      commit.beforeCommit();
      // An SSH lead reads its handoff on the server: the file written above goes there before the switch commits.
      if (crossProvider && !restoring && spec.kind === 'ssh') {
        try { await sendSwitchHandoff(spec, commit.handoffFile); }
        catch { throw Object.assign(new Error('无法保存交接文件，已保留原会话。'), { code: 'handoff_file_unavailable', beforeInput: true }); }
      }
      if (commit.discardBackground) await old?.runtime.stopBackground?.();
      if (crossProvider && old) await retireForSwitch(old);
      if (!ready()) throw failure();
      signal?.throwIfAborted();
      const captured = captureRoom(session, commit);
      await activateNative(spec, handoff, commit);
      signal?.throwIfAborted();
      commit.beginCommit();
      saveSession(id, { agent: spec.agent, providerSessionId: spec.providerSessionId, cwd: spec.cwd, ...(crossProvider && { interrupted: false }) });
      record.savedId = spec.providerSessionId;
      retainRoomSegment(record, old, commit, restoring);
      sessions.set(id, record);
      if (old?.ownerInterrupted) record.ownerInterrupted = true;
      if (transition.routing) {
        delete old.resuming;
        record.replaced = new Set(old.replaced).add(old.spec.runtimeSessionId);
        record.aliases = old.aliases;
        record.tookOver = old.tookOver;
        record.shown = old.shown;
      } else if (crossProvider && old) takeOver(record, old);
      commitRoom(captured, spec, commit, record);
      finishPreparation?.(true);
      if (spec.providerSessionId) { record.lock = `${spec.agent}:${spec.providerSessionId}`; occupied.add(record.lock); }
      record.handoff = handoff;
      record.staged = false;
      record.roomReady = true;
      record.restoredUntouched = false;
      if (!record.turnActive && record.idleSince == null) record.idleSince = now();
      if (previousStream) carryHistory(previousStream, record);
      flushBuffered(record);
      observeRoom(record);
      bindHost(record, crossProvider && !restoring || renew);
      delete spec.switchStaged;
      publishPath(record, { previous: wirePath(session.path), selected: wirePath(target.path), reason: null });
      pathChanged(spec.agent, target.path, null); changed();
      if (old && !old.retiring) await closeRecord(old); if (old) releaseRecord(old);
      parker.sync();
    } };
  }
  // The sessions the owner's moves brought here, each with what its owner saw: a message sent to one after its move began belongs here.
  function takeOver(record, old) {
    const terms = takeTerms(old);
    record.tookOver = new Map(old.tookOver);
    for (const session of [...old.replaced ?? [], old.spec.runtimeSessionId]) record.tookOver.set(session, terms);
    record.shown = switches.shown(record.spec.terminalId);
  }
  function leadTarget(session) {
    return chooseSwitchTarget?.(session, nextAgent => {
      const next = nativeAdapterOf(nextAgent);
      return next?.native ? selection({ ...session.spec, agent: nextAgent, apiTrial: null }) : { path: next?.nativePolicy.path };
    });
  }
  function chooseTarget(session) {
    const { agent } = session.spec, adapter = nativeAdapterOf(agent);
    if (!adapter) return null;
    const restored = switches.state(session.spec.terminalId)?.outcome === 'restored';
    if (restored || leadCandidates.has(session.identity)) {
      const target = leadTarget(session);
      if (!target?.agent || target.agent === agent) leadCandidates.delete(session.identity);
      if (target) return target;
    }
    return adapter.native && adapter.nativePolicy.select ? selection(session.spec) : null;
  }
  function switchActivity(session, target) {
    const { record } = session;
    const background = record.runtime.activity?.() || { known: true, count: 0 };
    const snapshot = runtimeStatus(record);
    return { state: snapshot.state, background, providerSessionId: record.providerSessionId,
      pending: !!snapshot.requests?.length || !!record.ownerSends || (record.queuedCount || 0) > 0 };
  }
  async function inspectTarget(session, target, signal) {
    const adapter = nativeAdapterOf(target.agent);
    const available = adapter?.native?.create && adapter.nativePolicy.path === target.path;
    if (!available) throw switchStartupError(new Error('switch_target_unavailable'), target);
    try { await checkSwitchTarget?.(session, target, signal); }
    catch (error) { throw switchStartupError(error, target); }
    if (target.path === 'api' && selection({ ...session.spec, agent: target.agent, apiTrial: null }).path !== 'api') {
      throw switchStartupError(new Error('api_unavailable'), target);
    }
  }
  function settleSwitch(record, state) {
    const id = record.spec.terminalId;
    // Forgetting a pane also clears its switch state. Never flush held messages to a retiring lead.
    return Promise.resolve().then(() => {
      if (canFlushRecord(id, record) && state.outcome !== 'stopped' && switches.state(id)?.changeId === state.changeId) return settleLeadSwitch?.(id, state);
    });
  }
  function flushHeld(record) {
    const id = record.spec.terminalId;
    Promise.resolve().then(() => canFlushRecord(id, record) && settledPhase(id) && settleLeadSwitch?.(id)).catch(roomError);
  }
  // `ownerMessage`: HELD for one written before the draft of the switch it waited for, which then stays.
  function acceptLeadInput(record, ownerMessage, clientMessageId, clearInterrupted = true) {
    const { terminalId: id, runtimeSessionId } = record.spec;
    if (record.switchStop || record.releasing || sessions.get(id) !== record) return;
    const waiting = switches.awaitingLeadInput(id, runtimeSessionId);
    const resumed = clearInterrupted && !!record.ownerInterrupted;
    if (clearInterrupted) {
      record.ownerInterrupted = false;
      record.stopTook = null;
      record.leadInputs?.clear();
    } else if (!waiting) return;
    switches.input(id, runtimeSessionId);
    // A command may have no turn, and a message's turn can end before its send returns.
    if (waiting) settleSwitch(record, switches.state(id)).catch(roomError);
    else if (resumed) flushHeld(record);
    if (ownerMessage) {
      if (ownerMessage !== HELD) record.handoff = null;
      onOwnerReply?.(id, { projectId: record.spec.projectId, runtimeSessionId, clientMessageId });
    }
  }
  // The event as it is passed on, a rejected receipt always with its reason; null for one that says nothing new.
  function receiveInput(record, event) {
    const { payload, replay } = event, { clientMessageId, status, reason } = payload, item = record.unread?.get(clientMessageId);
    if (item && !replay) item.said = status;
    if (inputStatus(record.inputs.get(clientMessageId), status, !replay) !== status) return null;
    recordInputStatus(record, clientMessageId, status, reason);
    if (['consumed', 'rejected', 'unknown'].includes(status)) record.unread?.delete(clientMessageId);
    if (['rejected', 'unknown'].includes(status)) record.givenAt = null;
    if (!replay && status === 'delivered') locate(record, providerId(record));
    if (!replay && status === 'unknown' && item) { doubt(record, item); void settleDoubts(record); }
    if (status === 'rejected') clearPendingInternal(record, clientMessageId);
    if (!replay) {
      messages?.end(record.spec.terminalId, clientMessageId, status, { reason }, record);
      settleNotice(record, clientMessageId, status);
      if ((status === 'delivered' || status === 'consumed') && record.leadInputs?.has(clientMessageId)) acceptLeadInput(record, record.leadInputs.get(clientMessageId), clientMessageId);
    }
    return status !== 'rejected' || reason ? event : { ...event, payload: answered(record, clientMessageId) };
  }
  function submissionResult(record, item, receipt, atSend, ownerMessage, waiting) {
    const { message } = item, { clientMessageId } = message, previous = record.inputs.get(clientMessageId);
    const status = inputStatus(previous, receipt.status);
    if (status === 'rejected' && previous !== status && (!previous || item.answer)) return unsent(record, message, receipt.reason || 'input_rejected');
    if (status !== previous) {
      recordInputStatus(record, clientMessageId, status, receipt.reason);
      if (previous) record.stream.publish('input.receipt', answered(record, clientMessageId));
    }
    if (acceptedInput(status) && (!waiting || record.leadInputs.has(clientMessageId))) acceptLeadInput(record, ownerMessage, clientMessageId);
    const reply = inputStatus(atSend, receipt.status);
    if (reply !== 'rejected') return reply === receipt.status ? receipt : { ...receipt, status: reply };
    return { ...receipt, status: reply, reason: receipt.reason || record.refusals?.get(clientMessageId) || 'input_rejected' };
  }
  const switches = createSwitches({
    ...switchOptions,
    list: localSessions, choose: chooseTarget, observe: switchActivity, checkTarget: inspectTarget,
    shows: spec => ({ ...accountOf(spec), permissions: ownerPermissions(spec.agent) ?? null }), prepareHandoff, reserveLeadHandoff, stopSource, restoreSource: reconnectRoute, disconnectSource,
    savePendingLeadSwitch,
    publish: (session, state) => {
      session.record.stream.publish('switch.updated', state);
      // A change that failed is kept in the diagnostic log with the code that stopped it and where it was going.
      if (state.phase === 'stable' && state.outcome === 'failed') {
        const reason = [state.toAgent ?? state.target, state.toModel, state.reason].filter(Boolean).join(' · ');
        recordDiagnostic('switch_failed', session.record, { code: state.cause ?? 'unknown', reason, diagnostics: {} });
      }
      if (state.phase !== 'stable') modeChanges.observe(session.record);
      else {
        if (state.outcome !== 'stopped') endSwitchStop(session.record);
        parker.sync();
        if (!switches.awaitingLeadInput(session.spec.terminalId, session.spec.runtimeSessionId)) return settleSwitch(session.record, state);
      }
    },
    async retire(session, reason, recovery) {
      const message = recovery ? reason : 'API 路径已不可用，会话已停止；未发送的内容已保留。';
      session.record.retiring = true;
      // Save the original conversation before teardown. Only this stop is published, even if close emits its own.
      if (recovery && sessions.get(session.spec.terminalId) === session.record) {
        const { terminalId, agent, providerSessionId, cwd } = recovery.spec;
        saveSession(terminalId, { agent, providerSessionId: providerSessionId ?? null, cwd, interrupted: false, keepOnStop: true });
      }
      await closeRecord(session.record);
      session.record.stream.publish('session.state', { state: 'stopped', reason: message });
      return { reason: message };
    },
    prepare: prepareSwitch,
  });
  const modeChanges = createModeChanges({
    live: record => sessions.get(record.spec.terminalId) === record && !record.releasing && !ended.has(runtimeStatus(record).state),
    switchPhase: record => switches.state(record.spec.terminalId)?.phase,
    async stopTurn(record) {
      const done = turnEnd(record);
      // Only the reply is stopped: what waits unread in the session stays with it.
      try { await record.runtime.interrupt({ keepQueue: true }); await done; } finally { done.settle(); }
    },
    publish: (record, type, payload) => record.stream.publish(type, payload),
  });
  let reconcileQueued = null, retryRequested = false;
  // One pass per burst of requests. The promise is the settle point: it resolves once the pass has run and every change it
  // started has settled, so a caller awaits it instead of counting event-loop turns.
  function reconcile(retryFailed = false) {
    retryRequested ||= retryFailed;
    return reconcileQueued ||= Promise.resolve().then(() => {
      reconcileQueued = null;
      const retry = retryRequested;
      retryRequested = false;
      switches.reconcile((session, target) => session.spec.agent === target.agent && retry);
      return switches.settled();
    });
  }
  function saveRoute(id, target) {
    const version = revision(id) + 1;
    routes.set(id, { version, target });
    const run = starting.get(id);
    if (run) run.opening?.abort();
    const conversation = conversations.get(id);
    if (conversation && !conversation.committed) conversation.abort.abort();
    reconnecting.get(id)?.opening?.abort();
  }
  function reconcileLead(projectId, terminals = new Set()) {
    for (const id of terminals) {
      const record = sessions.get(id);
      if ((starting.get(id)?.spec ?? record?.spec)?.projectId !== projectId) continue;
      saveRoute(id, null);
      if (!record || busy.has(id) || reconnecting.has(id)) continue;
      leadCandidates.add(record);
    }
    // A send can follow a save in the same call stack. Close the gate before returning to the caller.
    switches.reconcile((session, target) => session.spec.agent !== target.agent && session.spec.projectId === projectId);
    return switches.settled();
  }
  function markRestoredLead(id) {
    const pending = restoredPanes.get(id);
    const session = localSessions().find(candidate => candidate.spec.terminalId === id);
    if (!session || pending.threadId && !session.spec.providerSessionId) return;
    restoredPanes.delete(id);
    if (session.spec.agent !== pending.fromAgent || pending.threadId && session.spec.providerSessionId !== pending.threadId
      || leadTarget(session)?.agent !== pending.toAgent) {
      savePendingLeadSwitch(id, null); return;
    }
    leadCandidates.add(session.identity);
    return reconcile();
  }
  const settledPhase = id => ['stable', undefined].includes(switches.state(id)?.phase);
  function confirmRouting(record, target) {
    const { spec } = record;
    record.confirmedRoute = target;
    Object.assign(spec, target);
    if (spec.launchModelOptions) spec.launchModelOptions = { model: target.model, effort: target.effort };
    routingApplied?.(spec);
    if (record.nativePolicy.rememberModelOptions && providerId(record)) saveModelOptions(spec.terminalId, { model: target.model, effort: target.effort });
    // The CLI's own report stands. Without one, only what it last reported and still fits the seat is known.
    const told = record.toldRoute;
    if (aboutRoute(told?.declared, target)) return;
    const { model, effort, fast } = target, declared = { model, effort, fast };
    const effective = Object.fromEntries(Object.keys(declared).map(key => {
      const value = told?.observed?.[key] ?? told?.effective?.[key] ?? null;
      return [key, target[key] == null || value === target[key] ? value : null];
    }));
    const payload = record.toldRoute = { declared, effective, observed: { model: null, effort: null, fast: null }, reason: null };
    const event = record.stream.publish('routing.updated', payload);
    rememberRuntimeEvent(spec, event);
    roomEvent(record, event);
  }
  function disconnectSource({ record, spec }, error, reason) {
    if (sessions.get(spec.terminalId) !== record) return;
    recordDiagnostic('reconnect_failed', record, { error });
    record.receive = null;
    record.reconnecting = false;
    if (!record.stopError) record.retiring = false;
    record.lastState = 'disconnected';
    record.stream.publish('session.state', { state: 'disconnected', reason });
  }
  async function reconnectRoute(session, signal, target) {
    const { record, spec: { terminalId: id } } = session;
    await retireForSwitch(record);
    signal.throwIfAborted();
    const spec = { ...resumedSwitchSpec(session, session, record.stream), ...target };
    if (!target && !spec.providerSessionId) throw new Error('missing_resume_identity');
    observeSubagents?.(spec, record.nativePolicy);
    // A renewal that failed is made up for by whatever opens the conversation again.
    const transition = { signal, routing: true, restoreId: spec.providerSessionId, ...(record.renew && { renew: true }) };
    const prepared = await stageNative({ session, target: { ...target, path: session.path }, spec, transition, previousStream: record.stream });
    const check = () => {
      signal.throwIfAborted();
      if (closed || record.stopping || record.disposed || sessions.get(id) !== record) throw new Error('session_changed');
    };
    try {
      await prepared.commit(record.handoff, { beforeCommit: check, beginCommit: check });
      if (!target) leadCandidates.add(prepared.session.record);
      prepared.session.record.ownerStopped = true;
      return prepared.session;
    } catch (error) { await prepared.cancel(); throw error; }
  }
  async function changeRoute(session, target, signal) {
    const { record } = session;
    // Background work left alone may still ask, also when this change takes the place of a move that stopped the turn.
    if (onlyBackground(record)) record.switchStop = false; else await stopSource(record);
    // The old write may already have reached the provider. Serialize writes, but never commit an obsolete reply.
    if (record.updating) await record.updating.catch(() => {});
    signal.throwIfAborted();
    let value;
    if (!record.retiring && record.runtime.applyRouting) {
      try {
        record.updating = withinDeadline(() => { signal.throwIfAborted(); return record.runtime.applyRouting(target); }, routeTimeout, 'routing_timeout');
        value = await record.updating;
        signal.throwIfAborted();
        if (value === false || value?.ok === false) throw new Error('routing_failed');
      } catch (error) {
        if (error.code === 'routing_timeout') record.retiring = true;
        signal.throwIfAborted();
        if (/_invalid_(model|effort|fast)$/.test(error.code)) throw error;
        record.retiring = true;
      } finally { record.updating = null; }
      if (!record.retiring) {
        confirmRouting(record, target);
        return { value };
      }
    }
    const active = await reconnectRoute(session, signal, target);
    signal.throwIfAborted();
    confirmRouting(active.record, target);
    return { session: active, value: target };
  }
  async function applyRouting(id, seat) {
    const record = sessions.get(id), run = starting.get(id);
    const target = routeOptions(seat);
    if (closed || (!record && !run) || (run?.spec ?? record?.spec)?.owner === 'dispatch') return null;
    const state = switches.state(id);
    // A pending cross-CLI move has a null target. It must not compare equal to the original launch.
    const queued = pendingRoute(id);
    const pending = queued ? queued.target : record?.routingTarget ?? run?.spec ?? record?.spec;
    const changingLead = state?.fromAgent && state.fromAgent !== state.toAgent && state.phase !== 'stable';
    if (pending && sameRoute(pending, target) && !record?.retiring && !changingLead && state?.outcome !== 'failed') return record?.routing ?? null;
    if (busy.has(id) || reconnecting.has(id)) { saveRoute(id, target); return null; }
    if (!record || record.disposed || record.stopping || !record.retiring && (record.releasing || ended.has(runtimeStatus(record).state))) return null;
    leadCandidates.delete(record);
    saveRoute(id, target);
    record.routingTarget = target;
    const session = asSession(record);
    const update = switches.route(session, target, signal => changeRoute(session, target, signal));
    record.routing = update;
    try { return await update; }
    finally {
      if (record.routing === update) {
        delete record.routing;
        delete record.routingTarget;
      }
      parker.sync();
    }
  }
  // Agentrix's own word to a session to go on with the work it was at: shown and remembered as no message of the owner's.
  async function carryOn(record) {
    if (record.parking || isParked(record) || record.waking) await wakeFor(record, arrival(record));
    record.restoredUntouched = false;
    record.idleSince = now();
    const message = { clientMessageId: randomUUID(), text: '继续', images: [] };
    rememberRuntimeInput(record.spec, message, 'system');
    (record.automaticInputs ||= new Set()).add(message.clientMessageId);
    rememberInternal(record, message);
    record.givenAt = record.turnRevision || 0;
    let receipt;
    try { receipt = await record.runtime.send({ ...message, internal: true }); }
    catch (error) { clearPendingInternal(record, message.clientMessageId); throw error; }
    if (!acceptedInput(receipt.status)) {
      record.givenAt = null;
      clearPendingInternal(record, message.clientMessageId);
      throw new Error('恢复后的继续消息未确认投递，请查看会话状态。');
    }
    return receipt;
  }
  // Live mode changes and notes on owner messages share the same receipt path.
  function trackNotice(record, id, note) {
    const notices = record.notices ??= new Map();
    if (notices.size >= MAX_INPUT_RECEIPTS) settleNotice(record, notices.keys().next().value, 'unknown');
    const entry = { note };
    notices.set(id, entry);
    return status => { if (notices.get(id) === entry) settleNotice(record, id, status); };
  }
  function settleNotice(record, id, status) {
    const entry = record.notices?.get(id);
    if (!entry || status === 'queued') return;
    const { note } = entry;
    if (!note || status !== 'delivered') record.notices.delete(id);
    if (status === 'rejected') note?.restore?.();
    note?.receipt?.(status);
    if (!entry.delivered && (status === 'delivered' || status === 'consumed')) {
      entry.delivered = true;
      note?.delivered?.();
    }
  }
  // `wire`: the message as the runtime is given it, where that is not under its own id.
  async function sendWithRoomNote(record, message, wire = message) {
    const { spec, runtime } = record, id = message.clientMessageId;
    const prior = record.notices?.get(id);
    const send = note => runtime.send(note ? { ...wire, roomNote: note.text } : wire);
    // Freeze the decision, including an absent note, before the provider can see a duplicate.
    if (prior) return send(prior.note);
    const note = claimRoomNote(spec.projectId, spec.terminalId, record.routingTarget ? { ...spec, ...record.routingTarget } : spec);
    const settle = trackNotice(record, id, note);
    try {
      const receipt = await send(note);
      settle(receipt.status);
      return receipt;
    } catch (error) {
      settle('rejected');
      throw error;
    }
  }
  function settleConversationStart(id, retry, version) {
    if (retry || version !== revision(id) && routes.has(id)) return;
    const active = sessions.get(id);
    if (canFlushRecord(id, active) && settledPhase(id)) settleStart(active.spec, null);
  }
  function rejectInactiveSend(id, record, automatic) {
    if (reconnectingPane(id)) {
      if (automatic) return { status: 'rejected', reason: 'reconnecting' };
      throw new Error(record.spec.kind === 'ssh' ? RECONNECTING_SSH : RECONNECTING);
    }
    if (automatic && startingPane(id)) return { status: 'rejected', reason: 'starting' };
    requireStarted(record);
    if (record.disposed || record.stopping) {
      if (automatic) return { status: 'rejected', reason: 'session_closed' };
      throw new Error('session_closed');
    }
    const state = runtimeStatus(record).state;
    // One isolated on a process of this computer asks its close again (send) instead of waiting for Reconnect.
    if ((record.lastState === 'disconnected' || state === 'disconnected') && !(isolated(record) && record.spec.kind !== 'ssh')) {
      if (automatic) return { status: 'rejected', reason: reconnectForNotice(id, record) ? 'reconnecting' : 'disconnected' };
      throw new Error(record.spec.kind === 'ssh' ? DISCONNECTED_SSH : DISCONNECTED);
    }
    return null;
  }
  async function ensureAwakeForSend(item, record, observation) {
    const { id, message, automatic, before, arrived } = item, submission = !automatic && !observation;
    // A change of the model reopens the same conversation in another record, which the message then goes to.
    const { runtimeSessionId } = record.spec, reopened = live => live?.replaced?.has(runtimeSessionId) || item.rides && live?.tookOver?.has(runtimeSessionId);
    const moved = () => submission && record.stops === arrived.stops && !closed && !record.disposed && !record.stopping
      && !!(changing(id) || item.rides && switches.moving(id) || reopened(sessions.get(id)));
    const rejectOrUnsent = (reason, error) => {
      const live = sessions.get(id);
      if (submission && !closed && live !== record && live?.replaced?.has(record.spec.runtimeSessionId)) return unsent(live, message, error?.reason ?? reason, reason);
      if (closed || record.disposed || record.stopping || sessions.get(id) !== record) {
        if (automatic) return { status: 'rejected', reason: 'session_closed' };
        throw new Error('session_closed');
      }
      if (observation) throw error || new Error(DISCONNECTED);
      if (automatic) return { status: 'rejected', reason };
      return unsent(record, message, error?.reason ?? reason, reason);
    };
    const blocked = () => {
      if (moved()) return hold(item);
      if (closed || record.disposed || record.stopping || sessions.get(id) !== record) return rejectOrUnsent('session_closed');
      // One sent before it was held meanwhile, and goes first.
      if (submission && !item.answer && holding(id)) return hold(item);
      if (!item.taken && record.inputs.has(message.clientMessageId)) return answered(record, message.clientMessageId);
      if (!settledPhase(id) || record.retiring || !submission && before !== revision(id)) {
        if (observation) throw new Error(SWITCHING);
        return automatic ? { status: 'rejected', reason: 'switch_in_progress' } : unsent(record, message, 'switch_in_progress');
      }
      if (record.wakeFailure && (record.lastState === 'disconnected' || runtimeStatus(record).state === 'disconnected')) {
        return rejectOrUnsent(record.wakeFailure.code || 'wake_failed', record.wakeFailure);
      }
      if (ended.has(record.lastState) || ended.has(runtimeStatus(record).state)) return rejectOrUnsent('disconnected');
      return null;
    };
    const early = blocked();
    if (early) return early;
    // Once a wake has failed only the owner's order, or a warm-up, tries again.
    if (automatic && isParked(record) && !record.waking && record.wakeFailure) return rejectOrUnsent(record.wakeFailure.code);
    try {
      await wakeFor(record, arrived);
      if (submission) {
        await readSignIn(item, record);
        assertWanted(record, arrived);
      }
    } catch (error) {
      // A model or depth change that ended the wake is the reason, not the end it caused.
      if (error.code === 'interrupted' || !record.retiring && !moved()) return rejectOrUnsent(error.code || 'wake_failed', error);
    }
    return blocked();
  }
  function paneOf(id) {
    if (!panes.has(id)) panes.set(id, { underWay: new Set(), items: [], current: null, flushing: false, failure: null, reads: new Map() });
    return panes.get(id);
  }
  function dropPane(id, pane) {
    if (!pane.underWay.size && !pane.flushing && !pane.items.length && panes.get(id) === pane) panes.delete(id);
  }
  // The change of model, effort or mode of this pane's own conversation that is on its way, or the pause of all: a promise that settles with it, or null.
  function changing(id) {
    const record = sessions.get(id);
    return switches.inPlace(id) ?? record?.modeWait ?? record?.modeFlight ?? pause?.promise ?? null;
  }
  const accountScope = spec => accountLimits.get(spec.projectId)?.[spec.agent]?.accountScopeId ?? null;
  function accountOf(spec) {
    const { native, nativePolicy } = nativeAdapterOf(spec.agent) ?? {};
    const account = nativePolicy?.select && native && spec.kind !== 'ssh' ? `${accountEpoch}:${native.route?.().billing ?? ''}` : null;
    return { account, scope: accountScope(spec) };
  }
  // What the owner saw when sending: a message that waited goes out under nothing looser, and on no other account.
  function termsOf({ spec }) {
    // A CLI without permissions of its own per session reads Settings as it runs; its spec may still name those of the CLI before it.
    const own = nativeAdapterOf(spec.agent)?.nativePolicy.permissions ? spec.permissions : null, access = own ?? ownerPermissions(spec.agent) ?? null;
    return { agent: spec.agent, access, permissions: PERMISSION_RANK[access] ?? null, ...accountOf(spec) };
  }
  // The account the CLI itself reads as signed in; null where it cannot tell, fails or takes too long. Never rejects.
  async function readAccount(record) {
    try {
      const reading = record?.runtime.accountScope?.();
      return reading ? await withinDeadline(() => reading, ACCOUNT_READ_MS, 'account_read_timeout') : null;
    } catch { return null; }
  }
  // The same with that account, whose reading no send waits for: the quota readings hear of a new sign-in later.
  const takeTerms = record => ({ ...termsOf(record), signedIn: readAccount(record) });
  // Read right before a message that waited goes out. Much can happen meanwhile: the caller looks at the pane again. A message given
  // back meanwhile (returnHeld) ends the wait at once.
  async function readSignIn(item, record) {
    const { reads } = paneOf(item.id), left = new AbortController();
    reads.set(item, left);
    const signIn = await untilAborted(Promise.all([item.terms.signedIn, readAccount(record)]), left.signal);
    reads.delete(item);
    if (signIn !== ABORTED) item.signIn = { sent: signIn[0], now: signIn[1] };
  }
  const differs = (was, is) => !!was && !!is && was !== is;
  const isLooser = (seen, latest) => seen !== null && latest > seen;
  // Another CLI takes only what the owner sent with that CLI and its access before them: `shown` is the window's word for it, and stands only
  // where main told the same of the switch and the conversation really has it. The account is the one the switch showed.
  function brokenTerms({ terms, shown, signIn }, record) {
    const latest = termsOf(record), sameCli = latest.agent === terms.agent, seen = sameCli ? terms : record.shown;
    if (sameCli) { if (isLooser(terms.permissions, latest.permissions)) return LOOSER_PERMISSIONS; }
    else if (!shown) return NOT_SHOWN;
    else if (shown.agent !== latest.agent || [latest.access, seen?.permissions].some(access => access !== shown.permissions)) return NOT_AS_SHOWN;
    return !seen || seen.account !== latest.account || differs(seen.scope, latest.scope) || differs(sameCli ? signIn?.sent : seen.scope, signIn?.now)
      ? OTHER_ACCOUNT : null;
  }
  // What another CLI than the one the message was written for cannot take.
  function unfit({ terms, message }, record) {
    if (terms.agent === record.spec.agent) return null;
    if (SLASH_COMMAND.test(message.text)) return OTHER_COMMAND;
    return message.images?.length && record.runtime.imagePrompts === false ? NO_PICTURES : null;
  }
  // One its session gave back while the app is about to close goes on the disk before those sent after it, which are there already.
  function keepGivenBack(items) {
    try { items.forEach(keepOver); } catch (error) { recordDiagnostic('message_not_kept', sessions.get(items[0].id), { error }); }
  }
  // Keeps the owner's message until the change on its way is over. Its answer (item.answer) comes then.
  function hold(item) {
    const pane = paneOf(item.id);
    if (!item.answer) {
      item.answer = Promise.withResolvers();
      // One the session gave back was answered before, so nobody may be waiting.
      item.answer.promise.catch(() => {});
    }
    if (!pane.items.includes(item)) {
      const at = pane.items.findIndex(({ order }) => order > item.order);
      pane.items.splice(at < 0 ? pane.items.length : at, 0, item);
      if (pause && !closed && !pause.kept.has(item.message.clientMessageId)) keepGivenBack(pane.items.slice(at < 0 ? -1 : at));
    }
    if (!pane.flushing) { pane.flushing = true; void flushHolds(item.id, pane); }
    return HOLD;
  }
  async function changeOver(id, pane) {
    for (let step, move; !closed && (step = changing(id) ?? (move = switches.moving(id)));) {
      // What was sent before the owner chose another CLI does not go with it.
      if (move) returnHeld(id, 'switch_in_progress', item => !item.rides);
      pane.failure = move ? new Error(CHANGE_LOST) : null;
      try { await step; } catch (error) { pane.failure = error; }
      // The draft of that move was offered after these were sent, so it stays when they go out.
      if (move) for (const item of pane.items) item.beforeDraft = true;
      move = null;
      // Another change may follow at once: the message goes out on the last one.
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  async function flushHolds(id, pane) {
    // How the last change ended is the reason for all it held, not for the first message alone.
    pane.failure = null;
    for (;;) {
      await changeOver(id, pane);
      const [item] = pane.items, record = sessions.get(id);
      if (!item) break;
      // It stays in the list meanwhile: a stop, a close or a take-back finds it there, and a new change holds it again.
      await readSignIn(item, record);
      if (pane.items[0] !== item || !closed && (sessions.get(id) !== record || changing(id) || switches.moving(id))) continue;
      pane.items.shift();
      pane.current = item;
      await release(item, pane.failure);
      pane.current = null;
    }
    pane.flushing = false;
    dropPane(id, pane);
    if (closed) return;
    switches.observe(id);
    if (sessions.has(id)) flushHeld(sessions.get(id));
    parker.sync();
  }
  async function release(item, failure) {
    const { id, message } = item, record = sessions.get(id), pane = paneOf(id);
    const here = () => roomSegmentIdOf(record) === roomSegmentIdOf(item.record) || item.rides && record.tookOver?.has(item.record.spec.runtimeSessionId);
    const lost = () => record.retiring || isolated(record) || record.releasing || ended.has(record.lastState) || ended.has(runtimeStatus(record).state);
    try {
      let result;
      if (closed || !record) result = { status: 'rejected', reason: 'session_closed' };
      // The same conversation, reopened or not, keeps its part of the project's record; /new and a move to another CLI begin one.
      else if (!here()) result = unsent(record, message, MOVED_ON);
      else if (failure && lost()) result = unsent(record, message, ownReason(failure, record, CHANGE_LOST), failure.code);
      else if (unfit(item, record)) result = unsent(record, message, unfit(item, record));
      else {
        Object.assign(item, { runtimeSessionId: record.spec.runtimeSessionId, before: revision(id), handed: false });
        result = await deliver(item);
      }
      if (result === HOLD) return;
      noteResult(item, result);
      item.answer.resolve(result);
    } catch (error) {
      if (item.answered && sessions.get(id) === record && !closed) tellLost(item, record, error);
      noteError(item, error);
      item.answer.reject(error);
    } finally {
      if (!pane.items.includes(item)) letGo(item);
    }
  }
  // A message whose send() returned long ago has only its events left to say what became of it.
  function tellLost(item, record, error) {
    const { message, handed } = item, { clientMessageId } = message;
    if (!handed) unsent(record, message, ownReason(error, record, 'input_rejected'), error?.code);
    else if (inputStatus(record.inputs.get(clientMessageId), 'unknown', true) === 'unknown') {
      recordInputStatus(record, clientMessageId, 'unknown');
      record.stream.publish('input.receipt', answered(record, clientMessageId));
      doubt(record, item); void settleDoubts(record);
    }
  }
  // For the diagnostic log, which hears of each outcome once: what a message came to, whoever is still told of it.
  function noteResult({ id, message: { clientMessageId } }, { status, reason }, code) {
    const record = sessions.get(id);
    messages?.end(id, clientMessageId, inputStatus(record?.inputs.get(clientMessageId), status, true), { reason, code }, record);
  }
  // One the session was given may have been written (tellLost), but for an error that says it was not.
  function noteError(item, error) {
    const refused = !item.handed || error?.beforeInput || error?.code === 'command-refused';
    const known = sessions.get(item.id)?.inputs.get(item.message.clientMessageId);
    noteResult(item, { status: refused && known !== 'unknown' ? 'rejected' : 'unknown', reason: error?.message }, error?.code ?? error?.cause?.code);
  }
  // Without `which` the session is stopped or closed, which also ends what a wake carries.
  function returnHeld(id, reason, which = null) {
    const record = sessions.get(id), pane = panes.get(id), items = pane?.items.filter(which ?? Boolean) ?? [];
    if (items.length) pane.items = pane.items.filter(item => !items.includes(item));
    for (const [item, left] of pane?.reads ?? []) if (!which || items.includes(item)) left.abort();
    for (const item of items) {
      const result = closed || !record ? { status: 'rejected', reason } : unsent(record, item.message, reason);
      noteResult(item, result);
      letGo(item);
      item.answer.resolve(result);
    }
  }
  // The owner takes one message back that still waits here. One already on its way to a session is not stopped: { takenBack: false }.
  function takeHeld(id, runtimeSessionId, clientMessageId) {
    const { spec, replaced, tookOver } = sessions.get(id) ?? {};
    const bound = !!spec && (spec.runtimeSessionId === runtimeSessionId || !!replaced?.has(runtimeSessionId) || !!tookOver?.has(runtimeSessionId));
    const mine = item => item.message.clientMessageId === clientMessageId, takenBack = bound && !!panes.get(id)?.items.some(mine);
    if (takenBack) returnHeld(id, 'taken_back', mine);
    return { takenBack };
  }
  // A new CLI that is gone before it took anything gives the conversation back to the one before, and what waited for the switch with it.
  const goesBack = item => !!item.rides && switches.recovering(item.id);
  // A change that interrupts makes the session give its unread messages back. While it is on its way they wait here instead, and
  // nobody is told: true for the events that say so. The owner's own stop during it gives them back for good.
  function takeBack(record, event) {
    const { payload } = event, receipt = event.type === 'input.receipt';
    if (event.replay || !(receipt ? payload.status === 'rejected' : event.type === 'item.upsert' && payload.content?.unsent)) return false;
    const item = record.unread?.get(receipt ? payload.clientMessageId : payload.content.clientMessageId ?? event.itemId);
    if (!item) return false;
    if (item.taken) return true;
    if (record.stops !== item.arrived.stops || !changing(item.id) && !goesBack(item)) return false;
    if (receipt) {
      item.taken = true;
      settleNotice(record, item.message.clientMessageId, 'rejected');
      hold(item);
    }
    return true;
  }
  // The start this send waited for: one that failed says why.
  async function untilStarted(id) {
    const run = starting.get(id);
    if (!run) return;
    await run.promise;
    if (sessions.has(id) || !run.error && !run.controller.signal.aborted) return;
    throw new Error(run.error ? ownReason(run.error, { nativePolicy: nativeAdapterOf(run.agent).nativePolicy, spec: run.spec }, START_FAILED) : 'session_closed', { cause: run.error });
  }
  // One attempt to give a message to its session: the answer, or HOLD when it waits with main.
  async function deliver(item) {
    const { id, message, automatic } = item, { clientMessageId } = message;
    // A view can see the session, and send, before its start() returns (over SSH, at once). The send waits for that start and reads
    // the record again.
    if (automatic && pause) return { status: 'rejected', reason: 'switch_in_progress' };
    if (automatic && staysStopped(id)) return { status: 'rejected', reason: 'interrupted' };
    if (item.onlyIdle && rest(id) !== 'idle') return { status: 'rejected', reason: 'working' };
    if (automatic && startingPane(id)) return { status: 'rejected', reason: 'starting' };
    if (automatic && reconnectingPane(id)) return { status: 'rejected', reason: 'reconnecting' };
    // The owner's held messages go first; flushHolds has the notices looked at again after them.
    if (automatic && holding(id)) return { status: 'rejected', reason: 'switch_in_progress' };
    if (starting.has(id)) await untilStarted(id);
    // The window can still show the session a finished move has just replaced: what it sends there was sent after the switch began.
    const late = !automatic && !item.record && sessions.get(id)?.tookOver?.get(item.runtimeSessionId);
    if (late) item.runtimeSessionId = sessions.get(id).spec.runtimeSessionId;
    const record = current(id, item.runtimeSessionId = addressed(id, item.runtimeSessionId)), { nativePolicy } = record;
    item.arrived = arrival(record);
    if (record.spec.owner !== 'dispatch' && routingText(message.text)) throw routingOwned();
    const observation = nativePolicy.observationCommands.includes(message.text.trim()) && record.spec.owner !== 'dispatch';
    const submission = !observation && !automatic;
    if (!item.taken && record.inputs.has(clientMessageId)) return answered(record, clientMessageId);
    if (late) {
      Object.assign(item, { record, terms: late, rides: true });
      const reason = unfit(item, record);
      if (reason) return unsent(record, message, reason);
    }
    if (submission) {
      if (!item.record) Object.assign(item, { record, terms: takeTerms(record) });
      const pane = panes.get(id), same = [pane?.current, ...pane?.items ?? []].find(other => other && other !== item && other.message.clientMessageId === clientMessageId);
      if (same) return same.answer.promise;
      if (!isolated(record) && !reconnectingPane(id) && (changing(id) || switches.moving(id) || late || !item.answer && holding(id))) {
        item.rides ||= !item.taken;
        return hold(item);
      }
    }
    if (!automatic && !observation && record.wakeFailure && !isolated(record)
      && (record.lastState === 'disconnected' || runtimeStatus(record).state === 'disconnected')) {
      return record.retiring ? unsent(record, message, 'switch_in_progress') : unsent(record, message, record.wakeFailure.reason, record.wakeFailure.code);
    }
    const refused = rejectInactiveSend(id, record, automatic);
    if (refused) return refused;
    if (isolated(record)) {
      const recovery = recoverPane(id, record).then(() => true, () => false);
      if (automatic) return { status: 'rejected', reason: 'switch_in_progress' };
      if (await recovery) { item.runtimeSessionId = sessions.get(id)?.spec.runtimeSessionId; return deliver(item); }
      current(id, record.spec.runtimeSessionId);
      if (observation) throw new Error(SWITCHING);
      return unsent(record, message, 'switch_in_progress');
    }
    if (!settledPhase(id) || record.retiring || !submission && item.before !== revision(id)) {
      if (observation) throw new Error(SWITCHING);
      return automatic ? { status: 'rejected', reason: 'switch_in_progress' } : unsent(record, message, 'switch_in_progress');
    }
    if (automatic && (ended.has(record.lastState) || ended.has(runtimeStatus(record).state))) return { status: 'rejected', reason: 'session_closed' };
    if (nativePolicy.select) {
      const selected = selection(record.spec, true);
      if (selected.path !== nativePolicy.path) {
        reconcile();
        if (observation) throw new Error(nativePolicy.observationUnavailable);
        return automatic ? { status: 'rejected', reason: selected.reason || 'api_unavailable' } : unsent(record, message, selected.reason || 'api_unavailable');
      }
    }
    return submit(item, record, observation);
  }
  async function submit(item, record, observation) {
    const { id, message, automatic } = item, { clientMessageId } = message, submission = !observation && !automatic;
    record.activeSends = (record.activeSends || 0) + 1;
    // One the session answers without its process neither waits for a wake nor starts one. With a picture it is a message.
    const processless = observation && record.nativePolicy.observationsWithoutProcess && !message.images?.length;
    const ordered = processless ? null : serializeWakeOrder(record);
    try {
      if (ordered) {
        if (ordered.wait) await ordered.wait;
        const early = await ensureAwakeForSend(item, record, observation);
        if (early && automatic && record.stops !== item.arrived.stops) record.stopTook?.add(clientMessageId);
        if (early) return early;
      }
      const broken = submission && brokenTerms(item, record);
      if (broken) return unsent(record, message, broken);
      return await handOver(item, record, observation);
    } catch (error) {
      if (submission && !record.inputs.has(clientMessageId)
        && (switches.awaitingLeadInput(id, record.spec.runtimeSessionId) || !!record.ownerInterrupted)) recordInputStatus(record, clientMessageId, 'unknown');
      if (automatic) clearPendingInternal(record, clientMessageId);
      throw error;
    } finally {
      record.activeSends = Math.max(0, (record.activeSends || 0) - 1);
      ordered?.release();
      parker.sync();
    }
  }
  // The message as this runtime is given it: one it gave back goes under a new id. said: the runtime's last word on this giving, none until its first.
  function wireOf(item, record) {
    const { message } = item, { clientMessageId } = message;
    const again = item.given === record;
    record.wires?.delete(clientMessageId);
    item.given = record;
    item.taken = false;
    item.said = null;
    boundMap(record.unread ||= new Map(), clientMessageId, item);
    if (!again) return message;
    const wire = randomUUID();
    boundMap(record.aliases ||= new Map(), wire, clientMessageId);
    boundMap(record.wires ||= new Map(), clientMessageId, wire);
    return { ...message, clientMessageId: wire };
  }
  async function handOver(item, record, observation) {
    if (item.automatic && item.message.images?.length && record.runtime.imagePrompts === false) {
      const { images: _images, ...message } = item.message;
      item.message = { ...message, text: `${message.text}\n\n${PICTURES_LEFT_OUT}` };
    }
    const { id, message, source, automatic } = item, { clientMessageId } = message, { spec } = record;
    const submission = !observation && !automatic, ownerMessage = source === 'owner' && !observation && (item.beforeDraft ? HELD : true);
    // The last look before the session has it: a turn that began or a stop that came while it woke keeps this one out.
    if (item.onlyIdle && !(atRest(record) && record.activeSends === 1 && record.stops === item.arrived.stops)) return { clientMessageId, status: 'rejected', reason: 'working' };
    if (automatic && staysStopped(id)) return { clientMessageId, status: 'rejected', reason: 'interrupted' };
    record.restoredUntouched = false;
    if (!record.turnActive) record.idleSince = now();
    if (submission) record.ownerInput = true;
    if (!observation) record.switchStop = false;
    if (automatic) { (record.automaticInputs ||= new Set()).add(clientMessageId); rememberInternal(record, message); }
    else if (submission) record.ownerStopped = false;
    if (item.onlyIdle) record.ownerStopped = false;
    const waiting = submission && (switches.awaitingLeadInput(id, spec.runtimeSessionId) || !!record.ownerInterrupted);
    if (waiting) (record.leadInputs ||= new Map()).set(clientMessageId, ownerMessage);
    if (rooms && ownerMessage) rememberRoomInput(record, message);
    if (ownerMessage && spec.bootstrapFile) rememberOwnerInput(record, message);
    if (!observation) rememberRuntimeInput(spec, message, source);
    const wire = submission ? wireOf(item, record) : message;
    const attempt = item.attempt = {};
    // The session gave it back while this call was still open: what the call says then is of a sending that is over.
    const over = () => item.taken || item.attempt !== attempt;
    letGo(item);
    item.handed = true;
    if (ownerMessage) record.ownerSends = (record.ownerSends || 0) + 1;
    // Until a turn begins or ends, what was given may still begin one. A command may begin none.
    if (!observation && !/^\s*[!/]/.test(message.text)) record.givenAt = record.turnRevision || 0;
    try {
      const sending = ownerMessage && !/^\s*[!/]/.test(message.text) ? sendWithRoomNote(record, message, wire)
        : record.runtime.send(automatic ? { ...message, internal: true } : wire);
      const atSend = record.inputs.get(clientMessageId);
      let receipt = await sending;
      if (over()) return HOLD;
      if (receipt.clientMessageId && wire !== message) receipt = { ...receipt, clientMessageId };
      item.said = inputStatus(item.said, receipt.status);
      if (receipt.status === 'rejected' && submission) {
        // Refused by a session that is being changed, and by it alone: the message waits for the change like any other.
        if (record.stops === item.arrived.stops && (changing(id) || goesBack(item)) && record.inputs.get(clientMessageId) !== 'rejected') { item.taken = true; return hold(item); }
        record.unread.delete(clientMessageId);
      }
      if (submission) return submissionResult(record, item, receipt, atSend, ownerMessage, waiting);
      if (automatic && receipt.status === 'queued') recordInputStatus(record, clientMessageId, 'queued');
      if (automatic && receipt.status === 'rejected') { clearPendingInternal(record, clientMessageId); record.givenAt = null; }
      // Nobody types to the manager of a split lead: a letter is the word a stop or a new CLI waits for there.
      if (item.onlyIdle && acceptedInput(receipt.status)) acceptLeadInput(record, false, clientMessageId);
      return !automatic && receipt.status === 'rejected' && !record.inputs.has(clientMessageId)
        ? unsent(record, message, receipt.reason || 'input_rejected') : withQuota(record, message, receipt);
    } catch (error) {
      if (over()) return HOLD;
      item.said = 'unknown';
      record.givenAt = null;
      throw launchFailure(spec, error);
    } finally {
      if (ownerMessage) { record.ownerSends--; switches.observe(id); }
    }
  }
  // onlyIdle: a system message that begins a turn of its own and joins none. It comes back as `working` where one runs or is about to.
  // at: when the owner sent it, earlier than now for one kept over an update.
  async function send(id, runtimeSessionId, { shown, onlyIdle = false, ...message }, source = 'unknown', at = ownerTime()) {
    const item = { id, runtimeSessionId, message, shown, onlyIdle, source, at, automatic: source === 'system', before: revision(id), order: ++sendOrder };
    if (item.automatic) return deliver(item);
    keepOver(item);
    const pane = paneOf(id), lead = sessions.get(id) ?? starting.get(id);
    if (source === 'owner' && lead?.spec?.owner !== 'dispatch') messages?.begin(id, message.clientMessageId, lead);
    pane.underWay.add(item);
    try {
      const delivered = await deliver(item), result = delivered === HOLD ? await item.answer.promise : delivered;
      noteResult(item, result);
      return result;
    } catch (error) {
      noteError(item, error);
      throw error;
    } finally {
      item.answered = true;
      letGo(item);
      pane.underWay.delete(item);
      dropPane(id, pane);
    }
  }
  // The owner's `!` command, once nothing holds it: its session runs it as it is, without a turn.
  async function runCommand(item, runtimeSessionId) {
    const { id, message: { clientMessageId, text: command } } = item;
    if (pause) await untilUnpaused();
    const record = current(id, runtimeSessionId), { trackShellInput } = record.nativePolicy;
    if (isolated(record) && await recoverPane(id, record).then(() => true, () => false)) {
      return runCommand(item, sessions.get(id)?.spec.runtimeSessionId);
    }
    const requireReady = () => { requireStable(record); if (trackShellInput) requireStarted(record); };
    requireReady();
    if (!record.runtime.shell) throw new Error('此会话不支持运行命令。');
    const arrived = arrival(record), ordered = serializeWakeOrder(record);
    record.activeSends = (record.activeSends || 0) + 1;
    try {
      if (ordered) {
        await ordered.wait;
        // Claude runs a command without its CLI: only a wake already under way is waited for.
        if (trackShellInput || record.waking) await wakeFor(record, arrived);
        else await record.parking?.catch(() => {});
        if (pause) await untilUnpaused();
        assertWanted(record, arrived);
        current(id, runtimeSessionId);
        requireReady();
      }
      if (trackShellInput) { record.ownerInput = true; record.ownerStopped = false; record.switchStop = false; }
      touchRecord(record);
      commands.delete(item);
      const running = record.runtime.shell(clientMessageId, command);
      // The runtime has the command now, and says itself what it takes while that runs.
      ordered?.release();
      const result = await running;
      current(id, runtimeSessionId);
      if (trackShellInput) acceptLeadInput(record, false, null, false);
      return result;
    } finally {
      record.activeSends--;
      ordered?.release();
      touchRecord(record);
    }
  }
  // An answer about the quota with the account's windows usage() was last given, and when they were read. Nothing is read for it.
  function withQuota({ spec, nativePolicy }, { text }, receipt) {
    const held = accountLimits.get(spec.projectId)?.[spec.agent];
    if (!receipt.local || !nativePolicy.quotaObservations?.includes(text.trim()) || !hasMeasuredWindows(held)) return receipt;
    const { limitsById, observedAtMs } = held;
    return { ...receipt, local: { ...receipt.local, limits: { ...receipt.local.limits, limitsById, observedAtMs } } };
  }
  // Orders that come while a session is released or wakes reach its runtime one after another, as they came.
  function serializeWakeOrder(record) {
    if (!record.parking && !isParked(record) && !record.waking && !record.wakeOrder) return null;
    const previous = record.wakeOrder, slot = Promise.withResolvers();
    record.wakeOrder = slot.promise;
    return {
      wait: previous,
      release() {
        slot.resolve();
        if (record.wakeOrder === slot.promise) record.wakeOrder = null;
      },
    };
  }
  const unsubscribeAvailability = api.onAvailabilityChange?.(() => reconcile());
  const policyChanged = () => { accountEpoch++; for (const record of sessions.values()) record.runtime.policyChanged?.(); };
  function interrupt(id, runtimeSessionId, options) {
    if (options?.takeBack) return takeHeld(id, runtimeSessionId, options.takeBack);
    const record = current(id, runtimeSessionId);
    // One that opens once more has no program to interrupt: its own has gone, and the next is no session of the pane yet.
    const reopens = redirecting.has(id) && record.retiring, opens = starting.has(id) || reopens;
    ownerStop(record);
    record.givenAt = null;
    // A stop of the reply alone lets the owner's own words go on, so it holds nothing; one that ends a start leaves nothing to go on.
    if (options?.keepQueue !== true || opens) onOwnerStop?.(id, { opening: opens });
    // The orders held for a wake go back with a plain stop, and go on with one of the reply alone.
    if (options?.keepQueue !== true) {
      record.stops++;
      record.stoppedWork = { laterTurn: false, count: 0 };
      record.stopTook = new Set(record.internalInputs?.keys());
      // A new chat, a reopening or a reconnect waits for room in a record of its own.
      for (const { spec, roomWait } of roomWaits) if (spec.terminalId === id) roomWait.abort();
      returnHeld(id, 'interrupted');
    }
    // Only a stop while it opens, reconnects or switches keeps the notices held for that; a round stopped later is woken by a member's end as before.
    if (startingPane(id) || reconnectingPane(id) || !settledPhase(id)) record.ownerInterrupted = true;
    if (reopens || (record.announced || record.roomWait) && starting.has(id)) return stopOpening(record);
    // Each runtime has a default of its own: a plain stop always empties the queue.
    return record.runtime.interrupt({ keepQueue: options?.keepQueue === true });
  }
  // The stop button for a caller that knows only the pane, at work or not. A start under way ends with no session. False when nothing ran
  // and nothing was given that a turn could still begin with. byOwner: false where main gives a start up by itself, which is no stop of the owner's to remember.
  async function stopNow(id, { byOwner = true } = {}) {
    const record = sessions.get(id), run = openingRun(id);
    if (!run) {
      if (!record || !working(id) && rest(id) !== 'busy') return false;
      await interrupt(id, record.spec.runtimeSessionId);
      return true;
    }
    if (byOwner) onOwnerStop?.(id, { opening: true });
    if (record) { if (byOwner) ownerStop(record); returnHeld(id, 'interrupted'); await stopOpening(record); } else run.controller.abort();
    return true;
  }
  // What the pane's conversation does now: 'idle' takes a notice as a turn of its own, 'turn' is at work, 'busy' is on its way to one of
  // these, and null is no live conversation.
  function rest(id) {
    const record = sessions.get(id);
    if (changingPane(id) || !settledPhase(id)) return 'busy';
    if (!record || record.disposed || record.stopping || ended.has(runtimeStatus(record).state)) return null;
    if (record.turnActive) return 'turn';
    return atRest(record) && !record.activeSends ? 'idle' : 'busy';
  }
  // The same conversation opens again with the instructions, tools and rights its pane has now, once nothing of it runs. False: not now.
  async function renew(id) {
    const record = sessions.get(id);
    if (closed || pause || !record || changingPane(id) || working(id) || isolated(record)) return false;
    record.renew = true;
    const session = asSession(record);
    await switches.route(session, {}, async signal => ({ session: await reconnectRoute(session, signal, {}) }));
    // A change of its model can have taken the place of this one.
    return !sessions.get(id)?.renew;
  }
  // A letter between the positions, as an item of this pane's feed. Shown again it takes the place of its first showing.
  function showLetter(id, letter) {
    const record = sessions.get(id);
    if (!record?.roomReady || record.releasing) return false;
    record.stream.publish('item.upsert', ...letterItem(letter));
    return true;
  }
  return { start, startupBlocked, setStartupBlocked, warm, focusChanged, draftChanged,
    isParked: id => isParked(sessions.get(id)),
    pendingStarts: () => [...starting.values()].map(run => run.spec).filter(spec => spec?.owner === 'gui'),
    routingPending: id => !!pendingRoute(id),
    // Whether the app's end now would cut something off in this pane: a start or a change on its way, a turn, a question, background work, or a
    // message its session does not have yet.
    atWork(id) {
      return changingPane(id) || working(id);
    },
    // Nobody wrote in this conversation and its CLI has no number for it: there is nothing to open again.
    isUnused(id) {
      const record = sessions.get(id);
      return !!record && !providerId(record) && !record.inputs.size && !record.stream.snapshot().events.some(({ type }) => type === 'item.upsert');
    },
    // From now on no turn begins, until the answer is called or the app closes: messages wait here and on the disk, and notices in their own outbox. Where the
    // disk takes none of those on their way, all goes on as before, and it throws. asked: by the owner, so all of it stands as not sent after the start, as after a quit.
    pauseTurns({ asked = false } = {}) {
      const mine = pause ??= { ...Promise.withResolvers(), kept: new Set(), asked };
      const resume = () => {
        if (pause !== mine) return;
        pause = null;
        if (!closed) heldMessages?.release([...mine.kept]);
        mine.resolve();
        for (const record of sessions.values()) flushHeld(record);
      };
      try { undeliveredItems().filter(({ message }) => !mine.kept.has(message.clientMessageId)).forEach(keepOver); } catch (error) { resume(); throw error; }
      const { error } = asked ? leaveRows() : {};
      if (error) { resume(); throw error; }
      return resume;
    },
    // The app may end now: what no CLI has taken is on the disk, for the next start to show as not sent. count: how many wait; saved: whether the disk took them;
    // release: the app stays after all. close() writes it again as it is by then.
    leaveWaiting() {
      const { count, error } = leaveRows();
      return { count, saved: !error, release() { if (!closed) heldMessages?.release(); } };
    },
    waitingCount: () => heldMessages?.countUnsent(waitingItems().map(rowOf)) ?? 0,
    // Whether a message for this pane stands as not sent since a start: it may say to stop, so nothing tells the conversation to go on before the owner has seen to it.
    standsUnsent: id => !!heldMessages?.stands(id),
    // Whether the last start of the app left a message or a command of the owner's for this pane, also once it is out: the owner's own words go before any notice to go on.
    keptFor: id => !!heldMessages?.keptFor(id),
    // For a message the last start of the app kept: whether its pane has its conversation open, and the message to it. threadId: the one it was written to.
    takesKept: id => !pause && canFlushRecord(id, sessions.get(id)) && settledPhase(id),
    // at: when the owner wrote it; 0, as the oldest, for one an earlier version kept without.
    async sendKept({ terminalId: id, threadId, command, message, at = 0 }) {
      const record = sessions.get(id), { runtimeSessionId } = record.spec;
      if (threadId && providerId(record) !== threadId) return unsent(record, message, MOVED_ON);
      try {
        return command ? await this.shell(id, runtimeSessionId, message.clientMessageId, message.text) : await send(id, runtimeSessionId, message, 'owner', at);
      } catch (error) {
        if (closed || sessions.get(id) !== record || record.inputs.has(message.clientMessageId)) throw error;
        return unsent(record, message, ownReason(error, record, 'input_rejected'), error.code);
      }
    },
    // The panes whose message box holds something, as the page told.
    draftPanes: () => [...draftPanes],
    history(id, { agent, list = false } = {}) { return lookupHistory(id, agent, list); },
    // The pane's earlier conversations, a page at a time (native:history with its options). Read only, also while the session works.
    async earlierHistory(id, agent, { runtimeSessionId, cursor }) {
      let record;
      try {
        record = current(id, runtimeSessionId);
        if (record.spec.agent !== agent) throw new Error(CHANGED);
        const page = await readOnce(id, ['earlier', runtimeSessionId, cursor ?? null], signal => earlierPage(record, cursor, signal));
        if (current(id, runtimeSessionId) !== record) throw new Error(CHANGED);
        return page;
      } catch (error) { throw asHistoryRefusal(error, record, HISTORY_UNREAD); }
    },
    async openHistory(id, runtimeSessionId, threadId) {
      let previous;
      try {
        previous = current(id, runtimeSessionId);
        if (changingPane(id)) throw historyRefusal('history_busy', HISTORY_BUSY);
        if (previous.parking) await previous.parking.catch(() => {});
        await requireLeavable(previous);
        const row = await readOnce(id, ['find', runtimeSessionId, threadId], signal => findEarlier(previous, threadId, signal));
        await requireLeavable(previous);
        const version = revision(id);
        let next;
        try { next = await reopenEarlier(previous, row); }
        catch (error) {
          recordDiagnostic('history_open_failed', previous, { error });
          void applySavedRoute(id, version).catch(roomError);
          throw error;
        }
        await leaveEarlier(next, previous);
        await applySavedRoute(id, version).catch(roomError);
        return { runtimeSessionId: sessions.get(id)?.spec.runtimeSessionId ?? next.spec.runtimeSessionId };
      } catch (error) { throw asHistoryRefusal(error, previous, HISTORY_KEPT); }
    },
    async openPrevious(id, changeId) {
      const unavailable = () => new Error('这次切换的原对话已无法打开。');
      const past = switches.previousHistory(id, changeId);
      if (closed || !past || !reopenHistory) throw unavailable();
      if (past.pane && localSessions().some(session => session.spec.terminalId === past.pane)) return past.pane;
      past.opening ||= (async () => {
        if (await past.exit || closed || switches.previousHistory(id, changeId) !== past) throw unavailable();
        const { spec } = past;
        past.pane = await reopenHistory(start, spec, { agent: spec.agent, providerSessionId: spec.providerSessionId });
        return past.pane;
      })().finally(() => { past.opening = null; });
      return past.opening;
    },
    async continueInterrupted(id, runtimeSessionId, beforeSend, allowContinue) {
      await pause?.promise;
      const record = current(id, runtimeSessionId), revision = record.turnRevision;
      const eligible = () => settledPhase(id) && !record.retiring && !record.releasing && !record.continued && !record.ownerInput && !record.ownerStopped && !staysStopped(id) && !heldMessages?.stands(id)
        && (record.spec.kind !== 'ssh' || allowContinue?.() === true);
      if (!record.nativePolicy.canContinueInterrupted || !record.runtime.canContinueInterrupted || !eligible()) return;
      const unfinished = await record.runtime.canContinueInterrupted();
      if (current(id, runtimeSessionId) !== record || record.turnRevision !== revision || !unfinished || !eligible()) return;
      record.continued = true;
      beforeSend();
      return carryOn(record);
    },
    async runOptions(id, runtimeSessionId, patch) {
      const record = current(id, runtimeSessionId);
      if (!record.runtime.runOptions) throw new Error('此会话不支持运行选项。');
      if (routingPatch(patch)) throw routingOwned();
      const permissions = support(adapterOf(record.spec.agent).manifest, 'permissionChoice').ok;
      if (!permissions && patch.permissions !== undefined) throw new Error('此会话不支持切换权限。');
      if (record.parking) await record.parking.catch(() => {});
      const result = await record.runtime.runOptions(patch);
      if (patch.permissions !== undefined) choosePermissions(record, result.permissions);
      current(id, runtimeSessionId);
      if (permissions && result.permissions !== undefined) record.spec.permissions = result.permissions;
      if (!isParked(record)) touchRecord(record);
      return result;
    },
    applyRouting,
    // The owner switched this session's mode. A running turn is stopped, so the mode holds from now and not from the turn's end,
    // and a runtime that takes its projection when it opens reopens with the new one. With work in the background (a command,
    // a background task, a sub-agent) the owner is asked first: stop it and switch now, or switch once it has ended (mode-change.cjs).
    // True when a turn was stopped, null when the change was dropped before the session was to be told. `leaving`: the session
    // is being replaced, so it is not reopened: its successor opens in the mode.
    async applyMode(id, leaving = false) {
      const record = sessions.get(id);
      if (!record) return false;
      if (record.parking) await record.parking.catch(() => {});
      if (sessions.get(id) !== record || record.disposed || record.stopping) return false;
      const stopped = await modeChanges.apply(record, leaving);
      if (record.routing) await record.routing.catch(() => {});
      parker.sync();
      return stopped;
    },
    async shell(id, runtimeSessionId, clientMessageId, command) {
      const item = { id, command: true, message: { clientMessageId, text: command }, order: ++sendOrder };
      if (pause) { current(id, runtimeSessionId); keepOver(item); }
      commands.add(item);
      try { return await runCommand(item, runtimeSessionId); } finally { commands.delete(item); letGo(item); }
    },
    // `reroute`: a seat saved while this started, taken by another start. `left`: the members of this conversation are settled (leaveMembers).
    newConversation: async function newConversation(id, runtimeSessionId, { stopMembers: stop = false, reroute = null, left = false } = {}) {
      const previous = current(id, runtimeSessionId), phase = switches.state(id)?.phase;
      if (previous.disposed || previous.stopping) throw new Error('session_closed');
      if (!reroute && isolated(previous)) {
        if (await recoverPane(id, previous).then(() => true, () => false)) {
          return newConversation(id, sessions.get(id)?.spec.runtimeSessionId, { stopMembers: stop, left });
        }
        if (sessions.get(id) === previous && previous.stopError) throw previous.stopError;
      }
      if (busy.has(id) || !left && leaving.has(id) || reconnecting.has(id) || !reroute && (previous.retiring || phase && phase !== 'stable')) {
        throw new Error('请等待当前任务结束后再开始新对话。');
      }
      const unfinished = reroute ? null : unfinishedWork(previous) ?? undelivered(id, previous);
      if (unfinished) throw new Error(unfinished);
      const working = reroute || left ? 0 : membersWorking(id);
      if (working) return leaveMembers(previous, working, stop, () => newConversation(id, runtimeSessionId, { left: true }));
      let next, finishPreparation, retry = false;
      const version = revision(id);
      busy.set(id, version);
      // Closing the pane or the router closes the old record and the new one it starts (conversations): neither is taken after.
      const live = () => {
        const stopped = closed || previous.stopping || previous.disposed || next?.releasing || sessions.get(id) !== previous;
        if (stopped || (reroute ? reroute.signal.aborted : previous.releasing)) throw new Error('session_closed');
        const failure = next && nativeStageFailure(next);
        if (failure) throw failure;
      };
      try {
        if (reroute) { await retireForSwitch(previous); live(); }
        const spec = { ...previous.spec, runtimeSessionId: randomUUID(), providerSessionId: null, threadId: null, leadScope: randomUUID(),
          handoffFile: undefined, takeover: undefined };
        openingPermissions(spec);
        const { newConversationIdentity } = previous.nativePolicy, transition = { newConversation: true, reroute: !!reroute };
        finishPreparation = prepareStart(spec, previous.spec, prepareConversation(spec, transition));
        if (refreshHandoff) { await refreshHandoff(spec); live(); }
        if (version !== revision(id)) throw new Error('session_changed');
        const route = routes.get(id);
        if (reroute) Object.assign(spec, reroute.target);
        next = makeRecord(spec, true);
        next.abort = new AbortController();
        conversations.set(id, next);
        const started = await untilAborted(launch(next, 'start'), next.abort.signal);
        if (started === ABORTED || route !== routes.get(id)) throw new Error(closed || previous.stopping || previous.disposed ? 'session_closed' : 'session_changed');
        if (newConversationIdentity) spec.providerSessionId = newConversationIdentity(started);
        current(id, runtimeSessionId); live();
        const captured = captureRoom({ spec: previous.spec, record: previous }, transition);
        next.committed = true;
        await activateNative(spec, null, transition);
        live();
        if (!remoteNative(spec) || newConversationIdentity) {
          saveSession(id, { agent: spec.agent, providerSessionId: newConversationIdentity ? spec.providerSessionId : null });
          next.savedId = spec.providerSessionId;
        }
        takePane(next, previous, captured, transition);
        if (!reroute) await closeBeforeReuse(next, previous, true).catch(error => {
          // Its close can fail for a background task alone, with the process gone: asked again, it says so.
          if (!previous.unstopped) throw error;
          return regain(next);
        });
        releaseRecord(previous);
        parker.sync();
      } catch (error) {
        // Binding needs the new record in the pane. Until the old runtime starts closing it can still take the pane back.
        try {
          if (next && sessions.get(id) === next && !previous.releasing) {
            sessions.set(id, previous);
            if (next.savedId !== undefined) saveSession(id, { agent: previous.spec.agent, providerSessionId: historyId(previous) });
          }
        } finally { if (next && sessions.get(id) !== next) await closeBeforeReuse(previous, next, true); }
        if (closed || previous.stopError || previous.stopping || previous.disposed || sessions.get(id) !== previous || version === revision(id) || !routes.has(id)) throw error;
        retry = true;
      } finally {
        if (conversations.get(id) === next) conversations.delete(id);
        finishPreparation?.(!!next && sessions.get(id) === next); busy.delete(id);
        settleConversationStart(id, retry, version);
      }
      if (version !== revision(id) && routes.has(id)) {
        const { target } = routes.get(id);
        if (!target) await reconcileLead(previous.spec.projectId, new Set([id]));
        else if (retry) await switches.route(asSession(previous), target, async signal => {
          await newConversation(id, runtimeSessionId, { reroute: { target, signal } });
          return { session: asSession(sessions.get(id)) };
        });
        else await applyRouting(id, target);
      }
      return { runtimeSessionId: sessions.get(id)?.spec.runtimeSessionId };
    },
    // The plan usage the pane's live session reads from its own CLI process, or null (claude-sdk session.cjs planUsage).
    async planUsage(id) { return await sessions.get(id)?.runtime.planUsage?.() ?? null; },
    async commands(id, runtimeSessionId) {
      const record = current(id, runtimeSessionId);
      const fallback = record.nativePolicy.fileCommands ? await readCommands(record.spec) : [];
      const commands = await record.runtime.commands?.(fallback) || [];
      if (current(id, runtimeSessionId) !== record) throw new Error(CHANGED);
      return commands;
    },
    send,
    interrupt, rest, renew, stopNow, showLetter,
    answer(id, runtimeSessionId, requestId, answer) {
      if (answer.mode) {
        const record = current(id, runtimeSessionId);
        touchRecord(record);
        return modeChanges.answer(record, answer.mode);
      }
      if (answer.switch || answer.handoff) {
        resolveSpec(id, sessions.get(id)?.spec.agent || defaultNativeAgent, false, true);
        if (answer.handoff) {
          const inputs = sessions.get(id)?.inputs;
          answer = { handoff: { ...answer.handoff, draft: { ...answer.handoff.draft,
            undelivered: answer.handoff.draft.undelivered.filter(input => !['delivered', 'consumed', 'unknown'].includes(inputs?.get(input.clientMessageId))) } } };
        }
        return switches.answer(id, runtimeSessionId, answer);
      }
      const record = current(id, runtimeSessionId);
      if (!settledPhase(id) || record.retiring || record.cancelledRequests?.has(requestId)) return { accepted: false };
      touchRecord(record);
      const at = ownerTime(), result = record.runtime.answer(requestId, answer);
      // Words of the owner's the CLI has from here on. An approval is none.
      if (answer.answers && result?.accepted !== false) onOwnerRead(id, at);
      return result;
    },
    async stop(id, runtimeSessionId) {
      const record = current(id, runtimeSessionId);
      if (record.stopTask) return record.stopTask;
      const wasOwnerInterrupted = record.ownerInterrupted;
      record.ownerInterrupted = true;
      record.stopping = true;
      let cleanup;
      try { cleanup = switches.forget(id); }
      catch (error) {
        // Nothing was closed yet, so the session runs on: it takes messages again and can be stopped again.
        record.stopping = false;
        record.ownerInterrupted = wasOwnerInterrupted;
        throw error;
      }
      ownerStop(record);
      returnHeld(id, 'session_closed');
      const conversation = conversations.get(id);
      if (conversation) conversation.abort.abort();
      const conversationClose = conversation ? closeRecord(conversation) : null;
      const task = (async () => {
        if (!record.resuming && record.announced && starting.has(id)) {
          cleanup?.catch(() => {});
          return stopOpening(record);
        }
        if (conversationClose) {
          await conversationClose.catch(() => {});
          if (sessions.get(id) !== record) return;
        }
        if (cleanup) {
          await cleanup;
          if (sessions.get(id) !== record) return;
        }
        if (record.resuming) {
          await (record.resuming.closing ?? closeRecord(record.resuming)).catch(() => {});
          if (sessions.get(id) !== record) return;
        }
        if (record.announced && starting.has(id)) return stopOpening(record);
        starting.get(id)?.controller.abort();
        if (await cancelReconnect(id)) {
          // A reconnect that landed while it was cancelled replaced this instance, which then says nothing more.
          if (sessions.get(id) !== record) return;
          record.reconnecting = false;
          record.stream.publish('session.state', { state: 'stopped', reason: null });
          return;
        }
        await closeRecord(record);
      })().catch(error => {
        if (record.stopTask === task) record.stopTask = null;
        throw error;
      });
      return record.stopTask = task;
    },
    tokenRate(id, runtimeSessionId) { return current(id, runtimeSessionId).runtime.tokenRate?.() || null; },
    snapshot(id) {
      const record = sessions.get(id);
      if (!record) return null;
      current(id, record.spec.runtimeSessionId);
      const snap = record.stream.snapshot({ tailVisible: TAIL_VISIBLE, tailRaw: TAIL_RAW });
      if (!snap.hasEarlier) {
        const extCursor = providerHistoryCursor(record);
        if (extCursor) { snap.hasEarlier = true; snap.historyCursor = registerExternalCursor(record, extCursor); }
      }
      // For a window loaded meanwhile: what is still to go out, or was given and not read, is neither lost nor in doubt.
      const waiting = waitsIn(id).map(({ message }) => message.clientMessageId);
      return { ...snap, ...(waiting.length && { waiting }), waitingFor: startRoom.waitingFor(id), switchState: switches.state(id), handoff: switches.handoff(id) || record.handoff };
    },
    async historyPage(id, runtimeSessionId, request) {
      if (!validHistoryPageRequest(request)) throw new Error('无效的原生会话请求。');
      const record = current(id, runtimeSessionId);
      const { cursor, limit = 20 } = request;
      if (cursor.startsWith('mem:')) {
        const page = record.stream.historyPage({ cursor, limit });
        if (!page.hasEarlier) {
          const extCursor = providerHistoryCursor(record);
          if (extCursor) { page.hasEarlier = true; page.historyCursor = registerExternalCursor(record, extCursor); }
        }
        return page;
      }
      if (!cursor.startsWith('ext:') || typeof record.runtime?.loadOlderHistory !== 'function') throw new Error('无效的历史游标。');
      let providerCursor = record.historyCursors?.get(cursor);
      if (providerCursor) {
        record.historyCursors.delete(cursor);
        record.historyCursors.set(cursor, providerCursor);
      } else {
        if (!EXTERNAL_CURSOR.test(cursor)) throw new Error('无效的历史游标。');
        providerCursor = providerHistoryCursor(record);
        if (!providerCursor) return { runtimeSessionId, events: [], historyCursor: null, hasEarlier: false };
      }
      const loaded = await record.runtime.loadOlderHistory({ cursor: providerCursor, limit });
      if (current(id, runtimeSessionId) !== record || record.releasing) throw new Error(CHANGED);
      const providerSessionId = providerId(record);
      const events = [], shown = record.stream.snapshot().events.filter(event => event.type === 'item.upsert'), held = new Set(shown.map(event => event.itemId));
      const letters = letterPlaces(record.spec.owner === 'gui' ? keptLetters(record.spec).filter(({ id }) => !held.has(`letter:${id}`)) : []);
      const addLetters = placed => { for (const letter of placed) events.push(record.stream.historyEvent('item.upsert', ...letterItem(letter))); };
      for (const item of Array.isArray(loaded?.events) ? loaded.events : []) {
        let event = record.stream.historyEvent(item.type, item.payload, {
          itemId: item.itemId ?? null, turnId: item.turnId ?? null, providerSessionId, occurredAtMs: item.occurredAtMs ?? null,
        });
        event = settleHistoryEvent(markOwnerMentionItem(markInternalItem(record, ownName(record, event))));
        if (!validEvent(event)) continue;
        const placed = event.type === 'item.upsert' && letters.around(event);
        if (placed) addLetters(placed.before);
        events.push(event);
        if (placed) addLetters(placed.after);
      }
      // Up to where the part already shown begins.
      const next = shown.find(event => event.occurredAtMs !== null && !isLetterItem(event.itemId));
      if (next) addLetters(letters.until(next.occurredAtMs));
      const nextToken = registerExternalCursor(record, loaded?.nextCursor);
      return { runtimeSessionId, events, historyCursor: nextToken, hasEarlier: !!nextToken };
    },
    usage({ cli = {}, limits = {} } = {}, projectId) {
      const snapshot = structuredClone(agents);
      for (const { manifest: { id: agent } } of adapters()) {
        const { native, nativePolicy } = nativeAdapterOf(agent);
        if (projectId) {
          if (limits[agent]) accountLimits.set(projectId, { ...accountLimits.get(projectId), [agent]: retainLimits(accountLimits.get(projectId)?.[agent], limits[agent]) });
          snapshot[agent].limits = structuredClone(projectLimits.get(projectId)?.[agent] || null);
          const running = localSessions().findLast(session => session.spec.projectId === projectId && session.spec.agent === agent);
          snapshot[agent].path = running?.path || null;
          snapshot[agent].reason = running?.record?.lastPathReason || null;
        }
        snapshot[agent].next = nextPath(agent, nativePolicy.usageFacts?.(native, projectId), cli[agent]);
        snapshot[agent].limits ||= structuredClone(limits[agent] || null);
        if (snapshot[agent].limits?.billingRoute === limits[agent]?.billingRoute &&
          Number.isFinite(limits[agent]?.observedAtMs) && limits[agent].observedAtMs > (snapshot[agent].limits.observedAtMs ?? -Infinity)) {
          snapshot[agent].limits = structuredClone(retainLimits(snapshot[agent].limits, limits[agent]));
        }
      }
      return { ...api.usage.summary(), agents: snapshot, switches: { waiting: switches.waiting() } };
    },
    keyClear() {
      const result = api.credentials.clear();
      policyChanged();
      reconcile(true); return result;
    },
    // The credential a new query takes changed (Settings → Claude 计费方式): idle queries on the old one end now, busy ones at
    // their turn's end; none is asked about.
    policyChanged,
    keySave(key) { const result = api.credentials.save(key); accountEpoch++; reconcile(true); return result; },
    // The same settle point without asking for a pass: whatever was already requested has run and every change has settled.
    settled: () => Promise.resolve(reconcileQueued)
      .then(() => Promise.allSettled([...reconnecting.values()].map(entry => entry.task)))
      .then(() => switches.settled()),
    reconcile, reconcileLead, isOwnerStopped, stopTookBack, savedInputs,
    awaitingLeadInput: (id, runtime) => startingPane(id) || reconnectingPane(id)
      || switches.awaitingLeadInput(id, runtime) || isOwnerStopped(id, runtime),
    deferReconnectRouting(id, refresh, checkRouting) {
      const entry = reconnecting.get(id);
      const record = sessions.get(id);
      if (record) record.checkRouting = checkRouting;
      if (entry && refresh) entry.refreshRouting = refresh;
      return !!entry;
    },
    reconcileRestored(id, pending, threadId) { restoredPanes.set(id, { ...pending, threadId }); return markRestoredLead(id); },
    observe(id) {
      if (restoredPanes.has(id)) markRestoredLead(id);
      switches.observe(id);
    },
    input: (id, runtimeSessionId) => switches.input(id, runtimeSessionId),
    failed: (id, runtimeSessionId) => switches.failed(id, runtimeSessionId),
    switchState: id => switches.state(id),
    waitingFor: startRoom.waitingFor,
    async forget(id) {
      const ownDispose = resolvingSpec.has(id);
      returnHeld(id, 'session_closed');
      const gen = ownDispose ? (forgotten.get(id) || 0) : (forgotten.get(id) || 0) + 1;
      if (!ownDispose) {
        forgotten.set(id, gen);
        routes.delete(id);
        failedStarts.delete(id);
        emptySegments.delete(id);
        redirecting.delete(id);
        finishingReconnect.delete(id);
        draftPanes.delete(id);
      }
      restoredPanes.delete(id);
      const reads = [];
      for (const [key, pending] of historyReads) if (pending.terminalId === id) {
        pending.abort.abort(); historyReads.delete(key); reads.push(pending.task);
      }
      const pendingReconnect = reconnecting.get(id);
      // A start in flight is stale from here (isAlive) and cleans up after itself whenever its provider step ends, so the pane is
      // free now: waiting for a step that cannot be cancelled held the close, and router.close() behind it, forever.
      if (!ownDispose) starting.get(id)?.release(true);
      let switchCleanup, switchError;
      try { switchCleanup = switches.forget(id); }
      catch (error) {
        switchError = error;
        switchCleanup = switches.forget(id);
      }
      const record = sessions.get(id); sessions.delete(id);
      parker.sync();
      const resuming = record?.resuming;
      const prior = closing.get(id);
      const recordClose = record ? closeRecord(record) : null;
      const conversation = !ownDispose ? conversations.get(id) : null;
      if (conversation) conversation.abort.abort();
      const conversationClose = conversation ? closeRecord(conversation) : null;
      const left = [...lingering].filter(({ spec }) => spec.terminalId === id).map(process => closeRecord(process));
      const task = (async () => {
        try {
          await Promise.allSettled([prior, switchCleanup, record?.stopTask, pendingReconnect?.cancel(), recordClose, conversationClose, ...left]);
          // The switch task can time out. Removing the pane still waits for the actual process exit.
          if (resuming) await (resuming.closing ?? closeRecord(resuming)).catch(() => {});
          let lingering = null;
          if (!ownDispose) {
            const found = sessions.get(id);
            if (found && (forgotten.get(id) || 0) === gen) {
              lingering = found;
              sessions.delete(id);
              await closeRecord(lingering).catch(() => {});
            }
          }
          releaseRecord(record); releaseRecord(conversation); releaseRecord(resuming); releaseRecord(lingering);
          if (recordClose) await recordClose;
          if (switchError) throw switchError;
        } finally {
          await Promise.allSettled(reads);
          if (closing.get(id) === task) closing.delete(id);
          if (!ownDispose && !closing.has(id) && !starting.has(id) && forgotten.get(id) === gen) forgotten.delete(id);
        }
      })();
      closing.set(id, task);
      return task;
    },
    // What the usage view shows of each account's quota (index.cjs): the last reading, a saved one or one read on a server alike.
    holdLimits(projectId, limits) { accountLimits.set(projectId, limits); },
    forgetProject(projectId) {
      projectLimits.delete(projectId); accountLimits.delete(projectId);
      onForgetProject?.(projectId);
    },
    async close() {
      // Before any CLI ends. A second call has nothing left to write.
      const waiting = closed ? [] : waitingItems();
      if (!closed) leaveRows(waiting);
      closed = true; pause?.resolve(); unsubscribeAvailability?.();
      for (const id of panes.keys()) returnHeld(id, 'session_closed');
      parker.clear(); draftPanes.clear(); focusedId = null;
      deltaScheduler.clear();
      const allRecords = [...sessions.values(), ...conversations.values()];
      for (const record of allRecords) record.stream.discard();
      emit.close?.();
      const reads = [...historyReads.values()]; for (const entry of reads) entry.abort.abort();
      for (const run of [...starting.values()]) run.release(true);
      for (const record of conversations.values()) record.abort.abort();
      quitting.reject(new Error('session_closed'));
      const reconnects = [...reconnecting.values()].map(entry => entry.cancel());
      modeChanges.close();
      const switching = switches.close();
      // Beside those waits, not after them: a close one of them already waits for is shared, and no stuck process is asked twice.
      await Promise.allSettled([...allRecords, ...lingering].map(record => closeRecord(record))
        .concat([...closing.values()], reads.map(entry => entry.task), reconnects, switching));
      // Each session has said by now what became of them: one its CLI read after all was sent, one it dropped was not.
      if (waiting.length) leaveRows(waiting.filter(({ said }) => said !== 'consumed'));
      messages?.close();
      for (const record of allRecords) releaseRecord(record);
      sessions.clear(); closing.clear(); occupied.clear(); lingering.clear(); projectLimits.clear(); accountLimits.clear(); emptySegments.clear(); forgotten.clear(); failedStarts.clear();
      redirecting.clear(); finishingReconnect.clear(); routes.clear(); restoredPanes.clear(); conversations.clear(); historyReads.clear();
      onClose?.();
    },
    providerSessionId: id => providerId(sessions.get(id)),
    has: id => sessions.has(id),
  };
}
module.exports = { createRouter, IDLE_PARK_MS };
