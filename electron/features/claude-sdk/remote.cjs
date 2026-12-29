const { REQUIRED } = require('../claude-runtime/locator.cjs');
const { historyTitle } = require('./history.cjs');

// What an SSH project's session says when the server's own Claude Code cannot run it; any other failure says its own words.
const FAILURES = {
  claude_cli_required: '远端未找到 Claude Code。请在远端登录 shell 中安装并登录 Claude Code，确认 type -P claude 能找到它。',
  claude_cli_outdated: '远端 Claude Code 版本过低，请在远端升级 Claude Code 后重试。',
  ssh_worker_outdated: '服务器上的 Kapelo 组件版本过旧，请重新连接 SSH 后再试。',
  ssh_disconnected: 'SSH 连接已断开，请重新连接。',
};

// An SSH project's session runs the server's own Claude Code over the project's channel: found on the server's login PATH and
// checked against the version Agentrix needs, in the server's folder, with the server's startup note and role tools. Its
// sign-in stays on the server. The answer's `spawn(options)` starts one CLI process there (the Agent SDK's spawn seam), and
// `root` says whether it runs as root there, `version` is the version the check read (null when it named none) and `release` that
// the check saw it printed as a plain release, with no prerelease or build suffix (false when the check does not say).
async function openRemote(spec, launchRemote, signal) {
  const launched = await launchRemote(spec, { signal });
  try {
    const answer = await check(launched.connection, signal);
    launched.root = answer?.root === true;
    launched.version = typeof answer?.version === 'string' ? answer.version : null;
    launched.release = answer?.release === true;
  } catch (error) { try { launched.connection.close()?.catch?.(() => {}); } catch { } throw error; }
  // The lead's mode is the pane's as its channel last applied it (ssh/routing.cjs), as a local lead's is its bootstrap sidecar's.
  Object.assign(spec, { cwd: launched.cwd, context: launched.context || '', roleServer: launched.roleServer,
    sessionMode: () => launched.connection.appliedRouting?.conductor === true ? 'conductor' : 'native' });
  return launched;
}

const check = (connection, signal) => connection.request('claude-check', { minimumVersion: REQUIRED }, { signal, timeout: 30000,
  timeoutMessage: '远端检查 Claude Code 超时，请重试。' });
// Whether the server's Claude Code can run there (the seat picker of an SSH project asks): a server without one, or with one too
// old, gives its sentence.
async function checkRemote(connection, signal) {
  try { await check(connection, signal); }
  catch (error) { throw remoteFailure(error); }
}

// The server's transcript of one saved conversation: its JSONL `entries`; null when the server has none. The worker hands it over a
// page at a time and reads only its newest part, whose first line may be cut and is left out; `skipped` counts the bytes before it.
async function remoteTranscript(connection, sessionId, signal) {
  const pages = [];
  let offset = 0, page;
  try {
    do {
      page = await connection.request('claude-transcript', { sessionId, offset }, { signal, timeout: 30000,
        timeoutMessage: '读取远端 Claude Code 对话记录超时，请重试。' });
      pages.push(Buffer.from(page.data, 'base64'));
      offset += pages.at(-1).length;
    } while (pages.at(-1).length && offset < page.size);
  } catch (error) {
    if (error.code === 'claude_transcript_missing') return null;
    throw error;
  }
  const lines = Buffer.concat(pages).toString('utf8').split('\n').slice(page.skipped ? 1 : 0);
  return { entries: lines.flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } }), skipped: page.skipped || 0 };
}

// A page of the server's saved conversations of the project folder, newest first, over a read-only channel of its own.
async function remoteSessions(spec, launchRemote, { signal, cursor = null } = {}) {
  let connection;
  try {
    ({ connection } = await openRemote({ ...spec }, (target, options) => launchRemote(target, { ...options, readOnly: true }), signal));
    const page = await connection.request('claude-history', { cursor }, { signal, timeout: 30000,
      timeoutMessage: '读取远端 Claude Code 对话记录超时，请重试。' });
    return { sessions: page.sessions.map(({ id, title, at }) => ({ id, title: historyTitle(title), at })), nextCursor: page.nextCursor };
  } catch (error) {
    throw signal?.aborted ? Object.assign(new Error('session_closed'), { code: 'session_closed' }) : remoteFailure(error);
  } finally { try { await connection?.close(); } catch { } }
}

// An SSH project's Claude plan usage: what the server's own Claude Code reads for the account signed in there (the Agent SDK's
// get_usage control request, the plan rows of the usage endpoint a local project reads; no turn and no credential leaves the
// server). The pane's live session answers when there is one (`live`); otherwise a short-lived Claude Code on the project's
// channel answers and ends. At most once per minute (claude-account-usage.cjs POLL_INTERVAL); a read that gives nothing keeps the
// last reading. A reply without the plan rows in the expected shape gives nothing: the session's own rate-limit events then stand.
const PLAN_INTERVAL = 60000;
const planReads = new WeakMap();
function remoteClaudeLimits(remote, { live = null, loadSdk } = {}, now = Date.now) {
  const { subscriptionLimits, unavailableLimits, channelReading } = require('../native-session/usage.cjs');
  return channelReading(planReads, remote, PLAN_INTERVAL, async () => {
    let reply = live ? await live() : null;
    if (!reply && loadSdk) {
      const read = await shortPlanUsage(remote, loadSdk);
      if (read.reason) return unavailableLimits('claude-ssh-account', read.reason);
      reply = read.reply;
    }
    const account = planAccount(reply, now());
    return account && subscriptionLimits(account, 'claude-ssh-account', 2 * PLAN_INTERVAL, now());
  }, now);
}

function planAccount(reply, at) {
  const { claudeUsageResult } = require('../agents/claude-account-usage.cjs');
  const rows = reply?.rate_limits;
  if (reply?.rate_limits_available !== true || !rows || typeof rows !== 'object' || Array.isArray(rows)) return null;
  return claudeUsageResult(rows, at);
}

const PLAN_SIGNED_OUT = '服务器上的 Claude Code 没有登录，登录后才能看到额度。';
const LOGIN = /\b(?:not (?:logged|signed) in|log ?in required|please (?:run )?\/?login|authenticat)/i;
const none = value => [undefined, null, '', 'none'].includes(value);
// A Claude Code that names no credential at all, on Anthropic's own service: what a server where it was never signed in starts as.
// A key, a token, a signed-in account or another provider (Bedrock, Vertex, a gateway) names one.
const signedOut = account => !!account && none(account.apiKeySource) && none(account.tokenSource) && !account.email
  && !account.subscriptionType && [undefined, null, 'firstParty'].includes(account.apiProvider);
const PLAN_MISSING = { claude_cli_required: '服务器上没有安装 Claude Code，读不到它的额度。', claude_cli_outdated: FAILURES.claude_cli_outdated };
async function shortPlanUsage(remote, loadSdk) {
  try { await check(remote); }
  catch (error) { return { reason: PLAN_MISSING[error?.code] ?? null }; }
  const { readBillingIdentity } = require('./query.cjs');
  const { createRemoteClaudeProcess } = require('../ssh/codex-process.cjs');
  const sdk = await loadSdk(), abort = new AbortController();
  // The CLI is given no input: it answers its control requests and ends when the read is done.
  const prompt = (async function* idle() { await new Promise(resolve => abort.signal.addEventListener('abort', resolve, { once: true })); })();
  const query = sdk.query({ prompt, options: { pathToClaudeCodeExecutable: 'claude', cwd: remote.info?.cwd || '/', abortController: abort, env: {},
    settingSources: [], strictMcpConfig: true, mcpServers: {}, tools: [], spawnClaudeCodeProcess: options => createRemoteClaudeProcess(remote, options) } });
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 30000); });
  let account = null;
  try {
    await Promise.race([readBillingIdentity(query, { signal: abort.signal, timeoutMs: 25000, remote: true }), deadline]);
    account = (await query.initializationResult())?.account ?? {};
    if (typeof query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== 'function') return {};
    const reply = await Promise.race([query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), deadline]);
    return reply?.rate_limits_available !== true && signedOut(account) ? { reason: PLAN_SIGNED_OUT } : { reply };
  } catch (error) {
    return error?.code === 'claude_login_required' || signedOut(account) || LOGIN.test(error?.message) ? { reason: PLAN_SIGNED_OUT } : {};
  } finally {
    clearTimeout(timer); abort.abort();
    try { query.close(); } catch { }
  }
}

const CANCEL_ERROR_NAMES = new Set(['AbortError', 'CancelError', 'CanceledError', 'CancelledError', 'CancellationError']);
function remoteFailure(error) {
  const message = FAILURES[error?.code] || (typeof error?.message === 'string' && error.message.trim()) || 'Claude API 会话无法启动。';
  // A channel lost during the start is a failed start to the session.
  const code = error?.code === 'ssh_disconnected' ? null : error?.code;
  const failure = Object.assign(new Error(message), { code: code || 'ssh_start_failed', beforeInput: true });
  if (CANCEL_ERROR_NAMES.has(error?.name)) failure.name = error.name;
  return failure;
}

module.exports = { openRemote, checkRemote, remoteTranscript, remoteSessions, remoteFailure, remoteClaudeLimits };
