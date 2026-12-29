// What the owner reads when Claude Code did not take a message or did not finish a turn: what happened, then the next step.
const { diagnosticLine } = require('../agents/start-failure.cjs');
const { API_ERROR_WORDS, apiErrorKind } = require('../../conversation-record.cjs');
const { messageText } = require('../../prompt-queue.cjs');
const { maskOf } = require('./identity.cjs');

// Why a message that was never sent comes back.
const UNSENT = {
  stopped: '你停止了 Claude Code，这条消息没有发送。需要时请再发送一次。',
  closed: '和 Claude Code 的会话已结束，这条消息没有发送。请重新连接后再发送。',
  changed: 'Claude Code 的设置在本轮中途更改，这条消息没有发送。请再发送一次。',
  unavailable: 'Claude Code 现在不可用，这条消息没有发送。请检查设置里的 API 密钥和额度。',
  // The router's own sentence for a message it held (router.cjs OTHER_ACCOUNT).
  account: '账号或计费方式在切换期间变了，这条消息没有发出。请确认后再发一次。',
  failed: 'Claude Code 没能接收这条消息。请再发送一次。',
};
const SIGN_IN = {
  key: 'Claude Code 用的 API 密钥无效或已失效。请在设置里更换密钥。',
  remote: '远端 Claude Code 没有登录或登录已过期。请在这个 SSH 项目的终端里运行 claude 重新登录。',
  local: 'Claude Code 没有登录或登录已过期。请在终端运行 claude 重新登录后再发送。',
};

// The provider's own message: without the status, the JSON around it and the request's ids. Null when nothing readable is left.
function providerLine(text, key) {
  const [, quoted] = /"message"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text) || [];
  let message = text.replace(/^API Error:\s*(?:\d{3}\b)?[\s:·]*/i, '');
  if (quoted) try { message = JSON.parse(quoted); } catch { return null; }
  const detail = diagnosticLine(message.replace(/\b(?:req|org|msg)[-_]\w{6,}/g, '<id>'), { limit: 200, mask: maskOf(key) });
  return /[{}]/.test(detail) || !/\s|[^\x00-\x7f]/.test(detail) ? null : detail;
}

// Why the provider refused a turn, from Claude Code's error reply (which stays out of the conversation). Null when it says nothing.
function replyFailure(record, { key = null, remote = false } = {}) {
  const kind = apiErrorKind(record);
  if (kind === 'sign_in') return SIGN_IN[key ? 'key' : remote ? 'remote' : 'local'];
  if (kind) return API_ERROR_WORDS[kind];
  const detail = providerLine(messageText(record.message?.content), key);
  return detail && `Claude Code 没能完成这一轮，请看原因后再发送：${detail}`;
}

// A limit's sentence with the time it ends, for a message that comes back: the window adds the time to the notice itself.
function withReset(message, resetsAtMs, now) {
  if (!Number.isFinite(resetsAtMs) || resetsAtMs <= now) return message;
  const at = new Date(resetsAtMs), clock = [at.getHours(), at.getMinutes()].map(value => String(value).padStart(2, '0')).join(':');
  const time = at.toDateString() === new Date(now).toDateString() ? clock : `${at.getMonth() + 1}/${at.getDate()} ${clock}`;
  return `${message}约 ${time} 恢复。`;
}

module.exports = { UNSENT, replyFailure, withReset };
