const fs = require('node:fs/promises');
const path = require('node:path');
const { adapterOf } = require('../cli-adapters/registry.cjs');
const { runRecord, gradeRecord, quotaWindows, quotaScope } = require('./records-values.cjs');
const { readJsonl, FILE_LIMIT, LINE_LIMIT, READ_LIMIT } = require('./jsonl.cjs');

const KINDS = ['runs', 'grades', 'quota'];
const QUOTA_INTERVAL = 10 * 60 * 1000, QUIT_DRAIN_MS = 2000;

async function recordTail(file) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const { size } = await handle.stat(), last = Buffer.alloc(1);
    if (size) await handle.read(last, 0, 1, size - 1);
    return { size, separator: size && last[0] !== 10 ? '\n' : '' };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { size: 0, separator: '' };
  } finally { await handle?.close(); }
}

// Each store has one ordered I/O queue. Recording never propagates a disk failure to its caller.
class DashboardRecords {
  constructor(userData, { now = Date.now, log = message => console.warn(message) } = {}) {
    this.directory = path.join(userData, 'dashboard'); this.now = now; this.log = log;
    this.pending = new Map(); this.quotas = new Map(); this.warned = false;
    this.listeners = new Set();
    this.quitAttempted = false; this.quitDrain = null;
  }
  file(kind, previous = false) {
    if (!KINDS.includes(kind)) throw new Error('Unknown dashboard record kind');
    return path.join(this.directory, `${kind}${previous ? '.1' : ''}.jsonl`);
  }
  // `redundant` runs at the record's turn, after every earlier write in the queue has settled.
  append(kind, record, redundant = () => false) {
    let file, line;
    try {
      file = this.file(kind);
      line = JSON.stringify({ ...record, v: 1, at: this.now() }) + '\n';
      if (Buffer.byteLength(line) > LINE_LIMIT) return Promise.resolve(false);
    } catch { return Promise.resolve(false); }
    const pending = (this.pending.get(kind) || Promise.resolve()).then(async () => {
      if (redundant()) return false;
      await fs.mkdir(this.directory, { recursive: true });
      const { size, separator } = await recordTail(file);
      if (size + separator.length + Buffer.byteLength(line) > FILE_LIMIT) {
        await fs.rm(this.file(kind, true), { force: true });
        await fs.rename(file, this.file(kind, true));
      } else line = separator + line;
      await fs.appendFile(file, line, { mode: 0o600 });
      this.notify(kind);
      return true;
    }).catch(() => {
      if (!this.warned) { this.warned = true; try { this.log('Dashboard records could not be written.'); } catch {} }
      return false;
    });
    this.pending.set(kind, pending);
    void pending.then(() => { if (this.pending.get(kind) === pending) this.pending.delete(kind); });
    return pending;
  }
  run(project, call, event) { void this.append('runs', runRecord(project, call, event)); }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  notify(kind) { for (const listener of this.listeners) { try { listener(kind); } catch {} } }
  grade(grade, project, session) { void this.append('grades', gradeRecord(grade, project, session)); }
  quota(provider, limits, scope = quotaScope(provider, { kind: 'local' }, {})) {
    const adapter = adapterOf(provider);
    if (this.quitAttempted || !adapter) return;
    const windows = quotaWindows(limits, adapter.usage?.quotaGroupId);
    if (!windows.length) return;
    const key = `${provider}:${scope}`, signature = JSON.stringify(windows);
    let state = this.quotas.get(key);
    if (!state) { state = { provider, scope }; this.quotas.set(key, state); }
    state.latest = { signature, windows };
    const previous = state.writing ?? state.saved;
    if (previous?.signature === signature) {
      clearTimeout(state.timer); state.timer = null; state.trailing = null;
      return;
    }
    const remaining = previous ? QUOTA_INTERVAL - (this.now() - previous.at) : 0;
    if (remaining <= 0) { this.writeQuota(state, windows); return; }
    this.trailQuota(state, windows, remaining);
  }
  trailQuota(state, windows, delay) {
    state.trailing = windows;
    state.timer ??= setTimeout(() => this.writeQuota(state, state.trailing), delay);
    state.timer.unref?.();
  }
  writeQuota(state, windows) {
    clearTimeout(state.timer); state.timer = null; state.trailing = null;
    const sample = { signature: JSON.stringify(windows), at: this.now() };
    state.writing = sample;
    // Only the write's turn knows whether an earlier write failed, so it compares with the saved sample then.
    const repeat = () => state.saved?.signature === sample.signature;
    void this.append('quota', { provider: state.provider, scope: state.scope, windows }, repeat).then(saved => {
      if (saved) state.saved = sample;
      if (state.writing !== sample) return;
      state.writing = null;
      // A failed write can leave the latest report unsaved after it cancelled its own trailing write. Retry it a window later.
      if (!this.quitAttempted && !state.timer && state.latest.signature !== state.saved?.signature) {
        this.trailQuota(state, state.latest.windows, QUOTA_INTERVAL - (this.now() - sample.at));
      }
    });
  }
  get busy() { return this.pending.size > 0; }
  async flush() { await Promise.all(this.pending.values()); }
  // A quit may wait once. Late appends cannot re-arm the wait, and a stalled disk cannot hold the process open.
  waitForQuit(capMs = QUIT_DRAIN_MS) {
    if (this.quitAttempted) return null;
    this.quitAttempted = true;
    for (const state of this.quotas.values()) {
      clearTimeout(state.timer); state.timer = null;
      if (state.trailing) this.writeQuota(state, state.trailing);
    }
    if (!this.busy) return null;
    let timer;
    this.quitDrain = Promise.race([this.flush(), new Promise(resolve => { timer = setTimeout(resolve, capMs); })])
      .catch(() => {}).finally(() => { clearTimeout(timer); this.quitDrain = null; });
    return this.quitDrain;
  }
  async read(kind, { since = 0 } = {}) {
    const files = [this.file(kind, true), this.file(kind)];
    if (!Number.isFinite(since) || since < 0) return [];
    await this.flush();
    const records = await Promise.all(files.map(filename => readJsonl(filename, { since })));
    return records.flat().slice(-READ_LIMIT);
  }
}

module.exports = { DashboardRecords, quotaScope, FILE_LIMIT, LINE_LIMIT, READ_LIMIT, QUOTA_INTERVAL, QUIT_DRAIN_MS };
