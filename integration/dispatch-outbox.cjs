const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { randomBytes } = require('node:crypto');
// Runs beside source/packaged helpers, carried runtime, or in-memory Lab bundle.
const runtime = [__dirname, path.join(__dirname, 'electron'), path.join(__dirname, '../electron')]
  .find(folder => fs.existsSync(path.join(folder, 'features/agents/dispatch-events.cjs'))) ?? __dirname;
const { dispatchDirectory, dispatchFrame, verifyDispatchFrame, readEnvelope, WIRE_FIELDS } = require(path.join(runtime, 'features/agents/dispatch-events.cjs'));
const { processAlive } = require(path.join(runtime, 'features/team/run-liveness.cjs'));
const receiptFormat = 'agentrix.detached-run';
const receiptVersion = WIRE_FIELDS.files[receiptFormat].version;
const receiptTypes = { started: 'dispatch.started', waiting: 'dispatch.waiting', startFailed: 'dispatch.start-failed', ended: 'dispatch.ended' };
const PROGRESS_FRAMES = ['dispatch-rate', 'dispatch-routing', 'dispatch-account', 'dispatch-steps'];
const WAKE_QUEUE_LIMIT = 64, REPLAY_LIMIT = 256, RECEIPT_DAYS = 7 * 86400000;
const PROGRESS_FIELDS = { 'dispatch-rate': ['outputTokens', 'activeMs'], 'dispatch-routing': ['model', 'effort', 'fast'],
  'dispatch-account': ['connection', 'limits'], 'dispatch-steps': ['at', 'steps', 'removed'] };
const UUID_RE = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const RETRY_CODES = ['EPERM', 'EACCES', 'EBUSY'];

class DispatchOutbox {
  constructor({ directory, id, projectId, sessionKey, wake = () => {}, recover = false }) {
    if (!UUID_RE.test(id)) throw new Error('dispatch.invalid_event');
    Object.assign(this, { id, projectId, sessionKey, wake, recover });
    this.directory = path.join(directory, id); this.seq = 0; this.ack = 0; this.ackStamp = null;
    if (recover) this.replay = new Map();
    for (const folder of [directory, this.directory]) {
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      const stat = fs.lstatSync(folder);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('dispatch.outbox_unreadable');
    }
  }
  append(event) {
    if ((event.type === 'room-message' ? event.runId : event.id) !== this.id) throw new Error('dispatch.invalid_event');
    this.acknowledged();
    const frame = dispatchFrame(event, { projectId: this.projectId, sessionKey: this.sessionKey, seq: this.seq + 1 });
    const bytes = JSON.stringify(frame);
    if (Buffer.byteLength(bytes) > 16384) throw new Error('dispatch.oversize_event');
    const temporary = path.join(this.directory, `${frame.seq}.tmp`), destination = path.join(this.directory, `${frame.seq}.json`);
    const file = fs.openSync(temporary, 'wx', 0o600);
    try {
      try { fs.writeFileSync(file, bytes); if (!PROGRESS_FRAMES.includes(frame.type)) fs.fsyncSync(file); } finally { fs.closeSync(file); }
      if (this.recover && ['dispatch-declared', 'dispatch-start', 'dispatch-end'].includes(frame.type)) {
        const checkpoint = path.join(this.directory, frame.type + '.json'), copy = checkpoint + '.tmp';
        try { fs.copyFileSync(temporary, copy); fs.renameSync(copy, checkpoint); }
        finally { fs.rmSync(copy, { force: true }); }
        this.replay.set(frame.type + '.json', bytes);
      }
      fs.renameSync(temporary, destination); this.seq = frame.seq;
      if (this.replay) {
        this.replay.set(frame.seq + '.json', bytes);
        if (frame.seq - this.ack > REPLAY_LIMIT) this.shrink(frame.seq - REPLAY_LIMIT);
      }
    } finally { fs.rmSync(temporary, { force: true }); }
    try { this.wake(frame); } catch {}
    return frame;
  }
  shrink(seq) {
    const name = seq + '.json', bytes = this.replay.get(name), frame = bytes && JSON.parse(bytes), fields = PROGRESS_FIELDS[frame?.type];
    if (!fields) return;
    const event = { type: frame.type, id: frame.id, ...Object.fromEntries(fields.filter(key => frame[key] !== undefined).map(key => [key, frame[key]])) };
    if (event.steps) event.steps = event.steps.slice(-1);
    this.replay.set(name, JSON.stringify(dispatchFrame(event, { projectId: this.projectId, sessionKey: this.sessionKey, seq })));
  }
  acknowledged() {
    if (this.ack >= this.seq) return this.ack;
    try {
      const file = path.join(this.directory, 'ack.json'), stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384n) return this.ack;
      const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      if (stamp === this.ackStamp) return this.ack;
      const ack = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (ack.type !== 'dispatch-ack' || ack.id !== this.id || ack.projectId !== this.projectId || ack.seq > this.seq || ack.seq < this.ack
        || !verifyDispatchFrame(ack, this.sessionKey)) return this.ack;
      for (let seq = this.ack + 1; seq <= ack.seq; seq++) fs.rmSync(path.join(this.directory, `${seq}.json`), { force: true });
      this.ack = Math.max(this.ack, ack.seq);
      this.ackStamp = stamp;
      if (this.replay) {
        this.replay.set('ack.json', JSON.stringify(ack));
        for (const name of this.replay.keys()) if (parseInt(name) <= this.ack) this.replay.delete(name);
      }
    } catch {}
    return this.ack;
  }
  restoreDirectory() {
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (const [name, bytes] of this.replay) {
      const file = path.join(this.directory, name), temporary = file + '.tmp';
      fs.writeFileSync(temporary, bytes, { mode: 0o600, flush: true });
      fs.renameSync(temporary, file);
    }
  }
  pending() {
    this.acknowledged();
    return fs.readdirSync(this.directory).filter(file => /^[1-9]\d*\.json$/.test(file))
      .sort((a, b) => Number(a.slice(0, -5)) - Number(b.slice(0, -5)))
      .map(file => JSON.parse(fs.readFileSync(path.join(this.directory, file), 'utf8')));
  }
}

const BOOTSTRAP_LIMIT = 256 * 1024;
const PIPE_WAKE_TIMEOUT_MS = 2000;
// Serialized wake sends; reports delivery failure once per sink without blocking the worker.
function eventSink(filename, notice, wakeTimeout = PIPE_WAKE_TIMEOUT_MS, local = false) {
  let bootstrap, outbox, channel, sending = false, undeliveredNoted = false;
  const queue = [];
  function refreshEndpoint() {
    if (!channel) return;
    const endpoint = JSON.parse(fs.readFileSync(path.join(channel.root, 'endpoint.json'), 'utf8'));
    if (endpoint.id !== channel.id || endpoint.key !== channel.key || endpoint.projectId !== bootstrap.projectId) throw new Error('Invalid role endpoint');
    bootstrap = send.bootstrap = { ...bootstrap, ...endpoint };
  }
  function undelivered(code) {
    if (undeliveredNoted) return;
    undeliveredNoted = true;
    notice('events_undelivered', code);
  }
  function drain() {
    if (sending || !queue.length) return;
    sending = true;
    const address = process.platform === 'win32' && !bootstrap.pipeName.startsWith('\\\\') ? `\\\\.\\pipe\\${bootstrap.pipeName}` : bootstrap.pipeName;
    const event = queue.shift(), socket = net.connect(address);
    let failure = null, written = false;
    socket.setTimeout(wakeTimeout, () => setImmediate(() => { if (!socket.destroyed) { failure ??= 'timeout'; socket.destroy(); } }));
    socket.on('error', error => { failure ??= error.code || 'socket_error'; socket.destroy(); });
    socket.once('close', () => { if (!written) undelivered(failure || 'closed'); sending = false; drain(); });
    // The app closes its side once it has read the event, so only the write tells whether it arrived; closing may fail afterwards.
    socket.once('connect', () => {
      socket.write(JSON.stringify({ ...event, projectId: bootstrap.projectId, sessionKey: bootstrap.sessionKey }) + '\n',
        error => { if (!error) written = true; });
      socket.end();
    });
  }
  const send = (event, retried = false) => {
    try {
      if (!outbox) {
        if (!filename) return;
        if (fs.statSync(filename).size > BOOTSTRAP_LIMIT) return undelivered('bootstrap_invalid');
        let value;
        try { value = JSON.parse(fs.readFileSync(filename, 'utf8').replace(/^\uFEFF/, '')); }
        catch (error) { if (error instanceof SyntaxError) return undelivered('bootstrap_invalid'); throw error; }
        if (![value?.pipeName, value?.projectId, value?.sessionKey].every(v => typeof v === 'string' && v.length > 0)) return undelivered('bootstrap_invalid');
        bootstrap = send.bootstrap = value;
        if (local) channel = require(path.join(runtime, 'features/agents/lead-runs.cjs')).roleConversation(filename, event.cwd ?? value.projectPath);
        send.conversation = channel?.id;
        const pane = value.paneOutbox === true && /^[a-z\d_-]{1,100}$/i.test(value.projectId);
        const outboxBootstrap = pane ? path.join(path.dirname(filename), value.projectId + '.json') : filename;
        const directory = channel ? path.join(channel.root, 'events') : dispatchDirectory(outboxBootstrap);
        outbox = new DispatchOutbox({ directory, id: event.id, projectId: value.projectId, sessionKey: channel?.key ?? value.sessionKey, recover: !!channel,
          wake: frame => {
            const index = PROGRESS_FRAMES.includes(frame.type) ? queue.findIndex(v => v.type === frame.type) : -1;
            if (index >= 0) queue.splice(index, 1);
            else if (queue.length >= WAKE_QUEUE_LIMIT) queue.shift();
            queue.push(frame); drain();
          } });
        send.directory = outbox.directory;
      }
      if (channel && !fs.existsSync(bootstrap.file ?? filename)) refreshEndpoint();
      try { return outbox.append(event); }
      catch (error) {
        if (error.code !== 'ENOENT' || retried || fs.existsSync(outbox.directory)) throw error;
        if (!channel) { outbox = null; return send(event, true); }
        refreshEndpoint(); outbox.restoreDirectory();
        return outbox.append(event);
      }
    } catch (error) {
      undelivered(error.message === 'dispatch.oversize_event' ? 'dispatch.oversize_event' : 'dispatch.outbox_unreadable');
    }
  };
  send.refreshEndpoint = refreshEndpoint;
  return send;
}

class DetachedRuns {
  constructor(directory, { board, rename = fs.promises.rename, delay = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    Object.assign(this, { directory, board, rename, delay });
    this.cache = new Map(); this.writes = new Map(); this.latest = new Map();
  }
  file(id) {
    if (!UUID_RE.test(id)) throw new Error('Expected a run id');
    return path.join(this.directory, id + '.json');
  }
  read(id, { fresh = false, keep = true } = {}) {
    try {
      const file = this.file(id), stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('Unreadable detached run');
      const { value: entry, legacy } = readEnvelope(fs.readFileSync(file, 'utf8'), { format: receiptFormat });
      if (entry.id !== id) throw new Error('Invalid detached run');
      Object.defineProperty(entry, 'legacy', { value: legacy, enumerable: false });
      for (const [key, type] of Object.entries(receiptTypes)) {
        if (entry[key] == null) continue;
        const event = entry[key];
        readEnvelope(event, { channel: receiptFormat + '.' + key, legacy: false });
        if (typeof event !== 'object' || event.type !== type || event.id !== id || !WIRE_FIELDS.dispatch[type].required.every(f => Object.hasOwn(event, f))) {
          throw new Error(`Invalid detached run event ${key}`);
        }
      }
      if (keep) this.cache.set(id, entry);
      return entry;
    } catch (error) {
      if (error instanceof SyntaxError || error.code === 'ENOENT' || RETRY_CODES.includes(error.code)) {
        return (!fresh && this.cache.get(id)) || (error.code === 'ENOENT' && !fs.existsSync(this.file(id) + '.log') ? null : undefined);
      }
      throw error;
    }
  }
  create(entry) {
    entry = { ...entry, format: receiptFormat, version: receiptVersion };
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(this.directory).isSymbolicLink()) throw new Error('Unreadable detached directory');
    fs.writeFileSync(this.file(entry.id), JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
    this.cache.set(entry.id, entry);
  }
  update(id, changes, { unlessEnded = false } = {}) {
    const pending = (this.writes.get(id) || Promise.resolve()).catch(() => {}).then(async () => {
      const previous = unlessEnded ? await this.readNow(id) : this.latest.get(id) || this.read(id);
      if (unlessEnded && (!previous || this.isEnded(previous))) return previous;
      if (!previous) throw new Error(`unknown run ${id}`);
      const entry = { ...previous, ...changes }, file = this.file(id), temporary = file + '.' + process.pid + '.tmp';
      if (previous.legacy) Object.defineProperty(entry, 'legacy', { value: true });
      this.latest.set(id, entry);
      try {
        fs.writeFileSync(temporary, JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
        for (let attempt = 0; ; attempt++) {
          if (unlessEnded) {
            const current = await this.readNow(id);
            if (!current || this.isEnded(current)) { if (current) this.latest.set(id, current); return current; }
          }
          try { await this.rename(temporary, file); break; }
          catch (error) {
            if (!RETRY_CODES.includes(error.code) || attempt === 7) throw error;
            await this.delay(5 * 2 ** attempt);
          }
        }
        this.cache.set(id, entry);
        return entry;
      } finally { fs.rmSync(temporary, { force: true }); }
    });
    this.writes.set(id, pending);
    return pending;
  }
  async readNow(id) {
    for (let attempt = 0; ; attempt++) {
      const entry = this.read(id, { fresh: true });
      if (entry !== undefined || attempt === 7) return entry;
      await this.delay(5 * 2 ** attempt);
    }
  }
  isEnded(entry) { return entry.settled || entry.ended || entry.legacy && entry.endedLine; }
  claimStart(id) {
    try { fs.closeSync(fs.openSync(this.file(id) + '.announced', 'wx', 0o600)); return true; }
    catch (error) { if (error.code === 'EEXIST') return false; throw error; }
  }
  // Create-once fate ('begun' or 'settled') via link so readers never see an empty file.
  decide(id, fate) {
    const file = this.file(id) + '.fate', copy = `${file}.${randomBytes(8).toString('hex')}.tmp`;
    try { fs.writeFileSync(copy, fate, { flag: 'wx', mode: 0o600 }); } catch (error) {
      if (error.code !== 'EEXIST') fs.rmSync(copy, { force: true });
      return null;
    }
    try {
      try { fs.linkSync(copy, file); } catch (error) {
        if (error.code === 'EEXIST') throw error;
        fs.writeFileSync(file, fate, { flag: 'wx', mode: 0o600 });
      }
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') return null;
      const decided = this.decided(id);
      return decided && decided === fate;
    } finally { fs.rmSync(copy, { force: true }); }
  }
  decided(id) { try { return fs.readFileSync(this.file(id) + '.fate', 'utf8') || null; } catch { return null; } }
  prune(now = Date.now(), alive = pid => Number.isSafeInteger(pid) && pid > 0 && processAlive(pid) !== false) {
    for (const name of fs.readdirSync(this.directory)) {
      if (/^[a-f\d-]{36}\.json(?:\.fate)?\.(?:[1-9]\d*|[a-f\d]{16})\.tmp$/i.test(name)) {
        const file = path.join(this.directory, name), stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat?.isFile() && !stat.isSymbolicLink() && now - stat.mtimeMs >= RECEIPT_DAYS) {
          try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        continue;
      }
      if (!/^[a-f\d-]{36}\.json$/i.test(name)) continue;
      const id = name.slice(0, -5), entry = this.read(id, { fresh: true, keep: false });
      if (!entry || now - (entry.activityAt || entry.createdAt) < RECEIPT_DAYS || !entry.settled && alive(entry.helperPid)) continue;
      for (const suffix of ['.log', '.announced', '.fate', '']) {
        try { fs.unlinkSync(this.file(id) + suffix); } catch (error) { if (error.code !== 'ENOENT') break; }
      }
      if (!fs.existsSync(this.file(id))) { this.cache.delete(id); this.latest.delete(id); this.writes.delete(id); }
    }
  }
  observe(check, timeout, { watch = fs.watch, schedule = setTimeout, cancel = clearTimeout, signal, files = null, pollInterval = 1000 } = {}) {
    return new Promise((resolve, reject) => {
      let watcher, timer, polling, settled = false, inspecting, seen, ticks = 0;
      const finish = (error, value) => {
        if (settled) return;
        settled = true; watcher?.close(); cancel(timer); clearInterval(polling); signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(value);
      };
      // `files` are the receipts the check reads: a watch can lose a change and tell nothing, so their stats are compared once a second.
      const stamp = () => {
        try {
          return [...files].map(name => fs.lstatSync(path.join(this.directory, name), { bigint: true, throwIfNoEntry: false }))
            .map(stat => stat ? `${stat.ino}:${stat.size}:${stat.mtimeNs}` : '').join();
        } catch { return null; }
      };
      const inspect = () => {
        if (settled) return Promise.resolve();
        if (inspecting) return inspecting;
        ticks = 0;
        if (files) seen = stamp();
        inspecting = Promise.resolve().then(check).then(value => { if (value !== undefined) finish(null, value); }, error => finish(error))
          .finally(() => { inspecting = null; });
        return inspecting;
      };
      const tick = () => {
        const due = !watcher || !files || pollInterval > 0 && ++ticks * 1000 >= pollInterval;
        if (due || stamp() !== seen) void inspect();
      };
      const poll = ms => { clearInterval(polling); polling = ms > 0 ? setInterval(tick, ms) : null; };
      const abort = () => finish(null, null);
      try {
        if (signal?.aborted) { finish(null, null); return; }
        signal?.addEventListener('abort', abort, { once: true });
        try {
          const watchDirectory = process.platform === 'win32' ? fs.realpathSync.native(this.directory) : this.directory;
          watcher = watch(watchDirectory, (_event, name) => { if (!name || !files || files.has(String(name))) void inspect(); });
          watcher.on('error', () => { watcher?.close(); watcher = undefined; if (!settled) poll(1000); });
        } catch {}
        timer = schedule(() => { void inspect().then(() => finish(null, null)); }, timeout);
        poll(watcher && !files ? pollInterval : 1000);
        inspect();
      } catch (error) { finish(error); }
    });
  }
}

module.exports = { BOOTSTRAP_LIMIT, PIPE_WAKE_TIMEOUT_MS, eventSink, DispatchOutbox, DetachedRuns };
