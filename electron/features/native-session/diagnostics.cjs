const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_MAX_BYTES = 512 * 1024;
const STDERR_LIMIT = 600;
const REASON_LIMIT = 300;
const DIAGNOSTICS_TIMEOUT_MS = 500;
const SECRETS = [
  [/\b(Authorization[ \t]*[:=][ \t]*(?:(?:Basic|Bearer|Token|Digest)[ \t]+)?)[^\s,;]+/gi, '$1<secret>'],
  [/\b(Basic[ \t]+)[A-Za-z0-9+/._~-]{8,}=*/g, '$1<secret>'],
  [/\b((?:x-api-key|api-key|x-auth-token)[ \t]*[:=][ \t]*)[^\s,;]+/gi, '$1<secret>'],
  [/([?&;](?:key|api[_-]?key|access[_-]?token|token|auth|sig|signature|secret|password|code)=)[^&\s#"'<>]+/gi, '$1<secret>'],
  [/\b(?:sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{16,})\b/g, '<secret>'],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<email>'],
];
const localIdentity = (() => {
  try { const { username, homedir } = os.userInfo(); return { user: username, home: homedir }; }
  catch { return { user: '', home: os.homedir() }; }
})();

const cleanLine = value => value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
const stripEscapes = value => value.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
const clip = (value, limit, fromEnd = false) => value.length <= limit ? value : fromEnd ? '…' + value.slice(1 - limit) : value.slice(0, limit - 1) + '…';

function fallbackRedact(raw, { limit = STDERR_LIMIT, hosts = [] } = {}) {
  let text = stripEscapes(String(raw ?? ''));
  for (const [pattern, replacement] of SECRETS) text = text.replace(pattern, replacement);
  if (localIdentity.home) text = text.replaceAll(localIdentity.home, '<home>').replaceAll(localIdentity.home.replace(/\\/g, '/'), '<home>');
  if (localIdentity.user && localIdentity.user.length >= 2) {
    text = text.replace(new RegExp(`\\b${localIdentity.user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), '<user>');
  }
  for (const host of hosts || []) {
    if (typeof host === 'string' && host.length >= 3) text = text.replaceAll(host, '<host>');
  }
  return clip(text.split(/\r?\n/).map(cleanLine).filter(Boolean).slice(-3).join(' / '), limit, true);
}

// A JSON-RPC peer can put arbitrary text in error.code, including the rejected request.
const diagnosticCodes = new Set([
  'auth', 'unsupported', 'unknown', 'rejected', 'cancelled', 'failed', 'history_unavailable', 'httpConnectionFailed',
  'process_exited', 'process_error', 'connection_lost', 'session_closed', 'thread_not_found', 'session_changed',
  'rpc_timeout', 'rpc_rejected', 'rpc_closed', 'probe_timeout', 'write_failed', 'capability_probe_failed',
  'unsupported_codex_version', 'unsupported_codex_capabilities', 'codex_start_failed', 'codex_auth_required', 'codex_cli_required',
  'agy_auth_required', 'agy_cli_required', 'agy_start_failed', 'claude_auth_required', 'sdk_failed', 'ssh_auth_cancelled',
  'native_cli_outdated', 'native_ready_timeout', 'cli_not_installed', 'switch_target_exited', 'switch_failed',
  'disconnected', 'closed', 'timeout', 'other', 'provider_error', 'native_unavailable', 'conversation_missing', 'invalid_thread',
  'invalid_event', 'invalid_worker_request', 'history_frame_limit', 'handoff_file_unavailable', 'image_expired', 'host_rules',
  'hook_untrusted', 'own_agents_off', 'permissions_failed', 'permissions_policy_refused', 'approval_policy_mismatch',
  'sandbox_mismatch', 'sign_in_route', 'credits_required', 'spend_limit', 'reset_continue_failed', 'switch_source_busy',
  'ssh_worker_outdated', 'agy_cli_outdated', 'agy_config_mismatch', 'agy_session_in_use',
  'ENOENT', 'EACCES', 'EPERM', 'EPIPE', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
]);
function normalizeCode(value) {
  if (value == null) return null;
  if (Number.isSafeInteger(value)) return `rpc_${value}`;
  if (typeof value === 'string' && /^rpc_-?\d{1,10}$/.test(value)) return value;
  return diagnosticCodes.has(value) ? value : 'unknown';
}

async function readRuntimeDiagnostics(runtime, error) {
  const ended = error?.ended;
  let info = null;
  const read = typeof runtime?.diagnostics === 'function' ? () => runtime.diagnostics()
    : typeof runtime?.connection?.rpc?.diagnostics === 'function' ? () => runtime.connection.rpc.diagnostics({ writeFailed: true }) : null;
  if (read) {
    let timer;
    try {
      info = await Promise.race([
        Promise.resolve().then(read),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), DIAGNOSTICS_TIMEOUT_MS); timer.unref?.(); }),
      ]);
    } catch {}
    finally { clearTimeout(timer); }
  }
  const child = runtime?.connection?.child;
  // Staged startup failures supply their own classified summary. Never fall back to the process's output.
  const lines = error?.stage ? [error.diagnosticDetail] : [ended?.lastError, error?.stderr, info?.stderr, error?.detail, info?.processError];
  return {
    exitCode: ended?.exitCode ?? error?.exitCode ?? info?.exitCode ?? child?.exitCode ?? null,
    signal: ended?.signal ?? error?.signal ?? info?.signal ?? child?.signalCode ?? null,
    stderr: lines.find(value => typeof value === 'string' && value.trim()) || null,
  };
}

function createDiagnosticLog({ file, redact = fallbackRedact, maxBytes = DEFAULT_MAX_BYTES, now = () => new Date().toISOString() } = {}) {
  const cap = Number.isSafeInteger(maxBytes) && maxBytes >= 256 ? maxBytes : DEFAULT_MAX_BYTES;
  const scrub = (value, limit, hosts) => {
    if (typeof value !== 'string' || !value.trim()) return null;
    try { return redact(value, { limit, hosts }) || null; }
    catch { return fallbackRedact(value, { limit, hosts }) || null; }
  };

  function rotateIfNeeded(bytes) {
    let size = 0;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size + bytes <= cap) return;
    try { fs.renameSync(file, `${file}.1`); }
    catch { try { fs.rmSync(file, { force: true }); } catch {} }
  }

  function record(entry) {
    if (!file || !entry || typeof entry !== 'object') return;
    const hosts = Array.isArray(entry.hosts) ? entry.hosts : [];
    const payload = {
      at: now(),
      event: entry.event || 'unknown',
      agent: entry.agent || null,
      kind: entry.kind || null,
      terminalId: entry.terminalId || null,
      runtimeSessionId: entry.runtimeSessionId || null,
      providerSessionId: entry.providerSessionId || null,
      code: normalizeCode(entry.code),
      exitCode: Number.isInteger(entry.exitCode) ? entry.exitCode : null,
      signal: typeof entry.signal === 'string' && entry.signal ? entry.signal : null,
      reason: scrub(entry.reason, REASON_LIMIT, hosts),
      stderr: scrub(entry.stderr, STDERR_LIMIT, hosts),
    };
    const line = JSON.stringify(payload) + '\n';
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      rotateIfNeeded(Buffer.byteLength(line));
      fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
    } catch {}
  }

  return { file, record };
}

module.exports = { createDiagnosticLog, readRuntimeDiagnostics, fallbackRedact, normalizeCode };
