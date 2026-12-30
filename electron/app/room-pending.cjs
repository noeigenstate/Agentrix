const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const OFFLINE_TTL = 24 * 60 * 60 * 1000;
const pendingDelivery = item => item.status === 'waiting' || item.status === 'queued' && !!item.blockedBy;
const deadline = (entry, item) => item.expiresAt ?? entry.at + OFFLINE_TTL;
const sameTarget = (a, b) => a?.seat === b?.seat && a?.runId === b?.runId;
const hasSegment = (room, id) => (room.segmentIds ?? [room.segmentId]).includes(id);
const messageIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const token = value => typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value);
const validTarget = target => target && typeof target === 'object' && Object.keys(target).length === 1 && token(target.seat ?? target.runId);
const validTargets = targets => Array.isArray(targets) && targets.length > 0 && targets.every(validTarget);
const replyRun = item => item?.candidateRunId ?? (item && !pendingDelivery(item)
  && ['queued', 'unknown', 'delivered', 'started', 'resumed'].includes(item.status) ? item.runId : null);

function validDelivery(item, target) {
  if (!validTarget(item?.target) || !sameTarget(item.target, target)) return false;
  if (item.runId != null && !token(item.runId)) return false;
  if (item.candidateRunId !== undefined) return token(item.candidateRunId) && item.status === 'unknown' && item.runId === null;
  if (pendingDelivery(item)) return item.expiresAt == null || Number.isFinite(item.expiresAt);
  if (item.status === 'queued') return token(item.runId);
  return ['delivered', 'started', 'resumed', 'failed', 'withdrawn', 'unknown'].includes(item.status);
}

function restoreGroups(record) {
  const { groups = [], entry: { targets, deliveries } } = record;
  if (!Array.isArray(groups) || groups.length > targets.length) return false;
  // A direct inbox claim is always staged with the complete group list, unlike legacy waiting mail.
  if (groups.length < targets.length && deliveries.some(item => item.candidateRunId)) return false;
  const bySeat = new Map(), byGroup = new Map();
  for (const [i, { seat, runId }] of targets.entries()) {
    // Old files can lack groups or cover only the original recipients. Keep the saved keys
    // and resolve missing aliases from the waiting receipt, never from today's roster.
    if (i === groups.length) {
      const item = deliveries[i];
      const prior = item.status === 'waiting' && token(item.runId) ? item.runId : null;
      groups.push(runId ?? bySeat.get(seat) ?? prior ?? `seat:${seat}`);
    }
    const key = groups[i];
    if (runId) {
      if (key !== runId) return false;
      continue;
    }
    if (typeof key !== 'string' || !key || key.startsWith('seat:') && key !== `seat:${seat}`) return false;
    if (bySeat.has(seat) && bySeat.get(seat) !== key || byGroup.has(key) && byGroup.get(key) !== seat) return false;
    bySeat.set(seat, key);
    byGroup.set(key, seat);
  }
  record.groups = groups;
  return true;
}

function validPayload({ entry, images, groups, unpublished }) {
  const { blocks, deliveries } = entry;
  if (!Array.isArray(images) || !Array.isArray(blocks) || blocks[0]?.kind !== 'text') return false;
  if (blocks.length === 1) return !images.length;
  const pictures = blocks[1];
  if (blocks.length !== 2 || pictures?.kind !== 'images' || !Number.isInteger(pictures.count) || pictures.count < 1
    || !Array.isArray(pictures.items) || pictures.items.length !== (pictures.omitted === true ? 0 : pictures.count)) return false;
  if (images.length) return pictures.count === images.length;
  // follow() saves only a late result after a failed publication. It has no retry groups or original images.
  return groups === undefined && unpublished === true && !deliveries.some(pendingDelivery)
    && deliveries.some(item => token(item.runId) && ['delivered', 'failed', 'unknown'].includes(item.status));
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
  if (!Array.isArray(entry.deliveries)) entry.deliveries = [];
  const items = entry.deliveries;
  const original = validTargets(entry.targets);
  const targets = original ? entry.targets : items.map(item => item?.target);
  if (!original && !validTargets(targets)) return null;
  const index = record.inFlight;
  const interrupted = Number.isInteger(index) && validDelivery(items[index], targets[index]) && pendingDelivery(items[index]);
  let valid = original && items.length === targets.length && items.every((item, i) => validDelivery(item, targets[i]))
    && Number.isFinite(entry.at) && (index === null || interrupted);
  if (valid && (!validPayload(record) || !restoreGroups(record))) {
    // Without a candidate there is nothing to verify against the original before archiving.
    if (!token(record.candidateRunId) && !items.some(item => token(replyRun(item)))) return null;
    valid = false;
  }
  if (valid) {
    try { validate(record); } catch { valid = false; }
  }
  if (!valid) {
    // The retry claim names the recipient independently of the damaged receipt's status.
    if (Number.isInteger(index) && token(record.candidateRunId) && validTarget(items[index]?.target)) {
      items[index].candidateRunId = record.candidateRunId;
    }
    return { ...record, damaged: true, inFlight: null, unpublished: true, entry: { ...entry, targets } };
  }
  // Reserving a seat and waiting for its start never touch the inbox. Older claims have no phase and may have sent.
  if (interrupted && record.preparing === true) {
    record.inFlight = null;
  } else if (interrupted) {
    // A file written before the call cannot prove that the channel took the message.
    record = change(record, index, interruptedDelivery(translate, record.candidateRunId));
  }
  delete record.candidateRunId;
  delete record.preparing;
  delete record.inboxRunId;
  return record;
}

function sameMessage(entry, original) {
  return original.speaker?.kind === 'owner' && typeof original.id === 'string' && original.id.toLowerCase() === entry.id && original.roomId === entry.roomId
    && original.segmentId === entry.segmentId && original.at === entry.at && entry.blocks?.[0]?.kind === 'text'
    && entry.blocks[0].text === original.blocks?.[0]?.text;
}

function lateReceipt(item, result) {
  return { ...result, target: item.target, ...(item.resentAs && { resentAs: item.resentAs }) };
}

async function finishBatch(tasks) {
  const results = await Promise.allSettled(tasks);
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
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

// Started, and by the reason it carries still held until the computer has room (room-launch.cjs heldReason).
const heldStart = item => ['started', 'resumed'].includes(item.status) && !!item.runId && !!item.reason;
const inInbox = item => item.status === 'queued' && !item.blockedBy && !!item.runId;
// Taken by a run's inbox, or perhaps taken: only such a delivery can still be settled by a later word of that run.
const undecided = (item, runId) => item.runId === runId && (item.status === 'unknown' || inInbox(item));
// The loss of its run settles only what is still queued or held: a doubt told before keeps its own reason.
const leftQueued = (item, runId) => item.runId === runId && (inInbox(item) || heldStart(item));

// Merge per recipient. A late receipt can settle a queued or uncertain delivery, never undo a settled one.
function reconcile(record, original) {
  const deliveries = record.entry.deliveries.map((item, i) => {
    const stored = original.deliveries?.[i];
    if (!validDelivery(stored, item.target) || pendingDelivery(stored)) return item;
    if ((stored.status === 'queued' || stored.status === 'unknown') && stored.runId && stored.runId === item.runId
      && ['delivered', 'failed'].includes(item.status) && record.unpublished) return lateReceipt(stored, item);
    return stored;
  });
  // Removal can fail after the project and the lead's preview have both been updated.
  if (deliveries.every((item, i) => !pendingDelivery(item) && item === original.deliveries?.[i])) return null;
  return { ...record, entry: { ...original, id: record.entry.id, deliveries } };
}

// Messages of one refresh that reach their pane in the same turn read it once: no event can land between them. One held
// back by its lock or by a read of its own comes in a later turn, when anything may have been written, and reads the pane again.
function shareScope(scope) {
  const reads = new Map();
  return (projectId, terminalId) => {
    const key = JSON.stringify([projectId, terminalId]);
    let read = reads.get(key);
    if (!read) {
      reads.set(key, read = scope(projectId, terminalId));
      process.nextTick(() => reads.delete(key));
    }
    return read;
  };
}

// Keep full-sized attachments private until the last waiting recipient has been resolved.
// A pane or project that is gone (`roomClosed` on scope's error) ends its mail: only that message's own file is removed.
function createRoomPending({ directory, scope, retry, publish, validate, sent, saved, latest, settled, recovered, recipientOf, closed = () => false, report = () => {}, now = Date.now,
  scheduleTimer = setTimeout, cancelTimer = clearTimeout, translate = text => text }) {
  const records = new Map(), operations = new Map(), unverified = new Set(), markers = new Set();
  const submission = new WeakMap(), refreshing = new Map(), attempts = new Map();
  // Refusals that came before the outcome of their own send was saved, by message and run.
  const refusals = new Map();
  let sequence = 0;
  // Keep updating the original file on case-sensitive disks until the recovered message is settled.
  const legacyFiles = new Map();
  const fileFor = id => path.join(directory, legacyFiles.get(id) ?? id + '.json');
  let timer, disposed = false;
  // A broadcast has one file. Keep the first claim in the legacy slot and stage other inboxes
  // like a direct broadcast, so a crash cannot turn a submitted request back into waiting mail.
  function snapshot(record) {
    const active = attempts.get(record.entry.id);
    if (!active) return record;
    let first;
    for (const { index, claim } of active.values()) {
      if (!claim) continue;
      if (!first) first = { inFlight: index, ...claim };
      else if (!claim.preparing) record = change(record, index, interruptedDelivery(translate, claim.candidateRunId));
    }
    return first ? { ...record, ...first } : record;
  }
  async function write(record) {
    if (directory) {
      // Disposal can clear both the legacy filename and sibling claims during mkdir.
      const file = fileFor(record.entry.id), temporary = file + '.' + randomUUID();
      const data = JSON.stringify(snapshot(record));
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await fs.writeFile(temporary, data, { mode: 0o600, flag: 'wx' });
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
      refreshBatch([...records], true);
      schedule();
    }, 5000);
    timer.unref?.();
  }
  function stopTimer() {
    if (timer) cancelTimer(timer);
    timer = null;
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
        if (Number.isSafeInteger(record.order)) sequence = Math.max(sequence, record.order);
        else record.order = 0;
        records.set(id, record);
      } catch (error) { report(error); }
    }
    schedule();
  })().catch(report);

  const claimFile = id => path.join(directory, id + '.claimed');
  const clearClaim = id => directory && fs.rm(claimFile(id), { force: true });
  // Once every recipient has a receipt, claims no longer need a marker. A late revision
  // can bring back the queue file. Seed its marker from the already published revision,
  // leaving unclaimed previews in the note store and any claim rollback untouched.
  async function keepPublished(id, original) {
    if (!recovered || !Array.isArray(original.deliveries) || original.deliveries.some(pendingDelivery)) return;
    const keys = new Set();
    for (const { status, target, runId } of original.deliveries) {
      if (!['queued', 'delivered', 'started', 'resumed'].includes(status)) continue;
      if (!original.withLead) keys.add(target.runId ? 'run:' + target.runId : 'seat:' + target.seat);
      if (status === 'started' || status === 'resumed') keys.add('start:' + runId);
    }
    if (!keys.size) return;
    try { await fs.writeFile(claimFile(id), JSON.stringify([...keys]), { mode: 0o600, flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  // Write before the owner record, but keep this file out of live retries. Until a channel can
  // take the message, a restart reports a refusal that the owner can resend with a fresh id.
  async function stage(room, entry, images, groups, save) {
    // Timestamp ties must follow submission, even when two broadcasts finish in reverse order.
    submission.set(entry, ++sequence);
    if (!directory) { await save(); return; }
    const deliveries = entry.targets.map(target => ({ target, runId: null, status: 'failed', reason: translate('角色未能收到消息。') }));
    let record = { projectId: room.project.id, order: sequence, entry: { ...entry, deliveries }, images, groups, inFlight: null, unpublished: true };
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
      const { record: pending } = await reopen(id, room.project.id, room.terminalId, room, true);
      const original = pending?.unpublished ? pending.entry : await readOriginal(pending, () => latest?.(room, id));
      if (original?.speaker?.kind !== 'owner' || original.roomId !== room.terminalId || original.id.toLowerCase() !== id
        || !hasSegment(room, original.segmentId) || !Array.isArray(original.deliveries)) return save();
      // Resolve the old and new addresses against the same roster under the original message's lock.
      const { targets } = entry;
      // A run chosen from several copies is that run alone: another copy of its seat that has the message says nothing of it.
      const same = (item, target) => item?.target && (target.runId && (item.target.runId ?? item.runId)
        ? target.runId === (item.target.runId ?? item.runId) : recipientOf(room, item.target) === recipientOf(room, target));
      const received = targets.map(target => original.deliveries.findLast(item => ['delivered', 'started', 'resumed'].includes(item?.status) && same(item, target)));
      if (received.every(Boolean)) {
        const deliveries = targets.map((target, i) => ({ target, runId: received[i].runId ?? null, status: 'delivered' }));
        return { messageId: original.id, deliveries };
      }
      const left = targets.filter((_, i) => !received[i]), matches = item => left.some(target => same(item, target));
      if (original.deliveries.some(item => item?.resentAs && matches(item))) throw new Error('留言编号重复。');
      entry.targets = left;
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
    if (!records.size) stopTimer();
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
  const overtaken = (id, item) => {
    const refusal = refusals.get(id + ':' + item.runId);
    return refusal && undecided(item, item.runId) ? lateReceipt(item, refusal) : item;
  };
  // Under the message's lock. `original` has the words of a send of this process.
  async function amend(room, id, runId, result, original, open = undecided) {
    const pending = records.get(id), entry = pending?.entry ?? await latest?.(room, id);
    if (!entry?.deliveries?.some(item => open(item, runId))) return entry;
    const deliveries = entry.deliveries.map(item => open(item, runId) ? lateReceipt(item, result) : item);
    // Only the outcomes can change. A late refusal needs the original quoted words, targets and previews.
    if (!pending) {
      await save({ ...room, segmentId: entry.segmentId }, original ?? entry, deliveries, []);
      return null;
    }
    const next = { ...pending, entry: { ...entry, deliveries }, unpublished: true };
    records.set(id, next);
    if (!next.memoryOnly) await write(next);
    await finish(room, next);
    return null;
  }
  // Only the initial outcome crosses IPC or goes to disk. A late receipt joins the same lock as retries and withdrawal.
  function follow(room, original, delivery) {
    const { late, runId } = delivery;
    if (!late) return;
    delete delivery.late;
    const { id } = original;
    void late.then(result => {
      if (!result || disposed) return;
      return serialized(id, () => amend(room, id, runId, result, original));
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
    const record = { projectId: room.project.id, order: submission.get(entry), entry: { ...entry, deliveries }, images, groups, inFlight: null, unpublished: true };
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
  // The handoff names a run and a message. A broadcast also needs the run's independent
  // roster binding to identify which seat got it. A sole target is unambiguous after exit.
  function matchesRecipient(room, target, runId, targets, status) {
    if (target.runId && !['started', 'resumed'].includes(status)) return target.runId === runId;
    const address = recipientOf(room, { runId });
    if (target.seat && address === 'run:' + runId) return targets.length === 1;
    return address === recipientOf(room, target);
  }
  async function checkClaims(record, original, readScope) {
    const { entry, projectId } = record, { targets, id, roomId } = entry;
    const runs = new Map(), matches = sameMessage(entry, original);
    let room, damaged = false;
    for (const [i, target] of targets.entries()) {
      const stored = original.deliveries?.[i];
      if (validDelivery(stored, target) && !pendingDelivery(stored)) continue;
      const item = entry.deliveries[i], runId = replyRun(item);
      if (!token(runId)) continue;
      if (!matches || !validTarget(item.target) || !sameTarget(item.target, target)) {
        damaged = true;
        continue;
      }
      room ??= await readScope(projectId, roomId);
      if (!matchesRecipient(room, target, runId, targets, item.status)) {
        damaged = true;
        continue;
      }
      const proved = await room.provesTarget?.(id, runId, original);
      if (proved === null) throw Object.assign(new Error('项目记录暂时读不了，这条留言没有发出，请稍后再试。'), { notReady: true });
      if (proved) runs.set(i, runId);
      // A candidate may legitimately have only a reservation. An asserted receipt may not.
      else if (item.runId) damaged = true;
    }
    return { runs, damaged, room };
  }
  // A truncated file has no pane identity. Look up its ID as each pane opens, under the same lock as delivery and withdrawal.
  async function verified(id, projectId, terminalId, resending = false, readScope = scope) {
    let record = records.get(id);
    if (record && (record.projectId !== projectId || record.entry.roomId !== terminalId)) return;
    if (!record && !unverified.has(id) && markers.has(id)) {
      const original = await saved?.(projectId, terminalId, id);
      if (validTargets(original?.targets) && original.targets.every((target, i) => {
        const item = original.deliveries?.[i];
        return validDelivery(item, target) && !pendingDelivery(item);
      })) {
        // The synchronous preview claim may have removed the marker since the startup scan.
        const room = recovered && await readScope(projectId, terminalId);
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
    const sameRecipients = targets && validTargets(original?.targets) && targets.length === original.targets.length && targets.every((target, i) => sameTarget(target, original.targets[i]));
    const checks = sameRecipients ? await checkClaims(record, original, readScope) : {};
    const damaged = record?.damaged || checks.damaged || original && !sameRecipients;
    const source = original === undefined ? record?.entry : original;
    let deliveries;
    if (!damaged) deliveries = record?.entry.deliveries.map(({ candidateRunId, ...item }) => item);
    else if (validTargets(source?.targets)) deliveries = damagedDeliveries(source, source.targets, translate);
    for (const [i, runId] of checks.runs ?? []) deliveries[i] = { ...deliveries[i], runId };
    if (!damaged || original === undefined && validPayload(record)) {
      if (record) record = { ...record, entry: { ...record.entry, deliveries } };
      if (original) {
        record = reconcile(record, original);
        if (!record) {
          await settled?.(projectId, original);
          return discard(id);
        }
        await keepPublished(id, original);
      }
      if (record) records.set(id, record);
      unverified.delete(id);
      return record;
    }
    // The original and the durable outcome must both be available before retiring the only
    // copy of a candidate. A failed read or write must leave it ready for verification again.
    if (validTargets(original?.targets) && (!original.deliveries || original.deliveries.some(pendingDelivery))) {
      const room = checks.room ?? await readScope(projectId, terminalId);
      await publish({ ...room, segmentId: original.segmentId }, original, deliveries);
    }
    if (record) {
      await quarantine(fileFor(id), false);
      records.delete(id);
      legacyFiles.delete(id);
    }
    if (!original) return;
    if (original.deliveries) await settled?.(projectId, original);
    await clearClaim(id);
    markers.delete(id);
    unverified.delete(id);
  }
  async function reopen(id, projectId, terminalId, room, resending = false, readScope = scope) {
    const reopening = unverified.has(id), queued = records.get(id);
    // A primary survives in the workspace after close. Check its mark before looking for an original
    // that may no longer be readable, and only apply the startup mark to mail from the previous run.
    if (projectId === terminalId && queued?.projectId === projectId && queued.entry.roomId === terminalId) {
      room ??= await readScope(projectId, terminalId);
      if (room.project.primaryTerminalClosed || reopening && room.closedAtStartup) {
        await discard(id);
        return {};
      }
    }
    const record = await verified(id, projectId, terminalId, resending, readScope);
    if (!record) return {};
    room ??= await readScope(projectId, terminalId);
    if (reopening && !record.unpublished) recovered?.(room, record.entry, record.entry.deliveries);
    return { record, room };
  }
  // Start checking earlier mail alongside the new owner write. Only ready requests take a seat,
  // so a read that never returns cannot keep a direct send out of the inbox.
  function retryEarlier(room, targets) {
    if (!targets.length || !records.size) return;
    const recipients = new Set(targets.map(target => recipientOf(room, target)));
    const runs = new Set(targets.map(target => target.runId).filter(Boolean));
    const matches = (record, item, i) => pendingDelivery(item) && deadline(record.entry, item) > now()
      && (recipients.has(recipientOf(room, item.target)) || runs.has(record.groups?.[i]));
    const batch = [...records].filter(([, record]) => !record.damaged && record.projectId === room.project.id
      && record.entry.roomId === room.terminalId && hasSegment(room, record.entry.segmentId)
      && record.entry.deliveries.some((item, i) => matches(record, item, i)));
    refreshBatch(batch, true, { room, matches });
  }
  function refreshBatch(batch, background = false, direct, readScope = shareScope(scope)) {
    const tasks = [];
    batch.sort(([, a], [, b]) => a.entry.at - b.entry.at || a.order - b.order);
    for (const [id, { projectId, entry }] of batch) {
      let request = refreshing.get(id);
      if (!request) {
        request = { ...direct, background, readScope };
        request.task = refresh(id, projectId, entry.roomId, request).then(finishBatch);
        refreshing.set(id, request);
        if (background) void request.task.catch(report);
      } else if (!direct) {
        // A timer or manual refresh needs every recipient even if a direct send started the read.
        request.matches = undefined;
      }
      if (!background) tasks.push(request.task);
    }
    return tasks;
  }
  const groupAt = (record, i) => record.groups?.[i] ?? i;
  function refresh(id, projectId, terminalId, request) {
    return serialized(id, async () => {
      let record, room;
      try {
        ({ record, room } = await reopen(id, projectId, terminalId, request.room, false, request.readScope));
        if (!record) return [];
      } catch (error) {
        if (error?.notReady === true) return [];
        if (error?.roomClosed !== true) throw error;
        if (records.has(id)) await discard(id);
        return [];
      } finally {
        // Once recipient selection starts, a later refresh must check the remaining groups itself.
        if (refreshing.get(id) === request) refreshing.delete(id);
      }
      const active = attempts.get(id) ?? new Map(), tasks = new Set();
      for (const [index, item] of record.entry.deliveries.entries()) {
        if (!pendingDelivery(item) || request.matches && !request.matches(record, item, index)) continue;
        const group = groupAt(record, index);
        if (active.has(group)) {
          if (!request.background) tasks.add(active.get(group).task);
          continue;
        }
        const attempt = { index };
        active.set(group, attempt);
        attempts.set(id, active);
        attempt.task = retryOne(room, record, item, attempt);
        tasks.add(attempt.task);
      }
      if (!active.size && (record.unpublished || !record.entry.deliveries.some(pendingDelivery))) await finish(room, record);
      return tasks;
    });
  }
  async function retryOne(room, record, item, attempt) {
    const { index } = attempt, { entry } = record, { id } = entry;
    const expiresAt = deadline(entry, item);
    let delivery, claimError;
    const claim = (state = {}) => serialized(id, async () => {
      if (expiresAt <= now() || !records.has(id)) return false;
      attempt.claim = state;
      try { await write(records.get(id)); }
      catch (error) { claimError = error; return false; }
      return expiresAt > now();
    });
    try {
      if (expiresAt > now()) {
        if (!room.segmentId) return;
        if (!hasSegment(room, entry.segmentId)) {
          delivery = { status: 'failed', reason: translate('这里已经换成新的对话，消息没有发出。') };
        } else delivery = await retry(room, item, record, claim);
        if (claimError) throw claimError;
      }
      if ((!delivery || pendingDelivery(delivery)) && expiresAt <= now()) {
        const reason = item.status === 'waiting' ? translate('等了 24 小时仍未上线') : translate('排队 24 小时仍未送出');
        delivery = { status: 'failed', reason };
      }
    } finally {
      // Never hold the file lock while the channel is waiting for a receipt. Merge each result
      // into the latest revision so a sibling claim or a late receipt cannot be overwritten.
      await serialized(id, async () => {
        const active = attempts.get(id);
        if (!active) return;
        active.delete(groupAt(record, index));
        if (!active.size) attempts.delete(id);
        let next = records.get(id);
        if (!next) return;
        if (delivery && !claimError) {
          follow({ ...room, segmentId: entry.segmentId }, entry, delivery);
          next = change(next, index, { runId: null, ...overtaken(id, delivery), ...(pendingDelivery(delivery) && { expiresAt }) });
          try { await write(next); }
          finally { records.set(id, next); }
        }
        if (!active.size && next.unpublished) await finish(room, next);
      });
    }
  }
  return {
    recordSend, stage, retryEarlier,
    // each: is given every such message, as the question before its pane closes names it.
    hasWaiting(terminalId, each) {
      if (disposed || !records.size) return false;
      let found = false;
      for (const { damaged, entry, images } of records.values()) {
        if (damaged || entry.roomId !== terminalId || !entry.deliveries.some(pendingDelivery)) continue;
        if (!each) return true;
        found = true;
        each({ id: entry.id, text: entry.blocks[0].text, pictures: images });
      }
      return found;
    },
    *waiting(room) {
      for (const [id, { projectId, entry, damaged }] of records) {
        if (!damaged && projectId === room.project.id && entry.roomId === room.terminalId && hasSegment(room, entry.segmentId) && entry.deliveries.some(pendingDelivery)) yield id;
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
        return save(room, entry, deliveries.map(item => overtaken(entry.id, item)), images, groups);
      });
    },
    // A run's refusal of a message it had in its inbox, also one of an earlier start of the app.
    async refuse(room, id, runId, result) {
      await ready;
      return serialized(id, async () => {
        await reopen(id, room.project.id, room.terminalId, room);
        const entry = await amend(room, id, runId, result);
        if (!entry || entry.deliveries && !entry.deliveries.some(pendingDelivery)) return;
        refusals.set(id + ':' + runId, result);
        if (refusals.size > 128) refusals.delete(refusals.keys().next().value);
      });
    },
    // The run is gone without a word on what it left queued.
    async lose(room, id, runId, result) {
      await ready;
      return serialized(id, async () => {
        await reopen(id, room.project.id, room.terminalId, room);
        await amend(room, id, runId, result, undefined, leftQueued);
      });
    },
    async refreshRoom(projectId, terminalId) {
      await ready;
      if (!records.size && !unverified.size && !markers.size) return;
      const readScope = shareScope(scope), mine = [...records].filter(([, r]) => r.projectId === projectId && r.entry.roomId === terminalId);
      const tasks = refreshBatch(mine, false, undefined, readScope);
      for (const id of new Set([...unverified, ...markers])) if (!records.has(id)) tasks.push(refresh(id, projectId, terminalId, { readScope }));
      await finishBatch(tasks);
    },
    async withdraw(projectId, terminalId, id, target) {
      await ready;
      return serialized(id, async () => {
        const record = await verified(id, projectId, terminalId);
        if (!record) throw new Error('找不到可撤回的留言。');
        const i = record.entry.deliveries.findIndex(item => sameTarget(item.target, target) && item.status === 'waiting');
        if (i < 0 || attempts.get(id)?.has(groupAt(record, i)) || record.entry.deliveries[i].expiresAt <= now()) throw new Error('这条留言已无法撤回。');
        const room = await scope(projectId, terminalId);
        const next = change(record, i, { runId: null, status: 'withdrawn' });
        await persist(next);
        await finish(room, next);
      });
    },
    // Checked once the caller has removed the pane. The app also forgets every pane as it quits: that mail stays for the next start.
    async forgetTerminal(terminalId) {
      await ready;
      if (disposed || !records.size) return;
      let primary;
      const mail = [...records].filter(([, record]) => record.entry.roomId === terminalId);
      await Promise.all(mail.map(([id]) => serialized(id, async () => {
        const record = records.get(id);
        if (!record || disposed) return;
        if (closed(record.projectId, terminalId)) return discard(id);
        if (record.projectId !== terminalId) return;
        primary ??= scope(terminalId, terminalId);
        if ((await primary).project.primaryTerminalClosed) await discard(id);
      }).catch(report)));
    },
    dispose() {
      disposed = true;
      stopTimer();
      records.clear();
      attempts.clear();
      refreshing.clear();
      refusals.clear();
      unverified.clear();
      markers.clear();
      legacyFiles.clear();
    },
  };
}

module.exports = { createRoomPending, hasSegment, heldStart, inInbox, pendingDelivery, messageIdPattern, OFFLINE_TTL, token, validTargets };
