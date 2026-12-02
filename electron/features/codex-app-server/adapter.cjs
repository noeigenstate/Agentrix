const REMOTE_MISSING = '远端未找到 Codex 程序。请在远端登录 shell 中安装 Codex，并确认 type -P codex 能找到它。';
const START_FAILED = 'Codex app-server 连接失败，请重试。';
const MISSING_RESUME = '没有找到可恢复的 Codex 会话，请使用 codex 开始新会话。';

// How Codex ended before it was ready, from the runtime's redacted summary (error.ended): exit code or signal and its last error line.
function endedMessage({ exitCode, signal, lastError }) {
  const how = signal ? `Codex 被系统终止了（信号 ${signal}）` : `Codex 启动后退出了（退出码 ${exitCode}）`;
  return lastError ? `${how}，最后的报错：${lastError}` : `${how}，请重试。`;
}

// One sentence for the owner. error.detail keeps the stage and internal codes for logs and is never part of it.
function startupMessage(error, spec) {
  const reason = error.code || error.message;
  // The runtime knows which sandbox it asked for and which sandbox it received.
  if (reason === 'sandbox_mismatch') return error.message;
  if (['codex_cli_required', 'ENOENT'].includes(reason)) return spec.kind === 'ssh' ? REMOTE_MISSING : '未找到 Codex 程序，请在设置中安装。';
  if (reason === 'unsupported_codex_version') return 'Codex 版本过低，请升级后重试。';
  if (error.ended) return endedMessage(error.ended);
  if (reason === 'rpc_timeout' && Number.isFinite(error.waitedMs)) return `Codex 等了 ${Math.max(1, Math.round(error.waitedMs / 1000))} 秒仍没有回应，请重试。`;
  if (error.missingThread) return MISSING_RESUME;
  if (reason === 'thread_in_use') return '该 Codex 会话正在其他终端运行。';
  return START_FAILED;
}

async function readNativeConnection(host) {
  let connection;
  try { connection = await host.nativeReadConnection?.(); } catch { }
  return connection || { kind: 'unknown', source: 'codex-app-server account/read', observedAt: null };
}

function terminalConnection(host) {
  // Quota alone proves neither billing path. The reader's account name goes with its observed kind.
  const connection = host.terminalAccount?.connection;
  const kind = ['api', 'subscription'].includes(connection?.kind) ? connection.kind : 'unknown';
  return { kind, source: 'codex-account-usage', observedAt: host.terminalAccount?.at || null,
    ...(kind !== 'unknown' && connection.scopeId ? { scopeId: connection.scopeId } : {}) };
}

const native = { load: async () => (await import('./index.cjs')).createCodexRuntime };
const nativePolicy = {
  path: 'native',
  transport: 'codex-app-server',
  async checkSwitchReady(runtime) {
    if ((await runtime.readAccount?.(true))?.kind === 'none') throw new Error('codex_auth_required');
  },
  observationCommands: ['/status', '/usage'],
  canContinueInterrupted: true,
  trackShellInput: true,
  launchOptions: true,
  shellHome: true,
  missingResume: MISSING_RESUME,
  newConversationIdentity: started => started.providerSessionId,
  permissions: settings => ({ permissions: settings.codexPermissions }),
  envSeats: dispatchSnapshot => dispatchSnapshot ?? 'null',
  startupMessage,
  startupCode: 'codex_start_failed',
  invalidateResume: error => error.stage === 'thread_resume' && error.missingThread,
  structuredHistory: true,
  remoteHistoryError: error => error.code === 'codex_cli_required' ? REMOTE_MISSING : null,
  restoreWithoutNative: 'Codex 原生模式连接失败，请重试。',
  readNativeConnection,
  terminalConnection,
};

module.exports = { native, nativePolicy };
