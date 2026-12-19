const REMOTE_MISSING = '远端未找到 Codex 程序。请在远端登录 shell 中安装 Codex，并确认 type -P codex 能找到它。';
const START_FAILED = 'Codex app-server 连接失败，请重试。';
const MISSING_RESUME = '没有找到可恢复的 Codex 会话，请使用 codex 开始新会话。';

function endedMessage({ exitCode, signal, lastError }) {
  const how = signal ? `Codex 被系统终止了（信号 ${signal}）` : `Codex 启动后退出了（退出码 ${exitCode}）`;
  return lastError ? `${how}，最后的报错：${lastError}` : `${how}，请重试。`;
}

// Keep the stage and internal codes in detail out of the owner's message.
function startupMessage(error, spec) {
  const reason = error.code || error.message;
  let message = START_FAILED;
  // The runtime knows which sandbox it asked for and which sandbox it received.
  if (reason === 'sandbox_mismatch') message = error.message;
  else if (reason === 'ssh_auth_cancelled') message = '已取消 SSH 连接。';
  else if (['codex_cli_required', 'ENOENT'].includes(reason)) message = spec.kind === 'ssh' ? REMOTE_MISSING : '未找到 Codex 程序，请在设置中安装。';
  else if (reason === 'unsupported_codex_version') message = 'Codex 版本过低，请升级后重试。';
  else if (error.category === 'auth') message = '请先登录 Codex。';
  else if (error.category === 'unsupported') message = '当前版本的 Codex 不支持所需功能，请升级后重试。';
  else if (error.ended) return endedMessage(error.ended);
  else if (reason === 'rpc_timeout' && Number.isFinite(error.waitedMs)) message = `Codex 等了 ${Math.max(1, Math.round(error.waitedMs / 1000))} 秒仍没有回应，请重试。`;
  else if (error.missingThread) message = MISSING_RESUME;
  else if (reason === 'thread_in_use') message = '该 Codex 会话正在其他终端运行。';
  const line = error.ended?.lastError || error.lastError;
  return line ? `${message} ${line}` : message;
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

// An SSH project's Codex quota: the account signed in on the server, read as a local project's is (codex-account-usage.cjs
// readCodexAccount: initialize, account/read, account/rateLimits/read, no turn) from a short-lived app-server the worker starts on
// the project's channel (this desktop-only module: account.cjs is carried to the server), at most once per CodexAccountUsage interval; a failed read keeps the last reading.
const READ_INTERVAL = 30000;
const remoteReads = new WeakMap();
function remoteCodexLimits(remote, _context, now = Date.now) {
  const { readCodexAccount } = require('../agents/codex-account-usage.cjs');
  const { createRemoteCodexProcess } = require('../ssh/codex-process.cjs');
  const { subscriptionLimits, unavailableLimits, channelReading } = require('../native-session/usage.cjs');
  return channelReading(remoteReads, remote, READ_INTERVAL, async () => {
    let missing = false;
    const account = await readCodexAccount({ executable: 'codex', timeout: 16000, stop: child => child?.stop?.().catch(() => {}),
      launch: () => {
        const child = createRemoteCodexProcess(remote);
        child.opened.catch(error => { missing = error?.code === 'codex_cli_required'; });
        return child;
      } });
    if (missing) return unavailableLimits('codex-ssh-account', '服务器上没有安装 Codex，读不到它的额度。');
    if (account.connection?.kind === 'none') return unavailableLimits('codex-ssh-account', '服务器上的 Codex 没有登录，登录后才能看到额度。');
    const limits = subscriptionLimits(account, 'codex-ssh-account', 2 * READ_INTERVAL, now());
    return limits?.state === 'ready' ? limits : null;
  }, now);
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
  // A message sent while a turn runs is steered into that turn (turn/steer with its id), so its `delivered` receipt says that
  // turn took it (lead-runs.cjs trackLeadTurn). Claude's `delivered` only says it was written: the CLI may keep it for its next turn.
  steersTurn: true,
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
  remoteQuotaUnavailable: '暂时无法读取远端 Codex 的额度。',
  remoteLimits: remoteCodexLimits,
  restoreWithoutNative: 'Codex 原生模式连接失败，请重试。',
  readNativeConnection,
  terminalConnection,
};

module.exports = { native, nativePolicy };
