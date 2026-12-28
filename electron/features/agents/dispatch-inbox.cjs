const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const { admitDispatch, dispatchKeyId, dispatchFrame, verifyDispatchFrame } = require('./dispatch-events.cjs');

const uuid = value => typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
const REFUSAL_LIMIT = 4096, REFUSAL_COUNT_LIMIT = 2048;
// A delivered run keeps its folder as long as its receipt (integration/dispatch-outbox.cjs RECEIPT_DAYS).
const DELIVERED_RETENTION = 7 * 86400000, PRUNE_PAUSE = 20;
const FRAME_FILE = /^[1-9]\d*\.json$/;
// Open only a regular file with the identity inspected before opening. This also rejects link swaps on Windows.
async function readFrame(file) {
  const before = await fs.lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > 16384) throw new Error('dispatch.outbox_unreadable');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev || opened.size > 16384) throw new Error('dispatch.outbox_unreadable');
    const bytes = Buffer.alloc(16385), { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 16384) throw new Error('dispatch.oversize_event');
    return JSON.parse(bytes.toString('utf8', 0, bytesRead));
  } finally { await handle.close(); }
}

const isDelivered = files => files.includes('delivered.json') && !files.some(file => FRAME_FILE.test(file));

class DispatchInbox {
  // A caller unable to store the only replayable copy must leave the sequence and acknowledgment alone.
  static RETRY = Symbol('retry dispatch');

  constructor({ directory = null, projectId, sessionKey, apply, refused = () => {}, interval = 60000, recover = false, received, capture }) {
    Object.assign(this, { directory, projectId, sessionKey, apply, refused, recover, received, capture });
    // A run that ended and was delivered leaves `runs` for `settled` (its key and last sequence): the periodic sweep skips
    // its folder, and a frame that still names it brings the same run back.
    // A null entry was settled from its receipts alone: the signed files are read once a frame names it.
    this.runs = new Map(); this.settled = new Map(); this.expired = new Set(); this.work = Promise.resolve(); this.disposed = false;
    this.refusals = new Set(); this.refusalCounts = new Map();
    if (directory) { this.timer = setInterval(() => { void this.sweep(); }, interval); this.timer.unref?.(); }
  }
  refuse(frame, code) {
    const result = { accepted: false, id: uuid(frame?.id) ? frame.id : null, seq: Number.isSafeInteger(frame?.seq) ? frame.seq : null, code };
    const frameKey = `${result.id}:${result.seq}:${code}`, runKey = `${result.id}:${code}`;
    if (!this.refusals.has(frameKey)) {
      if (this.refusals.size >= REFUSAL_LIMIT) this.refusals.delete(this.refusals.values().next().value);
      this.refusals.add(frameKey);
      const count = (this.refusalCounts.get(runKey) || 0) + 1;
      if (!this.refusalCounts.has(runKey) && this.refusalCounts.size >= REFUSAL_COUNT_LIMIT) {
        this.refusalCounts.delete(this.refusalCounts.keys().next().value);
      }
      this.refusalCounts.set(runKey, count);
      if (count === 1) this.refused(result);
    }
    return result;
  }
  enqueue(action) {
    const pending = this.work.then(() => this.disposed ? { accepted: false } : action());
    this.work = pending.catch(() => {}); return pending;
  }
  accept(frame, acknowledge) {
    const origin = this.capture?.();
    return this.enqueue(() => this.receive(frame, acknowledge, origin));
  }
  async rotate(key, origin) {
    return this.enqueue(async () => { await this.scan(undefined, false, origin); this.sessionKey = key; });
  }
  async receive(frame, acknowledge, origin = this.capture?.()) {
    if (this.disposed) return { accepted: false };
    if (!uuid(frame?.id) || !Number.isSafeInteger(frame.seq) || frame.seq < 1 || frame.version !== 1) return this.refuse(frame, 'dispatch.invalid_event');
    if (frame.projectId !== this.projectId) return this.refuse(frame, 'dispatch.project_mismatch');
    if (Buffer.byteLength(JSON.stringify(frame)) > 16384) return this.refuse(frame, 'dispatch.oversize_event');
    this.revive(frame.id);
    if (this.recover && !this.runs.has(frame.id) && await this.restore(frame.id) === DispatchInbox.RETRY) return { accepted: false };
    let run = this.runs.get(frame.id);
    const key = run?.admitted ? run.key : this.sessionKey;
    if (!key || frame.keyId !== dispatchKeyId(key)) return this.refuse(frame, 'dispatch.session_mismatch');
    if (!verifyDispatchFrame(frame, key)) return this.refuse(frame, 'dispatch.invalid_event');
    // Its folder went after its end was told: a replay from the start would tell it again.
    if (!run && this.received?.(frame.id) && !await this.hasFolder(frame.id)) return this.refuse(frame, 'dispatch.late_after_end');
    if (!run) { run = { key, seq: 0, pending: new Map(), admitted: false, ended: false }; this.runs.set(frame.id, run); }
    if (run.ended && frame.seq > run.seq) return this.refuse(frame, 'dispatch.late_after_end');
    // A signed event that fails its checks still takes its place in the run's sequence: it is applied without the
    // optional fields main cannot trust, or skipped with a record, so it never holds back the events after it.
    const admitted = admitDispatch(frame), skipped = admitted ? null : this.refuse(frame, 'dispatch.invalid_event');
    if (admitted?.dropped.length) this.refuse(frame, 'dispatch.invalid_event');
    if (frame.seq > run.seq) {
      const previous = run.pending.get(frame.seq);
      if (previous && previous.frame.mac !== frame.mac) return this.refuse(frame, 'dispatch.invalid_event');
      if (!previous) run.pending.set(frame.seq, { frame, event: admitted?.event ?? null, origin });
      if (!await this.advance(run)) return { accepted: false };
    }
    if (skipped) return skipped;
    if (!run.admitted && run.seq) return this.refuse(frame, 'dispatch.unknown_run');
    if (!run.admitted || !(this.directory || acknowledge)) return { accepted: true, seq: run.seq };
    const ack = dispatchFrame({ type: 'dispatch-ack', id: frame.id }, { projectId: this.projectId, sessionKey: run.key, seq: run.seq });
    try {
      if (this.directory) await this.writeAck(frame.id, ack, run);
      else await acknowledge(ack);
    } catch { return this.refuse(frame, 'dispatch.outbox_unreadable'); }
    return { accepted: true, seq: run.seq };
  }
  // Apply the run's pending events in sequence. An event that could not be admitted, or that comes before the run is
  // known, is consumed with its record already made. False when the inbox was disposed.
  async advance(run) {
    for (;;) {
      const next = run.pending.get(run.seq + 1);
      if (!next) return true;
      if (run.ended) { this.refuse(next.frame, 'dispatch.late_after_end'); return true; }
      if (this.disposed) return false;
      const { event } = next;
      if (event && !run.admitted && !(event.type === 'dispatch-declared' || event.type === 'dispatch-start' && event.unconfirmed === true)) {
        this.refuse(event, 'dispatch.unknown_run');
      } else if (event) {
        // The callback may decline an already represented fact; it is still consumed. A thrown application retries.
        if (await this.apply(event, run.key, next.origin) === DispatchInbox.RETRY) return false;
        run.admitted = true;
        if (event.type === 'dispatch-end') run.ended = true;
      }
      run.seq = next.frame.seq; run.pending.delete(next.frame.seq);
    }
  }
  async writeAck(id, ack, run) {
    const folder = path.join(this.directory, id), stat = await fs.lstat(folder);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('dispatch.outbox_unreadable');
    const temporary = path.join(folder, `ack-${randomUUID()}.tmp`);
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(ack)); await handle.sync();
      } finally { await handle.close(); }
      await fs.rename(temporary, path.join(folder, 'ack.json'));
    } finally { await fs.rm(temporary, { force: true }); }
    // A helper may already have exited. Main also reclaims acknowledged frames for local runs.
    for (let seq = (run.reclaimed || 0) + 1; seq <= ack.seq; seq++) await fs.rm(path.join(folder, `${seq}.json`), { force: true });
    run.reclaimed = ack.seq;
  }
  sweep(runId) { return this.enqueue(() => this.scan(runId)); }
  async readSaved(id, name) {
    try {
      const frame = await readFrame(path.join(this.directory, id, name + '.json'));
      return frame.id === id && frame.projectId === this.projectId && verifyDispatchFrame(frame, this.sessionKey) ? frame : null;
    } catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
  }
  // A sibling can wake its batch before the sweep reaches this run, including an end acknowledged before a restart.
  async pendingEnd(id) {
    const run = this.runs.get(id);
    if (run?.ended || this.settled.has(id) || !uuid(id)) return;
    for (const { event } of run?.pending.values() ?? []) if (event?.type === 'dispatch-end') return event;
    if (!this.recover || !this.directory) return;
    try {
      if (!(await fs.lstat(path.join(this.directory, id))).isDirectory()) return;
      const end = await this.readSaved(id, 'dispatch-end');
      if (end?.type !== 'dispatch-end') return;
      const ack = await this.readSaved(id, 'ack');
      if (ack?.type === 'dispatch-ack' && ack.seq >= end.seq || (await this.readSaved(id, end.seq))?.mac === end.mac) return admitDispatch(end)?.event;
    } catch (error) { if (error.code !== 'ENOENT') this.refuse({ id }, 'dispatch.outbox_unreadable'); }
  }
  async restore(id, receiptsOnly = false, origin) {
    const key = this.sessionKey, read = name => this.readSaved(id, name);
    const ack = await read('ack');
    if (ack?.type !== 'dispatch-ack') return;
    const delivered = await read('delivered');
    // Main may have persisted the reply just before it could rename the signed end. A sweep finishes that rename.
    const end = delivered ?? (this.received?.(id) ? await read('dispatch-end') : null);
    if (end?.type === 'dispatch-end' && end.seq <= ack.seq) {
      this.runs.set(id, { key, seq: ack.seq, reclaimed: ack.seq, pending: new Map(), admitted: true, ended: true, delivered: !!delivered });
      return;
    }
    if (receiptsOnly) return;
    let admitted = false, ended = false;
    for (const type of ['dispatch-declared', 'dispatch-start', 'dispatch-end']) {
      const frame = await read(type);
      if (frame?.type !== type || frame.seq > ack.seq) continue;
      const event = admitDispatch(frame)?.event;
      // A run is known from its declaration or, as advance admits it, from the start of a failed start its launcher reported.
      if (!event || !admitted && type !== 'dispatch-declared' && !(type === 'dispatch-start' && event.unconfirmed === true)) continue;
      if (this.disposed) return;
      // An earlier process acknowledged the frame, but its delivery can still be awaiting room verification.
      if (await this.apply(event, key, origin) === DispatchInbox.RETRY) return DispatchInbox.RETRY;
      admitted = true;
      ended = type === 'dispatch-end';
    }
    if (admitted) this.runs.set(id, { key, seq: ack.seq, reclaimed: ack.seq, pending: new Map(), admitted, ended });
  }
  async scan(runId, receiptsOnly = false, origin) {
    if (!this.directory) return;
    try {
      const stat = await fs.lstat(this.directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('dispatch.outbox_unreadable');
      if (runId !== undefined) {
        if (uuid(runId)) return await this.scanRun(runId, receiptsOnly, origin);
        return;
      }
      const folders = await fs.readdir(this.directory, { withFileTypes: true }), names = new Set(folders.map(folder => folder.name));
      for (const id of this.settled.keys()) if (!names.has(id)) this.settled.delete(id);
      for (const folder of folders) {
        if (this.disposed) return;
        if (uuid(folder.name) && folder.isDirectory() && !folder.isSymbolicLink()) await this.scanRun(folder.name, false, origin);
      }
      void this.prune();
    } catch (error) { if (error.code !== 'ENOENT') this.refuse(null, 'dispatch.outbox_unreadable'); return; }
  }
  async scanRun(id, receiptsOnly = false, origin) {
    if (this.settled.has(id)) return;
    const directory = path.join(this.directory, id);
    try {
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return;
      // Told by the pane's own record: a new session needs none of the run's files. One whose folder restoreBatchNotices had
      // to ask is in `runs` by now, and its folder stays: that record may not have reached the disk.
      if (!receiptsOnly && this.recover && !this.runs.has(id) && this.received?.(id) && isDelivered(await fs.readdir(directory))) {
        this.settled.set(id, null);
        if (Date.now() - stat.mtimeMs >= DELIVERED_RETENTION) this.expired.add(id);
        return;
      }
      if (this.recover && !this.runs.has(id) && await this.restore(id, receiptsOnly, origin) === DispatchInbox.RETRY) return;
      // A replayed end may immediately wake its whole batch. Recover its siblings' receipts before applying any event.
      if (receiptsOnly) return this.runs.get(id)?.delivered;
      const sequences = (await fs.readdir(directory)).filter(file => FRAME_FILE.test(file))
        .map(file => Number(file.slice(0, -5))).filter(Number.isSafeInteger).sort((a, b) => a - b);
      for (const seq of sequences) {
        try {
          const frame = await readFrame(path.join(directory, seq + '.json'));
          if (frame.id !== id || frame.seq !== seq) this.refuse(frame, 'dispatch.invalid_event');
          else await this.receive(frame, undefined, origin);
        } catch (error) { if (error.code !== 'ENOENT') this.refuse({ id, seq }, 'dispatch.outbox_unreadable'); }
      }
      const run = this.runs.get(id);
      if (run?.ended && !run.delivered && this.received?.(id)) {
        await fs.rename(path.join(directory, 'dispatch-end.json'), path.join(directory, 'delivered.json'));
        run.delivered = true;
      }
      // Ended, acknowledged and, where the pane must also be told, told: nothing in the folder can change the run again.
      if (run?.ended && !run.pending.size && run.reclaimed === run.seq && (!this.received || run.delivered)) {
        this.runs.delete(id);
        this.settled.set(id, { key: run.key, seq: run.seq });
      }
    } catch (error) { if (error.code !== 'ENOENT') this.refuse({ id }, 'dispatch.outbox_unreadable'); }
  }
  hasFolder(id) { return fs.lstat(path.join(this.directory, id)).then(() => true, error => error.code !== 'ENOENT'); }
  // Removes the expired folders after the sweep, which never waits for it, one at a time so that frames go between.
  prune() {
    return this.pruning ??= (async () => {
      for (const id of this.expired) {
        this.expired.delete(id);
        await this.enqueue(() => this.removeDelivered(id)).catch(() => { /* A held file: the next session's sweep tries again. */ });
        if (this.disposed) return;
        await delay(PRUNE_PAUSE);
      }
    })().finally(() => { this.pruning = null; });
  }
  async removeDelivered(id) {
    const folder = path.join(this.directory, id);
    // A frame named the run since the sweep.
    if (this.settled.get(id) !== null || !this.received(id)) return;
    for (const directory of [this.directory, folder]) {
      const stat = await fs.lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    }
    const files = await fs.readdir(folder);
    if (!isDelivered(files) || (await this.readSaved(id, 'delivered'))?.type !== 'dispatch-end') return;
    // Cut short at any point, what is left replays nothing (no ack.json) and still reads as delivered (delivered.json).
    const rest = files.filter(file => file !== 'ack.json' && file !== 'delivered.json');
    for (const file of ['ack.json', ...rest, 'delivered.json']) await fs.rm(path.join(folder, file), { force: true });
    await fs.rmdir(folder);
  }
  revive(id) {
    const run = this.settled.get(id);
    this.settled.delete(id);
    if (run) this.runs.set(id, { key: run.key, seq: run.seq, reclaimed: run.seq, pending: new Map(), admitted: true, ended: true, delivered: true });
  }
  dispose() {
    this.disposed = true;
    clearInterval(this.timer);
    this.timer = null;
    this.runs.clear();
    this.settled.clear();
    this.expired.clear();
    this.refusals.clear();
    this.refusalCounts.clear();
  }
}

module.exports = { DispatchInbox };
