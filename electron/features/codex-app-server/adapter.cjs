const { startupMessage, REMOTE_MISSING, MISSING_RESUME } = require('./compatibility.cjs');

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

// An SSH project's Codex quota: the account signed in on the server, read through the pane's live SSH session when there is
// one (`live`, avoiding a second app-server that would collide with the worker's 1-process limit), or otherwise from a
// short-lived app-server on the project's channel (this desktop-only module: account.cjs is carried to the server), at most
// once per CodexAccountUsage interval; a failed read keeps the last reading.
const READ_INTERVAL = 30000;
const remoteReads = new WeakMap();
function remoteCodexLimits(remote, { live = null } = {}, now = Date.now) {
  const { readCodexAccount } = require('../agents/codex-account-usage.cjs');
  const { createRemoteCodexProcess } = require('../ssh/codex-process.cjs');
  const { subscriptionLimits, unavailableLimits, channelReading } = require('../native-session/usage.cjs');
  return channelReading(remoteReads, remote, READ_INTERVAL, async () => {
    if (live) {
      const reply = await Promise.resolve().then(live).catch(() => null);
      if (reply?.account?.kind === 'none') return unavailableLimits('codex-ssh-account', '服务器上的 Codex 没有登录，登录后才能看到额度。');
      if (reply?.limits) {
        const scopeId = reply.account?.scopeId ? `codex-ssh-account:${reply.account.scopeId}` : 'codex-ssh-account';
        const limits = { ...reply.limits, scopeId, accountScopeId: reply.account?.scopeId || null,
          billingRoute: reply.account?.kind === 'api' ? 'api' : 'subscription' };
        return limits.state === 'ready' || limits.notice ? limits : null;
      }
      return null;
    }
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
