const { isSessionNotFound } = require('./session.cjs');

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
  process_failed: 'Google Antigravity CLI（agy）进程意外退出，请重试。',
  disconnected: '与 Google Antigravity CLI（agy）的连接已断开，请重试。',
  write_failed: '与 Google Antigravity CLI（agy）的连接已断开，请重试。',
};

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
  return spec?.providerSessionId ? '暂时无法连回 Google Antigravity CLI（agy）会话，请重试。'
    : '无法启动 Google Antigravity CLI（agy）会话。';
}

module.exports = { remoteMessages, localMessages, startupMessage };
