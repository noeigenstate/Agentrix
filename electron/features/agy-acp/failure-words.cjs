// Why a turn failed or a message came back, for the owner of the session: what happened, then the next step. Loaded by an owner's
// session only: a role has no reader for it, and its bundle on an SSH server no room.
const { isSessionNotFound } = require('./session.cjs');
const { refusalKind, refusalMessage, startupMessage: plainStartupMessage } = require('./messages.cjs');

// The kinds of refusal no code or limit depends on; the others are in messages.cjs.
const MORE_KINDS = Object.entries({
  busy: /overloaded|high (?:demand|traffic)|\bcapacity\b|(?:service|temporarily) unavailable|\bcode = unavailable\b/i,
  model: /\bmodel\b.{0,80}\b(?:not (?:found|available|supported)|unavailable|no longer available|does not exist)|\b(?:unknown|unsupported|invalid) model\b/i,
});
const CAUSES = {
  network: '连不上 Antigravity 的服务。请检查网络或代理后再试。',
  auth: 'Antigravity 的登录已失效。请在系统终端运行 agy 重新登录后再试。',
  quota: 'Antigravity 的用量已达上限。请等额度恢复，或换一个模型再试。',
  rate: 'Antigravity 的请求太频繁，暂时受到限制。请稍等片刻再试。',
  busy: 'Antigravity 的服务繁忙。请稍等片刻，或换一个模型再试。',
  model: '所选模型在 Antigravity 中不可用。请换一个模型再试。',
};
// Of an SSH session, where the server is the one to act.
const REMOTE_CAUSES = {
  network: '远端主机连不上 Antigravity 的服务。请检查它的网络或代理后再试。',
  auth: '远端主机上 Antigravity 的登录已失效。请在远端主机运行 agy 重新登录后再试。',
};
// When a used-up quota comes back, in agy's own words: only words of time follow, so nothing else of its text is shown.
const TIME = String.raw`(?:\d[\w:+/-]*(?:\.\d+\w*)?|days?|hours?|minutes?|seconds?|[ap]m|utc|gmt|and|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*)`;
const RESET = new RegExp(String.raw`\b(?:resets?|try again) (?:in|after|at|on) ${TIME}(?:,? ${TIME})*(?![\w-])`, 'i');

// The sentence of a cause agy told of, or null.
function causeMessage(error, spec) {
  if (error?.message !== 'rpc_rejected') return null;
  const said = error.serverMessage || '';
  const kind = refusalKind(error) ?? MORE_KINDS.find(([, words]) => words.test(said))?.[0] ?? (error.code === 'agy_auth_required' ? 'auth' : null);
  if (!kind) return null;
  if (spec?.kind === 'ssh' && REMOTE_CAUSES[kind]) return REMOTE_CAUSES[kind];
  const reset = kind === 'quota' && RESET.exec(said)?.[0];
  return reset ? CAUSES[kind].replace('。', `（${reset}）。`) : CAUSES[kind];
}

// Why the connection ended, by its code: for a message that was sent, which may have run, and for one that was not.
const DISCONNECTED = {
  sent: '和 Antigravity 的连接断开了，这条消息可能已经处理。请先查看结果，再决定要不要重发。',
  unsent: '和 Antigravity 的连接断开了，这条消息没有发出。请再发送一次。',
};
const EXITED = {
  sent: 'Antigravity 的后台程序意外退出了，这条消息可能已经处理。请先查看结果，再决定要不要重发。',
  unsent: 'Antigravity 的后台程序意外退出了，这条消息没有发出。请再发送一次。',
};
const SILENT = {
  sent: 'Antigravity 没有按时回应，这条消息可能已经处理。请先查看结果，再决定要不要重发。',
  unsent: 'Antigravity 没有按时回应，这条消息没有发出。请再发送一次。',
};
const LOST = { disconnected: DISCONNECTED, write_failed: DISCONNECTED, process_exited: EXITED, process_failed: EXITED, rpc_timeout: SILENT, cancel_timeout: SILENT };
const lostMessage = (code, sent) => (LOST[code] ?? DISCONNECTED)[sent ? 'sent' : 'unsent'];

// Why Agentrix gives back a message it did not send.
const UNSENT = {
  stopped: '本轮已停止，这条消息没有发给 Antigravity。需要时请再发送一次。',
  settings: 'Antigravity 没能换到所选的模型或强度，这条消息没有发出。请重新选择模型后再发送。',
  notReady: 'Antigravity 的会话还没有准备好，这条消息没有发出。请稍后再发送。',
  tooLarge: '这条消息太大，没有发给 Antigravity。请减少图片或文字后再发送。',
  noReason: 'Antigravity 没有接收这条消息，也没有说明原因。请再发送一次。',
};

// Why a prompt was not taken, for the turn it ends and its receipt.
function refusedMessage(error, spec) {
  const code = typeof error.code === 'string' ? error.code : error.message;
  return causeMessage(error, spec) ?? refusalMessage(error)
    ?? (code === 'frame_limit' ? UNSENT.tooLarge : Object.hasOwn(LOST, code) ? lostMessage(code, false) : UNSENT.noReason);
}

// The sentence for a turn agy itself ended without completing it, by its stop reason.
const STOPS = {
  max_tokens: 'Antigravity 的回复达到长度上限，提前停止了。请再发一条消息让它继续。',
  max_turn_requests: 'Antigravity 达到本轮的执行次数上限，已经停止。请再发一条消息让它继续。',
  refusal: 'Antigravity 拒绝了这次请求。请换个说法，或换一个模型再试。',
};
function stopMessage({ status, terminalReason }) {
  if (status === 'unknown') return 'Antigravity 结束了本轮，但没有确认是否完成。请先查看上面的内容，需要时再发送一次。';
  if (status !== 'failed') return null;
  return Object.hasOwn(STOPS, terminalReason) ? STOPS[terminalReason] : 'Antigravity 没有完成本轮，也没有说明原因。请再发送一次。';
}

// Why a session did not start: the cause agy told of, else what messages.cjs says.
function startupMessage(error, spec) {
  return (typeof error?.code === 'string' || isSessionNotFound(error) ? null : causeMessage(error, spec)) ?? plainStartupMessage(error, spec);
}

module.exports = { UNSENT, lostMessage, stopMessage, refusedMessage, startupMessage };
