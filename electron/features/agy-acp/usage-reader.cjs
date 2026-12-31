const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { cliEnvironment, locateAgy, versionOf, older, minVersion, fileVersionKey, sharedVersionCache } = require('./locator.cjs');
const { ownPid } = require('../../shared/own-child.cjs');

const MAX_OUTPUT = 256 * 1024;
const MAX_DIAGNOSTIC = 4096;
const minutesByWindow = new Map([['5h', 300], ['weekly', 10080]]);
const isUsageGroup = id => typeof id === 'string' && /^(?:gemini|3p|group-[1-8])$/.test(id);
const authRequired = /\b(?:authentication (?:is )?required|authentication failed|not (?:authenticated|logged in|signed in)|(?:log[ -]?in|sign[ -]?in) (?:is )?required)\b/i;
const unavailable = (reason, code) => ({ limits: [], reason, ...code && { code } });
// Signed out, agy asks on stderr to visit a URL and waits (1.5.20 may note the words on a good read).
const signInPrompt = text => authRequired.test(text) && /\bvisit\b|https?:\/\//i.test(text);
const signedOut = () => unavailable('agy 尚未登录。请在系统终端运行 agy 并按提示登录。', 'agy_auth_required');

function parseWindows(groups) {
  const limits = [];
  for (const [index, group] of groups.slice(0, 8).entries()) {
    if (!Array.isArray(group?.buckets)) continue;
    for (const bucket of group.buckets.slice(0, 8)) {
      const remaining = bucket?.remaining_fraction;
      if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
      const id = (typeof bucket.id === 'string' && /^(gemini|3p)-(?:weekly|5h)$/.exec(bucket.id)?.[1]) || `group-${index + 1}`;
      limits.push({ id, minutes: minutesByWindow.get(bucket.window) ?? null,
        percent: Number(((1 - remaining) * 100).toFixed(6)), resetsAt: Number.isFinite(reset) && reset > 0 ? reset : null });
    }
  }
  // The dashboard chooses the longest window. Put the fullest group first at each duration.
  return limits.sort((a, b) => (a.minutes ?? -1) - (b.minutes ?? -1) || b.percent - a.percent);
}

function parseUsage({ stdout, stderr, code }) {
  let reply;
  try { reply = JSON.parse(stdout.replace(/^\uFEFF/, '')); } catch {}
  if (code !== 0 || reply?.status === 'ERROR') {
    // The CLI's free-form output can contain account data. Expose only known reasons and numeric codes.
    const diagnostic = typeof reply?.error === 'string' ? `${reply.error}\n${stderr}` : stderr;
    if (authRequired.test(diagnostic)) return signedOut();
    const status = /\bHTTP(?: status(?: code)?)?[:= ]+([45]\d{2})\b/i.exec(diagnostic)?.[1];
    if (status) return unavailable(`额度服务返回错误（HTTP ${status}）。`);
    return unavailable(code ? `agy 额度命令失败（退出码 ${code}）。` : 'agy 未能完成额度查询。');
  }
  if (reply === undefined) return unavailable('agy 返回的额度数据无法解析。');
  const groups = reply?.command?.data?.groups;
  const limits = reply?.status === 'SUCCESS' && reply.num_turns === 0 && reply.command?.name === 'usage' && Array.isArray(groups) ? parseWindows(groups) : [];
  return limits.length ? { limits } : unavailable('agy 未返回有效的额度数据。');
}

async function runCli(file, args, { env, cwd, signal, timeoutMs, spawnProcess, stopChild }) {
  if (signal?.aborted) return {};
  const child = spawnProcess(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
  let deadline, abort;
  try {
    return await new Promise(resolve => {
      const chunks = [];
      let size = 0, stderr = '';
      abort = () => resolve({});
      const fail = reason => resolve({ reason });
      const streamError = () => fail('读取 agy 的输出失败。');
      child.on('error', () => fail('无法启动 agy。'));
      child.stdout.on('error', streamError);
      child.stdout.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_OUTPUT) { fail('agy 返回的信息过多，无法读取额度。'); return; }
        chunks.push(chunk);
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('error', streamError);
      child.stderr?.on('data', chunk => { stderr = (stderr + chunk).slice(-MAX_DIAGNOSTIC); if (signInPrompt(stderr)) resolve({ signedOut: true }); });
      child.once('close', code => resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), stderr }));
      deadline = setTimeout(() => fail('agy 响应超时。'), timeoutMs);
      deadline.unref?.();
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', abort);
    // The POSIX process group remains addressable even if the CLI exited first.
    const pid = process.platform !== 'win32' && ownPid(child);
    if (pid && (child.exitCode != null || child.signalCode != null)) {
      try { process.kill(-pid, 'SIGKILL'); } catch {}
    }
    // The reading is already made: a stop that fails does not replace it.
    try { await stopChild(child); } catch {}
  }
}

async function readUsage({ env = process.env, cwd, signal, timeoutMs = 10000,
  locate = locateAgy, spawnProcess = spawn, stopChild, files = fs, versionCache = sharedVersionCache } = {}) {
  try {
    if (signal?.aborted) return { limits: [] };
    const file = locate(env);
    if (!file) return unavailable('找不到 agy，无法读取额度。', 'agy_cli_required');
    const options = { env: cliEnvironment(env), cwd, signal, timeoutMs, spawnProcess, stopChild: stopChild ?? require('./session.cjs').stopLocalProcess };
    const key = fileVersionKey(file, files);
    let version = versionCache.get(key);
    if (!version) {
      const probe = await runCli(file, ['--version'], options);
      if (signal?.aborted) return { limits: [] };
      if (probe.reason) return unavailable(probe.reason);
      version = probe.code === 0 && versionOf(probe.stdout);
      if (!version) return unavailable('无法确认 agy 的版本。');
      versionCache.set(key, version);
    }
    if (older(version)) return unavailable(`agy 当前版本为 ${version}，读取额度需要 ${minVersion} 或更新版本。`);
    const reply = await runCli(file, ['-p', '/usage', '--output-format', 'json'], options);
    if (signal?.aborted) return { limits: [] };
    return reply.signedOut ? signedOut() : reply.reason ? unavailable(reply.reason) : parseUsage(reply);
  } catch { return unavailable('agy 未能完成额度查询。'); }
}

async function readUsageWindows(options) {
  return (await readUsage(options)).limits;
}

module.exports = { readUsage, readUsageWindows, isUsageGroup };
