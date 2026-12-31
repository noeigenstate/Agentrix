const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { StringDecoder } = require('node:string_decoder');
const { sshArguments, readSSHSettings } = require('./ssh-config.cjs');
const { APP_NAME } = require('./shared/app-name.cjs');

// One SSH connection to a host carries every terminal opened there: the first one starts the worker on the server
// (integration/remote-worker.py) and each terminal is a channel of it, with its own folder, shell and requests. A
// terminal after the first opens without another handshake, login or password.
const links = new Map();
// Every ssh process a link started that has not exited yet, closed links included: quitting ends them all.
const children = new Set();
const REQUEST_LIMIT = 64;
// The worker's failure codes that say why a CLI cannot start on the server, kept on the request's error.
const CLI_CODES = new Set(['codex_cli_required', 'agy_cli_required', 'agy_cli_outdated', 'agy_role_server_conflict', 'claude_cli_required', 'claude_cli_outdated',
  'claude_transcript_missing']);
// What a worker answers to a request it does not know (remote-worker.py): it is older than this Agentrix.
const UNKNOWN_REQUEST = '不支持的远程请求。';

// The error of a request whose channel is gone: the reason's own words, and a code that says so.
const lostChannel = error => Object.assign(new Error(error.message), { code: error.code ?? 'ssh_disconnected' });
// The error of a request the server answered with { ok: false }.
function remoteRefusal({ error, code }) {
  const message = String(error || '远程请求失败。');
  const known = CLI_CODES.has(code) ? code : message === UNKNOWN_REQUEST ? 'ssh_worker_outdated' : null;
  return Object.assign(new Error(message), { remoteError: true, ...(known && { code: known }) });
}

class RemoteLink {
  constructor(key, ssh, { integrationDir, auth, sshPath, askpassPath }) {
    this.key = key; this.auth = auth; this.channels = new Map(); this.nextChannel = 0; this.buffer = ''; this.closed = false; this.holds = 0;
    this.decoder = new StringDecoder('utf8'); this.errorDecoder = new StringDecoder('utf8');
    this.authId = randomUUID();
    const authEnv = auth.register(this.authId, ssh.host, () => this.fail(Object.assign(new Error('已取消 SSH 连接。'), { code: 'ssh_auth_cancelled' })));
    const env = { ...process.env, ...authEnv, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: process.env.DISPLAY || 'agentrix:0' };
    const askpass = askpassPath || path.join(integrationDir, process.platform === 'win32' ? 'ssh-askpass.exe' : 'ssh-askpass.sh');
    env.SSH_ASKPASS = process.platform === 'win32' ? '"' + askpass.replace(/\\/g, '/') + '"' : askpass;
    env.AGENTRIX_ASKPASS_NODE = process.execPath;
    env.AGENTRIX_ASKPASS_SCRIPT = path.join(integrationDir, 'ssh-askpass.cjs');
    // Never inherit a different application's askpass implementation.
    delete env.ELECTRON_RUN_AS_NODE;
    const child = this.child = spawn(sshPath || readSSHSettings().sshPath, sshArguments(ssh), { env, cwd: os.homedir(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    child.once('close', () => children.delete(child));
    this.child.on('error', error => this.fail(new Error(`无法启动 SSH：${error.message}`)));
    this.child.stdout.on('data', data => this.receive(this.decoder.write(data)));
    this.child.stderr.on('data', data => {
      const text = this.errorDecoder.write(data);
      this.lastError = ((this.lastError || '') + text).slice(-4000);
      this.output(text.replace(/\r?\n/g, '\r\n'));
    });
    this.child.stdin.on('error', () => {});
    this.child.on('close', code => {
      if (!this.closed) this.fail(new Error(this.lastError?.trim() || `SSH 已断开（${code ?? '连接关闭'}），可重新连接。`));
    });
    this.child.stdin.write(zlib.deflateSync(fs.readFileSync(path.join(integrationDir, 'remote-worker.py'))).toString('base64') + '\n');
  }
  attach(connection) { const name = ++this.nextChannel; this.channels.set(name, connection); return name; }
  detach(name) {
    if (!this.channels.delete(name)) return;
    this.send({ op: 'shutdown', channel: name });
    this.closeIdle();
  }
  // A pane that gives its terminal up for another channel keeps the login up across the change: no second login or password.
  hold() {
    let held = true; this.holds++;
    return () => { if (held) { held = false; this.holds--; this.closeIdle(); } };
  }
  closeIdle() { if (!this.channels.size && !this.holds) this.close(); }
  // What SSH itself says (a banner, a warning, why it failed) is shown in every terminal it carries.
  output(text) { for (const channel of this.channels.values()) channel.events.emit('data', text); }
  send(message) {
    // Put channel first so the worker can reject an oversized line before parsing the full payload.
    if (this.closed || !this.child.stdin.writable) return false;
    this.child.stdin.write(JSON.stringify({ channel: message.channel, ...message }) + '\n');
    return true; // Stream backpressure still accepts the bytes.
  }
  receive(text) {
    this.buffer += text;
    let index;
    while (!this.closed && (index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (line.length > 2 * 1024 * 1024) { this.fail(new Error('远程连接返回的数据过大。')); return; }
      if (!line.startsWith('PGW1 ')) { if (line) this.output(line + '\r\n'); continue; }
      let message;
      try { message = JSON.parse(line.slice(5)); } catch { this.fail(new Error('远程连接返回了无效的数据。')); return; }
      if (message.channel === undefined) { if (message.type === 'error') this.fail(new Error(String(message.error || '远程连接失败。'))); }
      else this.channels.get(message.channel)?.receive(message);
    }
    if (this.buffer.length > 2 * 1024 * 1024) this.fail(new Error('远程连接返回的数据过大。'));
  }
  fail(error) {
    if (this.closed) return;
    if (links.get(this.key) === this) links.delete(this.key);
    for (const channel of [...this.channels.values()]) channel.fail(error);
    this.close();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    if (links.get(this.key) === this) links.delete(this.key);
    this.auth.unregister(this.authId);
    this.child.stdin.end();
    const child = this.child;
    const timer = setTimeout(() => { if (child.exitCode === null) child.kill(); }, 1000);
    timer.unref?.(); child.once('close', () => clearTimeout(timer));
  }
}

// Closes every link. `force` (the app quitting) also ends at once each ssh process they started, which a close otherwise
// gives a second to exit on its own; it acts on the processes kept here only. Returns how many processes it ended.
function closeAllLinks({ force = false } = {}) {
  for (const link of [...links.values()]) link.close();
  if (!force) return 0;
  let ended = 0;
  for (const child of children) {
    children.delete(child);
    if (child.exitCode !== null || child.signalCode !== null) continue;
    try { child.kill(); ended++; } catch { /* already gone */ }
  }
  return ended;
}

function linkFor(ssh, options) {
  const key = JSON.stringify([options.sshPath || '', ssh.configFile || '', ssh.host, options.askpassPath || '']);
  if (!links.get(key)) links.set(key, new RemoteLink(key, ssh, options));
  return links.get(key);
}

// A terminal of an SSH project, with its requests for the files, Git and conversations there.
class RemoteConnection {
  constructor(project, options, connect = linkFor) {
    const { auth, sessionKey, onEvent, onControl, onReady, codingPath, readingNote = '', guide = null, translate = text => text } = options;
    const dispatchFile = path.join(options.integrationDir, 'dispatch.cjs');
    const { runtimeFiles, dispatchCompanions } = require(dispatchFile);
    const dispatchHelper = fs.readFileSync(dispatchFile, 'utf8'), dispatchModules = runtimeFiles();
    const companions = Object.fromEntries(dispatchCompanions.map(name => [name, fs.readFileSync(path.join(options.integrationDir, name), 'utf8')]));
    this.project = project; this.events = new EventEmitter();
    this.pending = new Map(); this.nextId = 0; this.connected = false; this.closed = false;
    this.terminalDecoder = new StringDecoder('utf8');
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.ready.catch(() => {});
    this.onEvent = onEvent; this.onReady = onReady; this.translate = translate;
    // A role helper's connection to the role control, which the worker carries over this channel (features/ssh/control-tunnel.cjs).
    this.onControl = onControl;
    this.link = connect(project.ssh, options);
    this.channel = this.link.attach(this);
    let seconds = 0;
    this.connectTimer = setInterval(() => {
      if (!auth.hasPending(this.link.authId)) seconds++;
      if (seconds > 60) this.fail(new Error('SSH 连接超时。请确认主机可连接，且远端已安装 Python 3 和 Bash。'));
    }, 1000);
    this.connectTimer.unref?.();
    // `claudeLead`: the pane's mode and seats as the lead starts with them (its role tools read them on the server).
    this.link.send({ channel: this.channel, op: 'open', path: project.path, codingPath, projectId: project.id, token: sessionKey, cols: 90, rows: 24, readingNote, guide, native: options.native === true,
      claudeLead: options.claudeLead ?? null,
      ...(options.nativeAgent && { nativeAgent: options.nativeAgent }), dispatchHelper, dispatchModules, dispatchCompanions: companions });
  }
  onData(callback) { this.events.on('data', callback); return { dispose: () => this.events.off('data', callback) }; }
  onExit(callback) { this.events.on('exit', callback); return { dispose: () => this.events.off('exit', callback) }; }
  onBeforeRequestWrite(callback) { this.events.on('before-request-write', callback); return { dispose: () => this.events.off('before-request-write', callback) }; }
  onRequestWritten(callback) { this.events.on('request-written', callback); return { dispose: () => this.events.off('request-written', callback) }; }
  emitExit(code) { if (!this.exited) { this.exited = true; this.events.emit('exit', { exitCode: code }); } }
  receive(message) {
    if (this.closed) return;
    switch (message.type) {
      case 'codex-data': case 'codex-exit':
        this.events.emit('codex-process', message); return;
      case 'agy-data': case 'agy-exit':
        this.events.emit('agy-process', message); return;
      case 'claude-data': case 'claude-exit':
        this.events.emit('claude-process', message); return;
      case 'shell-data': case 'shell-exit':
        this.events.emit('shell-process', message); return;
      case 'control-open': case 'control-data': case 'control-close':
        this.onControl?.(message, this); return;
      case 'ready':
        if (typeof message.info?.root !== 'string' || !message.info.root.startsWith('/')) { this.fail(new Error('远程目录无效。')); return; }
        clearInterval(this.connectTimer);
        this.connected = true; this.info = message.info;
        this.resolveReady(message.info); this.onReady?.(message.info);
        if (this.dimensions) this.send({ op: 'resize', ...this.dimensions });
        return;
      case 'data':
        if (typeof message.data === 'string') this.events.emit('data', this.terminalDecoder.write(Buffer.from(message.data, 'base64')));
        return;
      case 'event':
        if (message.event && typeof message.event === 'object') this.onEvent?.(message.event, this);
        return;
      case 'exit':
        this.emitExit(Number.isInteger(message.code) ? message.code : 1);
        return;
      case 'error':
        this.fail(new Error(String(message.error || '远程连接失败。')));
        return;
      case 'response': {
        const request = this.pending.get(message.id);
        if (!request) {
          const late = this.lateRouting;
          if (!late?.ids.delete(message.id) || message.ok !== true) return;
          this.lateRouting = null;
          late.accept();
          return;
        }
        if (message.ok === true) request.resolve(message.value);
        else request.reject(remoteRefusal(message));
      }
    }
  }
  send(message) {
    return !this.closed && this.link.send({ ...message, channel: this.channel });
  }
  ackDispatch(ack) { this.send({ op: 'dispatch-ack', ack }); }
  // Agentrix's own line in the terminal view: shown to the owner, never sent to the server.
  notice(text) { if (!this.closed) this.events.emit('data', `\r\n[${APP_NAME}] ${text}\r\n`); }
  holdLink() { return this.link.hold(); }
  async request(op, data = {}, { signal, timeout = 30000, timeoutMessage = '读取远程文件超时，请重试。', onLateSuccess } = {}) {
    try { await this.ready; } catch (error) { throw lostChannel(error); }
    if (signal?.aborted) throw new Error('Remote request cancelled');
    if (this.closed) throw lostChannel(new Error('SSH 连接已断开，请重新连接。'));
    if (this.pending.size >= REQUEST_LIMIT) throw new Error('远程请求较多，请稍后重试。');
    if (op === 'claude-lead' && this.lateRouting?.accept !== onLateSuccess) {
      this.lateRouting = typeof onLateSuccess === 'function' ? { ids: new Set(), accept: onLateSuccess } : null;
    }
    const routing = op === 'claude-lead' ? this.lateRouting : null;
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const finish = (callback, value) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer); signal?.removeEventListener('abort', cancel); callback(value);
      };
      const cancel = () => finish(reject, new Error('Remote request cancelled'));
      const timer = setTimeout(() => {
        // Retain only IDs for retries of the same save. They never occupy a request slot or revive a cancelled request.
        if (routing && routing === this.lateRouting) {
          const { ids } = routing;
          if (ids.size >= REQUEST_LIMIT) ids.delete(ids.values().next().value);
          ids.add(id);
        }
        finish(reject, new Error(timeoutMessage));
      }, timeout);
      const success = value => {
        if (routing && routing === this.lateRouting) this.lateRouting = null;
        finish(resolve, value);
      };
      timer.unref?.(); this.pending.set(id, { resolve: success, reject: error => finish(reject, error), timer });
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        this.events.emit('before-request-write', op, data);
        if (this.send({ ...data, op, id }) === false) return finish(reject, lostChannel(new Error('SSH 连接已断开，请重新连接。')));
        this.events.emit('request-written', op, data);
      } catch (error) { finish(reject, error); }
    });
  }
  write(data) {
    if (this.connected && !this.exited) this.send({ op: 'input', data: Buffer.from(data).toString('base64') });
  }
  resize(cols, rows) {
    this.dimensions = { cols, rows };
    if (this.connected && !this.exited) this.send({ op: 'resize', cols, rows });
  }
  fail(error) {
    if (this.closed) return;
    // The reason stays as written, for the window to translate; the terminal's text is final, so it is translated here.
    this.error = error.message;
    this.events.emit('data', `\r\n[SSH] ${this.translate(error.message)}\r\n`);
    this.close(error); this.emitExit(255);
  }
  close(error = new Error('SSH 连接已关闭。')) {
    if (this.closed) return;
    this.closed = true; this.connected = false;
    this.lateRouting = null;
    this.emitExit(255);
    clearInterval(this.connectTimer); this.rejectReady(error);
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(lostChannel(error)); }
    this.pending.clear();
    this.link.detach(this.channel);
  }
  kill() { this.close(); }
}

module.exports = { RemoteConnection, closeAllLinks };
