const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const OFFLINE_TTL = 24 * 60 * 60 * 1000;
const pendingDelivery = item => item.status === 'waiting' || item.status === 'queued' && !!item.blockedBy;
const sameTarget = (a, b) => a?.seat === b?.seat && a?.runId === b?.runId;
const hasSegment = (room, id) => (room.segmentIds ?? [room.segmentId]).includes(id);
const messageIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const token = value => typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value);
const validTarget = target => target && typeof target === 'object' && Object.keys(target).length === 1 && token(target.seat ?? target.runId);
const validTargets = targets => Array.isArray(targets) && targets.length > 0 && targets.every(validTarget);

function validDelivery(item, target) {
  if (!validTarget(item?.target) || !sameTarget(item.target, target)) return false;
  if (pendingDelivery(item)) return item.expiresAt == null || Number.isFinite(item.expiresAt);
  if (item.status === 'queued') return token(item.runId);
  return ['delivered', 'started', 'resumed', 'failed', 'withdrawn', 'unknown'].includes(item.status);
}

function change(record, index, delivery, initial = false) {
  const group = record.groups?.[index];
  const deliveries = record.entry.deliveries.map((item, i) =>
    i === index || group && record.groups[i] === group && item && (initial || pendingDelivery(item)) ? { ...delivery, target: item.target } : item);
  return { ...record, inFlight: null, unpublished: true, entry: { ...record.entry, deliveries } };
}

// A candidate identifies whose proof to check. Only a handoff can establish the run's right to answer.
function interruptedDelivery(translate, candidateRunId) {
  return { runId: null, status: 'unknown', reason: translate('上次投递中断，无法确认是否送达。'), ...(token(candidateRunId) && { candidateRunId }) };
}

// The last stored "waiting" can predate an inbox handoff. Only a final receipt survives a damaged file.
function damagedDeliveries(entry, targets, translate) {
  const reason = translate('待送留言文件已损坏，无法继续投递。');
  return targets.map((target, i) => {
    const item = entry.deliveries?.[i];
    if (validDelivery(item, target) && !pendingDelivery(item)) return item;
    return { target, runId: null, status: 'unknown', reason };
  });
}

function restore(raw, id, validate, translate) {
  let record;
  try { record = JSON.parse(raw); } catch { return null; }
  const entry = record?.entry;
  if (!token(record?.projectId) || !token(entry?.roomId) || typeof entry.id !== 'string' || entry.id.toLowerCase() !== id
    || entry.speaker?.kind !== 'owner') return null;
  entry.id = id;
  const items = Array.isArray(entry.deliveries) ? entry.deliveries : [];
  const original = validTargets(entry.targets);
  const targets = original ? entry.targets : items.map(item => item?.target);
  if (!original && !validTargets(targets)) return null;
  const index = record.inFlight;
  const interrupted = Number.isInteger(index) && validDelivery(items[index], targets[index]) && pendingDelivery(items[index]);
  let valid = original && items.length === targets.length && items.every((item, i) => validDelivery(item, targets[i]))
    && Number.isFinite(entry.at) && Array.isArray(record.images) && (index === null || interrupted);
  if (valid) {
    try { validate(record); } catch { valid = false; }
  }
  // Reserving a seat and waiting for its start never touch the inbox. Older claims have no phase and may have sent.
  if (valid && interrupted && record.preparing === true) {
    record.inFlight = null;
  } else if (interrupted) {
    // A file written before the call cannot prove that the channel took the message.
    record = change(record, index, interruptedDelivery(translate, record.candidateRunId));
  }
  delete record.candidateRunId;
  delete record.preparing;
  delete record.inboxRunId;
  if (valid) return record;

  const deliveries = damagedDeliveries(record.entry, targets, translate);
  return { ...record, damaged: true, inFlight: null, unpublished: true, entry: { ...entry, targets, deliveries } };
}

function lateReceipt(item, result) {
  return { ...result, target: item.target, ...(item.resentAs && { resentAs: item.resentAs }) };
}

// Pending mail proves the original exists, even when a read during resend comes back empty.
async function readOriginal(required, read) {
  if (!required) return read();
  let original, cause;
  try { original = await read(); }
  catch (error) { cause = error; }
  if (!original) throw new Error('项目记录暂时读不了，这条留言没有发出，请稍后再试。', { cause });
  return original;
}

// Merge per recipient. A late receipt can settle a queued or uncertain delivery, never undo a settled one.
function reconcile(record, original) {
  const deliveries = record.entry.deliveries.map((item, i) => {
    const stored = original.deliveries?.[i];
    if (!validDelivery(stored, item.target) || pendingDelivery(stored)) return item;
    if ((stored.status === 'queued' || stored.status === 'unknown') && stored.runId && stored.runId === item.runId
      && ['delivered', 'failed'].includes(item.status) && record.unpublished) return lateReceipt(stored, item);
    return stored;
  });
  return { ...record, entry: { ...original, id: record.entry.id, deliveries } };
}

// Keep full-sized attachments private until the last waiting recipient has been resolved.
// A pane or project that is gone (`roomClosed` on scope's error) ends its mail: only that message's own file is removed.
function createRoomPending({ directory, scope, retry, publish, validate, sent, saved, latest, settled, recovered, recipientOf, closed = () => false, report = () => {}, now = Date.now,
  scheduleTimer = setTimeout, cancelTimer = clearTimeout, translate = text => text }) {
  const records = new Map(), operations = new Map(), unverified = new Set(), markers = new Set();
  // Keep updating the original file on case-sensitive disks until the recovered message is settled.
  const legacyFiles = new Map();
  const fileFor = id => path.join(directory, legacyFiles.get(id) ?? id + '.json');
  let timer, disposed = false;
  async function write(record) {
    if (directory) {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const file = fileFor(record.entry.id), temporary = file + '.' + randomUUID();
      await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
      try { await fs.rename(temporary, file); }
      catch (error) {
        await fs.rm(temporary, { force: true });
        throw error;
      }
    }
  }
  async function persist(record) {
    await write(record);
    records.set(record.entry.id, record);
  }
  function serialized(id, action) {
    const next = (operations.get(id) ?? Promise.resolve()).catch(() => {}).then(action);
    operations.set(id, next);
    void next.finally(() => { if (operations.get(id) === next) operations.delete(id); }).catch(() => {});
    return next;
  }
  function schedule() {
    if (disposed || timer || !records.size || !directory) return;
    timer = scheduleTimer(() => {
      timer = null;
      void Promise.allSettled([...records].map(([id, r]) => refresh(id, r.projectId, r.entry.roomId).catch(report))).finally(schedule);
    }, 5000);
    timer.unref?.();
  }
  async function quarantine(source, notify = true) {
    const archive = source + '.' + randomUUID() + '.corrupt';
    await fs.rename(source, archive);
    if (notify) report(new Error(`无效的待送留言。${archive}`));
  }
  const ready = (async () => {
    if (!directory) return;
    const files = await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    for (const file of files) {
      if (/^revoked-[a-f0-9]{64}$/.test(file)) {
        const key = await fs.readFile(path.join(directory, file), 'utf8').catch(error => { if (error.code !== 'ENOENT') report(error); });
        if (messageIdPattern.test(key)) markers.add(key);
        continue;
      }
      const id = file.split('.', 1)[0].toLowerCase();
      if (!messageIdPattern.test(id)) continue;
      if (file === id + '.claimed') { markers.add(id); continue; }
      if (file.endsWith('.corrupt')) { unverified.add(id); continue; }
      const suffix = file.slice(id.length);
      if (suffix.startsWith('.json.') && messageIdPattern.test(suffix.slice(6))) {
        // Another instance may have finished writing but not yet renamed this file.
        const temporary = path.join(directory, file);
        const stat = await fs.stat(temporary).catch(() => null);
        if (stat && stat.mtimeMs < now() - 60_000) await fs.rm(temporary, { force: true }).catch(report);
        continue;
      }
      if (suffix !== '.json') continue;
      try {
        const source = path.join(directory, file);
        unverified.add(id);
        const record = restore(await fs.readFile(source, 'utf8'), id, validate, translate);
        if (!record || records.has(id)) {
          await quarantine(source);
          continue;
        }
        if (file !== id + '.json') legacyFiles.set(id, file);
        records.set(id, record);
      } catch (error) { report(error); }
    }
    schedule();
  })().catch(report);

  const claimFile = id => path.join(directory, id + '.claimed');
  const clearClaim = id => directory && fs.rm(claimFile(id), { force: true });
  // Write before the owner record, but keep this file out of live retries. Until a channel can
  // take the message, a restart reports a refusal that the owner can resend with a fresh id.
  async function stage(room, entry, images, groups, save) {
    if (!directory) { await save(); return; }
    const deliveries = entry.targets.map(target => ({ target, runId: null, status: 'failed', reason: translate('角色未能收到消息。') }));
    let record = { projectId: room.project.id, entry: { ...entry, deliveries }, images, groups, inFlight: null, unpublished: true };
    try { await write(record); }
    catch (error) {
      // A broken queue still permits online delivery. Keep a conservative receipt in the project itself.
      report(error);
      entry.deliveries = entry.targets.map(target => ({ target, ...interruptedDelivery(translate) }));
      await save();
      return;
    }
    try { await save(); }
    catch (error) {
      await fs.rm(fileFor(entry.id), { force: true }).catch(report);
      throw error;
    }
    // Broadcast recipients progress independently. Serialize only replacements of their common file.
    const update = (index, item) => serialized(entry.id, async () => {
      const next = change(record, index, item, true);
      await write(next);
      record = next;
      return true;
    });
    return {
      async claim(index, runId) {
        try { return await update(index, interruptedDelivery(translate, runId)); }
        catch (error) { report(error); throw new Error(translate('没能存下待投递留言。')); }
      },
      settle(index, { late, ...item }) { return update(index, item).catch(report); },
    };
  }

  // Serialize a resend with withdrawal, late receipts and retries of the original. Its stored revision
  // remains authoritative on restart, even if a waiting file still has the previous receipt.
  function recordSend(room, entry, resendOf, save) {
    if (typeof resendOf !== 'string' || !messageIdPattern.test(resendOf.toLowerCase())) return save();
    const id = resendOf.toLowerCase();
    return serialized(id, async () => {
      // A late receipt can be durable only in the pending file when the project write failed.
      const { record: pending } = await reopen(id, room.project.id, room.terminalId, room);
      const original = pending?.unpublished ? pending.entry : await readOriginal(pending, () => latest?.(room, id));
      if (original?.speaker?.kind !== 'owner' || original.roomId !== room.terminalId || original.id.toLowerCase() !== id
        || !hasSegment(room, original.segmentId) || !Array.isArray(original.deliveries)) return save();
      // Resolve the old and new addresses against the same roster under the original message's lock.
      const targets = entry.targets, addresses = targets.map(target => recipientOf(room, target));
      const received = new Map();
      for (const item of original.deliveries) {
        if (item?.target && ['delivered', 'started', 'resumed'].includes(item.status)) received.set(recipientOf(room, item.target), item.runId ?? null);
      }
      const recipients = new Set(addresses.filter(address => !received.has(address)));
      if (!recipients.size) {
        const deliveries = targets.map((target, i) => ({ target, runId: received.get(addresses[i]), status: 'delivered' }));
        return { messageId: original.id, deliveries };
      }
      const matches = item => item?.target && recipients.has(recipientOf(room, item.target));
      if (original.deliveries.some(item => item?.resentAs && matches(item))) throw new Error('留言编号重复。');
      entry.targets = targets.filter((_, i) => recipients.has(addresses[i]));
      const refused = item => ['failed', 'unknown'].includes(item?.status) && matches(item);
      if (!original.deliveries.some(refused)) return save();
      const mark = item => refused(item) ? { ...item, resentAs: entry.id } : item;
      await save({ ...original, deliveries: original.deliveries.map(mark) });
      if (pending) {
        pending.entry = { ...pending.entry, deliveries: pending.entry.deliveries.map(mark) };
      }
    });
  }
  async function discard(id) {
    const record = records.get(id);
    // Closing a pane can discard waiting mail without a final receipt. Only release already published refusals.
    if (record && !record.unpublished && !unverified.has(id)) await settled?.(record.projectId, record.entry);
    records.delete(id);
    unverified.delete(id);
    markers.delete(id);
    if (directory && !record?.memoryOnly) {
      await fs.rm(fileFor(id), { force: true });
      await clearClaim(id);
    }
    legacyFiles.delete(id);
  }
  async function finish(room, record) {
    // A refresh can find a different conversation on the same terminal.
    const { entry } = record;
    await publish({ ...room, segmentId: entry.segmentId }, entry, entry.deliveries);
    if (!entry.deliveries.some(pendingDelivery)) await discard(entry.id);
    else await persist({ ...record, unpublished: false });
  }
  // Only the initial outcome crosses IPC or goes to disk. A late receipt joins the same lock as retries and withdrawal.
  function follow(room, original, delivery) {
    const { late, runId } = delivery;
    if (!late) return;
    delete delivery.late;
    const { id } = original;
    void late.then(result => {
      if (!result || disposed) return;
      return serialized(id, async () => {
        const pending = records.get(id);
        const entry = pending?.entry ?? await latest(room, id);
        const matches = item => item.runId === runId && (item.status === 'unknown' || item.status === 'queued' && !item.blockedBy);
        if (!entry?.deliveries?.some(matches)) return;
        const deliveries = entry.deliveries.map(item => matches(item) ? lateReceipt(item, result) : item);
        // Only the outcomes can change. A late refusal needs the original quoted words, targets and previews.
        if (!pending) return save(room, original, deliveries, []);
        const next = { ...pending, entry: { ...entry, deliveries }, unpublished: true };
        records.set(id, next);
        if (!next.memoryOnly) await write(next);
        await finish(room, next);
      });
    }).catch(report);
  }
  async function save(room, entry, deliveries, images, groups) {
    const waiting = deliveries.some(pendingDelivery);
    // The published receipt supersedes the initial file, including after a crash during removal.
    if (!waiting) {
      try {
        await publish(room, entry, deliveries);
        if (directory && groups && !entry.deliveries) await fs.rm(fileFor(entry.id), { force: true }).catch(report);
        return deliveries;
      }
      catch (error) { report(error); }
    }
    const record = { projectId: room.project.id, entry: { ...entry, deliveries }, images, groups, inFlight: null, unpublished: true };
    try {
      await persist(record);
    } catch (error) {
      report(error);
      // Only a receipt can wait in memory. Never promise a retry that would be lost on exit.
      if (waiting) {
        const reason = translate('没能存下待投递留言。');
        record.entry.deliveries = deliveries.map(item => pendingDelivery(item)
          ? { target: item.target, runId: item.runId, status: 'failed', reason } : item);
      }
      record.images = [];
      record.memoryOnly = true;
      records.set(entry.id, record);
    }
    if (waiting) {
      try { await finish(room, record); }
      catch (error) { report(error); }
    }
    schedule();
    return record.entry.deliveries;
  }
  // A truncated file has no pane identity. Look up its ID as each pane opens, under the same lock as delivery and withdrawal.
  async function verified(id, projectId, terminalId, resending = false) {
    let record = records.get(id);
    if (record && (record.projectId !== projectId || record.entry.roomId !== terminalId)) return;
    if (!record && !unverified.has(id) && markers.has(id)) {
      const original = await saved?.(projectId, terminalId, id);
      if (validTargets(original?.targets) && original.targets.every((target, i) => {
        const item = original.deliveries?.[i];
        return validDelivery(item, target) && !pendingDelivery(item);
      })) {
        // The synchronous preview claim may have removed the marker since the startup scan.
        const room = recovered && await scope(projectId, terminalId);
        if (room && existsSync(claimFile(id))) recovered(room, original, original.deliveries);
        await settled?.(projectId, original);
        await clearClaim(id);
        markers.delete(id);
      }
      return;
    }
    if (!unverified.has(id)) return record;
    const original = await readOriginal(resending && record, () => saved?.(projectId, terminalId, id));
    // Only the intact refusals staged before the first owner write can stand alone. A retry or a
    // receipt for a message already in the project waits for the original to become readable.
    if (original === null && (record?.unpublished !== true || record.damaged || !token(record.entry.segmentId)
      || !record.entry.deliveries.every(item => item.status === 'failed' && item.runId === null)
      || await sent?.({ projectId, terminalId }, id))) return;
    const targets = record?.entry.targets;
    const sameRecipients = targets && targets.length === original?.targets?.length && targets.every((target, i) => sameTarget(target, original.targets[i]));
    if (!original || sameRecipients && !record.damaged) {
      let room;
      for (const item of record?.entry.deliveries ?? []) {
        const runId = item.candidateRunId;
        if (original && item.status === 'unknown' && token(runId)) {
          room ??= await scope(projectId, terminalId);
          if (await room.provesTarget?.(id, runId, original)) item.runId = runId;
        }
        delete item.candidateRunId;
      }
      if (original) {
        record = reconcile(record, original);
        records.set(id, record);
      }
      unverified.delete(id);
      return record;
    }
    // Never use an untrustworthy file's recipients or receipts. Keep its bytes after settlement.
    if (record) {
      await quarantine(fileFor(id), false);
      records.delete(id);
      legacyFiles.delete(id);
    }
    if (validTargets(original.targets) && (!original.deliveries || original.deliveries.some(pendingDelivery))) {
      const room = await scope(projectId, terminalId);
      await publish({ ...room, segmentId: original.segmentId }, original, damagedDeliveries(original, original.targets, translate));
    }
    if (original.deliveries) await settled?.(projectId, original);
    await clearClaim(id);
    markers.delete(id);
    unverified.delete(id);
  }
  async function reopen(id, projectId, terminalId, room) {
    const reopening = unverified.has(id);
    const record = await verified(id, projectId, terminalId, !!room);
    if (!record) return {};
    room ??= await scope(projectId, terminalId);
    if (reopening && !record.unpublished) recovered?.(room, record.entry, record.entry.deliveries);
    return { record, room };
  }
  function refresh(id, projectId, terminalId) {
    return serialized(id, async () => {
      let record, room;
      try {
        ({ record, room } = await reopen(id, projectId, terminalId));
        if (!record) return;
      } catch (error) {
        // The workspace is still loading (a slow start): the mail waits for the next look.
        if (error?.notReady === true) return;
        if (error?.roomClosed !== true) throw error;
        if (records.has(id)) await discard(id);
        return;
      }
      for (let i = 0; i < record.entry.deliveries.length; i++) {
        const item = record.entry.deliveries[i];
        if (!pendingDelivery(item)) continue;
        const expiresAt = item.expiresAt ?? record.entry.at + OFFLINE_TTL;
        let delivery, claimError;
        const claim = async ({ preparing, inboxRunId, candidateRunId } = {}) => {
          if (expiresAt <= now()) return false;
          try { await write({ ...record, inFlight: i, preparing, inboxRunId, candidateRunId }); }
          catch (error) { claimError = error; return false; }
          return expiresAt > now();
        };
        const receipt = Promise.withResolvers();
        try {
          if (expiresAt > now()) {
            if (!room.segmentId) continue;
            if (!hasSegment(room, record.entry.segmentId)) {
              delivery = { status: 'failed', reason: translate('窗格已切换到新的对话。') };
            } else delivery = await retry(room, item, record, claim, receipt.promise);
            if (claimError) throw claimError;
          }
          if ((!delivery || pendingDelivery(delivery)) && expiresAt <= now()) {
            const reason = item.status === 'waiting' ? translate('等了 24 小时仍未上线') : translate('排队 24 小时仍未送出');
            delivery = { status: 'failed', reason };
          }
          if (!delivery) continue;
          follow({ ...room, segmentId: record.entry.segmentId }, record.entry, delivery);
          // The claim is for crash recovery only. A failed write cannot undo a known delivery.
          record = change(record, i, { runId: null, ...delivery, ...(pendingDelivery(delivery) && { expiresAt }) });
          records.set(id, record);
          await write(record);
        } finally { receipt.resolve(); }
      }
      if (record.unpublished || !record.entry.deliveries.some(pendingDelivery)) await finish(room, record);
    });
  }
  return {
    recordSend, stage,
    *waiting(room) {
      for (const [id, { projectId, entry }] of records) {
        if (projectId === room.project.id && entry.roomId === room.terminalId && hasSegment(room, entry.segmentId) && entry.deliveries.some(pendingDelivery)) yield id;
      }
    },
    async has(id) {
      await ready;
      return records.has(id) || unverified.has(id);
    },
    async add(room, entry, deliveries, images, groups) {
      await ready;
      return serialized(entry.id, () => {
        for (const delivery of deliveries) follow(room, entry, delivery);
        return save(room, entry, deliveries, images, groups);
      });
    },
    async refreshRoom(projectId, terminalId) {
      await ready;
      const ids = [...records].filter(([, r]) => r.projectId === projectId && r.entry.roomId === terminalId).map(([id]) => id);
      for (const id of new Set([...unverified, ...markers])) if (!records.has(id)) ids.push(id);
      await Promise.all(ids.map(id => refresh(id, projectId, terminalId)));
    },
    async withdraw(projectId, terminalId, id, target) {
      await ready;
      return serialized(id, async () => {
        const record = await verified(id, projectId, terminalId);
        if (!record) throw new Error('找不到可撤回的留言。');
        const i = record.entry.deliveries.findIndex(item => sameTarget(item.target, target) && item.status === 'waiting');
        if (i < 0 || record.entry.deliveries[i].expiresAt <= now()) throw new Error('这条留言已无法撤回。');
        const room = await scope(projectId, terminalId);
        const next = change(record, i, { runId: null, status: 'withdrawn' });
        await persist(next);
        await finish(room, next);
      });
    },
    // Checked once the caller has removed the pane. The app also forgets every pane as it quits: that mail stays for the next start.
    async forgetTerminal(terminalId) {
      const ids = [...records].filter(([, record]) => record.entry.roomId === terminalId).map(([id]) => id);
      if (!ids.length) return;
      await new Promise(resolve => setImmediate(resolve));
      await Promise.all(ids.map(id => serialized(id, async () => {
        const record = records.get(id);
        if (record && !disposed && closed(record.projectId, terminalId)) await discard(id);
      }).catch(report)));
    },
    dispose() {
      disposed = true;
      if (timer) cancelTimer(timer);
      timer = null;
      records.clear();
      unverified.clear();
      markers.clear();
      legacyFiles.clear();
    },
  };
}

module.exports = { createRoomPending, hasSegment, pendingDelivery, messageIdPattern, OFFLINE_TTL, token, validTargets };
