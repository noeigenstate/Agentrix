const fs = require('node:fs');
const os = require('node:os');
const { commandPhrase } = require('../../command-phrase.cjs');
const { scrubText } = require('./skill-privacy.cjs');
const LIMIT = 300, HEAD = 160;
// Credentials scrubText has no rule for: HTTP authorization schemes, API key headers and secret query parameters.
const SECRETS = [
  [/\b(Authorization[ \t]*[:=][ \t]*(?:(?:Basic|Bearer|Token|Digest)[ \t]+)?)[^\s,;]+/gi, '$1<secret>'],
  [/\b(Basic[ \t]+)[A-Za-z0-9+/._~-]{8,}=*/g, '$1<secret>'],
  [/\b((?:x-api-key|api-key|x-auth-token)[ \t]*[:=][ \t]*)[^\s,;]+/gi, '$1<secret>'],
  [/([?&;](?:key|api[_-]?key|access[_-]?token|token|auth|sig|signature|secret|password|code)=)[^&\s#"'<>]+/gi, '$1<secret>'],
  // The pane's bootstrap credentials, should a helper print them.
  [/\b((?:sessionKey|controlCapability|capability)["']?[ \t]*[:=][ \t]*["']?)[^\s,;"'}]+/gi, '$1<secret>'],
];
const local = (() => {
  try { const { username, homedir } = os.userInfo(); return { users: [username], homes: [homedir] }; }
  catch { return { users: [], homes: [os.homedir()] }; }
})();
const clip = (value, limit, fromEnd = false) => value.length <= limit ? value : fromEnd ? '…' + value.slice(1 - limit) : value.slice(0, limit - 1) + '…';
const line = value => value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
// Terminal escapes: OSC (titles, ]8;; hyperlinks with their URL) up to BEL or ST, then CSI (colours, cursor).
const plain = value => value.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

// Terminal escapes, the caller's own masking (a known key), credentials, the SSH host's names and this computer's user
// and home, removed from process output in that order: escapes first, so none can split a secret a later rule matches.
const redactor = (hosts, mask = text => text) => value => scrubText(SECRETS.reduce((text, [pattern, replacement]) => text.replace(pattern, replacement),
  mask(plain(value))), { ...local, hosts }).text;
// The last stderr lines as one redacted line within limit. The whole tail is redacted before it is split, so a secret
// spread over lines is still recognized; its end is kept over its start.
function stderrTail(stderr, { limit = LIMIT, hosts = [], mask } = {}) {
  return clip(redactor(hosts, mask)(stderr).split(/\r?\n/).map(line).filter(Boolean).slice(-3).join(' / '), limit, true);
}

// Why a start failed, as one redacted line: the stage, the code or protocol error, the exit and the last stderr lines.
// The general failure sentence alone cannot be told apart, so it cannot be fixed.
function startupDetail(error, { stderr = '', processError = null, exitCode = null, signal = null } = {}, { hosts = [] } = {}) {
  const redact = redactor(hosts);
  const code = typeof error.code === 'string' ? error.code : Number.isInteger(error.code) ? `rpc ${error.code}` : null;
  const what = [...new Set([code, error.method && `${error.method} ${error.category || ''}`.trim(), error.message, error.serverMessage, processError]
    .filter(value => value && value !== 'rpc_rejected'))].join(', ');
  const exit = signal ? ` (signal ${signal})` : exitCode != null ? ` (exit ${exitCode})` : '';
  const head = clip(line(redact(`${error.stage ? error.stage + ': ' : ''}${what}${exit}`)), HEAD);
  const label = ' · stderr: ', tail = stderrTail(stderr, { limit: LIMIT - head.length - label.length, hosts });
  return tail ? head + label + tail : head;
}

// The end of a process's stderr as it arrives, bounded, for a failure that may come before any other output. A window
// cut mid-line drops that line's remainder, so it never starts with half of a secret the redaction cannot recognize.
function stderrCollector(kept = 8192) {
  let text = '';
  return { push: chunk => {
    text += chunk;
    if (text.length <= kept) return;
    const window = text.slice(-kept), cut = window.indexOf('\n');
    text = cut < 0 ? '' : window.slice(cut + 1);
  }, text: () => text };
}

function diagnosticLine(value, { limit = 160, mask } = {}) {
  return typeof value === 'string' ? clip(line(redactor([], mask)(value)), limit) : '';
}

// What the owner reads of a Codex member that did not start, or null where the readers (room-launch.cjs startFailure) have a
// sentence for the code: a missing CLI, a refused launch, the sign-in and a timeout.
const CODEX_START = {
  unsupported_codex_version: 'Codex 版本过低，请升级后重试。', unsupported_codex_capabilities: '当前版本的 Codex 不支持所需功能，请升级后重试。',
  thread_in_use: '该 Codex 会话正在其他终端运行。',
};
function codexStartWords(stage, category, code) {
  if (['auth', 'rpc_timeout', 'codex_cli_required'].includes(category)) return null;
  if (['resolve_executable', 'spawn'].includes(stage) && ['ENOENT', 'EACCES', 'EPERM'].includes(category)) return null;
  return CODEX_START[code] ?? 'Codex 没有启动成功。请再试一次；如果仍然这样，请检查它能否正常启动。';
}

// The values of the environment's credential variables, masked wherever they appear.
const envMask = env => text => Object.entries(env).reduce((value, [name, secret]) =>
  /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?|AUTH)(?:_|$)/i.test(name) && typeof secret === 'string' && secret.length >= 8
    ? value.replaceAll(secret, '<secret>') : value, text);

function deniedAction(intent, env = process.env) {
  // Keep command arguments and tool inputs such as file contents out of the run record.
  const tool = /^[A-Za-z][\w-]{0,79}$/.test(intent.toolName) ? intent.toolName : 'Tool';
  if (intent.command) return tool + ': ' + commandPhrase(intent.command).phrase;
  const mask = envMask(env);
  const target = diagnosticLine(intent.paths?.[0], { limit: 160 - tool.length - 2, mask });
  return target ? tool + ': ' + target : tool;
}

// The last lines of a helper's log, redacted, for a start that failed before it could say why. Only this user's own regular
// file is read (no link; on POSIX no other reader or writer), and only its last maxReadBytes: a window cut mid-line drops that
// line's remainder. The whole window is redacted before it is split, so a secret spread over lines is still recognized.
function readHelperLogTail(file, { maxLines = 20, maxReadBytes = 32768, maxChars = 4000, env = process.env, hosts = [] } = {}) {
  let descriptor;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return [];
    if (process.platform !== 'win32' && (stat.mode & 0o077 || process.getuid && stat.uid !== process.getuid())) return [];
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const size = fs.fstatSync(descriptor).size, length = Math.min(size, maxReadBytes), buffer = Buffer.alloc(length);
    fs.readSync(descriptor, buffer, 0, length, size - length);
    let text = buffer.toString('utf8');
    if (length < size) { const cut = text.indexOf('\n'); text = cut < 0 ? '' : text.slice(cut + 1); }
    const lines = redactor(hosts, envMask(env))(text).split(/\r?\n/).map(line).filter(Boolean).slice(-maxLines).map(value => clip(value, maxChars, true));
    let total = lines.reduce((sum, value) => sum + value.length, 0);
    while (total > maxChars) total -= lines.shift().length;
    return lines;
  } catch { return []; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

module.exports = { startupDetail, codexStartWords, stderrTail, stderrCollector, diagnosticLine, deniedAction, readHelperLogTail };
