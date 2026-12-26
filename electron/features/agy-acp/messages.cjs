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
const NO_REASON = /^(?:rpc[ _]rejected|(?:an? )?(?:internal|unknown|unexpected|server)(?: server)?(?: error)?(?: occurred)?|error|failed|<path>)?[.!]?$/i;

// The program's own reason for refusing a request, without secrets, paths or names; null when it gave none.
function refusalMessage(error) {
  if (error?.message !== 'rpc_rejected' || typeof error.code === 'string' || !error.serverMessage) return null;
  // Masked before it is cut: a secret or path cut short is no longer recognized.
  const reason = diagnosticLine(diagnosticLine(error.serverMessage, { limit: Infinity }).replace(PATHS, '<path>'));
  return NO_REASON.test(reason) ? null : `Google Antigravity CLI（agy）拒绝了请求：${reason}`;
}

const QUOTA = /\bquota\b|usage limit/i, RATE = /RESOURCE_EXHAUSTED|rate.?limit|too many requests/i;
// Why agy refused a prompt, for the turn it ends: its code, its sentence for the owner (null: none) and the shared limit notice's words.
function turnRefusal(error, spec) {
  const code = typeof error.code === 'string' ? error.code : error.message;
  const said = error.message === 'rpc_rejected' && error.serverMessage || '';
  const limit = QUOTA.test(said) ? { code: 'spend_limit', message: '用量已达上限' } : RATE.test(said) ? { code: 'rate_limited', message: '请求受到限流' } : null;
  return { code: limit?.code ?? code, message: (spec?.kind === 'ssh' ? remoteMessages[code] : null) ?? localMessages[code] ?? refusalMessage(error) ?? limit?.message ?? null, limit };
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

// The commands a conversation answers itself, never sent to agy. Here because the SSH helper carries this file and not the adapter.
const observationCommands = ['/status', '/usage', '/context'];

module.exports = { observationCommands, remoteMessages, localMessages, refusalMessage, turnRefusal, startupMessage };
