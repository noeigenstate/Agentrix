const fs = require('node:fs');
const { sameDirectory } = require('../../session-files.cjs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');
const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const { retainAccount, parseCreditsSnapshot, hasAvailableCredits, RATE_LIMIT_REACHED_TYPES } = require('./usage-observation.cjs');
const { agentEnvironment } = require('../agent-projection/env.cjs');
const { ownPid } = require('../../shared/own-child.cjs');

// Codex 0.163's generated GetAccountRateLimitsResponse/Params contract. This is an
// owned stdio clients, never the person's PTY. Polls only read; the separate
// consumeCodexResetCredit path is admitted only after an owner hits a limit.
const MAX_OUTPUT = 256 * 1024;
const unavailable = reason => ({ resets: null, resetQuery: { state: 'unavailable', reason } });
const loading = () => ({ resets: null, resetQuery: { state: 'loading' } });
const fingerprintKey = randomBytes(32);
const SCOPE_ENVIRONMENT = new Set(['HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'PROGRAMDATA', 'PATH', 'PATHEXT',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']);
const accountVariable = name => /^(?:OPENAI|CHATGPT|AZURE_OPENAI|CODEX)_/.test(name);
const accountOverride = name => /^(?:OPENAI|CHATGPT|AZURE_OPENAI)_/.test(name)
  || name !== 'CODEX_HOME' && /^CODEX_.*(?:AUTH|TOKEN|KEY|PROVIDER|PROFILE|CONFIG|URL|ENDPOINT|GATEWAY|HOME|MANAGED)/.test(name);
const environmentValue = (env, name) => process.platform === 'win32'
  ? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1] : env[name];

function environmentFingerprint(env) {
  // Stable across terminal copies, including account overrides and executable/config
  // locations. Only the digest enters the cache key; no credential value is logged.
  const values = Object.entries(env).filter(([key]) => SCOPE_ENVIRONMENT.has(key.toUpperCase()) || accountVariable(key.toUpperCase()))
    .map(([key, value]) => [process.platform === 'win32' ? key.toUpperCase() : key, value])
    .sort(([a], [b]) => a.localeCompare(b));
  return createHmac('sha256', fingerprintKey).update(JSON.stringify(values)).digest('hex');
}

// Opaque name for account/read; main sets the userData key and shares it only with local dispatch helpers.
let currentAccountKey = randomBytes(32).toString('hex');
const setAccountKey = key => { if (typeof key === 'string' && /^[a-f\d]{64}$/.test(key)) currentAccountKey = key; };
const accountScopeId = (account, key = currentAccountKey) => createHmac('sha256', Buffer.from(key, 'hex'))
  .update(JSON.stringify([account?.type, account?.id, account?.accountId, account?.email])).digest('hex');

function extractCodexCreditFields(result) {
  const buckets = [result?.rateLimitsByLimitId?.codex, result?.rateLimits, ...Object.values(result?.rateLimitsByLimitId || {})]
    .filter(value => value && typeof value === 'object');
  const firstWith = key => buckets.find(bucket => Object.hasOwn(bucket, key));
  const out = {};
  const creditBucket = firstWith('credits');
  if (creditBucket) {
    const parsed = parseCreditsSnapshot(creditBucket.credits);
    if (parsed !== undefined) out.credits = parsed;
  }
  const spendBucket = firstWith('spendControlReached');
  if (spendBucket) out.spendControlReached = typeof spendBucket.spendControlReached === 'boolean' ? spendBucket.spendControlReached : null;
  const reachedBucket = firstWith('rateLimitReachedType');
  if (reachedBucket) {
    const type = reachedBucket.rateLimitReachedType;
    out.rateLimitReachedType = type === null ? null : RATE_LIMIT_REACHED_TYPES.has(type) ? type : null;
  }
  return out;
}

function accountResult(result, at = Date.now()) {
  const left = result?.rateLimitResetCredits?.availableCount;
  // JSON's integer representation must be safe before crossing Electron IPC.
  if (left != null && (!Number.isSafeInteger(left) || left < 0)) throw new Error('invalid-count');
  // A window the server leaves null is one the plan does not have; one without a readable value keeps percent null.
  const bucket = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  const windows = [bucket?.primary, bucket?.secondary].filter(value => value && typeof value === 'object')
    .map(value => ({ minutes: value.windowDurationMins ?? null, percent: Number.isFinite(value.usedPercent) ? value.usedPercent : null,
      resetsAt: Number.isFinite(value.resetsAt) ? value.resetsAt * 1000 : null }));
  const limits = windows.some(value => value.percent !== null) ? windows : [];
  const creditFields = extractCodexCreditFields(result);
  const evidence = { atLimit: usageAtLimit(result), ordinaryUsageAllowed: typeof result?.ordinaryUsageAllowed === 'boolean' ? result.ordinaryUsageAllowed : null, ...creditFields };
  if (left == null) return { ...unavailable('unsupported'), ...(limits.length ? { limits, at, source: 'Codex' } : {}), ...evidence };
  return { resets: { left, total: null }, limits, at, source: 'Codex', resetQuery: { state: 'ready', at }, ...evidence };
}

function usageAtLimit(value) {
  if (value?.ordinaryUsageAllowed === true) return false;
  const buckets = Object.values(Object.keys(value?.rateLimitsByLimitId || {}).length ? value.rateLimitsByLimitId : value?.rateLimits ? { codex: value.rateLimits } : {});
  return buckets.some(bucket => ['rate_limit_reached', 'workspace_owner_usage_limit_reached', 'workspace_member_usage_limit_reached'].includes(bucket?.rateLimitReachedType)
    || value?.ordinaryUsageAllowed === false && [bucket?.primary, bucket?.secondary].some(window => window?.usedPercent >= 100));
}
function limitPeriod(value) {
  const buckets = Object.values(value?.rateLimitsByLimitId || {});
  if (value?.rateLimits) buckets.push(value.rateLimits);
  return JSON.stringify(buckets.map(bucket => [bucket?.limitId || 'codex', bucket?.primary?.resetsAt ?? null, bucket?.secondary?.resetsAt ?? null]).sort());
}

function resetCreditMessage(result, translate = value => value) {
  if (result.status === 'redeemed') {
    const text = result.remaining === null || result.remaining === undefined
      ? translate('额度已用完，已自动使用 1 次重置，剩余次数未知。')
      : translate('额度已用完，已自动使用 1 次重置，还剩 {n} 次。', { n: result.remaining });
    return text + (result.confirmed ? '' : translate('服务端仍未确认额度恢复；不会再次消耗，请核对额度后继续。'));
  }
  if (result.status === 'uncertain') return translate('已尝试自动重置，但未能确认结果；不会再次消耗，请核对额度后继续。');
  if (result.status === 'declined') return translate('服务端未应用自动重置，请核对额度后继续。');
  return null;
}

// Which Codex a read or a reset runs when no `executable` is given: the host's codex-runtime locator, injected as
// `resolveExecutable(env)`. Without one there is none to run.
const noExecutable = async () => null;

// One explicit action, with no login, refresh, thread, turn or transport retry.
// claim() serializes accounts across project/cwd scopes before any consume RPC.
async function consumeCodexResetCredit({ env = process.env, cwd, codexHome, executable, resolveExecutable = noExecutable, launch = spawn,
  stop = stopChild, claim, current = () => true, timeout = 8000, scopeCheck = accountConfigScope, rpcFactory, signal } = {}) {
  if (!cwd || !codexHome || !claim || !rpcFactory || !current() || await scopeCheck({ env, cwd, codexHome })) return { status: 'ineligible' };
  const file = executable || await resolveExecutable(env);
  if (!file || !current()) return { status: 'unavailable' };
  let child, rpc, attempted = false, outcome = null, idempotencyKey;
  const abort = () => { rpc?.close(); stop(child); };
  if (signal?.aborted) return { status: 'ineligible' };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    child = launch(file, ['app-server', '--listen', 'stdio://'], { cwd, env: agentEnvironment(env, { CODEX_HOME: codexHome }), windowsHide: true,
      shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    rpc = rpcFactory(child, { timeout, onNotification() {}, onRequest() {}, onDisconnect() {} });
    child.stderr?.on('data', () => {});
    await rpc.request('initialize', { clientInfo: { name: 'agentrix_usage', title: 'Agentrix usage', version: '1' },
      capabilities: { experimentalApi: true, requestAttestation: false, explicitGatewayOauth: true } });
    rpc.notify('initialized');
    const account = await rpc.request('account/read', { refreshToken: false });
    if (!['chatgpt', 'chatgptAuthTokens'].includes(account?.account?.type)) return { status: 'ineligible' };
    const before = await rpc.request('account/rateLimits/read', { excludeResetCreditDetails: false });
    const count = before?.rateLimitResetCredits?.availableCount;
    if (!current() || !usageAtLimit(before) || !Number.isSafeInteger(count) || count <= 0) return { status: 'unavailable' };
    // Without a backend account identity, two homes cannot be proved distinct.
    if (typeof before.accountId !== 'string' || !before.accountId) return { status: 'unavailable' };
    idempotencyKey = claim(before.accountId, before);
    if (!idempotencyKey) return { status: 'cooldown' };
    const rows = before.rateLimitResetCredits.credits;
    const selected = (Array.isArray(rows) ? rows : []).filter(row => row?.status === 'available' && typeof row.id === 'string'
      && (row.expiresAt === null || Number.isSafeInteger(row.expiresAt) && row.expiresAt * 1000 > Date.now()))
      .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity))[0];
    if (!current()) return { status: 'ineligible' };
    attempted = true;
    const response = await rpc.request('account/rateLimitResetCredit/consume', { idempotencyKey, ...(selected ? { creditId: selected.id } : {}) });
    outcome = response?.outcome;
    if (!['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed'].includes(outcome)) throw new Error('invalid-reset-response');
    const after = await rpc.request('account/rateLimits/read', { excludeResetCreditDetails: true });
    const remaining = after?.rateLimitResetCredits?.availableCount;
    return { status: outcome === 'reset' || outcome === 'alreadyRedeemed' ? 'redeemed' : 'declined', outcome, idempotencyKey,
      confirmed: after.accountId === before.accountId && after.ordinaryUsageAllowed === true,
      remaining: after.accountId === before.accountId && Number.isSafeInteger(remaining) && remaining >= 0 ? remaining : null,
      limits: after.accountId === before.accountId ? after : null };
  } catch {
    return { status: ['reset', 'alreadyRedeemed'].includes(outcome) ? 'redeemed' : attempted ? 'uncertain' : 'unavailable', outcome, idempotencyKey };
  } finally { signal?.removeEventListener('abort', abort); rpc?.close(); await stop(child); }
}

// Only our own pid/tree. Never enumerate or signal any running Codex sessions. Windows finds the tree only through the
// live server, which leaves on end of input, so its input is never ended first. Settles once the server has exited and
// taskkill has finished, or after 3 s: the next read of this home starts after the last one's processes have gone.
function stopChild(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return Promise.resolve();
  const pid = ownPid(child);
  return new Promise(resolve => {
    let gone = false, treeStopped = !(process.platform === 'win32' && pid);
    const finish = () => { clearTimeout(timer); child.removeListener('exit', exited); resolve(); };
    const settle = () => { if (gone && treeStopped) finish(); };
    const exited = () => { gone = true; settle(); };
    const timer = setTimeout(finish, 3000); timer.unref?.();
    child.once('exit', exited);
    if (!treeStopped) {
      execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/taskkill.exe'), ['/pid', String(pid), '/t', '/f'], { windowsHide: true, timeout: 2000 }, () => {
        try { if (child.exitCode == null && child.signalCode == null) child.kill('SIGKILL'); } catch { }
        treeStopped = true; settle();
      });
      return;
    }
    if (pid) try { process.kill(-pid, 'SIGKILL'); return; } catch { }
    try { child.kill('SIGKILL'); } catch { }
  });
}

function readCodexAccount({ env = process.env, cwd, codexHome, signal, timeout = 8000,
  executable, resolveExecutable = noExecutable, launch = spawn, stop = stopChild } = {}) {
  return new Promise(resolve => {
    let child, timer, limitsReadAt, connection, done = false, pending = '', bytes = 0, stage = 1;
    const finish = value => {
      if (done) return;
      done = true; clearTimeout(timer); signal?.removeEventListener('abort', abort);
      child?.stdout?.removeListener('data', read);
      void Promise.resolve(stop(child)).catch(() => {}).then(() => resolve(value));
    };
    const fail = reason => finish({ resets: null, resetQuery: { state: 'error', reason },
      connection: connection || { kind: 'unknown', active: false, source: 'codex-account-usage account/read', observedAt: null } });
    const abort = () => fail('cancelled');
    const write = value => { try { child.stdin.write(JSON.stringify(value) + '\n'); } catch { fail('query'); } };
    const read = data => {
      bytes += Buffer.byteLength(data);
      if (bytes > MAX_OUTPUT) { fail('query'); return; }
      pending += data;
      let end;
      while (!done && (end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end).trim(); pending = pending.slice(end + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { fail('query'); return; }
        if (!message || typeof message !== 'object') { fail('query'); return; }
        // Notifications may be interleaved. Never answer a server request that
        // could ask for auth or an action; this connection only reads usage.
        if (message.id !== stage || message.method) continue;
        if (message.error) { if (message.error.code === -32601) finish({ ...unavailable('version'), ...(connection ? { connection } : {}) }); else fail('query'); return; }
        if (!Object.hasOwn(message, 'result')) continue;
        if (stage === 1) {
          stage = 2;
          write({ method: 'initialized' });
          write({ id: 2, method: 'account/read', params: { refreshToken: false } });
        } else if (stage === 2) {
          const account = message.result?.account;
          connection = { kind: account === null ? 'none' : ['apiKey', 'amazonBedrock', 'gcp'].includes(account?.type) ? 'api'
            : ['chatgpt', 'chatgptAuthTokens'].includes(account?.type) ? 'subscription' : 'unknown',
          active: false, source: 'codex-account-usage account/read', observedAt: null };
          if (connection.kind !== 'unknown') {
            connection.observedAt = Date.now();
            connection.scopeId = accountScopeId(account);
          }
          // API accounts have no subscription windows. An absent account is not logged in.
          if (connection.kind === 'none' || connection.kind === 'api') {
            finish({ ...unavailable('unsupported'), connection }); return;
          }
          stage = 3;
          // A reply delayed in transit must not supersede a rollout written after this read began.
          limitsReadAt = Date.now();
          write({ id: 3, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } });
        } else {
          try { finish({ ...accountResult(message.result, limitsReadAt), connection }); } catch { fail('query'); }
        }
      }
    };
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => fail('timeout'), timeout);
    timer.unref?.();
    const start = file => {
      if (done) return;
      if (!file) { finish(unavailable('missing')); return; }
      try {
        child = launch(file, ['app-server', '--listen', 'stdio://'], {
          cwd, env: agentEnvironment(env, { CODEX_HOME: codexHome || environmentValue(env, 'CODEX_HOME') || path.join(os.homedir(), '.codex') }),
          windowsHide: true, shell: false, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
        });
        child.stdout.setEncoding('utf8'); child.stdout.on('data', read);
        // Drain but never retain/log diagnostics (they may contain account data).
        child.stderr?.on('data', data => { bytes += data.length; if (bytes > MAX_OUTPUT) fail('query'); });
        child.stdin.on('error', () => fail('query'));
        child.once('error', () => fail('query'));
        child.once('exit', () => { if (!done) fail('query'); });
        child.once('close', () => { if (!done) fail('query'); });
        write({ id: 1, method: 'initialize', params: {
          clientInfo: { name: 'agentrix_usage', title: 'Agentrix usage', version: '1' },
          capabilities: { experimentalApi: true, requestAttestation: false, explicitGatewayOauth: true },
        } });
      } catch { fail('query'); }
    };
    if (executable) start(executable);
    else void resolveExecutable(env).then(start, () => fail('query'));
  });
}

// Scope only to the actual reported home + inherited account environment + cwd
// (Codex resolves project config there). No credential files or account IDs read.
function scopePathKey(value, platform = process.platform) {
  if (platform !== 'win32') return path.posix.resolve(value);
  // Codex can write Win32 extended paths while the shell reports DOS/UNC paths.
  const normal = value.replace(/\//g, '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '');
  return path.win32.resolve(normal).toLowerCase();
}

function usageScope({ codexHome, cwd, recordedCwd, env = process.env, provider, remote, accountLaunch } = {}) {
  if (remote) return { reason: 'remote' };
  const opening = accountLaunch === 'project-open-v1';
  if (!provider && !opening) return { reason: 'scope' };
  if (provider && provider !== 'openai') return { reason: 'provider' };
  if (!opening && accountLaunch !== 'model-only-v1') return { reason: 'scope' };
  const directory = path.resolve(cwd || process.cwd());
  if (recordedCwd === null || recordedCwd && !sameDirectory(recordedCwd, directory)) return { reason: 'scope' };
  const userHome = environmentValue(env, process.platform === 'win32' ? 'USERPROFILE' : 'HOME') || os.homedir();
  const home = path.resolve(directory, codexHome || environmentValue(env, 'CODEX_HOME') || path.join(userHome, '.codex'));
  // Project opens prove the default route in config preflight, not session_meta.
  // Once independently proven, both launch kinds read the same official scope.
  return { home, cwd: directory, key: JSON.stringify([scopePathKey(home), scopePathKey(directory), environmentFingerprint(env)]) };
}

// This is deliberately a conservative boundary check, not a second Codex config
// loader. The owned server loads the real config in the same home/cwd. Reject
// account endpoints, redefinitions of "openai", selected profiles and config
// syntax we cannot prove safe. Inactive custom provider definitions are fine.
function configScope(text) {
  let section = [], multiline = null, depth = 0;
  const keys = input => {
    const parts = input.match(/"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+|\./g);
    if (!parts || parts.length % 2 !== 1 || parts.some((part, i) => i % 2 ? part !== '.' : part === '.')
      || parts.join('').replace(/\s/g, '') !== input.replace(/\s/g, '')) return null;
    try { return parts.filter(part => part !== '.').map(part => part[0] === '"' ? JSON.parse(part) : part[0] === "'" ? part.slice(1, -1) : part); }
    catch { return null; }
  };
  // Indentation (and a byte order mark, which trimStart takes too) goes here, so `equal` below stays the place in the trimmed line.
  for (let line of text.trimStart().split(/\r?\n\s*/)) {
    if (multiline) { const end = line.indexOf(multiline); if (end < 0) continue; line = line.slice(end + 3); multiline = null; }
    // Strip comments only outside quoted strings. Values are never logged.
    // nested: the line goes on with an array or table a value opened above.
    const nested = depth;
    let quote, equal = -1, end = line.length;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quote) { if (c === '\\' && quote === '"') i++; else if (c === quote) quote = null; continue; }
      if (c === '#') { end = i; break; }
      if (c === '"' || c === "'") {
        const triple = c.repeat(3);
        if (!line.startsWith(triple, i)) { quote = c; continue; }
        const close = line.indexOf(triple, i + 3);
        if (close < 0) { multiline = triple; end = i; break; }
        i = close + 2;
      } else if (c === '=' && equal < 0) equal = i;
      else if ((nested || equal >= 0) && '[{]}'.includes(c) && (depth += '[{'.includes(c) ? 1 : -1) < 0) return 'scope';
    }
    if (quote) return 'scope';
    line = line.slice(0, end).trim();
    if (nested || !line) continue;
    let field;
    if (line.startsWith('[')) {
      section = keys(line.replace(/^\[\[?|\]\]?$/g, '').trim());
      if (!section) return 'scope';
      field = section;
    } else {
      // The rest of an unrelated value.
      if (equal < 0) continue;
      const parts = keys(line.slice(0, equal).trim());
      if (!parts) return 'scope';
      field = [...section, ...parts];
      if (field.length === 1 && field[0] === 'model_provider') {
        if (!/^(?:"openai"|'openai')$/.test(line.slice(equal + 1).trim())) return 'provider';
      }
    }
    if (field[0] === 'model_providers' && (field.length === 1 || field[1] === 'openai')) return 'provider';
    if (['profile', 'chatgpt_base_url', 'openai_base_url', 'auth', 'auth_keyring', 'mcp_enterprise_managed_auth'].includes(field[0])) return 'scope';
  }
  return multiline || depth ? 'scope' : null;
}

async function accountConfigScope({ codexHome, cwd, env = process.env }) {
  // Presence alone is sufficient to decline account/endpoint overrides.
  if (Object.keys(env).some(key => accountOverride(key.toUpperCase()))) return 'scope';
  const files = new Set([path.join(codexHome, 'config.toml')]);
  let directory = cwd;
  for (let depth = 0; depth < 64; depth++) {
    files.add(path.join(directory, '.codex', 'config.toml'));
    const parent = path.dirname(directory); if (parent === directory) break; directory = parent;
    if (depth === 63) return 'scope';
  }
  // Codex's system config lives here on Unix. On Windows it uses ProgramData.
  const system = process.platform === 'win32' ? path.join(environmentValue(env, 'PROGRAMDATA') || 'C:\\ProgramData', 'OpenAI', 'Codex') : '/etc/codex';
  files.add(path.join(system, 'config.toml'));
  // Managed routing may remap credential sources. Its presence is enough to
  // decline; do not read that configuration or any credential store.
  for (const filename of [path.join(system, 'managed_config.toml'), path.join(system, 'requirements.toml'),
    path.join(codexHome, 'managed_config.toml')]) {
    try { await fs.promises.stat(filename); return 'scope'; }
    catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) return 'scope'; }
  }
  for (const filename of files) {
    let file;
    try {
      file = await fs.promises.open(filename, 'r');
      const bytes = Buffer.alloc(MAX_OUTPUT + 1); let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
        if (!bytesRead) break; length += bytesRead;
      }
      if (length > MAX_OUTPUT) return 'scope';
      const reason = configScope(bytes.subarray(0, length).toString('utf8'));
      if (reason) return reason;
    } catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) return 'scope'; }
    finally { await file?.close(); }
  }
  return null;
}

async function readRuntimeAttempt(binding, signal, timeoutMs) {
  if (signal.aborted) return null;
  const attempt = new AbortController(), stop = () => attempt.abort();
  signal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, timeoutMs); timer.unref?.();
  binding.abort = attempt;
  const aborted = new Promise((_, rej) => attempt.signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true }));
  aborted.catch(() => {});
  const run = fn => Promise.race([Promise.resolve().then(() => fn({ signal: attempt.signal })), aborted]);
  try {
    const account = binding.readAccount ? await run(binding.readAccount) : null;
    if (attempt.signal.aborted) return null;
    if (['none', 'api'].includes(account?.kind)) return { signedOut: account };
    const limits = await run(binding.read);
    if (attempt.signal.aborted || !limits || typeof limits !== 'object') return null;
    const conn = limits.connection ?? limits.account ?? (account?.kind && account.kind !== 'unknown' ? account : null);
    if (limits.account === null || ['none', 'api'].includes(conn?.kind) || ['none', 'api'].includes(limits.billingRoute)) {
      return conn?.kind ? { signedOut: conn } : null;
    }
    const buckets = limits.limitsById || {}, bucket = buckets.codex ?? Object.values(buckets)[0] ?? {};
    const rateLimits = Object.fromEntries(['primary', 'secondary'].map(k => [k, bucket[k]
      ? { ...bucket[k], resetsAt: bucket[k].resetsAtMs == null ? null : bucket[k].resetsAtMs / 1000 } : null]));
    for (const k of ['credits', 'spendControlReached', 'rateLimitReachedType']) if (limits[k] !== undefined) rateLimits[k] = limits[k];
    const value = accountResult({ rateLimitResetCredits: limits.resetCredits, ordinaryUsageAllowed: limits.ordinaryUsageAllowed ?? null, rateLimits }, limits.observedAtMs);
    if (value.resetQuery.state !== 'ready' && !value.limits?.length) return null;
    const connection = conn?.kind ? conn : { kind: 'subscription', active: false, source: 'codex-app-server', observedAt: value.at ?? Date.now() };
    return { value: { ...value, connection } };
  } catch { return null; }
  finally { clearTimeout(timer); signal.removeEventListener('abort', stop); if (binding.abort === attempt) binding.abort = null; }
}

// The pause between background reads while no open conversation can answer: each of those starts a whole app-server.
const STARTED_READ_INTERVAL = 300000;

class CodexAccountUsage {
  #projects = new Map();
  #projectQueue = [];
  #projectRunning = false;
  #disposed = false;

  constructor({ read = readCodexAccount, scope = accountConfigScope, interval = 30000, runtimeTimeout = 8000,
    consume = consumeCodexResetCredit, audit = () => {}, now = Date.now, resetStorage, resetClient } = {}) {
    this.read = read; this.scope = scope; this.interval = interval; this.runtimeTimeout = runtimeTimeout; this.entries = new Map(); this.runtimes = new Map();
    this.consume = consume; this.audit = audit; this.now = now; this.resetStorage = resetStorage; this.resetClient = resetClient; this.resetPending = new Map(); this.resetAborts = new Set();
  }
  claimReset(accountId, limits) {
    const saved = this.resetStorage?.read() || this.resetState;
    const state = saved && /^[\da-f]{64}$/.test(saved.salt) && saved.attempts && typeof saved.attempts === 'object'
      ? saved : { salt: randomBytes(32).toString('hex'), attempts: {} };
    const key = createHmac('sha256', state.salt).update(accountId).digest('hex'), previous = state.attempts[key];
    const period = limitPeriod(limits);
    if (previous && (this.now() < previous.until || this.now() < previous.keepUntil && (previous.frozen || previous.period === period))) return null;
    state.attempts = Object.fromEntries(Object.entries(state.attempts).filter(([, value]) => value?.keepUntil > this.now()).slice(-499));
    const times = [limits?.rateLimits, ...Object.values(limits?.rateLimitsByLimitId || {})].flatMap(bucket => [bucket?.primary?.resetsAt, bucket?.secondary?.resetsAt])
      .filter(time => Number.isSafeInteger(time) && time * 1000 > this.now()).map(time => time * 1000);
    const attempt = { key: randomUUID(), period, frozen: true, until: this.now() + 30 * 60000, keepUntil: Math.max(this.now() + 30 * 60000, ...times, times.length ? 0 : this.now() + 86400000) };
    state.attempts[key] = attempt;
    // Persist before sending: a crash or app restart must not spend a second credit.
    this.resetStorage?.write(state); this.resetState = state;
    return attempt.key;
  }
  async resetAtLimit(options, { enabled = true, atLimit = false, current = () => true } = {}) {
    const isCurrent = () => !this.#disposed && current();
    if (!enabled || !atLimit || options.owner !== 'gui' || options.remote || !isCurrent()) return { status: 'ineligible' };
    const scope = this.scopeFor(options);
    if (scope.reason || await this.scope({ ...options, codexHome: scope.home, cwd: scope.cwd }) || !isCurrent()) return { status: 'ineligible' };
    const pending = this.resetPending.get(scope.key);
    if (pending?.current()) return pending.task;
    const abort = new AbortController(); this.resetAborts.add(abort);
    const active = { current: isCurrent, task: null };
    active.task = this.consume({ ...this.resetClient, ...options, cwd: scope.cwd, codexHome: scope.home, signal: abort.signal, current: isCurrent,
      claim: (accountId, limits) => this.claimReset(accountId, limits),
    }).catch(() => ({ status: 'unavailable' })).then(result => {
      // IDs, paths and backend bodies never enter the local audit or UI.
      if (result.idempotencyKey) {
        try {
          const state = this.resetStorage?.read() || this.resetState;
          const attempt = Object.values(state?.attempts || {}).find(value => value.key === result.idempotencyKey);
          if (attempt) { attempt.frozen = !result.confirmed; this.resetStorage?.write(state); this.resetState = state; }
          this.audit({ at: this.now(), status: result.status, outcome: result.outcome || null, remaining: result.remaining ?? null, idempotencyKey: result.idempotencyKey });
        } catch { result.auditFailed = true; }
      }
      if (result.limits && isCurrent()) {
        const value = accountResult(result.limits, this.now());
        const entry = this.entries.get(scope.key);
        if (entry) { entry.nextReadAt = this.now() + this.interval; this.#publish(entry, value); }
      }
      return result;
    }).finally(() => {
      if (this.resetPending.get(scope.key) === active) this.resetPending.delete(scope.key);
      this.resetAborts.delete(abort);
    });
    this.resetPending.set(scope.key, active); return active.task;
  }
  // The verified scope is the same one used by the terminal reader. Attaching a transport never broadens it.
  attachRuntime(options, runtime) {
    const scope = this.scopeFor(options);
    if (scope.reason) return { dispose() {} };
    // The newest conversation started with the current sign-in. Once it leaves, an older one may still hold another
    // account, so none of them answers again (`silent`); a new conversation does.
    const binding = { read: runtime.readLimits, readAccount: typeof runtime.readAccount === 'function' ? runtime.readAccount : null, runtime, abort: null };
    let group = this.runtimes.get(scope.key);
    if (!group) this.runtimes.set(scope.key, group = new Set());
    group.add(binding);
    const entry = this.entries.get(scope.key);
    if (entry?.timer && entry.unanswerable) this.schedule(entry, entry.nextReadAt);
    return { dispose: () => {
      const newest = [...group].at(-1) === binding;
      group.delete(binding);
      if (newest) for (const older of group) older.silent = true;
      if (!group.size && this.runtimes.get(scope.key) === group) this.runtimes.delete(scope.key);
      binding.abort?.abort();
    } };
  }
  openProject(id, options) {
    if (this.#disposed) return Promise.resolve(null);
    const existing = this.#projects.get(id);
    if (existing) return existing.done;
    options = { ...options, accountLaunch: 'project-open-v1' };
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const project = { id, options, key: usageScope(options).key, done, finish };
    this.#projects.set(id, project); this.#projectQueue.push(project);
    void this.#drainProjects();
    return done;
  }
  closeProject(id) {
    const project = this.#projects.get(id);
    if (!project) return;
    this.#projects.delete(id); project.subscription?.dispose(); project.finish(null);
  }
  async #drainProjects() {
    if (this.#projectRunning) return;
    this.#projectRunning = true;
    try {
      while (this.#projectQueue.length && !this.#disposed) {
        const project = this.#projectQueue.shift();
        if (this.#projects.get(project.id) !== project) continue;
        project.subscription = this.#subscribe(project.options, value => {
          if (value.resetQuery.state !== 'loading') project.finish(value);
        }, true);
        const entry = this.entries.get(project.subscription.key);
        await project.done;
        // Even a closed project's cancelled reader must settle before another
        // background check starts. A slow abort must not create a startup burst.
        await entry?.readPromise;
      }
    } finally { this.#projectRunning = false; }
  }
  scopeFor(options) {
    // Only the project's own preflight can bridge the gap before session_meta.
    // Missing metadata that was actually reported must remain unproven.
    if (!options.scopeReported && options.accountLaunch === 'model-only-v1') {
      const opening = { ...options, recordedCwd: undefined, accountLaunch: 'project-open-v1' };
      const scope = usageScope(opening), check = this.#projects.get(options.projectId);
      if (check?.key && check.key === scope.key) return { ...scope, options: opening };
    }
    return { ...usageScope(options), options };
  }
  watch(options, changed) {
    return this.#subscribe(options, changed, false);
  }
  peek(options) {
    return this.entries.get(this.scopeFor(options).key)?.retained ?? null;
  }
  #subscribe(options, changed, projectCheck) {
    const scope = this.scopeFor(options); options = scope.options;
    if (scope.reason) { changed(unavailable(scope.reason)); return { dispose() {}, refresh() {}, output() {} }; }
    // A quick rebind must retain the old read and throttle, even after its last listener leaves.
    for (const [key, entry] of this.entries) if (!entry.retainCache && !entry.listeners.size && !entry.checks.size && !entry.pending &&
      Date.now() >= Math.max((entry.lastReadAt ?? entry.lastAttemptAt ?? 0) + 5000, entry.retryAt || 0)) this.entries.delete(key);
    let entry = this.entries.get(scope.key);
    if (!entry) {
      entry = { options: { ...options, codexHome: scope.home, cwd: scope.cwd }, listeners: new Map(), checks: new Map(), waitingChecks: new Set(), failures: 0, generation: 0 };
      this.entries.set(scope.key, entry);
    }
    // Every watcher keeps the last dated observation through loading and failed reads. A session's watcher keeps only
    // what it was given, so an expired answer never shows in a new session; the pane's focused reads (retainCache)
    // live for one read each and share the entry's, which outlives them. Listeners map to which of the two they take.
    const listeners = projectCheck ? entry.checks : entry.listeners, retain = options.retainCache === true;
    let seen;
    const deliver = retain ? changed : value => changed(seen = retainAccount(seen, value));
    entry.retainCache ||= retain;
    listeners.set(deliver, retain);
    // An expired value is not replayed: the refresh below answers, so a read past the interval is that refresh.
    // A read that was cut short leaves its loading value behind: that is no answer, however recent the last one was.
    const reading = entry.value?.resetQuery.state === 'loading';
    const fresh = entry.value && !reading && Date.now() < entry.nextReadAt;
    if (projectCheck && !fresh) entry.waitingChecks.add(deliver);
    if (fresh) deliver(retain ? entry.retained : entry.value);
    else if (entry.pending || reading) deliver(retain ? retainAccount(entry.retained, loading()) : loading());
    if (!entry.pending) {
      if (fresh) {
        if (!projectCheck && !entry.timer) this.schedule(entry, entry.nextReadAt);
      } else this.refresh(entry);
    }
    let tail = '';
    return {
      key: scope.key,
      refresh: (maxAge = 0) => this.refresh(entry, true, maxAge),
      // A success printed by the actual CLI invalidates any pre-reset read. No
      // query ever writes into its PTY, submits a prompt or initiates a reset.
      output: data => {
        tail = (tail + data).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').slice(-4096);
        const success = /Usage reset\.\s+You have \d+\b[^.]*?\bleft\.?/i.exec(tail);
        if (success) {
          tail = tail.slice(success.index + success[0].length);
          if (entry.pending) { entry.invalidated = true; entry.abort?.abort(); }
          this.refresh(entry, true);
        }
      },
      dispose: () => {
        listeners.delete(deliver);
        entry.waitingChecks.delete(deliver);
        if (entry.listeners.size) return;
        entry.queued = false;
        if (!entry.waitingChecks.size) { clearTimeout(entry.timer); entry.timer = null; }
        if (entry.checks.size) return;
        if (!entry.retainCache) entry.value = entry.retained = null;
        if (entry.pending) { entry.invalidated = true; entry.abort?.abort(); }
      },
    };
  }
  // A removed project's scope is no longer retained: once idle it is dropped like any other.
  releaseCache(key) {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.retainCache = false;
    if (!entry.listeners.size && !entry.checks.size) {
      entry.value = entry.retained = null;
      if (!entry.pending && Date.now() >= Math.max((entry.lastReadAt ?? entry.lastAttemptAt ?? 0) + 5000, entry.retryAt || 0)) {
        this.entries.delete(key);
      }
    }
  }
  #publish(entry, value) {
    // Only a settled read becomes the entry's retained observation: an aborted one must not leave it loading.
    const retained = retainAccount(entry.retained, value);
    if (value.resetQuery.state !== 'loading') { entry.retained = retained; entry.waitingChecks.clear(); }
    entry.value = value;
    for (const [deliver, retain] of [...entry.listeners, ...entry.checks]) deliver(retain ? retained : value);
  }
  schedule(entry, at) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.refresh(entry), Math.max(0, at - Date.now())); entry.timer.unref?.();
  }
  refresh(entry, force = false, maxAge = 0) {
    if (!entry.listeners.size && !entry.checks.size) return;
    const now = Date.now(), lastRead = entry.lastReadAt ?? entry.lastAttemptAt;
    if (maxAge && lastRead != null && now - lastRead <= maxAge) return;
    if (entry.pending) { if (force) entry.queued = true; return; }
    const earliest = Math.max(lastRead == null ? 0 : lastRead + 5000, entry.retryAt || 0);
    if (now < earliest) { this.schedule(entry, earliest); return; }
    clearTimeout(entry.timer); entry.timer = null;
    const generation = ++entry.generation;
    const abort = entry.abort = new AbortController();
    entry.pending = true; entry.queued = entry.unanswerable = false; entry.lastAttemptAt = now;
    this.#publish(entry, loading());
    entry.readPromise = Promise.resolve().then(async () => {
      const reason = await this.scope(entry.options);
      if (abort.signal.aborted) return null;
      if (reason) return unavailable(reason);
      entry.lastReadAt = Date.now();
      const { key } = this.scopeFor(entry.options), group = this.runtimes.get(key);
      let signedOut = null, unanswerable = !!group;
      for (const binding of group ? [...group].reverse() : []) {
        if (binding.runtime?.parked) break;
        if (!group.has(binding) || binding.silent) continue;
        const attempt = await readRuntimeAttempt(binding, abort.signal, this.runtimeTimeout);
        if (abort.signal.aborted) return null;
        if (attempt?.value) return attempt.value;
        if (attempt?.signedOut?.observedAt != null) signedOut ??= attempt.signedOut;
        // One that only failed this time is asked again at the usual pace.
        if (!attempt?.signedOut) unanswerable = false;
      }
      entry.unanswerable = unanswerable;
      const fallback = await this.read({ ...entry.options, signal: abort.signal });
      return fallback && !fallback.connection && fallback.resetQuery?.state !== 'ready' && !fallback.limits?.length && signedOut
        ? { ...fallback, connection: signedOut } : fallback;
    }).catch(() => ({ resets: null, resetQuery: { state: 'error', reason: 'query' } })).then(value => {
      if (entry.generation !== generation) return;
      entry.pending = false;
      const invalidated = entry.invalidated; entry.invalidated = false;
      if (!entry.listeners.size && !entry.checks.size) return;
      if (invalidated) { this.refresh(entry, true); return; }
      // Older accounts can report limits without the optional reset-credit counter.
      const failed = value.resetQuery.state !== 'ready' && !value.limits?.length && !['api', 'none'].includes(value.connection?.kind);
      entry.failures = failed ? entry.failures + 1 : 0;
      const delay = failed ? Math.min(300000, this.interval * 2 ** Math.min(entry.failures, 4)) : this.interval;
      entry.retryAt = failed ? Date.now() + delay : 0;
      entry.nextReadAt = Date.now() + delay;
      this.#publish(entry, value);
      if (entry.queued) this.refresh(entry, true);
      else if (entry.listeners.size) this.schedule(entry, entry.unanswerable ? Date.now() + Math.max(delay, STARTED_READ_INTERVAL) : entry.nextReadAt);
    });
  }
  dispose() {
    this.#disposed = true;
    for (const abort of this.resetAborts) abort.abort(); this.resetAborts.clear();
    for (const project of this.#projects.values()) project.finish(null);
    this.#projects.clear(); this.#projectQueue.length = 0;
    for (const entry of this.entries.values()) {
      entry.listeners.clear(); entry.checks.clear(); entry.waitingChecks.clear();
      ++entry.generation; clearTimeout(entry.timer); entry.abort?.abort();
    }
    this.entries.clear(); this.runtimes.clear();
  }
}

module.exports = {
  CodexAccountUsage, readCodexAccount, accountScopeId, setAccountKey, consumeCodexResetCredit, usageAtLimit,
  resetCreditMessage, accountResult, usageScope, configScope, accountConfigScope, scopePathKey,
  extractCodexCreditFields, parseCreditsSnapshot, hasAvailableCredits,
  get accountKey() { return currentAccountKey; },
};
