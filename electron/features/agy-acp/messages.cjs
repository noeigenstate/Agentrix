const path = require('node:path');
const { isSessionNotFound } = require('./session.cjs');
const { diagnosticLine } = require('../agents/start-failure.cjs');

// The sentences an agy session's start failure says, by its code: an SSH session's own where the server is the one to act.
// The dispatch helper reads them too, for a role it runs on a server (integration/dispatch.cjs).
const remoteMessages = {
  agy_cli_required: '远端未找到 Google Antigravity CLI（agy）。请在远端主机自行安装并登录。',
  agy_cli_outdated: '远端 Google Antigravity CLI（agy）版本过低。请在远端主机自行升级后登录。',
  agy_auth_required: '请先在远端主机登录 Google Antigravity CLI（agy）。',
  ssh_worker_outdated: '当前 SSH 连接使用的远端助手不支持 agy。请重新连接 SSH 后再试。',
};
const localMessages = {
  agy_cli_required: '未找到 Google Antigravity CLI（agy）。',
  agy_cli_outdated: 'Google Antigravity CLI（agy）版本过低，请升级后重试。',
  agy_auth_required: '请先登录 Google Antigravity CLI（agy）。',
  agy_role_server_conflict: '项目的 MCP 配置已占用 Agentrix 的角色工具名称 agentrix_role。',
  agy_session_in_use: '该 Antigravity 会话正在其他终端运行。',
  agy_session_not_found: 'Google Antigravity CLI（agy）确认找不到这条对话，已无法接回（原对话可能已被删除或清理）。',
  frame_limit: 'Google Antigravity CLI（agy）返回的单条内容过大，超出通信上限，暂时无法加载。',
  process_exited: 'Google Antigravity CLI（agy）进程意外退出，请重试。',
  process_stop_timeout: '旧会话没有按时退出',
  process_failed: 'Google Antigravity CLI（agy）进程意外退出，请重试。',
  disconnected: '与 Google Antigravity CLI（agy）的连接已断开，请重试。',
  write_failed: '与 Google Antigravity CLI（agy）的连接已断开，请重试。',
};

// A path in quotes, or up to the next space: a later word that still holds a separator belongs to it.
const PATHS = /(["'`])(?:file:|~|<home>|[A-Za-z]:)?[\\/][^"'`]*\1|(?:file:\/\/|<home>(?=[\\/])|~[\\/]|\b[A-Za-z]:[\\/]|\\\\|(?<![\w:/.])\/(?=[\w.]))[^\s"'`<>]*(?:\s+[^\s"'`<>]*[\\/][^\s"'`<>]*)*/g;
// The network addresses and model names in the program's own words.
const HOSTS = /\bhttps?:\/\/(?:[^\s"'`<>]|<[a-z-]+>)+|\b(?:[a-z\d-]+\.)+(?:com|net|org|io|dev|app|cloud|ai|cn|local|internal|corp|lan)\b(?::\d+)?/gi;
const MODELS = /\b(?:agy:|models\/)?(?:gemini|claude|gpt)-\w(?:[\w.-]*\w)?/gi;
const NO_REASON = /^(?:rpc[ _]rejected|(?:an? )?(?:internal|unknown|unexpected|server)(?: server)?(?: error)?(?: occurred)?|error|failed|<(?:path|host|model)>)?[.!]?$/i;

// What agy's refusals tell of, the first match winning: a sign-in check or quota read that found no network is a network failure.
const KINDS = Object.entries({
  network: new RegExp([String.raw`\b(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b`, 'no such host', String.raw`\bdial tcp\b`,
    'network (?:issue|error|is unreachable|connection)', 'network(?: or)? proxy', 'proxyconnect', 'connection (?:refused|reset|timed out)', 'could not (?:connect to|be resolved)',
    'TLS (?:handshake timeout|certificate error)', String.raw`\bi/o timeout\b`, 'fetch failed'].join('|'), 'i'),
  auth: new RegExp([String.raw`\b(?:unauthenticated|unauthorized|invalid_grant)\b`, String.raw`\bnot (?:authenticated|logged in|signed in)\b`,
    String.raw`\b(?:sign|log)[ -]?in (?:again|required)\b`, String.raw`\bcredentials are (?:invalid|expired)\b`,
    String.raw`\bauthentication (?:is )?(?:required|expired|failed)\b`, String.raw`\bsession expired or revoked\b`].join('|'), 'i'),
  quota: /\bquota\b|usage limit/i,
  rate: /RESOURCE_EXHAUSTED|rate.?limit|too many requests/i,
});
const refusalKind = error => error?.message !== 'rpc_rejected' ? undefined : KINDS.find(([, said]) => said.test(error.serverMessage || ''))?.[0];
// The words of the shared limit notice.
const LIMITS = { quota: { code: 'spend_limit', message: '用量已达上限' }, rate: { code: 'rate_limited', message: '请求受到限流' } };

// Why a prompt was not taken: the code its turn ends with, and the shared limit notice's words.
function turnRefusal(error) {
  const limit = LIMITS[refusalKind(error)] ?? null;
  return { code: limit?.code ?? (typeof error.code === 'string' ? error.code : error.message), limit };
}

// The program's own reason for refusing a request, without secrets, paths or names; null when it gave none.
function refusalMessage(error) {
  if (error?.message !== 'rpc_rejected' || typeof error.code === 'string' || !error.serverMessage) return null;
  // Masked before it is cut: a secret or path cut short is no longer recognized.
  const masked = diagnosticLine(error.serverMessage, { limit: Infinity }).replace(PATHS, '<path>').replace(HOSTS, '<host>').replace(MODELS, '<model>');
  const reason = diagnosticLine(masked);
  return NO_REASON.test(reason) ? null : `Google Antigravity CLI（agy）拒绝了请求：${reason}`;
}

function startupMessage(error, spec) {
  const code = error?.code || error?.message;
  if (spec?.kind === 'ssh' && remoteMessages[code]) return remoteMessages[code];
  if (code === 'rpc_timeout') {
    return Number.isFinite(error?.waitedMs)
      ? `Google Antigravity CLI（agy）等待 ${Math.max(1, Math.round(error.waitedMs / 1000))} 秒后仍未回应，请重试。`
      : 'Google Antigravity CLI（agy）等待回应超时，请重试。';
  }
  if (isSessionNotFound(error)) return localMessages.agy_session_not_found;
  if (localMessages[code]) return localMessages[code];
  const refusal = refusalMessage(error);
  if (refusal) return refusal;
  return spec?.providerSessionId ? '暂时无法连回 Google Antigravity CLI（agy）会话，请重试。'
    : '无法启动 Google Antigravity CLI（agy）会话。';
}

// The sentences only the owner of a session reads. An SSH server has no such file, and a role never loads it.
const loadFailureWords = () => require(path.join(__dirname, 'failure-words.cjs'));

// The commands a conversation answers itself, never sent to agy. Here because the SSH helper carries this file and not the adapter.
const observationCommands = ['/status', '/usage', '/context'];

module.exports = { observationCommands, remoteMessages, localMessages, refusalKind, refusalMessage, turnRefusal, startupMessage, loadFailureWords,
  get UNSENT() { return loadFailureWords().UNSENT; } };
