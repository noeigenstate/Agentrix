const { stderrTail } = require('../agents/start-failure.cjs');
const { fromSpawn, programWhy, whyText } = require('../../shared/program-refused.cjs');
const sources = new Set(['ANTHROPIC_API_KEY', 'apiKeyHelper', '/login managed key', 'none', 'user', 'project', 'org', 'temporary', 'oauth']);
const billingSource = source => sources.has(source) ? source : null;
// A name the CLI reported is echoed only when it is one of the values Claude Code is known to report; any other
// becomes 'unknown', so nothing the CLI printed in its place reaches the owner.
const REPORTED = new Set([...sources, 'claude.ai', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);
const reportedName = value => value == null ? null : REPORTED.has(value) ? value : 'unknown';
const identityFailures = new WeakSet();
const routeFailures = new WeakSet();

function routeFailure(code, file) {
  const message = code === 'user_api_key_override'
    ? 'Claude 用户设置不能覆盖应用保存的 API 密钥。请删除用户 settings.json 中的 env.ANTHROPIC_API_KEY。'
    : code === 'project_api_key_override'
    ? `项目 Claude 配置 ${file} 不能覆盖应用保存的 API 密钥。请删除其中的 env.ANTHROPIC_API_KEY。`
    : `无法安全读取 Claude 路由配置 ${file}。请缩小文件后重试。`;
  const error = Object.assign(new Error(message), { code, beforeInput: true });
  routeFailures.add(error); return error;
}

// Anthropic refuses a key whose console balance has run out with "Your credit balance is too low to access the Anthropic API", which
// Claude Code shortens to "Credit balance is too low" (real 2.1.317 on a local service: a billing_error reply). Wherever it shows up
// (model list, token count, stderr, a turn), the owner is told its cause instead of the raw text.
const CREDITS_LOW = '控制台余额不足，请到 Claude Console 的 Billing 充值。';
const LIMIT_MESSAGES = { credits_exhausted: CREDITS_LOW,
  rate_limited: 'API 请求达到速率限制，请稍后重试。', account_limit: 'Claude 账号或组织的 API 用量已达上限，请检查控制台的用量限制。' };
const creditsLow = text => /credit balance is too low/i.test(String(text ?? ''));

// What the owner can check for each credential Claude Code reported in place of the saved key, as a template the view
// translates; the first match wins. The native API channel clears a user apiKeyHelper and ANTHROPIC_AUTH_TOKEN in its
// flag settings (proved against the real 2.1.322: the init then reports tokenSource=none and requests carry only the
// key), so either one still reported comes from a managed policy, which outranks flag settings.
const MISMATCHES = [
  [({ apiKeySource, tokenSource }) => tokenSource === 'apiKeyHelper' || apiKeySource === 'apiKeyHelper',
    'Claude Code 的托管策略配置了 apiKeyHelper，它优先于 Kapelo 的设置，请求会带上它给出的凭据，费用不一定记在这个密钥上。请联系管理员。（{detail}）'],
  [({ tokenSource }) => tokenSource === 'ANTHROPIC_AUTH_TOKEN',
    'Claude Code 的托管策略设置了 ANTHROPIC_AUTH_TOKEN，它会覆盖这个密钥。请联系管理员。（{detail}）'],
  [({ apiKeySource }) => apiKeySource === '/login managed key',
    'Claude Code 用的是 /login 登录 Anthropic 控制台时保存的密钥，不是这个密钥。请在 Claude Code 里退出这个登录后重试。（{detail}）'],
  [({ apiKeySource }) => apiKeySource === 'none',
    'Claude Code 没有使用 API 密钥，可能在用 claude.ai 登录或云服务商的凭据。请检查 Claude Code 的登录方式和环境变量。（{detail}）'],
  [({ apiKeySource }) => apiKeySource == null, 'Claude Code 没有报告计费来源，可能版本太旧。请升级 Claude Code 后重试。（{detail}）'],
  [() => true, 'Claude Code 报告的计费来源不是 ANTHROPIC_API_KEY。请检查 Claude Code 的设置和环境变量。（{detail}）'],
];
const mismatchWhy = (reported, detail) => ({ text: MISMATCHES.find(([matches]) => matches(reported))[1], values: { detail } });

// No key is saved and Claude Code reported no sign-in of its own: there is nothing to run the session on. A server's Claude Code
// (`remote`) runs on the server's own sign-in only.
function loginRequired(remote = false) {
  const text = remote ? '远端 Claude Code 还没有登录，尚未发送消息。请在这个 SSH 项目的终端里运行 claude 完成登录。'
    : 'Claude Code 还没有登录，也没有保存 API 密钥，尚未发送消息。请在终端运行 claude 完成登录，或在设置里保存 API 密钥。';
  const error = Object.assign(new Error(text), { code: 'claude_login_required', beforeInput: true, why: { text, values: {} } });
  identityFailures.add(error); return error;
}

function billingIdentityError(source, { beforeInput = false, messageType, tokenSource } = {}) {
  const reported = { apiKeySource: reportedName(source), tokenSource: reportedName(tokenSource) };
  let detail = messageType
    ? `message before init=${['assistant', 'result'].includes(messageType) ? messageType : 'unknown'}`
    : `apiKeySource=${reported.apiKeySource ?? 'missing'}`;
  if (['apiKeyHelper', 'ANTHROPIC_AUTH_TOKEN'].includes(tokenSource)) detail += `; tokenSource=${tokenSource}`;
  const why = messageType ? { text: 'Claude API 计费身份不符（{detail}）。', values: { detail } } : mismatchWhy(reported, detail);
  const error = Object.assign(new Error(whyText(why)), { code: 'billing_identity_mismatch', beforeInput, source: billingSource(source), reported, why });
  identityFailures.add(error); return error;
}

// Addresses in what a process or the provider wrote: a URL, what a network error names, a bare host name.
const HOSTS = [[/\b[a-z][\w+.-]*:\/\/[^\s"'<>]+/gi, '<host>'], [/\b(E(?:NOTFOUND|AI_AGAIN|CONN[A-Z]+|TIMEDOUT|HOSTUNREACH))\s+[^\s)]+/g, '$1 <host>'],
  [/(?<![\w@.-])(?:[\w-]+\.)+(?:com|net|org|io|dev|cn|ai|app|cloud|local|internal|corp|lan)\b(?::\d+)?/gi, '<host>']];
// The saved key, anything shaped like an Anthropic key, and addresses, masked after the escapes are stripped and before the
// shared credential rules (see stderrTail's order).
const maskOf = key => text => HOSTS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement),
  (key ? text.split(key).join('<key>') : text).replace(/sk-ant-[\w-]+/gi, '<key>'));
const exitedNonzero = error => error?.errorClass === 'process_exited_nonzero' && Number.isInteger(error.exitCode);
const killedBySignal = error => error?.errorClass === 'process_killed_by_signal' && typeof error.signal === 'string';

// Why a started Claude Code is gone, from the same fields as a failed start, with the end of what it wrote to stderr.
function endedWords(error, { stderr = '', key = null } = {}) {
  const tail = stderrTail(String(stderr), { mask: maskOf(key) }), output = tail && `错误输出：${tail}`;
  if (exitedNonzero(error)) return `Claude Code 意外退出（退出码 ${error.exitCode}），请重新连接后继续。${output}`;
  if (killedBySignal(error)) return `Claude Code 被终止（信号 ${error.signal}），请重新连接后继续。${output}`;
  return `Claude Code 的连接断开了，请重新连接后继续。${output}`;
}

// The system says ENOENT of a missing program and of a missing folder alike; the SDK looks whether the program is there. The code stays in
// the words: the router knows a folder that is gone by it.
const PROGRAM_GONE = '没有找到 Claude Code 的程序（{code}），尚未发送消息。它可能已被卸载或移动。请重新安装，或检查它的位置，然后再发送一次。';
const FOLDER_GONE = 'Claude Code 的程序还在，但没能启动（{code}），尚未发送消息。对话所在的文件夹可能已被移动或删除。请检查后再发送一次。';
// A server's worker tells the system's refusal by its number, without what it was about (remote-worker.py): the words name both. The SDK
// reports that start as an exit whose whole error output is the worker's line.
const SERVER_NOT_ALLOWED = '服务器不允许运行 Claude Code，或不允许打开对话所在的文件夹（{code}），尚未发送消息。请在服务器上检查两者的权限，然后再发送一次。';
const SERVER_REFUSALS = {
  1: ['EPERM', SERVER_NOT_ALLOWED], 13: ['EACCES', SERVER_NOT_ALLOWED],
  2: ['ENOENT', '服务器上没有找到 Claude Code 的程序，或对话所在的文件夹（{code}），尚未发送消息。请在服务器上检查两者是否还在，缺少程序时重新安装，然后再发送一次。'],
  8: ['ENOEXEC', '服务器上 Claude Code 的程序文件无法运行（{code}），尚未发送消息。文件可能已损坏。请在服务器上重新安装，然后再发送一次。'],
};
function notRun(error, stderr) {
  const [code, text] = SERVER_REFUSALS[/^\[Errno (\d+)\] .*$/.exec(stderr.trim())?.[1]] ?? [];
  if (text) return { text, values: { code } };
  if (error?.code !== 'ENOENT' || !fromSpawn(error)) return programWhy('Claude Code', error);
  return { text: error.errorClass === 'executable_launch_failed' ? FOLDER_GONE : PROGRAM_GONE, values: { code: error.code } };
}

// Why a start failed before any input, from the SDK error's own fields (errorClass, exitCode, signal; an errno code
// for a process that never ran), the redacted end of the stderr the caller collected, or the SDK's own error in one
// redacted line. The saved key never appears.
function startWhy(error, stderr, key) {
  const mask = maskOf(key);
  if (error?.code === 'sdk_initialization_timeout') {
    return { text: 'Claude Code 初始化 {seconds} 秒仍未完成，尚未发送消息。请稍后重试。', values: { seconds: Math.max(1, Math.round((error.elapsedMs ?? 0) / 1000)) } };
  }
  if (error?.code === 'process_stop_timeout') return { text: '上一个 Claude Code 还没有退出，尚未发送消息。请稍后再发送一次。', values: {} };
  const refused = notRun(error, String(stderr));
  if (refused) return refused;
  const tail = stderrTail(String(stderr), { mask }), output = tail ? '，尚未发送消息。错误输出：{stderr}' : '，尚未发送消息，也没有错误输出。';
  if (exitedNonzero(error)) {
    return { text: `Claude Code 启动后退出（退出码 {code}）${output}`, values: { stderr: tail, code: error.exitCode } };
  }
  if (killedBySignal(error)) {
    return { text: `Claude Code 启动后被终止（信号 {signal}）${output}`, values: { stderr: tail, signal: error.signal } };
  }
  if (typeof error?.code === 'string' && /^E[A-Z0-9]{2,20}$/.test(error.code)) {
    return { text: `Claude Code 没能启动（{code}）${output}`, values: { stderr: tail, code: error.code } };
  }
  const detail = stderrTail(String(error?.message || ''), { limit: 200, mask });
  return detail ? { text: 'Claude Agent SDK 出错，尚未发送消息：{detail}', values: { detail } } : { text: 'Claude Code 没能启动，尚未发送消息。', values: {} };
}

// A start failure the owner can read: identity and route failures as they are, anything else with its cause (`why`).
function startupFailure(error, { stderr = '', key = null } = {}) {
  if (identityFailures.has(error) || routeFailures.has(error)) return error;
  if (['route_config_unreadable', 'project_api_key_override', 'user_api_key_override'].includes(error?.code)) {
    const message = error.code === 'user_api_key_override' ? 'Claude 用户设置不能覆盖应用保存的 API 密钥。'
      : error.code === 'project_api_key_override' ? '项目 Claude 配置不能覆盖应用保存的 API 密钥。' : '无法读取 Claude 路由配置。';
    return Object.assign(new Error(message), { code: error.code, beforeInput: true });
  }
  const limit = Object.hasOwn(LIMIT_MESSAGES, error?.code) ? error.code : creditsLow(stderr) || creditsLow(error?.message) ? 'credits_exhausted' : null;
  if (limit) {
    const text = LIMIT_MESSAGES[limit];
    return Object.assign(new Error(text), { code: limit, beforeInput: true, why: { text, values: {} } });
  }
  const why = startWhy(error, stderr, key);
  return Object.assign(new Error(whyText(why)), {
    code: ['sdk_initialization_timeout', 'process_stop_timeout'].includes(error?.code) ? error.code : 'sdk_startup_failed', beforeInput: true, why,
  });
}

module.exports = { billingIdentityError, billingSource, loginRequired, startupFailure, routeFailure, whyText, CREDITS_LOW, creditsLow, LIMIT_MESSAGES, maskOf, endedWords };
