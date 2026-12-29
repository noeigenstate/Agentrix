// Why a turn failed or a message came back, for the owner of the session: what happened, then the next step. Loaded by an owner's
// session only: a role has no reader for it, and its bundle on an SSH server no room.
const { diagnosticLine } = require('../agents/start-failure.cjs');
const { USAGE_SPENT } = require('./account.cjs');
const { SIGN_IN, startupMessage } = require('./compatibility.cjs');
const { errorCode } = require('./events.cjs');

// Why a message that waited for a review or a compaction comes back: the router's own sentences for one it held (router.cjs).
const HELD = {
  held_permissions: '权限在切换期间放宽了，这条消息没有发出。请确认后再发一次。',
  held_account: '账号或计费方式在切换期间变了，这条消息没有发出。请确认后再发一次。',
};
// By the error class of Codex. The page translates the sentences.
const NETWORK = '请检查网络和代理后重新发送。';
const FAILURES = {
  contextWindowExceeded: 'Codex 收到的内容超过了上下文长度。请用 /compact 压缩上下文或新建对话，再重新发送。',
  sessionBudgetExceeded: 'Codex 本轮预算已用完。请新建对话后重新发送。', usageLimitExceeded: USAGE_SPENT,
  apiKeySpendLimitExceeded: 'Codex 使用的 API 密钥已达花费上限。请提高上限或更换密钥，再重新发送。',
  projectSpendLimitExceeded: 'Codex 所在项目的花费上限已到。请提高上限后重新发送。',
  organizationSpendLimitExceeded: 'Codex 所在组织的花费上限已到。请联系组织管理员，或换用其他模型。',
  gatewaySpendLimitExceeded: 'Codex 所用网关的花费上限已到。请联系网关管理员，或换用其他模型。',
  bioPolicy: 'Codex 的生物安全策略阻止了本轮执行。请修改内容后重新发送。', cyberPolicy: 'Codex 的安全策略阻止了本轮执行。请修改内容后重新发送。',
  misalignmentPolicyViolation: 'Codex 的策略检查阻止了本轮执行。请修改内容后重新发送。',
  inferenceHookDenied: 'Codex 的请求被管理方设置的检查拒绝。请修改内容，或联系管理员。',
  rateLimitExceeded: 'Codex 请求受到限流。请稍后重新发送。', unauthorized: 'Codex 登录已失效。请运行 codex login 重新登录，再重新发送。',
  sandboxError: 'Codex 的执行环境拒绝了本轮操作。请用 /permissions 检查权限后重新发送。',
  flexUnavailable: 'Codex 的弹性服务暂不可用。请稍后重新发送。', serverOverloaded: 'Codex 服务繁忙。请稍后重新发送，或换用其他模型。',
  modelNotFound: 'Codex 找不到所选模型。请换一个模型后重新发送。',
  policyCapacityUnavailable: 'Codex 在当前策略下没有可用容量。请稍后重新发送，或换用其他模型。',
  tooManyDenials: 'Codex 的操作多次被拒绝，本轮已停止。请调整权限或要求后重新发送。',
  internalServerError: 'Codex 服务内部出错。请稍后重新发送。', badRequest: 'Codex 服务拒绝了这次请求。请修改内容或换一个模型，再重新发送。',
  threadRollbackFailed: 'Codex 没能回退会话。请重试，或新建对话。', httpConnectionFailed: 'Codex 连接不上服务。' + NETWORK,
  responseStreamConnectionFailed: 'Codex 连接不上服务。' + NETWORK, responseStreamDisconnected: 'Codex 的回复连接断开了。' + NETWORK,
  responseTooManyFailedAttempts: 'Codex 多次重试仍未成功。' + NETWORK, activeTurnNotSteerable: 'Codex 正在进行的这一轮不接收新消息。请等它结束后重新发送。',
};
// Classes that name no cause of their own when the service answered with a status.
const VAGUE = new Set(['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts']);
const API_ERRORS = { invalid_request_error: 'badRequest', authentication_error: 'unauthorized', rate_limit_error: 'rateLimitExceeded', api_error: 'internalServerError' };
const parsed = text => { try { return JSON.parse(text); } catch { return null; } };
function httpStatus(info, text) {
  const given = info && typeof info === 'object' ? Object.values(info)[0]?.httpStatusCode : null;
  return given ?? Number(/\b(?:status(?: code)?:?|HTTP(?:\/[\d.]+)?)\s+(\d{3})\b/i.exec(text)?.[1]);
}
// The class whose fixed words tell this error, or null: Codex's own class, or what the status and the text of a vague one prove.
function causeOf({ codexErrorInfo: info, message } = {}) {
  const code = errorCode(info), known = Object.hasOwn(FAILURES, code), text = typeof message === 'string' ? message.slice(0, 8192) : '';
  if (known && !VAGUE.has(code)) return code;
  const status = httpStatus(info, text), type = known ? null : parsed(text)?.error?.type;
  if (status === 401 || !known && SIGN_IN.test(text)) return 'unauthorized';
  if (status === 429) return 'rateLimitExceeded';
  return known ? code : typeof type === 'string' && Object.hasOwn(API_ERRORS, type) ? API_ERRORS[type] : null;
}
// The provider's own text as one masked line that ends as a sentence, or null. Of an API error in it, only the message.
const PRIVATE = [[/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '<url>'],
  [/(?<![@\w.-])(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|dev|app|cn|cloud|local|internal|lan|corp)\b(?::\d+)?/gi, '<host>'],
  [/\b(?:org|proj|user|acct|account|req|cus|resp)[-_](?=[\w-]*\d)[\w-]{6,}/gi, '<id>'], [/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '<id>'], [/\/root(?=\/)/g, '<home>']];
function providerLine(value, clean = text => text) {
  if (typeof value !== 'string') return null;
  const at = value.indexOf('{'), data = at < 0 ? null : parsed(value.slice(at, value.lastIndexOf('}') + 1));
  const own = [data?.error?.message, data?.message, data?.detail].find(text => typeof text === 'string' && text.trim());
  const mask = text => PRIVATE.reduce((masked, [pattern, shown]) => masked.replace(pattern, shown), clean(text));
  const line = diagnosticLine(own ?? (at < 0 ? value : value.slice(0, at)), { limit: 200, mask }).replace(/[\s:：,，;；]+$/, '');
  return !line ? null : /[.!?。！？…]$/.test(line) ? line : line + '。';
}
function clock(at, now) {
  const date = new Date(at), time = [date.getHours(), date.getMinutes()].map(part => String(part).padStart(2, '0')).join(':');
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.getMonth() + 1}/${date.getDate()} ${time}`;
}
const LOST = new Set(['closed', 'disconnected', 'process_exited', 'process_failed', 'write_failed', 'session_unavailable', 'session_closed']);

// clean: what masks the session's own secrets; resetsAt(): when the used-up limit opens again, or null.
function createFailureWords({ spec, clean, now, resetsAt, translate }) {
  // Null when nothing tells the reason: the text of a failed compaction is never shown, nor is its request called the owner's.
  function explain(error, compaction = false, lead = 'Codex 报告了错误') {
    const cause = causeOf(error ?? {}), badRequest = cause === 'badRequest', reset = cause === 'rateLimitExceeded' ? resetsAt() : null;
    if (compaction && (!cause || badRequest)) return null;
    if (cause === 'unauthorized' && spec.kind === 'ssh') return 'Codex 在服务器上的登录已失效。请在服务器上运行 codex login 重新登录，再重新发送。';
    if (reset > now()) return `Codex 请求受到限流，约 ${clock(reset, now())} 恢复。请到时重新发送。`;
    // An API error that only calls the request invalid tells why in its message.
    const line = !cause || badRequest && errorCode(error.codexErrorInfo) !== cause ? providerLine(error?.message, clean) : null;
    return line ? `${lead}：${line} 请按提示处理后重新发送。` : cause && FAILURES[cause];
  }
  const failure = (error, compaction) => explain(error, compaction)
    ?? (compaction ? 'Codex 压缩上下文失败。请重新发送，或新建对话。' : 'Codex 没有说明本轮为什么失败。请重新发送。');
  // Why a message was not taken: it was never written, or Codex refused it.
  function refusal(error) {
    if (['stopped', 'interrupted'].includes(error.code)) return '你停止了 Codex，这条消息没有发出。需要时请重新发送。';
    if (Object.hasOwn(HELD, error.code)) return HELD[error.code];
    if (error.stage) return translate(startupMessage(error, spec));
    if (error.message === 'rpc_rejected') {
      return explain({ message: error.serverMessage }, false, 'Codex 没有接受这条消息') ?? 'Codex 没有接受这条消息，也没有说明原因。请重新发送。';
    }
    if (LOST.has(error.code || error.message)) return 'Codex 的连接已断开，这条消息没有发出。请重新连接后再发送。';
    return /[一-鿿]/.test(error.message) ? error.message : 'Codex 暂时没能处理，这条消息没有发出。请稍后重新发送。';
  }
  return { explain, failure, refusal };
}

// A failed /permissions request in the owner's words. One that reached Codex and was not answered may have been applied.
function permissionsFailure(error, sent) {
  if (['sandbox_mismatch', 'closed', 'stopped'].includes(error.code)) return error;
  // Config validation can use the same RPC code as an unsupported field. Keep the policy cause, never its raw words.
  if (/workspace-write|sandbox[_ ]mode/i.test(error.serverMessage || '')
    && /not allowed|not permitted|disallowed|forbidden/i.test(error.serverMessage || '')
    && /requirements|managed|policy|allowed values/i.test(error.serverMessage || '')) {
    return Object.assign(new Error('Codex 的托管策略不允许所选沙箱，本会话权限未更改。请联系管理员或选择策略允许的权限。'),
      { code: 'permissions_policy_refused', cause: error });
  }
  const reason = error.code === 'rpc_timeout' ? sent ? 'Codex 没有及时确认权限更改，可能已经应用，请用 /status 查看。' : 'Codex 没有及时回应，本会话权限未更改。请稍后重试。'
    : !error.stage && [-32600, -32601, -32602].includes(error.code) ? '这个版本的 Codex 不支持在会话中切换权限，本会话权限未更改。请升级 Codex 或新建会话。'
      : Number.isInteger(error.code) ? 'Codex 拒绝了权限更改，本会话权限未更改。'
        : sent ? '与 Codex 的连接已断开，未能确认权限是否已更改。' : '与 Codex 的连接已断开，本会话权限未更改。';
  return Object.assign(new Error(reason), { code: 'permissions_failed', cause: error });
}

module.exports = { createFailureWords, permissionsFailure };
