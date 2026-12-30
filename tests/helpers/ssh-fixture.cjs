const fs = require('node:fs/promises');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { generateKeyPairSync, randomBytes } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const Module = require('node:module');
// ssh2 loads its optional native ciphers when they are built. Node 24 aborts when one of them is collected (an assertion in the
// addon's destructor), which ended whole test files at random; without the addon ssh2 uses Node's own crypto.
const { _load } = Module;
Module._load = (request, ...rest) => {
  if (request.endsWith('sshcrypto.node')) throw new Error('The fixture runs ssh2 without its native ciphers.');
  return _load(request, ...rest);
};
const { Server, utils } = require('ssh2');
Module._load = _load;
const { listDirectory, readProjectFile, saveProjectFile, fileRevision, resolveProjectPath } = require('../../electron/project-files.cjs');
const { readGitRaw } = require('../../electron/project-git.cjs');

function deadline(promise, milliseconds, message) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), milliseconds);
  })]).finally(() => clearTimeout(timer));
}

async function processTree(pid, known = []) {
  const { stdout } = await execute('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,stat=,comm='], { timeout: 1000, maxBuffer: 4 * 1024 * 1024 });
  const rows = stdout.trim().split('\n').map(line => {
    const [, id, parent, group, state, name] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line) || [];
    return { pid: Number(id), parent: Number(parent), group: Number(group), state,
      name: path.basename(name || '').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 32) };
  });
  const ids = new Set([pid, ...known]);
  // The shell may already have exited while Python holds its stdio and process group alive.
  for (const row of rows) if (row.group === pid) ids.add(row.pid);
  let count;
  do { count = ids.size; for (const row of rows) if (ids.has(row.parent)) ids.add(row.pid); } while (count !== ids.size);
  return rows.filter(row => ids.has(row.pid) && !row.state.startsWith('Z'));
}

// Each native fixture worker owns a POSIX process group. Snapshot before signalling its shell: Python's PTY
// children can create their own sessions, and killing just the shell loses their ancestry while they retain stdio.
class SSHWorker {
  constructor(child, diagnostic = () => {}, { graceMs = 500, timeoutMs = 2000 } = {}) {
    this.child = child; this.diagnostic = diagnostic; this.graceMs = graceMs; this.timeoutMs = timeoutMs;
    this.stdoutBytes = 0; this.stderrBytes = 0;
    child.stdout?.on('data', chunk => { this.stdoutBytes += chunk.length; });
    child.stderr?.on('data', chunk => { this.stderrBytes += chunk.length; });
    this.closed = new Promise(resolve => child.once('close', () => { this.didClose = true; resolve(); }));
    child.on('error', error => diagnostic('[ssh-fixture] worker error code=' + (/^E[A-Z0-9_]+$/.test(error.code) ? error.code : 'EIO')));
  }
  close() { return this.closing ||= this.stop(); }
  async stop() {
    const { child, diagnostic, graceMs, timeoutMs } = this;
    if (this.didClose) return;
    const pid = child.pid;
    let rows = [], scanFailure;
    const denied = new Set();
    const signal = (id, value) => {
      if (!Number.isInteger(id) || id === 0 || Math.abs(id) === process.pid) return;
      try { process.kill(id, value); } catch (error) {
        if (!['ESRCH', 'EPERM'].includes(error.code)) throw error;
        // macOS may deny a stale group or zombie. Only close + the final ps scan can establish it has exited.
        if (error.code === 'EPERM' && !denied.has(id)) {
          denied.add(id);
          if (denied.size <= 8) diagnostic(`[ssh-fixture] cleanup signal denied pid=${id} signal=${value} code=EPERM`);
        }
      }
    };
    if (process.platform !== 'win32' && pid) {
      // Freeze parents before the final scan so cleanup cannot race another descendant spawn.
      signal(-pid, 'SIGSTOP');
      try {
        rows = await processTree(pid);
        for (const row of rows) signal(row.pid, 'SIGSTOP');
        rows = await processTree(pid, rows.map(row => row.pid));
      } catch (error) { scanFailure = error; }
      for (const row of [...rows].reverse()) signal(row.pid, 'SIGTERM');
      signal(-pid, 'SIGTERM');
      for (const row of rows) signal(row.pid, 'SIGCONT');
      signal(-pid, 'SIGCONT');
    } else child.kill();
    let forced = false;
    try { await deadline(this.closed, graceMs, 'grace expired'); }
    catch { forced = true; }
    if (forced) diagnostic(`[ssh-fixture] cleanup force pid=${pid || 0} stdoutBytes=${this.stdoutBytes} stderrBytes=${this.stderrBytes}`);
    // Kill the saved PTY descendants even if the shell exited first; closing stdout is part of reaping the worker.
    if (process.platform === 'win32' && pid) {
      if (forced) await execute('taskkill.exe', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, timeout: 1500 }).catch(error => {
        if (!this.didClose) throw new Error('SSH fixture taskkill failed for pid=' + pid + ' code=' + (Number.isInteger(error.code) ? error.code : 'EIO'));
      });
    } else {
      for (const row of [...rows].reverse()) {
        diagnostic(`[ssh-fixture] cleanup reap pid=${row.pid} name=${row.name}`);
        signal(row.pid, 'SIGKILL');
      }
      signal(-pid, 'SIGKILL');
    }
    try { await deadline(this.closed, timeoutMs, 'SSH fixture worker did not close: pid=' + (pid || 0) +
      ' exitCode=' + child.exitCode + ' signal=' + child.signalCode + ' stdoutBytes=' + this.stdoutBytes + ' stderrBytes=' + this.stderrBytes); }
    catch (error) {
      child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy(); child.unref();
      throw error;
    }
    if (process.platform !== 'win32' && pid) {
      const end = Date.now() + timeoutMs, ids = [...rows.map(row => row.pid), ...[...denied].filter(id => id > 0)];
      let live;
      do {
        live = await processTree(pid, ids);
        if (!live.length) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      } while (Date.now() < end);
      if (live.length) throw new Error('SSH fixture descendants did not exit: ' + live.map(row => `pid=${row.pid} name=${row.name} state=${row.state}`).join(', '));
    }
    if (scanFailure) throw new Error('SSH fixture process-tree scan failed for pid=' + pid + ': ' +
      (scanFailure.killed ? 'deadline exceeded' : 'process listing unavailable'));
  }
}

// probe: what the fake worker says of the outside network (reachable, unreachable, no_curl, or old: a worker without the request).
async function createSSHFixture({ password = false, unknownHost = false, nativeWorker = process.platform !== 'win32',
  diagnostic = () => {}, probe = 'reachable' } = {}) {
  const prefix = path.join(os.tmpdir(), 'agentrix-ssh-test-');
  const directory = await fs.mkdtemp(prefix);
  const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const clientKey = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const userKey = utils.parseKey(clientKey);
  const identity = path.join(directory, 'identity');
  await fs.writeFile(identity, clientKey, { mode: 0o600 });
  if (process.platform === 'win32') execFileSync('icacls.exe', [identity, '/inheritance:r', '/grant:r', `${process.env.USERDOMAIN || '.'}\\${os.userInfo().username}:(F)`], { windowsHide: true, stdio: 'pipe', timeout: 5000 });
  const project = path.join(directory, '项目 with spaces');
  const home = path.join(directory, 'home');
  await fs.mkdir(project); await fs.mkdir(home);
  await fs.mkdir(path.join(home, 'bin'));
  await fs.writeFile(path.join(home, '.bashrc'), 'export PATH="$HOME/bin:$PATH"\nPS1="SSH_TEST> "\n');
  const secret = '测试口令-' + randomBytes(12).toString('hex');
  const connections = new Set(), sockets = new Set(), children = new Set(), failures = [];
  let workers = 0, closing;
  // The fake worker's answer, changeable between requests; how often it was asked; a promise an answer waits for.
  const network = { answer: probe, asked: 0, wait: null };
  // A promise the fake shell's banner and first prompt wait for: a server whose login files take their time.
  const prompt = { wait: null };
  const server = new Server({ hostKeys: [hostKey] }, client => {
    connections.add(client);
    client.on('error', () => {});
    client.on('close', () => connections.delete(client));
    client.on('authentication', context => {
      if (context.username !== 'fixture') return context.reject();
      if (password) { if (context.method === 'password' && context.password === secret) context.accept(); else context.reject(['password']); return; }
      if (context.method === 'publickey' && context.key.data.equals(userKey.getPublicSSH()) && (!context.signature || userKey.verify(context.blob, context.signature, context.hashAlgo) === true)) context.accept();
      else context.reject(['publickey']);
    });
    client.on('ready', () => client.on('session', accept => {
      const session = accept();
      session.on('exec', (accept, _reject, info) => {
        const channel = accept();
        workers++;
        if (nativeWorker) {
          const child = spawn('/bin/sh', ['-c', info.command], { cwd: project, env: { ...process.env, HOME: home, CODEX_HOME: path.join(home, '.codex'),
            CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_SECURESTORAGE_CONFIG_DIR: path.join(home, '.claude') },
            detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
          const worker = new SSHWorker(child, diagnostic); children.add(worker);
          diagnostic('[ssh-fixture] worker spawned pid=' + child.pid);
          channel.pipe(child.stdin); child.stdout.pipe(channel, { end: false }); child.stderr.pipe(channel.stderr, { end: false });
          child.stdin.on('error', () => {}); channel.on('error', () => {});
          // Retain the record until fixture teardown: close may fire while its descendant reaper still runs.
          child.on('close', code => { try { channel.exit(code || 0); channel.end(); } catch { } });
          channel.on('close', () => { void worker.close().catch(error => { failures.push(error); diagnostic(error.message); }); });
        } else {
          // Windows exercises the real OpenSSH transport and askpass, while
          // Linux CI executes the actual Python worker and remote PTY.
          // Each terminal is a channel of the one worker (remote-connection.cjs), named in every message both ways.
          let buffer = ''; let started = false;
          const shells = new Map();
          const send = (name, value) => channel.write('PGW1 ' + JSON.stringify({ ...value, channel: name }) + '\n');
          const print = (name, text) => send(name, { type: 'data', data: Buffer.from(text).toString('base64') });
          const event = (name, type, fields) => {
            const shell = shells.get(name);
            send(name, { type: 'event', event: { type, projectId: shell.projectId, sessionKey: shell.token, sequence: ++shell.sequence, ...fields } });
          };
          // The real shell reports a prompt, then prints it.
          const promptAt = name => {
            const { cwd } = shells.get(name);
            event(name, 'shell-prompt', { codexAvailable: true, ...(cwd && { cwd }) }); print(name, 'SSH_TEST> ');
          };
          // What the real shell does with a typed line: `agentrix` prints its own line and asks the desktop for the view, `cd`
          // moves, and each line ends with the next prompt. What is typed before the first prompt waits for it, as in readline.
          const typed = name => {
            const shell = shells.get(name);
            if (!shell.prompted || !/[\r\n]/.test(shell.line)) return;
            const word = shell.line.trim(); shell.line = '';
            if (word.startsWith('cd ')) shell.cwd = word.slice(3);
            if (word === 'agentrix') { print(name, '已向 Kapelo 发出进入版面的请求。\r\n'); event(name, 'open-view'); }
            promptAt(name);
          };
          const request = async message => {
            const local = { path: project };
            if (message.op === 'network-probe') {
              network.asked++; await network.wait;
              if (network.answer === 'old') throw new Error('不支持的远程请求。');
              const reachable = network.answer === 'reachable';
              return { reachable, reason: reachable ? 'ok' : network.answer,
                detail: network.answer === 'unreachable' ? 'curl: (6) Could not resolve host: www.google.com' : '' };
            }
            if (message.op === 'directory') return listDirectory(local, message.path, message.offset || 0);
            if (message.op === 'git') return readGitRaw(project, message.action, message.value);
            if (message.op === 'preview') return readProjectFile(local, message.path, message.page || 0);
            if (message.op === 'save-file') return saveProjectFile(local, message.path, message.page || 0, message.revision, Buffer.from(message.data, 'base64').toString('utf8'));
            if (message.op === 'stat') {
              const filename = await resolveProjectPath(local, message.path);
              const info = await fs.stat(filename);
              return { size: info.size, revision: fileRevision(info), file: info.isFile(), directory: info.isDirectory(), realPath: path.relative(await fs.realpath(project), filename).replace(/\\/g, '/') };
            }
            if (message.op === 'read') {
              const filename = await resolveProjectPath(local, message.path);
              const handle = await fs.open(filename, 'r');
              try { const bytes = Buffer.alloc(message.length); const { bytesRead } = await handle.read(bytes, 0, bytes.length, message.offset); return bytes.subarray(0, bytesRead).toString('base64'); }
              finally { await handle.close(); }
            }
            return null;
          };
          channel.on('data', chunk => {
            buffer += chunk.toString();
            let at;
            while ((at = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
              if (!started) { started = true; continue; }
              const message = JSON.parse(line), name = message.channel;
              if (message.op === 'open') {
                const shell = { projectId: message.projectId, token: message.token, sequence: 0, line: '', prompted: false };
                shells.set(name, shell);
                send(name, { type: 'ready', info: { root: '/srv/fixture', branch: 'main', platform: 'linux' } });
                const first = () => { print(name, '\x1b[36m  KAPELO / SSH\x1b[0m\r\n\r\n'); shell.prompted = true; promptAt(name); typed(name); };
                if (prompt.wait) void prompt.wait.then(first); else first();
              } else if (message.op === 'input') {
                send(name, { type: 'data', data: message.data });
                shells.get(name).line += Buffer.from(message.data, 'base64').toString('utf8'); typed(name);
              }
              else if (message.id) request(message).then(value => send(name, { type: 'response', id: message.id, ok: true, value }), error => send(name, { type: 'response', id: message.id, ok: false, error: error.message }));
            }
          });
          // The worker ends with its input, once the last terminal is closed.
          channel.on('end', () => { try { channel.exit(0); channel.end(); } catch { } });
        }
      });
    }));
  });
  // Track transports before SSH authentication, so a peer that never handshakes cannot hold close() forever.
  const listener = net.createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    server.injectSocket(socket);
  });
  const close = () => {
    return closing ||= (async () => {
      const errors = [], active = [...children];
      diagnostic(`[ssh-fixture] cleanup begin workers=${active.length} connections=${connections.size}`);
      const stopped = Promise.allSettled(active.map(worker => worker.close()));
      const serverClosed = new Promise(resolve => listener.close(resolve));
      for (const connection of connections) connection.end();
      try { await deadline(serverClosed, 500, 'SSH fixture clients did not disconnect'); }
      catch {
        diagnostic('[ssh-fixture] cleanup force connections=' + sockets.size);
        for (const socket of sockets) socket.destroy();
      }
      try { await deadline(serverClosed, 1500, 'SSH fixture server did not close: connections=' + connections.size); }
      catch (error) { listener.unref(); errors.push(error); }
      for (const result of await stopped) if (result.status === 'rejected') errors.push(result.reason);
      errors.push(...failures.filter(error => !errors.includes(error)));
      if (!path.resolve(directory).startsWith(prefix)) throw new Error('Unsafe test cleanup path');
      try { if (!errors.length) await deadline(fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }), 3000, 'SSH fixture directory cleanup exceeded 3000ms'); }
      catch (error) { errors.push(error); }
      diagnostic('[ssh-fixture] cleanup complete failures=' + errors.length);
      if (errors.length) throw new AggregateError(errors, 'SSH fixture cleanup failed: ' + errors.map(error => error.message).join('; '));
    })();
  };

  try {
    await deadline(new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); }),
      3000, 'SSH fixture listener did not start');
    diagnostic('[ssh-fixture] listening');
    const port = listener.address().port;
    const knownHosts = path.join(directory, 'known_hosts');
    const key = utils.parseKey(hostKey);
    await fs.writeFile(knownHosts, unknownHost ? '' : `[127.0.0.1]:${port} ${key.type} ${key.getPublicSSH().toString('base64')}\n`);
    const configFile = path.join(directory, 'config');
    const quoted = value => '"' + value.replace(/\\/g, '/') + '"';
    await fs.writeFile(configFile, `Host fixture\n  HostName 127.0.0.1\n  Port ${port}\n  User fixture\n  IdentityFile ${quoted(identity)}\n  IdentitiesOnly yes\n  UserKnownHostsFile ${quoted(knownHosts)}\n  StrictHostKeyChecking ${unknownHost ? 'ask' : 'yes'}\n  LogLevel ERROR\n`);
    return { directory, home, project, secret, configFile, knownHosts, port, network, prompt,
      // How many SSH connections started a worker.
      get workers() { return workers; },
      snapshot() {
        return { connections: connections.size, transports: sockets.size, workers: workers, active: [...children].filter(worker => !worker.didClose).slice(0, 8).map(worker => ({
          pid: worker.child.pid || 0, exitCode: worker.child.exitCode, signal: worker.child.signalCode,
          stdoutBytes: worker.stdoutBytes, stderrBytes: worker.stderrBytes,
        })) };
      },
      close,
    };
  } catch (error) {
    try { await close(); } catch (cleanup) { throw new AggregateError([error, cleanup], "SSH fixture setup and cleanup failed."); }
    throw error;
  }
}

// A host's worker for a native Claude Code session, without SSH: a link (RemoteConnection's `connect`) that answers the channel's
// open and the worker's claude-* operations, and runs the stand-in CLI (tests/fixtures/claude-sdk-cli.cjs) as the server's own
// `claude`: in `folder`, on `serverEnv` with the desktop's switches over it. `check` answers claude-check: a value, or an
// error with the worker's code. claude-transcript reads where the stand-in keeps a conversation, as the worker reads the real
// CLI's (CLAUDE_CONFIG_DIR/projects/<folder>/<id>.jsonl); shell-open runs an owner's command with bash in `folder` and says its exit
// code when it returns, as the worker does. `spawn` is the test's process scope (tests/fixtures/claude-sdk-processes.cjs).
// `requests` keeps every message the desktop sent. `open` may refuse a claude-open with the worker's error. `serve` gives the channel
// the worker's two sockets a role helper uses there (its events, and its connection to the desktop's role control, carried over
// the channel with `roleTools`), as the worker installs them for a conductor lead; closing the channel ends its processes and
// carried connections, as the worker's stop does. With `bootstrap` (the worker's dispatch.json), a view's channel answers its open
// with the lead's role tools, the server's helper on `roleTools`, and writes the mode and seats its open or a later claude-lead
// carries beside it, as the worker's write_claude_lead does (`.mode`, `.seats`).
// `operations` adds or replaces the worker's answers to other requests (each gets the message and the channel's deliver).
function claudeHost({ spawn, folder, serverEnv, info, check = () => ({ version: '2.1.317' }), open = () => null, roleTools, bootstrap, operations: extra = {} }) {
  const requests = [], children = new Map(), cli = path.join(__dirname, '..', 'fixtures', 'claude-sdk-cli.cjs');
  const carried = new Map(), servers = [];
  // As the worker's claude_open and shell_open do, each child leads a process group of its own on POSIX, and its close ends
  // the whole group (remote-worker.py end_tree): a role's commands left behind would outlive the process they belong to.
  const start = (command, args, options) => spawn(command, args, { detached: process.platform !== 'win32', ...options });
  const end = child => {
    if (!child) return;
    // The group outlives its leader while a member still runs, so it is signalled even after the leader exited.
    if (process.platform !== 'win32' && child.pid) {
      try { return void process.kill(-child.pid, 'SIGKILL'); } catch { }
    }
    child.kill();
  };
  let link, carriedNext = 0;
  const realTarget = file => {
    let parent = file;
    const suffix = [];
    while (!existsSync(parent)) {
      const next = path.dirname(parent);
      if (next === parent) return null;
      suffix.unshift(path.basename(parent)); parent = next;
    }
    return path.join(require('node:fs').realpathSync.native(parent), ...suffix);
  };
  const { writeSeatMap } = require('../../electron/features/agents/call-seat.cjs');
  const writeLead = lead => {
    if (!bootstrap || !lead) return;
    require('node:fs').writeFileSync(bootstrap + '.mode', lead.conductor === true ? 'conductor' : 'native');
    require('node:fs').writeFileSync(bootstrap + '.seats', writeSeatMap(lead.seatsMap ?? {}));
  };
  const leadTools = agent => bootstrap && roleTools ? { command: roleTools.command, args: [roleTools.script, 'mcp', agent],
    env: { PATH: roleTools.path, AGENTRIX_BOOTSTRAP: bootstrap, AGENTRIX_DISPATCH_DEPTH: '0', AGENTRIX_REMOTE_ROLE_TOOLS: '1' } } : undefined;
  const operations = {
    'claude-lead': message => { writeLead(message.claudeLead); return true; },
    'real-paths': message => ({ paths: message.paths.map(realTarget) }),
    'control-data': message => { carried.get(message.connection)?.write(Buffer.from(message.data, 'base64')); },
    'control-close': message => { carried.get(message.connection)?.end(); },
    'claude-check': () => check(),
    'claude-transcript': message => {
      const file = path.join(serverEnv.CLAUDE_CONFIG_DIR, 'projects', folder.replace(/[^A-Za-z0-9]/gu, '-'), `${message.sessionId}.jsonl`);
      if (!existsSync(file)) return Object.assign(new Error('no transcript'), { code: 'claude_transcript_missing' });
      const data = readFileSync(file).subarray(message.offset);
      return { size: message.offset + data.length, skipped: 0, data: data.toString('base64') };
    },
    'claude-open': (message, deliver) => {
      const refused = open(message);
      if (refused) return refused;
      // A role's process runs without the variables the desktop names, as the worker's claude_open does; a role start without them is refused.
      if (message.cwd && !message.hidden?.length) return new Error('Invalid remote Claude Code environment.');
      const hidden = (message.hidden ?? []).map(rule => new RegExp(rule, 'i'));
      const base = Object.fromEntries(Object.entries(serverEnv).filter(([name]) => !hidden.some(rule => rule.test(name))));
      const child = start(process.execPath, [cli, 'claude', ...message.args], { cwd: message.cwd ?? folder, env: { ...base, ...message.env }, stdio: ['pipe', 'pipe', 'pipe'] });
      children.set(message.processId, child);
      const data = stream => chunk => deliver({ type: 'claude-data', processId: message.processId, stream, data: chunk.toString('base64') });
      child.stdout.on('data', data('stdout')); child.stderr.on('data', data('stderr'));
      child.once('close', code => deliver({ type: 'claude-exit', processId: message.processId, code }));
      return { started: true };
    },
    'shell-open': (message, deliver) => {
      const { shellExecutable } = require('../../electron/features/claude-sdk/shell.cjs');
      const child = start(shellExecutable(process.env), ['-c', message.command], { cwd: folder, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      children.set(message.processId, child);
      const data = stream => chunk => deliver({ type: 'shell-data', processId: message.processId, stream, data: chunk.toString('base64') });
      child.stdout.on('data', data('stdout')); child.stderr.on('data', data('stderr'));
      child.once('close', code => {
        if (code !== null) data('exit')(Buffer.from(String(code)));
        deliver({ type: 'shell-exit', processId: message.processId, code });
      });
      return { started: true };
    },
    'shell-close': message => { end(children.get(message.processId)); return {}; },
    'claude-input': message => { children.get(message.processId)?.stdin.write(Buffer.from(message.data, 'base64')); return {}; },
    'claude-eof': message => { children.get(message.processId)?.stdin.end(); return {}; },
    'claude-close': message => { end(children.get(message.processId)); return {}; },
    // The worker's dispatch_stop: the server's helper queues the owner's stop in the run's inbox.
    'dispatch-stop': message => new Promise(resolve => {
      const child = spawn(roleTools.command, [roleTools.script, 'stop', message.runId, '--events', 'jsonl', '--reason', 'owner', '--cwd', message.cwd],
        { cwd: message.cwd, env: { ...serverEnv, ...leadTools('claude').env }, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; });
      child.once('close', code => {
        const codes = out.split('\n').flatMap(line => { try { const event = JSON.parse(line); return event.id === message.runId ? [event.code ?? event.type] : []; } catch { return []; } });
        resolve(code ? { status: 'rejected', reason: 'stop_failed' } : codes.includes('stop_queued') ? { status: 'queued' } : { status: 'rejected', reason: 'worker_ended_before_read' });
      });
    }),
  };
  Object.assign(operations, extra);
  const pipe = name => process.platform === 'win32' ? `\\\\.\\pipe\\agx-fixture-${name}-${randomBytes(8).toString('hex')}`
    : path.join(serverEnv.AGENTRIX_FAKE_OUTPUT, `${name}.sock`);
  const listen = (address, accept) => new Promise((resolve, reject) => {
    const server = net.createServer(accept);
    servers.push(server);
    server.once('error', reject); server.listen(address, () => resolve(address));
  });
  // A connection's first line: what the worker reads before it carries or relays anything.
  const firstLine = (socket, use) => {
    let buffer = Buffer.alloc(0);
    const read = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf(10);
      if (end < 0) return;
      socket.off('data', read);
      use(JSON.parse(buffer.subarray(0, end).toString('utf8')), buffer.subarray(end + 1));
    };
    socket.on('data', read); socket.on('error', () => {});
  };
  async function serve({ projectId, sessionKey }) {
    const capability = randomBytes(32).toString('hex');
    let sequence = 0;
    const pipeName = await listen(pipe('events'), socket => firstLine(socket, event => {
      socket.end();
      if (event.sessionKey !== sessionKey || event.projectId !== projectId) return;
      link?.connection.receive({ type: 'event', event: { ...event, sessionKey, sequence: ++sequence } });
    }));
    const controlAddress = await listen(pipe('control'), socket => firstLine(socket, (frame, rest) => {
      const { sessionKey: key, capability: offered, ...register } = frame;
      if (key !== sessionKey || offered !== capability || register.projectId !== projectId || !link) return socket.destroy();
      const id = ++carriedNext, deliver = value => link?.connection.receive(value);
      carried.set(id, socket);
      deliver({ type: 'control-open', connection: id, register, roleTools });
      const data = chunk => deliver({ type: 'control-data', connection: id, data: chunk.toString('base64') });
      if (rest.length) data(rest);
      socket.on('data', data);
      socket.once('close', () => { if (carried.delete(id)) deliver({ type: 'control-close', connection: id }); });
    }));
    return { pipeName, projectId, sessionKey, controlAddress, controlCapability: capability };
  }
  const stop = () => {
    for (const child of children.values()) end(child);
    for (const [id, socket] of carried) { carried.delete(id); socket.destroy(); }
  };
  return { requests, serve, children, close: () => { stop(); for (const server of servers) server.close(); }, connect: () => ({
    key: 'fake host',
    attach(connection) { this.connection = connection; link = this; return 1; },
    detach() { if (link === this) { link = null; stop(); } },
    send(message) {
      const deliver = value => this.connection.receive(value);
      requests.push(message);
      if (message.op === 'open') {
        if (message.native) writeLead(message.claudeLead);
        const tools = message.native && leadTools(message.nativeAgent ?? 'codex');
        return queueMicrotask(() => deliver({ type: 'ready', info: { ...info, nativeAgent: message.nativeAgent, ...(tools && { roleServer: tools }) } }));
      }
      const answer = operations[message.op]?.(message, deliver);
      if (!message.id) return;
      if (answer instanceof Promise) return void answer.then(value => deliver({ type: 'response', id: message.id, ok: true, value }));
      if (answer instanceof Error) return deliver({ type: 'response', id: message.id, ok: false, error: answer.message, code: answer.code });
      deliver({ type: 'response', id: message.id, ok: true, value: answer ?? null });
    },
  }) };
}

module.exports = { createSSHFixture, SSHWorker, claudeHost };
