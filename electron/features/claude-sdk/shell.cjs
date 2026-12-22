const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { spawn, execFile } = childProcess;
const { randomUUID } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');

// The Bash each Windows PATH leads to, found once: the Git probe and the folder scan are not repeated for every command.
const bashFound = new Map();
const pathOf = env => Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
const gitProbe = env => ({ env, windowsHide: true, encoding: 'utf8', timeout: 2000 });
// Git's Bash beside the folder `git --exec-path` named, or beside a git.exe on PATH.
function bashBeside(env, directory) {
  const executable = directory && path.resolve(directory, '../../../bin/bash.exe');
  if (executable && fs.existsSync(executable)) return executable;
  for (const folder of pathOf(env).split(';')) {
    if (!folder || !fs.existsSync(path.join(folder, 'git.exe'))) continue;
    const bash = [path.join(folder, 'bash.exe'), path.resolve(folder, '../bin/bash.exe'), path.resolve(folder, '../../bin/bash.exe')].find(file => fs.existsSync(file));
    if (bash) return bash;
  }
  throw new Error('找不到命令使用的 Bash。');
}
function shellExecutable(env, { platform = process.platform } = {}) {
  if (platform !== 'win32') return '/bin/bash';
  if (env.CLAUDE_CODE_GIT_BASH_PATH) return env.CLAUDE_CODE_GIT_BASH_PATH;
  // Use Git's Bash, as the installed CLI does on Windows; do not silently change shell syntax to cmd.
  const key = pathOf(env);
  if (!bashFound.has(key)) {
    let directory = '';
    try { directory = childProcess.execFileSync('git', ['--exec-path'], gitProbe(env)).trim(); } catch {}
    bashFound.set(key, bashBeside(env, directory));
  }
  return bashFound.get(key);
}
// shellExecutable for a command the main process runs: the first Git probe of a PATH is a child it waits for, not one it blocks on.
async function shellFile(env) {
  const key = pathOf(env);
  if (process.platform !== 'win32' || env.CLAUDE_CODE_GIT_BASH_PATH || bashFound.has(key)) return shellExecutable(env);
  const directory = await new Promise(resolve => {
    childProcess.execFile('git', ['--exec-path'], gitProbe(env), (error, stdout) => resolve(error ? '' : String(stdout).trim()));
  });
  if (!bashFound.has(key)) bashFound.set(key, bashBeside(env, directory));
  return bashFound.get(key);
}

const OUTPUT_LIMIT = 30000, TRUNCATED = '\n[输出已截断]';
const BODY_LIMIT = Math.max(0, OUTPUT_LIMIT - TRUNCATED.length);
// The output a command has written so far, kept to OUTPUT_LIMIT characters with the marker last; `output` sees each incremental delta.
function outputBuffer(output, clean) {
  let stdout = '', stderr = '', combined = '', emitted = 0, truncated = false;
  const pending = { stdout: '', stderr: '' };
  const emit = delta => {
    if (!delta) return;
    emitted += delta.length;
    output?.({ delta, stdout, stderr, combined: truncated || emitted >= combined.length ? combined : combined.slice(0, emitted) });
  };
  const appendCleaned = (field, text) => {
    if (truncated || !text) return;
    const remaining = OUTPUT_LIMIT - stdout.length - stderr.length;
    const clipped = text.slice(0, Math.max(0, remaining));
    if (field === 'stdout') stdout += clipped; else stderr += clipped;
    combined += clipped;
    if (text.length > remaining) {
      truncated = true;
      combined = combined.slice(0, BODY_LIMIT) + TRUNCATED;
      if (stderr.length >= TRUNCATED.length) stderr = stderr.slice(0, -TRUNCATED.length) + TRUNCATED;
      else { stdout = stdout.slice(0, OUTPUT_LIMIT - stderr.length - TRUNCATED.length); stderr += TRUNCATED; }
      emit(combined.slice(emitted));
      return;
    }
    // Hold back the final TRUNCATED.length characters until exit or overflow so streaming never overshoots final output.
    if (emitted < BODY_LIMIT) emit(combined.slice(emitted, Math.min(combined.length, BODY_LIMIT)));
  };
  return {
    append(field, text) {
      if (truncated || !text) return;
      if (typeof clean?.split !== 'function') return appendCleaned(field, clean ? clean(text) : text);
      const { ready, pending: hold } = clean.split(pending[field] + text);
      pending[field] = hold;
      appendCleaned(field, ready);
    },
    result(exitCode) {
      if (!truncated) {
        const abort = exitCode === null;
        for (const field of ['stdout', 'stderr']) {
          if (!pending[field]) continue;
          const tail = pending[field]; pending[field] = '';
          const resolved = typeof clean?.finishPending === 'function' ? clean.finishPending(tail, abort)
            : abort && tail.length > 4 ? '<secret>' : clean ? clean(tail) : tail;
          appendCleaned(field, resolved);
        }
      }
      pending.stdout = ''; pending.stderr = '';
      if (!truncated && emitted < combined.length) emit(combined.slice(emitted));
      return { exitCode, stdout, stderr, combined };
    },
  };
}

function runShell({ env, ...options }) {
  const safe = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:ANTHROPIC_|OPENAI_|CLAUDE_CODE_(?:OAUTH|API_KEY|AUTH|SESSION_ACCESS_TOKEN)|CLAUDE_(?:OAUTH|API_KEY|AUTH)|CODEX_(?:API_KEY|AUTH|ACCESS_TOKEN)|AWS_(?:ACCESS_KEY_ID$|ACCESS_KEY$|SECRET_ACCESS_KEY$|SESSION_TOKEN$|SECURITY_TOKEN$|WEB_IDENTITY_TOKEN_FILE$|CONTAINER_AUTHORIZATION_TOKEN(?:_FILE)?$|BEARER_TOKEN_BEDROCK$)|AZURE_|GOOGLE_APPLICATION_CREDENTIALS$)|(?:^|_)(?:API_KEY|API_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|SECRET_ACCESS_KEY)$/i.test(key)));
  return shellFile(safe).then(file => spawnShell(file, safe, options));
}

function spawnShell(file, safe, { cwd, command, signal, output, clean, timeout = 120000 }) {
  return new Promise((resolve, reject) => {
    // Keep the parent alive while background jobs own the pipes. Cancellation can then
    // reap its whole Windows tree even after the submitted command itself has returned.
    const directory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'agentrix-shell-'));
    const receipt = path.join(directory, 'exit').replaceAll('\\', '/');
    const quoted = "'" + receipt.replaceAll("'", "'\\''") + "'";
    let finishClose; const closed = new Promise(resolve => { finishClose = resolve; });
    let child, stopped = false, settled = false, polling = true, drain, timer;
    const buffer = outputBuffer(output, clean);
    const cleanup = () => {
      polling = false; clearTimeout(timer); clearTimeout(drain);
      signal.removeEventListener('abort', stop);
      try { fs.rmSync(directory, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 }); } catch {}
      finishClose();
    };
    const result = code => {
      if (settled) return;
      settled = true; polling = false; clearTimeout(timer); clearTimeout(drain);
      resolve({ ...buffer.result(stopped ? null : code), closed });
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      const done = () => { child.stdout.destroy(); child.stderr.destroy(); result(null); };
      if (process.platform === 'win32' && child.exitCode === null && child.signalCode === null) {
        execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 5000 }, error => { if (error) child.kill('SIGKILL'); done(); });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        done();
      }
    };
    try {
      child = spawn(file, ['-c', command + '\n__agentrix_exit=$?\nprintf "%s" "$__agentrix_exit" > ' + quoted + '\nwait\nexit "$__agentrix_exit"'],
        { cwd, env: safe, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) { cleanup(); reject(error); return; }
    timer = setTimeout(stop, timeout); timer.unref?.();
    signal.addEventListener('abort', stop, { once: true }); if (signal.aborted) stop();
    const append = (field, value) => { if (!settled) buffer.append(field, value.toString()); };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', value => append('stdout', value)); child.stderr.on('data', value => append('stderr', value));
    // The receipt is read without holding the main process, one read at a time, until the command has returned.
    void (async () => {
      while (polling && !drain) {
        const code = await fs.promises.readFile(receipt, 'utf8').catch(() => null);
        if (!polling || drain) return;
        // Finite commands usually close immediately. Services return after a bounded drain,
        // while the owned parent remains cancellable until session close.
        if (/^-?\d+$/.test(code ?? '')) { drain = setTimeout(() => result(Number(code)), 100); return; }
        await new Promise(next => setTimeout(next, 20).unref?.());
      }
    })();
    child.once('error', error => { bashFound.delete(pathOf(safe)); cleanup(); reject(error); });
    child.once('close', code => { result(code); cleanup(); });
  });
}

// runShell's counterpart for an SSH project: the command runs on the server, in the project folder (the worker's shell-open), with
// the same time limit, output limit and stop. The worker says when the command itself returned; jobs it left running keep the
// remote process, which `closed` waits for, until the session stops them.
function remoteShell(connection) {
  return ({ command, signal, output, clean, timeout = 120000 }) => new Promise((resolve, reject) => {
    const processId = randomUUID(), buffer = outputBuffer(output, clean), decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    let settled = false, stopped = false, exited = false, exitText = '', drain, timer, finishClose;
    const closed = new Promise(done => { finishClose = done; });
    // A close the server did not take leaves no one to send its shell-exit: the process is over as far as this side can tell.
    const close = () => connection.request('shell-close', { processId }).catch(() => { if (!exited) ended(null); });
    const result = code => {
      if (settled) return;
      settled = true; clearTimeout(timer); clearTimeout(drain);
      resolve({ ...buffer.result(stopped ? null : code), closed });
    };
    const ended = code => {
      exited = true;
      connection.events.off('shell-process', receive); connection.events.off('exit', lost); signal.removeEventListener('abort', stop);
      result(code); finishClose();
    };
    const stop = () => { if (stopped) return; stopped = true; result(null); if (!exited) void close(); };
    const lost = () => ended(null);
    const receive = message => {
      if (message.processId !== processId) return;
      if (message.type === 'shell-exit') return ended(message.code);
      const text = Buffer.from(message.data, 'base64');
      if (message.stream === 'exit') {
        // Buffer fragmented exit digits and parse once after the drain window, as runShell drains its pipes.
        if (!settled && exitText.length < 32) exitText += text.toString('utf8');
        if (!settled && /^-?\d+$/.test(exitText.trim())) {
          clearTimeout(drain);
          drain = setTimeout(() => {
            const code = exitText.trim();
            if (/^-?\d+$/.test(code)) result(Number(code));
          }, 100);
        }
      } else if (!settled && decoders[message.stream]) buffer.append(message.stream, decoders[message.stream].write(text));
    };
    connection.events.on('shell-process', receive); connection.events.on('exit', lost);
    timer = setTimeout(stop, timeout); timer.unref?.();
    signal.addEventListener('abort', stop, { once: true });
    connection.request('shell-open', { processId, command }, { timeout: 30000, timeoutMessage: '远端运行命令超时，请重试。' }).then(() => {
      if (stopped) void close();
    }, error => {
      connection.events.off('shell-process', receive); connection.events.off('exit', lost); signal.removeEventListener('abort', stop);
      clearTimeout(timer); finishClose();
      if (!settled) { settled = true; reject(error); }
    });
    if (signal.aborted) stop();
  });
}

module.exports = { runShell, remoteShell, shellExecutable };
