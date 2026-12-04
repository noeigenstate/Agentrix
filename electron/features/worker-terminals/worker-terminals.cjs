const fs = require('node:fs');
const path = require('node:path');
const { createHmac, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { withoutShims } = require('../../shared/agentrix-shims.cjs');
const { claudeBackgroundEnvironment } = require('../../shared/claude-background.cjs');
const { workerPolicy, workerToolEnvironment, forbiddenGit } = require('../claude-runtime/decide.cjs');
const { readBootstrap } = require('../terminal-events/bootstrap-file.cjs');
const { isTerminalResponse } = require('../../terminal-input.cjs');
const { TranscriptTail } = require('../../transcript-tail.cjs');
const { findClaudeSession } = require('../../claude-sessions.cjs');
const { createWorkerMenu } = require('./worker-menu.cjs');
const { stderrCollector, stderrTail } = require('../agents/start-failure.cjs');
const { createNormalizer } = require('../claude-sdk/normalize.cjs');

const START_NOTICE_MS = 15000, POLL_MS = 1000, ENTER_DELAY_MS = 100, SETTLE_MS = 200, SETTLE_TRIES = 5, EXIT_WAIT_MS = 5000, REMOVE_TRIES = 5;
const PERMISSION_HOOK_TIMEOUT = 30;
const SCROLLBACK = 512 * 1024, KEYS_LIMIT = 65536, TEXT_LIMIT = 256, FIELD_LIMIT = 200, RECORD_LIMIT = 16384;
// The parent terminal's variables a worker never inherits: its reporting and control credentials, the reading note, the
// shell integration's event wiring (main.cjs startTerminal, zsh-terminal.cjs), and an entrypoint naming another client.
const PRIVATE = /^AGENTRIX_(?:BOOTSTRAP|CONTROL|CAPABILITY|READING_NOTE|SOCKET|PROJECT_ID|HOOK_|EVENT_HELPER|START_DIR|NODE$|USER_ZDOTDIR$)|^AGENTRIX_.*SESSION_KEY$|^CLAUDE_CODE_ENTRYPOINT$/i;
// Hooks that mean the CLI asks the owner, and the ones that mean it went on.
const { commandPhrase } = require('../../command-phrase.cjs');
const ASKS = new Set(['PermissionRequest', 'Elicitation']);
const ASK_NOTICES = new Set(['permission_prompt', 'elicitation_dialog', 'elicitation_url_dialog']);
const ANSWERS = new Set(['PostToolUse', 'PostToolUseFailure', 'PermissionDenied', 'ElicitationResult']);
const CLEAR_ASKS = new Set(['UserPromptSubmit', 'Stop', 'StopFailure', 'SessionEnd']);
const CLOSED_ASKS_LIMIT = 512;
const PROGRESS = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionDenied', 'ElicitationResult', 'Stop', 'StopFailure', 'SessionEnd']);
const STOPS = new Set(['Stop', 'StopFailure']);
const PROVENANCE = ['isMeta', 'isCompactSummary', 'isVisibleInTranscriptOnly', 'queueTranscriptOnly', 'promptSource', 'turnOrigin', 'humanTurn', 'commandMode'];
const ATTACHMENTS = ['image', 'input_image', 'file', 'input_file'];
// The reasons a reply ends its turn; a reply without one is final only when it calls no tool.
const FINAL_REASONS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);
// The user record Claude Code writes when a turn ends without Stop: the owner pressed Esc or rejected a tool.
const INTERRUPTED = /^\[Request interrupted by user/;
const CONTROL = /[\0-\x1f\x7f]/;
const short = (value, limit = FIELD_LIMIT) => typeof value === 'string' && value.length <= limit;
const plain = text => text.replace(/\s+/g, ' ').trim();

// What the dispatch helper's meter takes of a transcript record (the JS form of remote-worker.py compact_subagent_record):
// its place in the conversation, a reply's identity, model, output tokens, effort and speed, tool calls and results, and
// for a user message its provenance and each text block's first words. Nothing else of the work leaves main, and the
// result stays within the helper's bound: text goes first, then trailing blocks; ids and usage stay.
function meterRecord(record) {
  if (!record || !['user', 'assistant'].includes(record.type)) return null;
  const message = record.message && typeof record.message === 'object' ? record.message : {};
  const blocks = Array.isArray(message.content) ? message.content.filter(block => block && typeof block === 'object') : [];
  let content = record.type === 'assistant'
    ? blocks.filter(block => block.type === 'tool_use' && short(block.id)).map(block => ({ type: 'tool_use', id: block.id }))
    : blocks.filter(block => block.type === 'tool_result' && short(block.tool_use_id)).map(block => ({ type: 'tool_result', tool_use_id: block.tool_use_id }));
  if (record.type === 'user' && !content.length) {
    content = typeof message.content === 'string' ? [{ type: 'text', text: message.content.slice(0, TEXT_LIMIT) }]
      : blocks.filter(block => typeof block.text === 'string' || ATTACHMENTS.includes(block.type))
        .map(block => typeof block.text === 'string' ? { type: 'text', text: block.text.slice(0, TEXT_LIMIT) } : { type: block.type });
  }
  const kept = Object.fromEntries([...PROVENANCE, 'type', 'uuid', 'parentUuid', 'timestamp', 'isSidechain']
    .filter(key => key in record && (record[key] === null || ['number', 'boolean'].includes(typeof record[key]) || short(record[key]))).map(key => [key, record[key]]));
  if (short(record.origin?.kind)) kept.origin = { kind: record.origin.kind };
  for (const key of ['effort', 'perTurnEffort']) if (short(record[key])) kept[key] = record[key];
  kept.message = { content };
  if (short(message.id)) kept.message.id = message.id;
  if (short(message.model)) kept.message.model = message.model;
  const usage = {};
  if (Number.isSafeInteger(message.usage?.output_tokens)) usage.output_tokens = message.usage.output_tokens;
  if (['fast', 'standard'].includes(message.usage?.speed)) usage.speed = message.usage.speed;
  if (Object.keys(usage).length) kept.message.usage = usage;
  const fits = () => JSON.stringify(kept).length <= RECORD_LIMIT;
  if (!fits()) {
    const first = content.find(block => block.type === 'text');
    kept.message.content = [...(first ? [{ type: 'text', text: first.text.slice(0, 32) }] : []), ...content.filter(block => block.type !== 'text')];
  }
  while (!fits() && kept.message.content.length > 1) kept.message.content = kept.message.content.slice(0, Math.ceil(kept.message.content.length / 2));
  return kept;
}

const textsOf = record => (Array.isArray(record.message?.content) ? record.message.content : [])
  .filter(block => block?.type === 'text' && typeof block.text === 'string' && block.text.trim()).map(block => block.text);
const userText = record => typeof record.message?.content === 'string' ? record.message.content
  : Array.isArray(record.message?.content) && !record.message.content.some(block => block?.type === 'tool_result')
    ? record.message.content.filter(block => block?.type === 'text').map(block => block.text).join('') : null;

// The parent terminal's own environment as a worker's: no Agentrix credentials or shell wiring, the user's own zsh folder
// back, then the shims at depth 1 with this run's identity and a private copy of the Claude Code start-up hook.
function workerEnvironment(parentEnv, { shims, runId, sessionKey, claudeEnvFile, allowBackgroundTasks }) {
  const source = { ...parentEnv };
  if (Object.hasOwn(source, 'AGENTRIX_USER_ZDOTDIR')) {
    if (source.AGENTRIX_USER_ZDOTDIR) source.ZDOTDIR = source.AGENTRIX_USER_ZDOTDIR; else delete source.ZDOTDIR;
  }
  const env = claudeBackgroundEnvironment(withoutShims(source), allowBackgroundTasks);
  for (const name of Object.keys(env)) if (PRIVATE.test(name)) delete env[name];
  const proof = createHmac('sha256', sessionKey).update(`agentrix-run:${runId}`).digest('hex');
  const shimmed = require(path.join(shims, 'intercept.cjs')).withShims(env, { depth: 1, runId, proof });
  const hook = path.join(shims, 'hooks', 'claude-env.sh');
  if (shimmed.AGENTRIX_SHIMS && fs.existsSync(hook)) {
    fs.writeFileSync(claudeEnvFile, fs.readFileSync(hook), { mode: 0o600 });
    shimmed.CLAUDE_ENV_FILE = claudeEnvFile;
  }
  return shimmed;
}

// cmd.exe expands % and ends a quoted word at ", so a cmd-shim Claude Code runs only with words free of both.
function launchCommand(file, args, { platform, cmdPath, powershellPath }) {
  if (platform !== 'win32') return { file, args };
  if (/\.(?:cmd|bat)$/i.test(file)) {
    const words = [file, ...args];
    if (words.some(word => /["%\r\n]/.test(word))) throw new Error('worker_launch_unquotable');
    return { file: cmdPath, args: `/d /v:off /s /c "${words.map(word => `"${word}"`).join(' ')}"` };
  }
  if (/\.ps1$/i.test(file)) return { file: powershellPath, args: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, ...args] };
  return { file, args };
}

function fitsInitialArgument(file, args, prompt, platform) {
  if (/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(prompt) || Buffer.byteLength(prompt) > 24 * 1024) return false;
  if (platform !== 'win32') return true;
  if (/\.(?:bat|cmd|ps1)$/i.test(file) || /^"[\s\S]*"$/.test(prompt) || !/[ \t]/.test(prompt)) return false;
  // Count the whole command line, leaving room for node-pty's quoting (at most twice each argument's length).
  return [file, ...args, '--', prompt].reduce((length, arg) => length + 2 * arg.length + 3, 1) <= 30_000;
}

// Claude Code expands @file mentions into attachments. Only paths we created in this run's private brief folder enter the prompt.
function imageMentions(folder, images = []) {
  return images.map(image => {
    const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(image);
    if (!match) throw new Error('这个角色收不了图片：附件格式无效。');
    const file = path.join(folder, `image-${randomUUID()}.${match[1]}`);
    if (CONTROL.test(file) || file.includes('"')) throw new Error('这个角色收不了图片：终端无法引用当前附件目录。');
    fs.writeFileSync(file, Buffer.from(match[2], 'base64'), { flag: 'wx', mode: 0o600 });
    return /\s/.test(file) ? `@"${file}" ` : `@${file} `;
  }).join('');
}

function workerShellHook(file, platform) {
  const quote = value => platform === 'win32' ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;
  const invocation = [process.execPath, file].map(quote).join(' ');
  return { type: 'command', timeout: 10, onFailure: 'block', ...(platform === 'win32'
    ? { shell: 'powershell', command: `$env:ELECTRON_RUN_AS_NODE='1'; $OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::In.ReadToEnd() | & ${invocation}; exit $LASTEXITCODE` }
    : { command: `ELECTRON_RUN_AS_NODE=1 ${invocation}` }) };
}

function workerHookSettings({ channel, settings }, fast, shellHook) {
  const value = JSON.parse(channel === 'http' ? settings.http : settings.fallback);
  // Leave room for cold PowerShell and Node startup as well as the bridge's own deadlines.
  const permission = value.hooks?.PermissionRequest?.[0]?.hooks?.[0];
  if (permission) permission.timeout = PERMISSION_HOOK_TIMEOUT;
  if (shellHook) ((value.hooks ??= {}).PreToolUse ??= []).push({ matcher: 'Bash|PowerShell', hooks: [shellHook] });
  if (typeof fast === 'boolean') value.fastMode = fast;
  return JSON.stringify(value);
}

function killTree(pty, platform = process.platform) {
  const end = () => { try { pty.kill(); } catch {} };
  if (platform === 'win32') {
    if (!pty.pid) { end(); return; }
    return new Promise(resolve => {
      execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(pty.pid), '/t', '/f'],
        { windowsHide: true, timeout: EXIT_WAIT_MS }, () => { end(); resolve(); });
    });
  }
  if (Number.isInteger(pty.pid) && pty.pid > 0) {
    try { process.kill(-pty.pid, 'SIGTERM'); } catch {}
  }
  end();
}

// node-pty 1.2.0-beta.15's DLL path disposes its ConoutConnection only on output *after* kill. A quiet CLI leaves
// that worker's pipe server alive forever. The public kill also defers until first output, so an unopened PTY needs
// the agent kill directly. Keep this compatibility cleanup with the pinned node-pty version, not in its dependency.
async function disposeWindowsPty(pty, deadline) {
  const agent = pty?._agent;
  if (!agent?._useConptyDll) return;
  if (pty._isReady === false) { try { agent.kill(); } catch {} }
  const output = agent._conoutSocketWorker;
  try { output?.dispose(); } catch {}
  clearTimeout(output?._drainTimeout);
  clearTimeout(agent._connectionTimeout); clearTimeout(agent._closeTimeout);
  try { agent._inSocket?.destroy(); } catch {}
  // Destroy the out socket before terminating its conout worker: this order is load-bearing. WindowsTerminal
  // rethrows non-EIO socket errors with fewer than two PTY error listeners; launch adds the second listener.
  try { agent._outSocket?.destroy(); } catch {}
  try { await Promise.race([output?._worker?.terminate(), deadline]); } catch {}
}

// A terminal lead's Claude workers, each a hidden interactive `claude` in a PTY of its own (worker-terminals/BOUNDARY.md).
// deps: spawn (pty.spawn), claudeFile(), parent(run) → { env, sessionKey, bootstrapFile } | null, calls(run) → the
// parent's AgentCalls | null, hooks({ terminalId, sessionKey, env, cwd }) → terminalHooks(), runtimeDir(), claudeHome(), send.
// now/schedule/cancel are the one clock (tests inject it); remove deletes a folder.
function createWorkerTerminals({ spawn, claudeFile, parent, calls, hooks, runtimeDir, claudeHome, send = () => {}, allowBackgroundTasks = () => false,
  screenMonitoring = false,
  schedule = (fn, ms) => setTimeout(fn, ms), cancel = clearTimeout, now = Date.now, kill = killTree, platform = process.platform,
  remove = folder => fs.rmSync(folder, { recursive: true, force: true }), cmdPath = process.env.ComSpec || 'cmd.exe', powershellPath = 'powershell.exe' } = {}) {
  const workers = new Map();
  const byId = id => workers.get(id) || null;
  const byCall = (terminalId, callId) => [...workers.values()].find(w => w.parent === terminalId && `dispatch:${w.runId}` === callId) || null;
  const byEpoch = epoch => typeof epoch === 'string' ? [...workers.values()].find(w => w.epoch === epoch) : null;
  const screen = (w, data) => ({ epoch: w.epoch, seq: w.seq, cols: w.cols, rows: w.rows, data });
  const watched = new WeakSet();
  let report = () => {};

  function watchContents(contents) {
    if (!contents?.on || watched.has(contents)) return;
    watched.add(contents);
    const clear = () => { for (const w of workers.values()) w.attachments.delete(contents); };
    contents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => { if (isMainFrame && !isSameDocument) clear(); });
    contents.on('render-process-gone', clear);
    contents.once('destroyed', clear);
  }
  function trackTimer(timers, fn, ms, resolve = null) {
    const timer = schedule(() => { timers.delete(timer); fn(); }, ms);
    timers.set(timer, resolve);
    // Notices, polling and automatic Enter must never keep the app alive. Awaited cleanup waits stay referenced.
    if (!resolve) timer?.unref?.();
    return timer;
  }
  function later(w, fn, ms, resolve = null) {
    if (w.closed || w.exited) { resolve?.(); return null; }
    return trackTimer(w.timers, fn, ms, resolve);
  }
  function clearTimer(w, timer) {
    const timers = w.timers.has(timer) ? w.timers : w.cleanupTimers;
    if (!timers.has(timer)) return;
    const resolve = timers.get(timer);
    timers.delete(timer); cancel(timer); resolve?.();
  }
  const clearTimers = w => { for (const timer of w.timers.keys()) clearTimer(w, timer); };
  const delay = (w, ms) => new Promise(resolve => later(w, resolve, ms, resolve));
  function notePermissionNotice(w) {
    if (w.permissionNotice) return;
    w.permissionNotice = true;
    // Claude can accept a synchronous decision even after its notice.
    w.permissionFallback = later(w, () => {
      w.permissionFallback = null;
      observeMenu(w);
    }, PERMISSION_HOOK_TIMEOUT * 1000);
  }
  function clearPermissionNotice(w) {
    clearTimer(w, w.permissionFallback);
    w.permissionFallback = null;
    w.permissionNotice = false;
  }

  function setAwaiting(w, value, detail = 'resume after an interrupted turn') {
    if (w.awaiting === value) return;
    w.awaiting = value;
    if (!value) { w.menu.clear(); w.screenFrame = null; w.menuTool = null; w.permissionAction = null; }
    try { calls(w.run)?.setAwaiting(w.runId, value); } catch {}
    publish(w, 'worker.awaiting-owner', { detail: value === 'owner' ? detail : null });
  }
  function closeAsks(w, asks = w.asks) {
    for (const ask of asks) {
      w.asks.delete(ask);
      w.closedAsks.delete(ask);
      w.closedAsks.add(ask);
    }
    while (w.closedAsks.size > CLOSED_ASKS_LIMIT) w.closedAsks.delete(w.closedAsks.values().next().value);
  }
  function publish(w, type, payload, options) { if (!w.closed) w.stream.publish(type, payload, options); }
  // File references must also be safe when they are typed for a later intervention.
  function sentence(text) {
    if (CONTROL.test(text)) throw new Error('worker_prompt_unsafe');
    return text;
  }

  function launch(w, prompt, clientMessageId, images) {
    const env0 = parent(w.run);
    if (!env0?.env || !env0.sessionKey || !env0.bootstrapFile) throw new Error('worker_parent_unavailable');
    let file = claudeFile();
    if (!file) {
      const used = env0.env.AGENTRIX_CLAUDE_EXECUTABLE;
      try { if (typeof used === 'string' && path.isAbsolute(used) && fs.statSync(used).isFile()) file = used; } catch {}
    }
    if (!file) throw Object.assign(new Error('Claude Code was not found for the worker terminal'), { code: 'native_cli_required' });
    const { shims } = readBootstrap(env0.bootstrapFile);
    if (!shims) throw new Error('worker_shims_unavailable');
    // The worker's only added directory holds its brief and the owner's messages; its settings and start-up hook stay
    // beside it, out of that directory's reach.
    fs.mkdirSync(w.briefs, { recursive: true, mode: 0o700 });
    const brief = path.join(w.briefs, 'brief.md'), settings = path.join(w.folder, 'settings.json');
    const readOnly = w.spec.readOnly;
    w.env = workerToolEnvironment(workerEnvironment(env0.env, { shims, runId: w.runId, sessionKey: env0.sessionKey,
      claudeEnvFile: path.join(w.folder, 'claude-env.sh'), allowBackgroundTasks: allowBackgroundTasks() }), platform);
    w.hooks = hooks({ terminalId: w.id, sessionKey: w.key, env: w.env, cwd: w.spec.cwd });
    const guard = path.join(w.folder, 'shell-policy.cjs');
    fs.writeFileSync(guard, `const fs = require('node:fs');
try {
  const { tool_input: input } = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (typeof input?.command !== 'string') throw new Error();
  if (${forbiddenGit}.test(input.command)) {
    process.stderr.write('Git commit, push and reset --hard are forbidden for this role.\\n');
    process.exitCode = 2;
  }
} catch {
  process.stderr.write('Agentrix could not check this shell command.\\n');
  process.exitCode = 2;
}
`, { mode: 0o600 });
    fs.writeFileSync(settings, workerHookSettings(w.hooks, w.spec.fast, workerShellHook(guard, platform)), { mode: 0o600 });
    const roleConfig = w.spec.roleServer && path.join(w.folder, 'role-mcp.json');
    const { args: toolArgs, mode, mcpConfig } = workerPolicy(readOnly, platform, roleConfig, w.spec.roleServer);
    if (mcpConfig) fs.writeFileSync(roleConfig, JSON.stringify(mcpConfig), { mode: 0o600 });
    const args = [...toolArgs, ...(w.resume ? ['--resume', w.resume] : []), '--settings', settings, '--add-dir', w.briefs,
      '--permission-mode', mode,
      ...(w.spec.model ? ['--model', w.spec.model] : []), ...(w.spec.effort ? ['--effort', w.spec.effort] : [])];
    const attachments = imageMentions(w.briefs, images);
    if (fitsInitialArgument(file, args, attachments + prompt, platform)) args.push('--', attachments + prompt);
    else {
      fs.writeFileSync(brief, prompt, { mode: 0o600 });
      args.push(sentence(`${attachments}Read the task brief in ${brief} and carry it out.`));
    }
    const command = launchCommand(file, args, { platform, cmdPath, powershellPath });
    w.pty = spawn(command.file, command.args, { name: 'xterm-256color', cols: w.cols, rows: w.rows, cwd: w.spec.cwd, env: w.env,
      ...(platform === 'win32' ? { useConpty: true, useConptyDll: true } : {}) });
    w.pty.on?.('error', () => {});
    w.epoch = randomUUID(); w.launchedAt = now(); w.tag = clientMessageId;
    w.listeners.push(w.pty.onData(data => receive(w, data)), w.pty.onExit(({ exitCode } = {}) => exited(w, exitCode)));
    w.stream.publish('worker.activity', { workerPid: w.pty.pid });
    w.notice = later(w, () => { w.noticeDue = true; startNotice(w); }, START_NOTICE_MS);
  }
  // A start-up dialog fires no hook: drawn output with no prompt submitted after 15 s shows as waiting (display only).
  function startNotice(w) {
    if (w.noticeDue && w.drawn && !w.prompted && !w.exited && !w.closed) { w.promptWait = true; setAwaiting(w, 'owner', 'respond to the Claude Code startup dialog'); }
  }
  function receive(w, data) {
    if (w.closed || w.exited) return;
    w.drawn = true; w.chunks.push(data); w.bytes += data.length; w.seq++;
    if (!w.prompted) w.startOutput.push(data);
    while (w.bytes > SCROLLBACK && w.chunks.length > 1) w.bytes -= w.chunks.shift().length;
    screenPacket(w, data);
    if (w.attachments.size) send('worker-terminal:data', { terminalId: w.parent, callId: `dispatch:${w.runId}`, epoch: w.epoch, seq: w.seq, data });
    startNotice(w);
  }
  function screenPacket(w, data, ended = false) {
    if (screenMonitoring) send('worker-terminal:screen', { ...screen(w, data), ...(ended && { exited: true }) });
  }
  function observeMenu(w) {
    if (!w.screenFrame || w.screenFrame.seq !== w.seq) return;
    const { frame, seq } = w.screenFrame;
    const permissionWait = w.permissionNotice && frame?.kind === 'permission';
    if (!w.asks.size && !w.menuTool && !w.menu.active && !permissionWait) return;
    if (!frame && w.permissionNotice && w.menu.active && !w.asks.size && !w.promptWait) {
      clearPermissionNotice(w);
      setAwaiting(w, null);
      return;
    }
    if (frame && w.menuTool && frame.kind !== w.menuTool) { w.menu.frame(null, seq); return; }
    if (frame) {
      clearTimer(w, w.enterTimer);
      if (!w.awaiting) setAwaiting(w, 'owner', 'respond to the Claude Code menu');
    }
    w.menu.frame(frame, seq, w.permissionAction ?? 'Claude Code permission request', permissionWait && !w.permissionFallback);
  }
  // Claude Code ended on its own before its task was submitted: why, as one redacted line with its exit and last output.
  function startupExit(w, exitCode) {
    const head = `Claude Code exited before its task started (exit ${Number.isInteger(exitCode) ? exitCode : 'unknown'})`, label = ' · output: ';
    const tail = stderrTail(w.startOutput.text(), { limit: 300 - head.length - label.length });
    return { code: 'worker_exited_before_input', message: tail ? head + label + tail : head, stage: 'startup',
      exitCode: Number.isInteger(exitCode) ? exitCode : null };
  }
  function exited(w, exitCode) {
    if (w.exited) return;
    w.stream.publish('worker.activity', { processExitedAt: now() });
    w.exited = true; w.running = false; clearTimers(w); setAwaiting(w, null);
    screenPacket(w, '', true);
    if (w.attachments.size) send('worker-terminal:data', { terminalId: w.parent, callId: `dispatch:${w.runId}`, epoch: w.epoch, exited: true, exitCode: exitCode ?? null });
    w.onExited?.();
    if (!w.prompted && !w.closed && !w.failed) publish(w, 'error', startupExit(w, exitCode));
    publish(w, 'session.state', { state: 'stopped' });
    if (!w.closed) void w.close();
  }

  // An owner's message goes in as a file in the brief folder, named by one typed sentence, written once
  // while the CLI waits for a prompt. UserPromptSubmit confirms it.
  function write(w, input) {
    const file = path.join(w.briefs, `message-${++w.messages}.md`);
    const reference = sentence(`${input.attachments}Read the owner's message in ${file} and act on it.`);
    try { fs.writeFileSync(file, input.text, { mode: 0o600 }); }
    catch (error) {
      try { fs.rmSync(file, { force: true }); } catch {}
      throw error;
    }
    try { w.pty.write(reference); }
    catch {
      failWorker(w, 'worker_input_submit_failed', 'The worker terminal could not submit the owner message.');
      return;
    }
    w.idle = false; w.inFlight = input;
    w.enterTimer = later(w, () => {
      if (w.closed || w.exited || w.asks.size || w.menu.active || w.ownerDraft || w.inFlight !== input) return;
      try { w.pty.write('\r'); }
      catch { failWorker(w, 'worker_input_submit_failed', 'The worker terminal could not submit the owner message.'); }
    }, ENTER_DELAY_MS);
  }
  // A pause says nothing about a half-written prompt: leave it alone until submission or an explicit clear.
  function flushInput(w) {
    if (w.closed || w.exited || w.failed || !w.idle || w.inFlight || w.inputRetry || w.asks.size || w.menu.active || w.ownerDraft || !w.pending.length) return;
    const input = w.pending[0];
    try { write(w, input); w.pending.shift(); }
    catch {
      if (++input.attempts < 3) {
        w.inputRetry = later(w, () => { w.inputRetry = null; flushInput(w); }, SETTLE_MS);
        return;
      }
      publish(w, 'input.receipt', { clientMessageId: input.clientMessageId, status: 'rejected', reason: 'worker_input_write_failed' });
      failWorker(w, 'worker_input_write_failed', 'The worker terminal could not save the owner message.');
    }
  }
  // The CLI waits for a prompt: deliver a queued intervention when the owner has no draft.
  function idle(w) {
    if (w.closed || w.exited) return;
    w.idle = true;
    flushInput(w);
    if (w.idle && !w.pending.length) publish(w, 'session.state', { state: 'idle' });
  }
  function poll(w) {
    clearTimer(w, w.poll);
    if (!w.running || w.closed || w.exited) return;
    w.poll = later(w, () => { if (w.running && !w.closed && !w.exited) { void read(w); poll(w); } }, POLL_MS);
  }

  // The transcript, found by the session the hooks name under the worker's own Claude home, never by a path a hook
  // gives. One read at a time: a tail is not re-entrant, and two reads would repeat or skip records.
  function failWorker(w, code, message) {
    if (w.closed || w.exited || w.failed) return;
    w.failed = true; w.running = false; w.idle = false;
    clearTimer(w, w.poll); clearTimer(w, w.enterTimer);
    publish(w, 'error', { code, message, stage: 'runtime' });
    publish(w, 'turn.completed', { status: 'failed' });
    publish(w, 'session.state', { state: 'failed', reason: code });
  }
  // Reuse Claude SDK's normalizer so hidden-terminal runs emit the same tool and text item.upsert shape; user-message
  // stays owned by readTail (with w.tag), and transcript text starts as commentary until Stop confirms the final answer.
  function workerNormalizer(w) {
    return createNormalizer((type, payload, extra) => {
      if (type !== 'item.upsert' || payload.kind === 'user-message') return;
      if (payload.kind === 'agent-message') {
        if (!extra?.replay && w.last) w.last.final = { itemId: extra?.itemId ?? null, occurredAtMs: extra?.occurredAtMs ?? null };
        publish(w, type, { ...payload, content: { ...payload.content, phase: 'commentary' } }, extra);
        return;
      }
      publish(w, type, payload, extra);
    });
  }
  function finishReplay(w) {
    if (!w.sawReplay) return;
    w.sawReplay = false;
    w.normalize.settleReplay();
  }
  function read(w) {
    return w.reading = w.reading.then(() => readTail(w)).catch(() => failWorker(w, 'worker_transcript_failed', 'The worker transcript could not be read.'));
  }
  async function readTail(w) {
    if (!w.sessionId || w.closed || w.exited || w.failed) return;
    if (!w.tail) {
      const filename = await findClaudeSession(w.spec.cwd, w.sessionId, w.env.CLAUDE_CONFIG_DIR || claudeHome(), { strict: true });
      if (!filename || w.closed || w.exited) return;
      w.tail = new TranscriptTail(filename);
    }
    await w.tail.read(record => {
      if (w.closed || w.exited || record.isSidechain) return;
      const replayed = record.isReplay === true || Boolean(w.resume && Date.parse(record.timestamp) < w.launchedAt - 2000);
      if (replayed) {
        w.sawReplay = true;
        w.normalize(record.isReplay === true ? record : { ...record, isReplay: true });
        return;
      }
      finishReplay(w);
      if (record.type === 'user') {
        const text = userText(record);
        // Any user record follows the latest reply: its tools ran, or a new prompt or an interruption came.
        w.last = null;
        if (text !== null && INTERRUPTED.test(text.trim())) interrupted(w);
        else if (text !== null && !record.isMeta && w.tag !== undefined && short(record.uuid)) {
          // The input that made this prompt is named before its record, so its origin is the channel's, not the planner's.
          publish(w, 'item.upsert', { kind: 'user-message', status: 'completed', content: { clientMessageId: w.tag } }, { itemId: record.uuid });
          w.tag = undefined;
        }
      } else if (record.type === 'assistant') {
        const id = record.message?.id ?? null;
        if (!w.last || w.last.id !== id) w.last = { id, texts: [], tool: false, reason: null, final: null };
        w.last.texts.push(...textsOf(record));
        w.last.tool ||= Array.isArray(record.message?.content) && record.message.content.some(block => block?.type === 'tool_use');
        w.last.reason = record.message?.stop_reason || w.last.reason;
      }
      w.normalize(record);
      const kept = meterRecord(record);
      if (kept) publish(w, 'transcript.record', kept);
    });
  }
  // Esc or a rejected tool ends the turn without Stop: the CLI waits for the owner's prompt, so the row waits for the
  // owner and a queued message can go in. The turn itself stays open; the next prompt starts a new one.
  function interrupted(w) {
    closeAsks(w);
    clearPermissionNotice(w);
    finishReplay(w);
    w.normalize({ type: 'result' });
    if (!w.running) return;
    w.running = false; clearTimer(w, w.poll);
    w.promptWait = true; setAwaiting(w, 'owner');
    idle(w);
  }
  // The turn's final reply: the latest reply when it has text and ends the turn (a final stop reason, or no tool call).
  const finalText = w => w.last?.texts.length && (FINAL_REASONS.has(w.last.reason) || !w.last.tool) ? w.last.texts.join('\n\n') : null;

  function ownerPrompt(payload, elicitation) {
    if (elicitation) return 'answer a Claude Code elicitation';
    const tool = typeof payload.tool_name === 'string' && /^[A-Za-z][\w-]{0,79}$/.test(payload.tool_name) ? payload.tool_name : null;
    if (tool === 'ExitPlanMode') return 'approve the plan to leave plan mode';
    if (tool === 'AskUserQuestion') return 'answer a Claude Code question';
    const input = payload.tool_input;
    const command = tool === 'Bash' && typeof input?.command === 'string' ? ' (' + commandPhrase(input.command).phrase + ')' : '';
    return tool ? 'approve ' + tool + command : 'approve a Claude Code action';
  }

  async function onHook(w, name, { sessionId, sentAt, toolUseId, agentId, requestId, elicitationId, payload = {} }) {
    if (w.closed || w.exited || w.failed) return;
    if (typeof sessionId === 'string' && /^[\w-]{1,160}$/.test(sessionId) && !w.sessionId) { w.sessionId = sessionId; w.stream.provider(sessionId); }
    const timed = Number.isFinite(sentAt);
    const notice = name === 'Notification' && ASK_NOTICES.has(payload.notification_type);
    const elicitation = name.startsWith('Elicitation') || notice && payload.notification_type !== 'permission_prompt';
    const id = elicitation ? elicitationId || payload.elicitation_id || requestId : toolUseId || payload.tool_use_id || requestId;
    // Missing identity cannot prove that a different tool answered a question. Unkeyed notices add no new wait.
    const key = id ? `${elicitation ? 'elicitation' : 'tool'}:${id}` : null;
    if (ASKS.has(name) || notice) {
      if (payload.tool_name === 'AskUserQuestion') w.menuTool = 'question';
      if (payload.tool_name === 'ExitPlanMode') w.menuTool = 'plan';
      if (name === 'PermissionRequest' && /^[A-Za-z][\w-]{0,79}$/.test(payload.tool_name ?? '')) w.permissionAction = payload.tool_name;
      if (key && !w.closedAsks.has(key)) w.asks.add(key);
      else if (!notice && !key) w.asks.add(`unknown:${agentId || payload.agent_id || ''}`);
      if (notice && !elicitation && !w.menuTool && (key ? !w.closedAsks.has(key) : w.running) && (!timed || sentAt >= w.startAt)) notePermissionNotice(w);
      if (w.asks.size || w.permissionNotice) clearTimer(w, w.enterTimer);
      if (!notice || key) setAwaiting(w, w.asks.size || w.promptWait ? 'owner' : null, ownerPrompt(payload, elicitation));
      observeMenu(w); return;
    }
    // A Stop from an earlier turn cannot clear this turn's questions.
    if (STOPS.has(name) && timed && sentAt < w.startAt) return;
    if (CLEAR_ASKS.has(name) || name === 'PreToolUse' && id && id !== w.deniedPermission?.id
        || ANSWERS.has(name) && id === w.deniedPermission?.id) w.deniedPermission = null;
    if (CLEAR_ASKS.has(name)) closeAsks(w);
    else if (ANSWERS.has(name) && key) closeAsks(w, [key]);
    if (PROGRESS.has(name)) {
      clearPermissionNotice(w);
      w.promptWait = false;
      setAwaiting(w, w.asks.size ? 'owner' : null);
    }
    if (name === 'PreToolUse') {
      w.menuTool = ({ AskUserQuestion: 'question', ExitPlanMode: 'plan' })[payload.tool_name] ?? null;
      observeMenu(w);
    }
    if (name === 'UserPromptSubmit') {
      w.ownerDraft = false; clearTimer(w, w.enterTimer); clearTimer(w, w.notice);
      if (timed) w.startAt = sentAt;
      w.prompted = true; w.running = true; w.idle = false; w.last = null;
      const input = w.inFlight; w.inFlight = null;
      if (input) w.tag = input.clientMessageId;
      w.stream.turn(randomUUID());
      if (input) publish(w, 'input.receipt', { clientMessageId: input.clientMessageId, status: 'consumed' });
      publish(w, 'turn.started', { clientMessageId: input?.clientMessageId ?? null });
      publish(w, 'session.state', { state: 'running' });
      poll(w);
      await read(w);
      if (w.closed || w.exited) return;
      const early = w.earlyStop; w.earlyStop = null;
      if (early && early.sentAt >= sentAt) await onHook(w, early.name, early.facts);
      return;
    }
    if (STOPS.has(name)) {
      if (!w.running) { if (timed) w.earlyStop = { name, sentAt, facts: { sessionId, sentAt, payload } }; return; }
      clearTimer(w, w.poll); w.running = false;
      await settle(w, name, payload);
      return;
    }
    await read(w);
    flushInput(w);
  }
  // The final reply can be written a moment after Stop: read until the turn's final record agrees with the Stop hook's
  // text (when it carries one), a bounded number of times. --out gets that record's whole text; without it, the hook's
  // text (cut to 2000 characters by hook-ingest); with neither, no text.
  async function settle(w, name, payload) {
    const hookText = typeof payload.last_assistant_message === 'string' && payload.last_assistant_message.trim() ? payload.last_assistant_message : null;
    const agreed = () => { const text = finalText(w); return text !== null && (!hookText || plain(text).startsWith(plain(hookText))) ? text : null; };
    for (let tries = 0; name === 'Stop'; tries++) {
      await read(w);
      if (agreed() !== null || tries >= SETTLE_TRIES || w.closed || w.exited || w.failed) break;
      await delay(w, SETTLE_MS);
    }
    if (w.closed || w.exited || w.failed) return;
    finishReplay(w);
    w.normalize({ type: 'result' });
    const matched = name === 'Stop' ? agreed() : null;
    const text = matched ?? (name === 'Stop' ? hookText : null);
    if (text !== null) {
      const target = matched !== null ? w.last?.final : null;
      publish(w, 'item.upsert', { kind: 'agent-message', status: 'completed', content: { text, phase: 'final_answer' } },
        { itemId: target?.itemId ?? `final:${randomUUID()}`, ...(target?.occurredAtMs != null && { occurredAtMs: target.occurredAtMs }) });
    }
    publish(w, 'turn.completed', { status: name === 'Stop' ? 'completed' : 'failed' });
    idle(w);
  }
  function observeHook(w, name, { sessionId, sentAt, toolUseId, requestId, payload = {} }, at) {
    if (w.closed || w.exited || w.failed || Number.isFinite(sentAt) && sentAt < w.hookTurnAt) return;
    const evidence = { lastMessageAt: at };
    if (name === 'UserPromptSubmit' && sessionId) {
      w.hookTurnAt = sentAt ?? at;
      evidence.confirmedAt = at;
      evidence.turnStartedAt = at;
      w.commands.clear();
    } else if (STOPS.has(name) || name === 'SessionEnd') {
      evidence.turnEndedAt = at;
      evidence.turnOutcome = name === 'Stop' ? 'completed' : name === 'StopFailure' ? 'failed' : 'unknown';
      w.commands.clear();
    } else {
      const id = toolUseId || payload.tool_use_id || requestId;
      if (id && name === 'PreToolUse' && ['Bash', 'PowerShell'].includes(payload.tool_name)) w.commands.add(id);
      if (id && ANSWERS.has(name)) w.commands.delete(id);
    }
    w.stream.publish('worker.activity', { ...evidence, commandRunning: w.commands.size > 0 });
  }
  const deliver = (w, name, facts, at = now()) => {
    observeHook(w, name, facts, at);
    w.queue = w.queue.then(() => onHook(w, name, facts)).catch(() => failWorker(w, 'worker_hook_failed', 'The worker terminal could not process a Claude Code event.'));
  };

  function create(run, spec, stream) {
    if (workers.has(`worker-${run.runId}`)) throw new Error('worker_terminal_exists');
    const folder = path.join(runtimeDir(), `worker-${run.runId}`);
    const w = { run, runId: run.runId, parent: run.projectId, id: `worker-${run.runId}`, key: randomUUID(), spec, stream, folder,
      briefs: path.join(folder, 'brief'), cols: 120, rows: 30, chunks: [], bytes: 0, seq: 0, pending: [], messages: 0, last: null,
      awaiting: null, asks: new Set(), closedAsks: new Set(), attachments: new Map(), ownerDraft: false,
      timers: new Map(), cleanupTimers: new Map(), listeners: [], startOutput: stderrCollector(),
      startAt: -Infinity, hookTurnAt: -Infinity, commands: new Set(), queue: Promise.resolve(), reading: Promise.resolve() };
    w.normalize = workerNormalizer(w);
    w.menu = createWorkerMenu({
      waiting: menu => publish(w, 'worker.menu', { menu }),
      write: keys => writeKeys(w, keys),
      now, retryAfter: ms => later(w, () => observeMenu(w), ms),
      refused: refusal => { if (!w.deniedPermission) publish(w, 'worker.refused', refusal); },
    });
    workers.set(w.id, w);
    stream.publish('path.changed', { previous: null, selected: 'terminal-worker', reason: 'terminal lead (subscription)' });
    // Never rejects: the run always finishes. The folder goes once the PTY's exit is seen, retried while Windows holds it.
    w.close = () => w.closing ||= (async () => {
      setAwaiting(w, null); w.closed = true; w.running = false; clearTimers(w);
      try {
        if (w.pty) {
          const exit = new Promise(resolve => { w.onExited = resolve; });
          let timeout;
          // Only close cancels cleanup waits: PTY exit must not release conout termination early.
          const deadline = new Promise(resolve => { timeout = trackTimer(w.cleanupTimers, resolve, EXIT_WAIT_MS, resolve); });
          try {
            try {
              if (!w.exited) await kill(w.pty, platform);
              else if (platform === 'win32') { try { w.pty.kill(); } catch {} }
            } catch (error) { w.stopFailure = true; throw error; }
            finally { if (platform === 'win32') await disposeWindowsPty(w.pty, deadline); }
            if (!w.exited) await Promise.race([exit, deadline]);
          } finally { clearTimer(w, timeout); w.onExited = null; }
        }
      } catch {}
      // A Stop may be asleep in settle or a tail may still hold a file. Cancel its wait and drain both before removal.
      clearTimers(w);
      await w.queue; await w.reading;
      if (!w.exited && w.epoch) screenPacket(w, '', true);
      for (const listener of w.listeners) { try { listener?.dispose(); } catch {} }
      for (let tries = 1; ; tries++) {
        try { remove(w.folder); break; }
        catch (error) {
          if (tries >= REMOVE_TRIES) {
            try { report(new Error('暂时无法清理角色终端的临时目录，下次启动会重试。', { cause: error })); } catch {}
            break;
          }
        }
        await new Promise(resolve => trackTimer(w.cleanupTimers, resolve, SETTLE_MS * tries, resolve));
      }
      workers.delete(w.id);
    })();
    return {
      start: async () => {}, resume: async () => { w.resume = spec.providerSessionId; },
      get pid() { return w.pty?.pid ?? null; },
      get executionExited() { return w.exited === true && !w.stopFailure; },
      answerRole: input => w.menu.answer(input, w.seq),
      async send({ clientMessageId, text, images }) {
        if (w.closed || w.exited || w.failed) return { status: 'rejected', reason: 'worker_ended' };
        if (!w.pty) {
          try { launch(w, text, clientMessageId, images); }
          catch (error) { error.beforeInput = !w.pty; throw error; }
          return { status: 'delivered' };
        }
        let attachments;
        try { attachments = imageMentions(w.briefs, images); }
        catch { return { status: 'rejected', reason: '这个角色收不了图片：终端无法保存或引用这次附件。' }; }
        const input = { clientMessageId, text, attachments, attempts: 0 };
        w.pending.push(input); flushInput(w);
        if (w.failed) return { status: 'rejected', reason: 'worker_input_write_failed' };
        return { status: w.inFlight === input ? 'delivered' : 'queued' };
      },
      close: () => w.close(),
    };
  }

  function writeKeys(w, data) { w.pty.write(data); }

  return {
    create,
    keyOf: id => byId(id)?.hooks?.key,
    // A hook-ingest event for a worker terminal (true when it is one; never reaches a project terminal).
    hook(event) {
      const w = byId(event?.terminalId);
      if (!w) return false;
      deliver(w, event.event, { sessionId: event.sessionId, toolUseId: event.toolUseId, agentId: event.agentId,
        requestId: event.requestId, elicitationId: event.elicitationId, payload: event.payload }, event.at);
      return true;
    },
    // An event-pipe event from a worker's command hooks, ordered by when the hook sent it; anything else naming a
    // worker is dropped here.
    event(event) {
      const w = byId(event?.projectId);
      if (!w) return false;
      if (event.sessionKey === w.key && event.type === 'agent-activity' && typeof event.hookEvent === 'string') {
        if (event.hookEvent === 'PermissionRequest' && typeof event.workerRefused === 'string' && event.workerRefused.length <= 160) {
          const id = event.requestId ?? null;
          observeHook(w, 'PermissionDenied', event, now());
          if (!id || id !== w.deniedPermission?.id) publish(w, 'worker.refused', { reason: 'needs approval', action: event.workerRefused });
          w.deniedPermission = { id };
          observeMenu(w);
          return true;
        }
        deliver(w, event.hookEvent, { sessionId: event.sessionId, sentAt: Number.isFinite(event.sentAt) ? event.sentAt : undefined,
          toolUseId: event.toolUseId, agentId: event.agentId, requestId: event.requestId, elicitationId: event.elicitationId,
          payload: { tool_name: event.menuTool ?? (event.hookEvent === 'PermissionRequest' ? event.message : undefined),
            ...(event.state === 'attention' && event.hookEvent === 'Notification' && { notification_type: 'permission_prompt' }) } });
      }
      return true;
    },
    register({ handle, listen, getWebContents, report: reportError }) {
      if (reportError) report = reportError;
      const owner = viewId => getWebContents ? getWebContents() : viewId;
      handle('worker-terminal:screen-snapshot', epoch => {
        const w = byEpoch(epoch);
        return screenMonitoring && w?.pty && !w.exited && !w.closed ? screen(w, w.chunks.join('')) : null;
      });
      listen('worker-terminal:screen-ready', () => {
        if (!screenMonitoring) return;
        for (const w of workers.values()) {
          if (w.pty && !w.exited && !w.closed) send('worker-terminal:screen', { ...screen(w, ''), snapshotRequired: true });
        }
      });
      listen('worker-terminal:menu', (epoch, seq, frame) => {
        const w = byEpoch(epoch);
        if (!w?.pty || w.exited || w.closed || w.seq !== seq) return;
        w.screenFrame = { seq, frame };
        observeMenu(w);
      });
      handle('worker-terminal:attach', (terminalId, callId, viewId = 'owner') => {
        const w = byCall(terminalId, callId), contents = owner(viewId);
        if (!w?.pty || w.closed || !contents) return null;
        watchContents(contents);
        w.attachments.set(contents, (w.attachments.get(contents) || 0) + 1);
        return { ...screen(w, w.chunks.join('')), awaiting: w.awaiting, exited: !!w.exited };
      });
      // Keys only from an attached split, only while the worker waits for the owner.
      listen('worker-terminal:keys', (terminalId, callId, epoch, data, viewId = 'owner') => {
        const w = byCall(terminalId, callId);
        if (w?.pty && w.attachments.has(owner(viewId)) && !w.exited && !w.closed && w.epoch === epoch && w.awaiting === 'owner'
            && typeof data === 'string' && data.length <= KEYS_LIMIT) {
          if (!isTerminalResponse(data)) {
            if (w.menu.answered) return;
            w.menu.ownerInput();
            // Ctrl+C and Ctrl+U clear the prompt; text following that clear starts a new draft. Enter waits for its hook.
            const cleared = Math.max(data.lastIndexOf('\x03'), data.lastIndexOf('\x15'));
            w.ownerDraft = cleared < 0 || cleared < data.length - 1;
            clearTimer(w, w.enterTimer);
          }
          writeKeys(w, data); flushInput(w);
        }
      });
      listen('worker-terminal:resize', (terminalId, callId, epoch, cols, rows, viewId = 'owner') => {
        const w = byCall(terminalId, callId);
        if (!w?.attachments.has(owner(viewId))) return;
        if (!w?.pty || w.exited || w.epoch !== epoch || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 2 || cols > 500 || rows > 250) return;
        if (w.cols === cols && w.rows === rows) return;
        w.cols = cols; w.rows = rows; w.pty.resize(cols, rows);
        if (screenMonitoring) { w.seq++; screenPacket(w, ''); }
      });
      listen('worker-terminal:detach', (terminalId, callId, viewId = 'owner') => {
        const w = byCall(terminalId, callId), contents = owner(viewId), count = w?.attachments.get(contents) || 0;
        if (count > 1) w.attachments.set(contents, count - 1); else w?.attachments.delete(contents);
      });
    },
    closeAll: () => Promise.all([...workers.values()].map(w => w.close())),
  };
}

module.exports = { createWorkerTerminals, meterRecord, workerHookSettings };
