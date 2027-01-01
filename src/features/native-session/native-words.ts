// How the model's items and states read: the text an item shows (tolerant of the shapes the two runtimes give — a field that is absent is
// absent, never guessed) and the words for states, receipts, routes and money.
//
// The item content fields read here: messages and plans `text` (a string, or blocks with `text`);
// the owner's message `clientMessageId` and `images`; commands `command` (string or list), `phrase` (main's few words for it), `cwd`, `exitCode`, `durationMs`, `output`;
// file changes `changes[{ path }]` or `path`; tools `name` or `tool`, `server`, `path`, `output` (or `result`), and `input` or `arguments`
// only to name a step by (never shown, but for the note a memory call keeps);
// an assistant picture `generated { path, prompt, copied, copyNote, deferred }` and `images`. Quota windows are `{ usedPercent, windowDurationMins, resetsAtMs }` with `resetsAtMs` in milliseconds.
import { t } from '../../shared/i18n';
import { shownName } from '../../shared/app-name.ts';
import { sourceSentence } from '../../shared/source-sentence.ts';
import { adapterOf } from '../../../electron/features/cli-adapters/registry.mjs';
import { effortWord, fastWord } from '../../shared/fast-mode.ts';
import type { ClaudeFound, Result } from '../../shared/types';
import type { ResultFacts } from '../reading/feed-parts';
import type { ConnectionTest, LimitWindow, ModeChange, NativeAgent, ShownTarget, SwitchState } from './native-bridge.ts';
import { givenWords, type LimitNotice, type NativeItem, type Payload, type TurnEnd } from './native-model.ts';
import type { Draft, Told } from './draft-handoff.ts';

const str = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
const list = (value: unknown): Payload[] => (Array.isArray(value) ? value.filter(entry => entry && typeof entry === 'object') as Payload[] : []);
// What a tool printed, as words: a text, or the text blocks of a list or of its `content`. Anything else (a picture, a structure) has no words here, and JSON is never made of it.
const printed = (value: unknown): string => (typeof value === 'string' ? value : Array.isArray(value) ? value.map(printed).filter(Boolean).join('\n')
  : value && typeof value === 'object' ? printed((value as Payload).text ?? (value as Payload).content) : '');
// The fields a tool's input names: Claude gives the input as a JSON text (cut short when large, then it names none), Codex as an object.
function inputFields(value: unknown): Payload {
  try { const found = typeof value === 'string' ? JSON.parse(value) : value; return found && typeof found === 'object' && !Array.isArray(found) ? found as Payload : {}; } catch { return {}; }
}
export const fieldOf = (fields: Payload, ...names: string[]) => names.map(name => fields[name]).find((value): value is string => typeof value === 'string' && value !== '') ?? '';

// ── Items ──
// The streamed pieces until a snapshot gives its own words, which the model then empties them for (native-model.ts upsert).
export const messageText = (item: NativeItem) => item.deltas.text || givenWords.text(item.content);
export const planText = (item: NativeItem) => item.deltas.plan || givenWords.plan(item.content);
// The pictures an item carries (the owner's, or one the agent drew), as data the view can show; undefined when it carries none.
export function picturesOf(item: NativeItem) {
  const found = Array.isArray(item.content.images) ? item.content.images.filter((image): image is string => typeof image === 'string' && image !== '') : [];
  return found.length ? found : undefined;
}
// The picture the agent drew: its file, the prompt behind it and its copy in the project; absent without its file.
export function generatedOf(item: NativeItem) {
  const { path, prompt, copied, copyNote, deferred } = (item.content.generated ?? {}) as Payload;
  if (!str(path)) return null;
  return { path: str(path)!, prompt: str(prompt) ?? '', ...(str(copied) ? { copied: str(copied)! } : {}), ...(str(copyNote) ? { copyNote: str(copyNote)! } : {}), ...(deferred === true ? { deferred: true } : {}) };
}

export function commandOf(item: NativeItem) {
  const { command, phrase, cwd, exitCode, durationMs } = item.content;
  return {
    command: Array.isArray(command) ? command.join(' ') : (str(command) ?? ''), phrase: str(phrase), cwd: str(cwd),
    exitCode: typeof exitCode === 'number' ? exitCode : null, durationMs: typeof durationMs === 'number' ? durationMs : null, output: item.deltas.output || givenWords.output(item.content),
  };
}

// The files a change names, each by its path ('' for one it gives none).
export function changedPaths(item: NativeItem) {
  const found = list(item.content.changes).map(change => str(change.path) ?? '');
  return found.length ? found : [str(item.content.path) ?? ''];
}

export function toolOf(item: NativeItem) {
  const { name, tool, server, input, arguments: args, result, output, path } = item.content;
  return { name: str(name) ?? str(tool) ?? t('工具'), server: str(server), fields: inputFields(input ?? args), path: str(path), result: printed(output) || printed(result) };
}

// The mark on a step: running turns, done ticks, failed crosses; a status the item does not give (or one we do not know) has no mark. A step that was
// cut off (the provider says interrupted), or that still runs when its turn is over (settled), is interrupted: it is never drawn as done.
// A step the provider settled as "unknown" (a frame was lost, or a "!" command's result is not certain) is neither done nor failed: its mark is a question.
export type StepMark = 'running' | 'done' | 'failed' | 'interrupted' | 'unknown' | null;
export function itemState(item: NativeItem, settled = false): StepMark {
  const status = item.status?.toLowerCase() ?? '';
  if (status === 'unknown') return 'unknown';
  if (/^(running|in[_ -]?progress|started|pending|active)$/.test(status)) return settled ? 'interrupted' : 'running';
  if (/^(completed?|done|success|succeeded)$/.test(status)) return 'done';
  if (/^(interrupted|cancell?ed|aborted)$/.test(status)) return 'interrupted';
  return /^(failed|error|errored)$/.test(status) ? 'failed' : null;
}

// ── States ──
// What is said of a turn that failed with no words of its own.
export const turnFailed = (name: string) => t('{name} 这一轮没有完成，也没有说明原因。请再试一次。', { name });

// A session over ACP (its transport, agent-events' NativeTransport) takes one message per turn: the protocol has no way to add to a turn in hand, so one sent
// meanwhile waits for the turn's end. The other transports read it at their next pause: the pending bubble's own words say that.
export const oneMessagePerTurn = (transport: string | null | undefined) => !!transport && /-acp$/.test(transport);
export const queuedNote = (transport: string | null | undefined) => (oneMessagePerTurn(transport) ? t('等这一轮结束后发出：回复中途读不到新消息') : undefined);

const RECEIPT_WORDS: Record<string, string> = { queued: '已排队', delivered: '已送达', consumed: '已被读取', rejected: '未送达', unknown: '送达状态未知' };
export const receiptWord = (status: string | null | undefined) => (status && RECEIPT_WORDS[status] ? t(RECEIPT_WORDS[status]) : null);

// Why a worker's final refusal happened, by the code main gives; the code itself is never shown.
const REJECTION_WORDS: Record<string, string> = {
  worker_ended_without_resume: '成员已结束，消息未能继续处理。', worker_ended_before_read: '成员结束前未能读取消息，恢复一次后仍未处理。',
};
// Where a message to a worker stands: its status and, for a refusal, why.
export type Receipt = { status: string; reason?: string | null };
// A receipt in words. A refusal we know the reason of says that sentence; any other says 未送达 with the sentence main wrote, never a machine code.
export function receiptLine({ status, reason }: Receipt) {
  if (status !== 'rejected') return receiptWord(status) ?? t('送达状态未知');
  if (reason && Object.hasOwn(REJECTION_WORDS, reason)) return t(REJECTION_WORDS[reason]);
  return `${t('未送达')} · ${reason && !CODE.test(reason) ? t(shownName(reason)) : t('成员没有说明原因。')}`;
}

// The route and failure codes the main process gives, in words.
const REASON_WORDS: Record<string, string> = {
  credits_exhausted: 'API 额度已用完', rate_limited: 'API 被限流', account_limit: 'API 用量已达上限', no_key: '还没有保存 API 密钥', invalid_key: 'API 密钥无效',
  native_cli_required: '未找到原生 Claude Code，无法通过 API 运行', native_cli_unverified: 'Claude Code 检查没有通过，无法通过 API 运行',
  billing_identity_mismatch: 'Claude Code 没有使用这个密钥', billing_unconfirmed: '无法确认 Claude Code 的计费来源',
  settings: '按设置运行', user: '你选择了终端', set_terminal: '按设置使用终端', set_api: '按设置只用 API',
  key_forbidden: 'API 密钥没有调用权限。', api_unreachable: '无法连接 Anthropic API。', key_check_failed: '无法完成 API 连接检查。',
  cli_too_old: 'Claude Code 版本过低，请升级到 2.1.317 或更高', api_unavailable: 'Claude API 路径当前不可用。',
  codex_cli_required: '未找到 Codex 命令行，无法使用原生模式', unsupported_codex_version: '这个 Codex 版本不支持原生模式', terminal_selected: '按设置使用终端',
  agy_cli_required: '未找到 Google Antigravity CLI（agy）。', agy_auth_required: '请先登录 Google Antigravity CLI（agy）。',
  agy_cli_outdated: 'Google Antigravity CLI（agy）版本过低，请升级后重试。', agy_start_failed: '无法启动 Google Antigravity CLI（agy）会话。',
  cli_split_versions: '终端和原生用的 Claude Code 版本不同',
  agy_session_in_use: '这段对话正在其他终端运行，请先在那边关闭再试。', agy_session_not_found: '找不到这段对话，可能已被删除。',
  ssh_worker_outdated: '服务器上的 Kapelo 组件版本过旧，请重新连接 SSH 后再试。', ssh_auth_cancelled: 'SSH 登录已取消。',
  capabilities_mismatch: '两边的版本不匹配，请更新后重试。', handshake_failed: '没能建立连接，请重试。',
  unsupported_codex_capabilities: '这个 Codex 版本缺少需要的功能，请更新后重试。', native_cli_outdated: 'Claude Code 版本过低，请升级后重试。',
  claude_login_required: '请先登录 Claude Code。', codex_auth_required: '请先登录 Codex。', cli_not_installed: '没有找到需要的命令行程序，请先安装。',
  ENOENT: '找不到要运行的程序或文件', EACCES: '没有访问权限', EPERM: '没有访问权限',
  switch_in_progress: '会话正在切换，请稍后重试。', session_closed: '会话已关闭',
  terminal_agent_exited: 'Claude Code 在终端里启动后就退出了', terminal_start_failed: '终端里的 Claude Code 没有启动成功',
};

// A folder for a single line: short ones whole, long ones as … and their last two parts (the whole path goes in a tooltip).
export function shortPath(path: string, max = 32) {
  if (path.length <= max) return path;
  const separator = path.includes('\\') ? '\\' : '/', parts = path.split(/[\\/]+/).filter(Boolean);
  return `…${separator}${parts.slice(-2).join(separator)}`;
}
// A reason in words: a code we know says it; a sentence main wrote for the owner is translated like any interface text (one without an English line stays as written); a code we do not know is not shown, and neither is no reason.
const CODE = /^[a-z][a-z0-9_.-]*$/i;
export const reasonWords = (reason: string | null | undefined) => (!reason ? null : REASON_WORDS[reason] ? t(REASON_WORDS[reason]) : CODE.test(reason) ? null : t(shownName(reason)));

// Whether this code, or its sentence, says that a CLI is not signed in.
export const asksSignIn = (reason: string) => Object.entries(REASON_WORDS).some(([code, words]) => /_(?:auth|login)_required$/.test(code) && (reason === code || reason === words));

// The codes main gives only as what stopped a switch or a send: errors its runtimes and connections raise, for which it writes no sentence of its own.
const CAUSE_WORDS: Record<string, string> = {
  resume_unavailable: '上一段对话已无法继续', missing_resume_identity: '没有找到要接着聊的上一段对话', missing_thread: '没有找到要接着聊的上一段对话',
  invalid_thread: '没能接回原来那段对话', agy_invalid_session: '没能接回原来那段对话', thread_in_use: '这段对话正在其他终端运行，请先在那边关闭再试。',
  resume_history_unavailable: '读不到上一段对话的记录', invalid_history: '读不到上一段对话的记录',
  frame_limit: '对话内容过大，无法读取', history_frame_limit: '对话内容过大，无法读取',
  resume_not_idle: '会话连上后没有准备好', switch_target_exited: '新会话刚启动就退出了', process_stop_timeout: '旧会话没有按时退出',
  background_stop_unconfirmed: '后台任务没有确认停止，还在运行。', session_changed: '会话在切换途中发生了变化', closed: '会话已关闭',
  native_ready_timeout: '等待超时', sdk_initialization_timeout: '等待超时', rpc_timeout: '等待超时', timeout: '等待超时', ETIMEDOUT: '等待超时',
  process_exited: '后台程序意外退出', process_failed: '后台程序意外退出', disconnected: '连接已断开', write_failed: '连接已断开', ECONNRESET: '连接已断开', EPIPE: '连接已断开',
  ECONNREFUSED: '无法连接', ENOTFOUND: '无法连接', remote_transport_required: '无法连接',
  invalid_response: '收到的回应无法读取', invalid_json: '收到的回应无法读取', invalid_id: '收到的回应无法读取', invalid_frame: '收到的回应无法读取',
  invalid_payload: '收到的回应无法读取', truncated_frame: '收到的回应无法读取',
  invalid_cwd: '项目文件夹的位置无效', EINVAL: '程序没能启动', codex_start_failed: 'Codex 没能启动', sdk_startup_failed: 'Claude Code 没能启动',
  ssh_start_failed: '服务器上的 Claude Code 没能启动', claude_cli_required: '服务器上没有找到 Claude Code', claude_cli_outdated: '服务器上的 Claude Code 版本过低',
  capability_probe_failed: '没能确认这个 Codex 版本是否可用', hook_untrusted: 'Codex 没有接受 Kapelo 的安全检查设置', sandbox_mismatch: 'Codex 没有采用要求的权限设置',
  accounting_unavailable: '用量没能记录下来', route_config_unreadable: '无法读取 Claude 路由配置。',
  project_api_key_override: '项目 Claude 配置不能覆盖应用保存的 API 密钥。', user_api_key_override: 'Claude 用户设置不能覆盖应用保存的 API 密钥。',
  agy_invalid_model: '这个模型当前不可用', agy_invalid_effort: '这个模型不支持该强度', agy_config_mismatch: 'Google Antigravity CLI（agy）没有采用所选设置',
  agy_unsupported_protocol: 'Google Antigravity CLI（agy）的版本和 Kapelo 不匹配', agy_role_server_conflict: '项目里已有同名的外部工具 agentrix_role',
  agy_data_dir_required: 'Google Antigravity CLI（agy）的数据文件夹不可用', agy_invalid_data_dir: 'Google Antigravity CLI（agy）的数据文件夹不可用',
  agy_profile_required: 'Google Antigravity CLI（agy）的数据文件夹不可用', agy_invalid_project: 'Google Antigravity CLI（agy）的数据文件夹不可用',
  agy_invalid_projection: 'Google Antigravity CLI（agy）的数据文件夹不可用',
};
// A cause in words, null for a code we do not know (a bare number a provider answered included).
export const knownCause = (cause: string) => (Object.hasOwn(CAUSE_WORDS, cause) ? t(CAUSE_WORDS[cause]) : /^-?\d+$/.test(cause) ? null : reasonWords(cause));
// What stopped a switch is always told: a code we do not know reads as an unknown problem, never as the code.
const causeWords = (cause: string | null | undefined) => (cause ? knownCause(cause) ?? t('未能识别的问题') : null);
// A code of several words is never the owner's; a single word may be all a failed call said.
const SEVERAL = /^[a-z]+(?:_[a-z0-9]+)+$/;
// The error of a call that failed, in words.
export const errorWords = (error: string) => reasonWords(error) ?? (SEVERAL.test(error) ? causeWords(error)! : error);

// The codes that say only of a message why it was not taken, with what to do next. name: the tool it was for.
const SEND_WORDS: Record<string, string> = {
  input_rejected: '{name} 没有收下这条消息，请再发一次。', worker_ended: '{name} 在收到这条消息前就结束了，请再发一次。',
  taken_back: '你取回了这条消息，它没有发出。', lead_not_moved: '没有切换到 {name}，这条消息没有发出。请确认后再发一次。',
  interrupted: '本轮已停止，这条消息没有发出。需要的话，请再发一次。', sdk_failed: 'Claude Code 的连接已断开，这条消息没有送达。请重新连接后再发一次。',
  wake_failed: '{name} 没能重新启动。请再发一次；仍不行时，请在终端确认它能正常启动。',
  approval_policy_mismatch: 'Codex 没有采用要求的审批设置，这条消息没有发出。请重新开始对话后再发一次。',
};
const sendCause = (reason: string, name: string) => (Object.hasOwn(SEND_WORDS, reason) ? t(SEND_WORDS[reason], { name }) : knownCause(reason));
// Why main did not take a message, as its draft keeps it (draft-handoff.ts ranks them): main's sentence or its code as main gave it, while the page has words
// for that; '' for none. Said by a rejected receipt, or by the error of a call that failed. It is put into words where it is shown, so it follows the language.
// A cause of one word is kept as its sentence: the same word may be all a failed call said, which is shown as it came.
export const keptReason = (reason: string | null | undefined) =>
  (!reason || !sendCause(reason, '') ? '' : !SEVERAL.test(reason) && Object.hasOwn(CAUSE_WORDS, reason) ? CAUSE_WORDS[reason] : reason);
export function refusalReason(result: Result<unknown>) {
  if (result.ok) return keptReason((result.value as Partial<Receipt> | null | undefined)?.reason);
  return SEVERAL.test(result.error) ? keptReason(result.error) : result.error;
}
// The reason of a message that waited for a lead this conversation never moved to is kept with that lead before it, on a line of its own: whoever leads later, or
// after a restart, the message was not for them.
export const keptFor = (agent: NativeAgent, reason: string) => `${agent}\n${reason}`;
function meant(kept: string) {
  const end = kept.indexOf('\n'), lead = end > 0 ? adapterOf(kept.slice(0, end))?.manifest.label : undefined;
  return lead ? { lead, reason: kept.slice(end + 1) } : { lead: null, reason: kept };
}
// The lead a message that came back was for, by name; null for the one that leads.
export const meantLead = ({ from, why }: Pick<Draft, 'from' | 'why'>) => (from?.send.move ? agentWord(from.send.move.agent) : why?.[''] ? meant(why['']).lead : null);
// A kept reason in words, null for none; and what is said then (name: the tool; none for a member, whom the line names already).
export function returnedWords(kept: string, name: string) {
  const { lead, reason } = meant(kept);
  return SEVERAL.test(reason) || Object.hasOwn(SEND_WORDS, reason) ? sendCause(reason, lead ?? name) : reason ? reasonWords(sourceSentence(reason)) ?? reason : null;
}
export const unexplained = (name = '') => (name ? t('{name} 没有说明原因，请再发一次。', { name }) : t('没有说明原因，请再发一次。'));

// Why main did not take a message, null when it did: the error of a call that failed, or the reason of one it answered with a rejected receipt.
export function refusalWords(result: Result<unknown>, name = ''): string | null {
  if (!result.ok) return Object.hasOwn(SEND_WORDS, result.error) ? sendCause(result.error, name) : errorWords(result.error);
  return (result.value as Partial<Receipt> | null | undefined)?.status === 'rejected' ? returnedWords(refusalReason(result), name) ?? unexplained(name) : null;
}

// What main's status of a message says outright of the one it went to, the lead's receipt and a role's delivery alike. One that is queued, waits for somebody
// offline or has no status may still go either way, so it says nothing (null); one the owner withdrew is owed to nobody any more, as one that arrived.
const TOLD: Record<string, Told> = { delivered: 'taken', consumed: 'taken', started: 'taken', resumed: 'taken', withdrawn: 'taken', rejected: 'refused', failed: 'refused', unknown: 'unknown' };
export const toldBy = (status: string | null | undefined) => (status && Object.hasOwn(TOLD, status) ? TOLD[status] : null);
// The same of the answer to a send; a call that failed is a refusal.
export const answerTold = (result: Result<unknown>) => (result.ok ? toldBy((result.value as Partial<Receipt> | null | undefined)?.status) : 'refused');

// Why a session was cut off without the owner's stop, by the code its provider's connection gave; any other reason as reasonWords tells it.
const CUT_OFF_WORDS: Record<string, string> = {
  process_exited: '{name} 的后台程序意外退出了。', process_failed: '{name} 的后台程序意外退出了。',
  disconnected: '和 {name} 的连接断开了。', write_failed: '和 {name} 的连接断开了。', invalid_response: '和 {name} 的连接断开了。',
  rpc_timeout: '{name} 很久没有回应，连接已断开。', input_delivery_unknown: '发消息时连接断开了，不确定 {name} 有没有收到。',
  cancel_timeout: '{name} 取消当前回复超时，连接已断开。',
};
export const cutOffWords = (reason: string | null | undefined, name: string) =>
  (reason && CUT_OFF_WORDS[reason] ? t(CUT_OFF_WORDS[reason], { name }) : reasonWords(reason) ?? t('和 {name} 的连接意外断开了。', { name }));

export const routeWord = (route: string | null | undefined) => (route === 'api' ? 'API' : route === 'native' ? t('原生模式') : route === 'subscription' ? t('订阅') : t('未知'));

export const isCrossCliSwitch = (state: SwitchState | null | undefined): state is SwitchState & { fromAgent: NativeAgent; toAgent: NativeAgent } =>
  !!state?.fromAgent && !!state.toAgent && state.fromAgent !== state.toAgent;
const agentWord = (agent: NativeAgent) => adapterOf(agent)?.manifest.label ?? agent;
// The pane's saved conversation did not open in time for its move to the lead that runs now, which began without it.
export const leftBehindWords = (from: NativeAgent) => t('之前的 {agent} 对话没能接过来。换回 {agent} 后，可以在历史记录里打开它。', { agent: agentWord(from) });
// Where a change goes: the CLI it moves to, else the run path when that changes, then the model, thinking level and fast tier main names for it;
// a change that names none of them goes to its run path.
export function switchTargetWord(state: SwitchState) {
  const where = isCrossCliSwitch(state) ? agentWord(state.toAgent) : state.target !== state.current ? routeWord(state.target) : null;
  const effort = effortWord(state.toEffort, t), fast = state.toFast != null && fastWord(state.toFast, t, t('普通'));
  return [where, state.toModel, effort, fast].filter(Boolean).join(' · ') || routeWord(state.target);
}

// ── The run-mode switch ──
// The line while a change is on its way to this session, a move to another CLI and a change of model, thinking level or fast tier alike: the session
// being stopped, then the switch to where it goes. null when nothing is under way, while the owner's question has its card, and for a failure, which
// the path note tells. A reason main gives (the old session being restored, an API path gone) is the line.
export function switchLine(state: SwitchState | null | undefined) {
  if (!state) return null;
  const target = switchTargetWord(state), reason = reasonWords(state.reason);
  switch (state.phase) {
    case 'waiting-turn': return reason ?? t('正在停止当前会话，随后切换到 {target}', { target });
    case 'waiting-background': return t('等后台任务结束后再切到 {path}', { path: target });
    case 'preparing': case 'switching': return reason ?? t('正在切换到 {model}', { model: target });
    default: return null;
  }
}

// What a message sent during a move to another CLI is for, and the line at the box that says so. to is null, and nothing can be sent, where main does not know
// the new CLI's access or leaves it to that CLI's own configuration; null altogether for any other change and on the way back to the old session.
const ACCESS_WORDS: Record<ShownTarget['permissions'], string> = { full: '全部放开', risky: '风险操作时询问', ask: '先询问' };
export function moveTarget(state: SwitchState | null | undefined): { to: ShownTarget | null; line: string } | null {
  if (!isCrossCliSwitch(state) || state.phase === 'stable' || state.phase === 'rolling-back') return null;
  const { toAgent, toPermissions: permissions } = state, agent = agentWord(toAgent);
  if (permissions && permissions !== 'config') {
    return { to: { agent: toAgent, permissions }, line: t('切换完成后发给 {agent}，权限：{access}', { agent, access: t(ACCESS_WORDS[permissions]) }) };
  }
  return state.reason ? null : { to: null, line: t('还不能确认 {agent} 的权限，切换完成后才能发送。', { agent }) };
}

function crossCliFailure(state: SwitchState, agent: string, reason: string | null) {
  switch (state.cause) {
    case 'agy_auth_required':
    case 'codex_auth_required':
      return t('{agent} 没有登录。登录后再保存一次项目路由，或点「重试切换」。', { agent });
    case 'cli_not_installed':
    case 'agy_cli_required':
      return t('本机未安装 {agent}。请安装后点「重试切换」。', { agent });
    case 'handoff_file_unavailable':
      return t('无法生成可读的交接文件。请检查 Kapelo 数据目录的写入权限和磁盘空间，再重试切换。');
    case 'switch_target_timeout':
      return t('检查 {agent} 时没有收到响应。请确认它能启动，再重试切换。', { agent });
    case 'switch_start_failed':
    case 'terminal_start_failed':
    case 'terminal_agent_exited':
    case 'switch_target_exited':
    case 'agy_start_failed':
      return t('{agent} 启动失败。请先在终端确认它能正常启动，再点「重试切换」。', { agent });
    default: {
      // What stopped it is always told: main's sentence, else the cause in words.
      const cause = causeWords(state.cause)?.replace(/[。.]$/, '');
      const told = reason ?? (cause ? t('原因：{cause}。', { cause }) : null);
      const recovery = state.requestId ? t('请确认 {agent} 已就绪，再点「重试切换」。', { agent }) : null;
      return [told, recovery].filter(Boolean).join(' ');
    }
  }
}

function crossCliNote(state: SwitchState & { fromAgent: NativeAgent; toAgent: NativeAgent }, reason: string | null) {
  const from = agentWord(state.fromAgent), target = switchTargetWord(state);
  if (state.phase === 'rolling-back') return reason;
  if (state.phase !== 'stable') return null;
  switch (state.outcome) {
    case 'failed': {
      if (state.cause === 'switch_source_ended') return t('原会话已结束，未能切换到 {target}。请恢复原会话或启动新的总指挥。', { target });
      if (state.cause === 'interrupted') return t('已停止切换到 {target}，继续使用 {from} 的原会话。', { target, from });
      const detail = crossCliFailure(state, agentWord(state.toAgent), reason === t('运行方式切换失败，已保留原会话。') ? null : reason);
      return [t('未能切换到 {target}，已保留 {from} 的原会话。', { target, from }), detail].filter(Boolean).join(' ');
    }
    case 'switched': {
      const message = state.previousSession?.providerSessionId
        ? t('已切换到 {target}，之前的对话可从历史恢复。', { target })
        : t('已切换到 {target}。', { target });
      return [message, reason].filter(Boolean).join(' ');
    }
    case 'restored': return t('切换后的连接中断，已恢复 {from} 的原会话。', { from });
    case 'stopped': return reason;
    default: return null;
  }
}

// What a change that has ended tells, by the outcome main gives (never by whether it left a reason): a failed one leaves the session where it was and
// says so with main's reason and, when main names what stopped it, that cause in words;
// one that switched may still carry a warning (the old process did not exit cleanly), and a restored or stopped one says its
// reason. A change still under way (but rolling back) is failing; an ended one that gives no outcome says nothing. null when there is nothing to tell.
export function switchNote(state: SwitchState | null | undefined) {
  if (!state) return null;
  const outcome = state.phase === 'rolling-back' ? state.outcome ?? 'failed' : state.phase === 'stable' ? state.outcome : undefined, reason = reasonWords(state.reason);
  if (isCrossCliSwitch(state)) return crossCliNote(state, reason);
  if (outcome === 'failed') return [t('没有切换成功，仍使用 {path}', { path: routeWord(state.current) }), reason, causeWords(state.cause)].filter(Boolean).join(' · ');
  return outcome === 'switched' || outcome === 'restored' || outcome === 'stopped' ? reason : null;
}
// The code behind a note that could only say 未能识别的问题, for its tooltip, so the owner can report it; undefined for any other note.
export const switchNoteCode = (state: SwitchState | null | undefined) =>
  (state?.cause && knownCause(state.cause) === null && switchNote(state)?.includes(t('未能识别的问题')) ? state.cause : undefined);

// ── How a turn ended ──
// A sentence main wrote for the owner, translated like any interface text; none gives none.
export const sentence = (message: string | null | undefined) => (message ? t(message) : null);
// Why a turn did not complete: main's sentence, translated like any interface text, else the first code there are words for; null for none.
export const endedWords = (said: readonly (string | null | undefined)[], name: string) => {
  for (const each of said) { const words = each ? Object.hasOwn(CUT_OFF_WORDS, each) ? cutOffWords(each, name) : knownCause(each) : null; if (words) return words; }
  return null;
};
const exact = (value: number) => value.toLocaleString('en-US');

// A turn's tokens in words. Claude counts the cached and cache-written input apart from `input`; Codex's `input` already holds its cache, and reasoning is part of
// the output: neither is added twice. A turn that counted nothing says nothing.
function tokenWords(tokens: NonNullable<TurnEnd['tokens']>, provider: NativeAgent) {
  const input = tokens.input === null ? null : adapterOf(provider)?.manifest.usage?.inputExcludesCache
    ? tokens.input + (tokens.cachedInput ?? 0) + (tokens.cacheWrite ?? 0) : tokens.input;
  if (!input && !tokens.output) return undefined;
  return [input !== null && t('输入 {count}', { count: exact(input) }), tokens.output !== null && t('输出 {count}', { count: exact(tokens.output) })].filter(Boolean).join(' · ');
}

// The facts the reading view's result row shows for the turn that just ended, from what turn.completed carried: the duration its provider measured, this turn's
// spend (an estimate unless the provider says otherwise) and tokens, and for a turn that did not complete the sentence main wrote for it. What it did not give is
// absent — no duration, spend or count is ever 0 — and Codex gives no spend. The turn's tokens are not the conversation's running total, so the two never add.
export function turnFacts(end: TurnEnd | null | undefined, provider: NativeAgent, completed: boolean): ResultFacts | undefined {
  if (!end) return undefined;
  const facts: ResultFacts = {}, spend = end.costUsdMicros ? money(end.costUsdMicros) : null, tokens = end.tokens ? tokenWords(end.tokens, provider) : undefined;
  if (end.durationMs) facts.durationMs = end.durationMs;
  if (spend) facts.spend = end.costEstimated === false ? spend : t('约 {amount}', { amount: spend });
  if (tokens) facts.tokens = tokens;
  const told = !completed && end.message && knownCause(end.message);
  if (told) facts.message = told;
  return Object.keys(facts).length ? facts : undefined;
}

// ── The provider's notice that a limit was reached ──
// The sentence main wrote, without the recovery time it appends (the time is told from resetsAtMs in the window's own clock, or not at all), and when the
// provider says it recovers. A notice whose recovery time has passed is over.
export function noticeWords(notice: LimitNotice | null | undefined, now = Date.now()) {
  if (!notice || typeof notice.resetsAtMs === 'number' && notice.resetsAtMs <= now) return null;
  return { text: t(notice.message), resets: typeof notice.resetsAtMs === 'number' ? t('约 {time} 恢复', { time: clockWords(notice.resetsAtMs, now) }) : null };
}

// The one address the notice may send the owner to: the console's billing page. A notice naming any other address gets no button.
export const BILLING_URL = 'https://platform.claude.com/settings/billing';
export const consoleCheck = (notice: LimitNotice | null | undefined) => notice?.action === 'check-console' && notice.url === BILLING_URL;
// Whether the notice's sentence is already in the conversation: in the turn's error line or in the agent's own reply to the last message (as the provider wrote it
// or translated). The sentence is said once; the notice then only adds when it recovers and the console button.
export const noticeTold = (notice: LimitNotice | null | undefined, lines: readonly (string | null | undefined)[]) =>
  !!notice && lines.some(line => !!line && (line.trim() === notice.message || line.trim() === t(notice.message)));

// What the owner is told before choosing: a switch ends background tasks. Unknown is not none, so no count is guessed.
export const backgroundWords = (background: SwitchState['background']) => (background.known && typeof background.count === 'number'
  ? t('切换会结束 {count} 个后台任务。', { count: background.count }) : t('切换会结束后台任务；现在还不知道有几个在运行。'));
// What the mode switch's stop ends: the background tasks and the turn that runs with them.
export const modeBackgroundWords = (background: ModeChange['background']) => (background.known && typeof background.count === 'number'
  ? t('{count} 个后台任务正在运行。现在切换会停止它们和正在进行的这一轮。', { count: background.count })
  : t('后台任务正在运行，现在还不知道有几个。现在切换会停止它们和正在进行的这一轮。'));

// ── Numbers ──
// Money is estimated from tokens at public prices; an unknown amount is 未知, never $0.00.
export function money(micros: number | null | undefined) {
  if (typeof micros !== 'number' || !Number.isFinite(micros)) return t('未知');
  return micros > 0 && micros < 10_000 ? '<$0.01' : `$${(micros / 1e6).toFixed(2)}`;
}

export function clockWords(at: number | null | undefined, now = Date.now()) {
  if (typeof at !== 'number') return t('未知');
  const date = new Date(at), time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString([], { month: 'numeric', day: 'numeric' })} ${time}`;
}

// The lines of a connection test, each with a tone (ok, warn, bad) the view marks with a symbol as well as colour, and a next step for
// what failed. The key itself is never in a result; a detail is one plain sentence from the main process.
const KEY_WORDS: Record<string, string> = { ok: '有效', missing: '没有保存密钥', invalid: '无效', forbidden: '无权限', rate_limited: '被限流', unreachable: '无法连接', error: '检查出错' };
const KEY_HINTS: Record<string, string> = {
  missing: '先保存 API 密钥，再测试。', invalid: '请检查密钥是否完整，或是否已在 Anthropic 控制台被撤销。', forbidden: '这个密钥没有权限，请到 Anthropic 控制台检查它的权限，或检查网络和代理（所在地区可能不受支持）。',
  rate_limited: '请求太频繁，稍后再测试。', unreachable: '请检查网络或代理设置后重试。', error: '请稍后重试。',
};
const MODELS_SHOWN = 5;
// `blocks` lay out what a line compares (the terminal's install beside the native one), each as a label, its words and its file.
export type TestLine = { id: 'key' | 'models' | 'cli' | 'billing' | 'path'; tone: 'ok' | 'warn' | 'bad'; label: string; text: string; hint: string | null; title: string | null;
  blocks?: { label: string; text: string; file: string | null }[] };
const BILLING_TOKENS = new Set(['apiKeyHelper', 'ANTHROPIC_AUTH_TOKEN']);
// Every source Claude Code is known to report, in words; its own name for it goes in the line's tooltip.
const BILLING_WORDS: Record<string, string> = {
  ANTHROPIC_API_KEY: '环境变量里的密钥', apiKeyHelper: '密钥脚本提供的密钥', '/login managed key': '登录时生成的密钥', none: '没有使用密钥', user: '用户设置里的密钥',
  project: '项目设置里的密钥', org: '组织提供的密钥', temporary: '临时密钥', oauth: '账号登录', 'claude.ai': '账号登录',
  ANTHROPIC_AUTH_TOKEN: '环境变量里的登录令牌', CLAUDE_CODE_OAUTH_TOKEN: '环境变量里的登录令牌',
};

// A mismatch names what Claude Code reported in place of the key: the token source when that is what the requests
// carry, otherwise its key source; only a value Claude Code is known to report is named, any other reads 未知来源.
// The hint says why and what to check (main's sentence). What that means for new sessions is the path line's to say,
// except that a setting allowing no terminal starts none.
function billingLine(test: ConnectionTest): TestLine {
  const { status, source, reported, detail } = test.billing;
  const ok = status === 'ok' && source === 'ANTHROPIC_API_KEY', mismatch = status === 'mismatch';
  const raw = reported?.tokenSource && BILLING_TOKENS.has(reported.tokenSource) ? reported.tokenSource
    : reported?.apiKeySource ?? (source !== 'ANTHROPIC_API_KEY' ? source : null);
  const known = raw != null && Object.hasOwn(BILLING_WORDS, raw), named = raw == null ? null : t(known ? BILLING_WORDS[raw] : '未知来源');
  const why = detail ? t(detail.text, detail.values) : mismatch ? t('Claude Code 没有使用这个密钥。') : t('无法确认 Claude Code 的计费来源，请重试。');
  return { id: 'billing', label: t('计费来源'), tone: ok ? 'ok' : mismatch ? 'bad' : 'warn',
    text: ok ? t('保存的 API 密钥') : mismatch && named ? named : t('未知'), title: ok ? source : mismatch && known ? raw : null,
    hint: ok ? null : mismatch && !test.path ? `${why} ${t('当前设置不允许启动新会话。')}` : why };
}

// Where Claude Code was found (main's ClaudeVia); a value this view does not know reads 其他位置.
export const VIA_WORDS: Record<string, string> = {
  path: 'PATH', npm: 'npm 全局安装', 'platform-package': 'npm 平台包', 'local-bin': '官方安装器', 'claude-local': '旧版本地安装',
  winget: 'WinGet', 'registry-path': '系统 PATH（注册表）', system: '系统目录',
};
export const viaWords = (via: string) => t(VIA_WORDS[via] ?? '其他位置');
// One install in a line: its version (未知 when it has none) and where it came from; its file goes on a line of its own.
const foundWords = ({ version, via }: Partial<ClaudeFound>) => [version ? t('版本 {version}', { version }) : t('版本未知'), via && t('来自 {via}', { via: viaWords(via) })].filter(Boolean).join(' · ');

// The official installer's command, bare, for a place that shows it as a command (the sentence below says it for a hint).
export const installerCommand = (windows: boolean) => (windows ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash');
// The official installer's command. Main writes the package path with its own separators, so a backslash means Windows.
const installCommand = (dir: string) => dir.includes('\\')
  ? t('在 PowerShell 运行 irm https://claude.ai/install.ps1 | iex') : t('在终端运行 curl -fsSL https://claude.ai/install.sh | bash');

// Why a CLI that may be installed did not pass its check: `hint` is the one thing to do, `detail` (the line's tooltip) what main found or where it
// looked. `not_found`, or an older main that gives no reason, asks for an install.
function cliHint({ reason, found: file, error, elapsedMs, required, pathFolders, searched, incomplete }: ConnectionTest['cli']): { hint: string; detail: string | null } {
  if (incomplete) return { hint: t('请改用官方安装器安装 Claude Code：{command}，装好后重新测试连接。', { command: installCommand(incomplete) }),
    detail: t('找到用 npm 安装的 Claude Code（{dir}），但里面没有原生程序：npm 跳过了它的安装步骤（npm 12 默认跳过，--ignore-scripts 或 --omit=optional 也会）。', { dir: incomplete }) };
  if (!reason || reason === 'not_found') {
    const places = searched?.join(t('、'));
    return { hint: t('请安装 Claude Code {required} 或更新的版本，装好后重新测试连接。', { required }), detail: !places ? null
      : typeof pathFolders === 'number' ? t('已查找 PATH 里的 {n} 个目录，以及 {places}。', { n: pathFolders, places }) : t('已查找 {places}。', { places }) };
  }
  if (!file) return { hint: t('检查 Claude Code 时出错，请重试。'), detail: null };
  if (reason === 'timeout') return { hint: t('Claude Code 很久没有回应，请稍后重新测试连接。'), detail: typeof elapsedMs === 'number'
    ? t('找到 {file}，但运行 claude --version {seconds} 秒后仍没有结束。', { file, seconds: Math.round(elapsedMs / 1000) }) : t('找到 {file}，但运行 claude --version 超时。', { file }) };
  return { hint: t('请重新安装 Claude Code，或检查安全软件是否拦截。'), detail: reason === 'unreadable' ? t('找到 {file}，但它没有输出版本号。', { file })
    : error ? t('找到 {file}，但无法运行它（{error}）。', { file, error }) : t('找到 {file}，但无法运行它。', { file }) };
}
const anthropicSays = (error: string | null | undefined) => error ? t('Anthropic：{error}', { error }) : null;

export function connectionLines(test: ConnectionTest): TestLine[] {
  const { key, models, cli } = test, keyTone = key.status === 'ok' ? 'ok' : key.status === 'rate_limited' ? 'warn' : 'bad';
  const latency = key.status === 'ok' && typeof key.latencyMs === 'number' ? ` · ${Math.round(key.latencyMs)} ms` : '';
  const keyHint = key.status === 'ok' ? null
    : [t(KEY_HINTS[key.status] ?? KEY_HINTS.error), key.status === 'error' ? sentence(key.detail) : null, anthropicSays(key.error)].filter(Boolean).join(' ');
  const shown = models?.slice(0, MODELS_SHOWN) ?? [];
  const modelText = test.modelsForbidden ? t('无列表权限') : !models ? t('未知') : !models.length ? t('没有可用模型')
    : shown.join(t('、')) + (models.length > shown.length ? ` ${t('等 {n} 个', { n: models.length })}` : '');
  const modelHint = test.modelsForbidden ? [t('这个密钥不能读取模型列表，但能正常通过验证。'),
    test.unavailableModel ? t('模型 {model} 对这个密钥不可用。', { model: test.unavailableModel }) : null, anthropicSays(test.modelsError)].filter(Boolean).join(' ') : null;
  const required = cli.required, version = cli.version, unverified = cli.status === 'missing' && !!cli.reason && cli.reason !== 'not_found';
  const split = cli.status === 'ok' && cli.notice === 'cli_split_versions' ? cli.split?.terminal ?? null : null;
  const missing = cli.status === 'missing' ? cliHint(cli) : null, nativeWord = split ? `${t('原生')} · ` : '';
  const cliText = cli.status === 'ok' ? nativeWord + (version ? t('版本 {version}（满足 ≥ {required}）', { version, required }) : t('已找到（需要 ≥ {required}）', { required }))
    + (cli.via ? ` · ${t('来自 {via}', { via: viaWords(cli.via) })}` : '')
    : unverified ? t('检查失败') : cli.status === 'missing' ? cli.incomplete ? t('安装不完整') : t('未找到')
      : version ? t('版本 {version} 过低（需要 ≥ {required}）', { version, required }) : t('版本过低（需要 ≥ {required}）', { required });
  const pathText = test.path === 'api' ? t('API 密钥') : test.path === 'subscription' ? t('Claude Code 自己的登录（Pro/Max 套餐）') : t('未知');
  return [
    { id: 'key', tone: keyTone, label: t('密钥'), text: (KEY_WORDS[key.status] ? t(KEY_WORDS[key.status]) : t('检查出错')) + latency, hint: keyHint, title: sentence(key.detail) },
    { id: 'models', tone: models?.length ? 'ok' : 'warn', label: t('可用模型'), text: modelText, hint: modelHint, title: models?.join('\n') || null },
    { id: 'cli', tone: cli.status !== 'ok' ? 'bad' : split ? 'warn' : 'ok', label: 'Claude Code', text: cliText, title: missing?.detail ?? cli.found ?? cli.incomplete ?? cli.fileShown ?? null,
      hint: missing ? missing.hint : cli.status === 'too_old' ? t('请升级 Claude Code。')
        : split ? t('终端和原生用的不是同一个 Claude Code：终端的版本低于 {required}，原生改用了另一份安装', { required }) : cli.fileShown ?? null,
      ...(split ? { blocks: [{ label: t('终端'), ...split }, { label: t('原生'), ...cli }].map(({ label, version, via, fileShown }) => ({ label, text: foundWords({ version, via }), file: fileShown ?? null })) } : {}) },
    // Older callers without the new field retain their rows; the settings page renders absent billing as unknown.
    ...(test.billing ? [billingLine(test)] : []),
    { id: 'path', tone: test.path === 'api' && !test.reason ? 'ok' : 'warn', label: t('新会话将使用'), text: [pathText, reasonWords(test.reason)].filter(Boolean).join(' · '), hint: null, title: null },
  ];
}

// A limit's length in minutes: the one given, else what its id says; null when neither tells.
const MONTH = 43200, LENGTHS: Record<string, number> = { five_hour: 300, '5h': 300, seven_day: 10080, week: 10080, monthly: MONTH };
export function limitMinutes(id: string, minutes?: number | null) {
  if (minutes) return minutes;
  return LENGTHS[id] ?? (id.startsWith('seven_day_') ? 10080 : Number(/^window_(\d+)$/.exec(id)?.[1]) || null);
}
// The model a scoped limit is for: its display name, else the one its id carries (seven_day_opus). A limit for all models has none.
export function limitModel(id: string, name?: string | null) {
  const slug = id.startsWith('seven_day_') ? id.slice(10).replace(/_/g, ' ') : '';
  return name || (slug ? slug[0].toUpperCase() + slug.slice(1) : null);
}
export const isMonth = (minutes: number | null) => minutes === MONTH || minutes === 44640;
export function limitSpan(minutes: number | null) {
  if (minutes === null) return t('套餐');
  if (minutes === 300) return t('5 小时');
  if (minutes === 1440) return t('每日');
  if (minutes === 10080) return t('每周');
  if (isMonth(minutes)) return t('每月');
  if (minutes % 1440 === 0) return t('{n} 天', { n: minutes / 1440 });
  return minutes % 60 === 0 ? t('{n} 小时', { n: minutes / 60 }) : t('{n} 分钟', { n: minutes });
}
// The names of a /usage answer's limits, in their order. Two that would read the same are numbered, so each stays a bar of its own.
export function limitNames(limits: readonly { id: string; name?: string | null }[]) {
  const names = limits.map(({ id, name }) => [limitSpan(limitMinutes(id)), limitModel(id, name)].filter(Boolean).join(' · '));
  return names.map((name, index) => { const before = names.slice(0, index).filter(other => other === name).length; return before ? `${name} ${before + 1}` : name; });
}
// The one line in place of the bars when a plan's answer holds none: the plan has no limits (a complete reading), or what `used` says.
export const noLimits = (complete: boolean, used: string) => ({ name: t('套餐'), percent: null, full: false, when: '', used: complete ? t('没有报告额度限制') : used });

export function windowWords(window: LimitWindow | null | undefined) {
  if (!window) return null;
  const mins = window.windowDurationMins, span = mins === null || mins === undefined ? null : mins >= 1440 ? t('{n} 天', { n: Math.round(mins / 1440) }) : mins >= 60 ? t('{n} 小时', { n: Math.round(mins / 60) }) : t('{n} 分钟', { n: mins });
  return { span, used: typeof window.usedPercent === 'number' ? `${Math.round(window.usedPercent)}%` : t('未知'), resets: window.resetsAtMs === null || window.resetsAtMs === undefined ? t('未知') : clockWords(window.resetsAtMs) };
}
