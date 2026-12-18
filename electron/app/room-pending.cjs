const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const OFFLINE_TTL = 24 * 60 * 60 * 1000;
const pendingDelivery = item => item.status === 'waiting' || item.status === 'queued' && !!item.blockedBy;
const sameTarget = (a, b) => a?.seat === b?.seat && a?.runId === b?.runId;
const messageIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// Keep full-sized attachments private until the last waiting recipient has been resolved.
// A pane or project that is gone (`roomClosed` on scope's error) ends its mail: only that message's own file is removed.
function createRoomPending({ directory, scope, retry, publish, validate, closed = () => false, report = () => {}, now = Date.now,
  scheduleTimer = setTimeout, cancelTimer = clearTimeout, translate = text => text }) {
  const records = new Map(), operations = new Map();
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
      void Promise.allSettled([...records.keys()].map(id => refresh(id).catch(report))).finally(schedule);
    }, 5000);
    timer.unref?.();
  }
  const ready = (async () => {
    if (!directory) return;
    const files = await fs.readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    for (const file of files) {
      const id = path.basename(file, '.json').toLowerCase();
      if (!file.endsWith('.json') || !messageIdPattern.test(id)) continue;
      try {
        let record = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
        if (typeof record.entry?.id !== 'string' || record.entry.id.toLowerCase() !== id || records.has(id)
          || record.entry.speaker.kind !== 'owner' || !Array.isArray(record.entry.deliveries)) throw new Error('无效的待送留言。');
        record.entry.id = id;
        validate(record);
        if (Number.isInteger(record.inFlight)) {
          if (!record.entry.deliveries[record.inFlight]) throw new Error('无效的待送留言。');
          record = change(record, record.inFlight, { runId: null, status: 'unknown', reason: translate('上次投递中断，无法确认是否送达。') });
        }
        if (file !== id + '.json') legacyFiles.set(id, file);
        records.set(id, record);
      } catch (error) { report(error); }
    }
    schedule();
  })().catch(report);

  async function discard(id) {
    const memoryOnly = records.get(id)?.memoryOnly;
    records.delete(id);
    if (directory && !memoryOnly) await fs.rm(fileFor(id), { force: true });
    legacyFiles.delete(id);
  }
  async function finish(room, record) {
    // A refresh can find a different conversation on the same terminal.
    const { entry } = record;
    await publish({ ...room, segmentId: entry.segmentId }, entry, entry.deliveries);
    if (!entry.deliveries.some(pendingDelivery)) await discard(entry.id);
  }
  function change(record, index, delivery) {
    const group = record.groups?.[index];
    const deliveries = record.entry.deliveries.map((item, i) =>
      i === index || group && record.groups[i] === group && pendingDelivery(item) ? { ...delivery, target: item.target } : item);
    return { ...record, inFlight: null, unpublished: true, entry: { ...record.entry, deliveries } };
  }
  function refresh(id) {
    return serialized(id, async () => {
      let record = records.get(id);
      if (!record) return;
      let room;
      try { room = await scope(record.projectId, record.entry.roomId); }
      catch (error) {
        // The workspace is still loading (a slow start): the mail waits for the next look.
        if (error?.notReady === true) return;
        if (error?.roomClosed !== true) throw error;
        return discard(id);
      }
      for (let i = 0; i < record.entry.deliveries.length; i++) {
        const item = record.entry.deliveries[i];
        if (!pendingDelivery(item)) continue;
        let delivery;
        const expiresAt = item.expiresAt ?? record.entry.at + OFFLINE_TTL;
        if (expiresAt <= now()) {
          const reason = item.status === 'waiting' ? translate('等了 24 小时仍未上线') : translate('排队 24 小时仍未送出');
          delivery = { status: 'failed', reason };
        } else if (!room.segmentId) continue;
        else if (!(room.segmentIds ?? [room.segmentId]).includes(record.entry.segmentId)) {
          delivery = { status: 'failed', reason: translate('窗格已切换到新的对话。') };
        }
        else delivery = await retry(room, item, record, () => write({ ...record, inFlight: i }));
        if (!delivery) continue;
        // The claim is for crash recovery only. A failed write cannot undo a known delivery.
        record = change(record, i, { runId: null, ...delivery, ...(delivery.status === 'waiting' && { expiresAt }) });
        records.set(id, record);
        await write(record);
      }
      if (record.unpublished || !record.entry.deliveries.some(pendingDelivery)) {
        await finish(room, record);
        if (records.has(id)) await persist({ ...record, unpublished: false });
      }
    });
  }
  return {
    async has(id) {
      await ready;
      return records.has(id);
    },
    async add(room, entry, deliveries, images, groups) {
      const waiting = deliveries.some(pendingDelivery);
      // A settled message needs a queue record only if the receipt could not be published.
      if (!waiting) {
        try { await publish(room, entry, deliveries); return deliveries; }
        catch (error) { report(error); }
      }
      await ready;
      const record = { projectId: room.project.id, entry: { ...entry, deliveries }, images, groups, inFlight: null, unpublished: true };
      await serialized(entry.id, async () => {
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
          try {
            await finish(room, record);
            if (!record.memoryOnly) await persist({ ...record, unpublished: false });
          } catch (error) { report(error); }
        }
        schedule();
      });
      return record.entry.deliveries;
    },
    async refreshRoom(projectId, terminalId) {
      await ready;
      await Promise.all([...records].filter(([, r]) => r.projectId === projectId && r.entry.roomId === terminalId).map(([id]) => refresh(id)));
    },
    async withdraw(projectId, terminalId, id, target) {
      await ready;
      return serialized(id, async () => {
        const record = records.get(id);
        if (!record || record.projectId !== projectId || record.entry.roomId !== terminalId) throw new Error('找不到可撤回的留言。');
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
      legacyFiles.clear();
    },
  };
}

module.exports = { createRoomPending, pendingDelivery, messageIdPattern, OFFLINE_TTL };
