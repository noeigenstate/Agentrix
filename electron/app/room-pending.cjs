const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const OFFLINE_TTL = 24 * 60 * 60 * 1000;
const pendingDelivery = item => item.status === 'waiting' || item.status === 'queued' && !!item.blockedBy;
const sameTarget = (a, b) => a?.seat === b?.seat && a?.runId === b?.runId;
const messageId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Keep full-sized attachments private until the last waiting recipient has been resolved.
// A pane or project that is gone (`roomClosed` on scope's error) ends its mail: only that message's own file is removed.
function createRoomPending({ directory, scope, retry, publish, validate, closed = () => false, report = () => {}, now = Date.now,
  scheduleTimer = setTimeout, cancelTimer = clearTimeout, translate = text => text }) {
  const records = new Map(), operations = new Map();
  let timer, disposed = false;
  async function persist(record) {
    if (directory) {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const file = path.join(directory, record.entry.id + '.json'), temporary = file + '.' + randomUUID();
      await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
      try { await fs.rename(temporary, file); }
      finally { await fs.rm(temporary, { force: true }); }
    }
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
      const id = path.basename(file, '.json');
      if (file !== id + '.json' || !messageId.test(id)) continue;
      try {
        const record = JSON.parse(await fs.readFile(path.join(directory, file), 'utf8'));
        if (record.entry?.id !== id || record.entry.speaker.kind !== 'owner' || !Array.isArray(record.entry.deliveries)) throw new Error('无效的待送留言。');
        validate(record);
        records.set(id, record);
      } catch (error) { report(error); }
    }
    schedule();
  })();
  ready.catch(report);

  async function discard(id) {
    records.delete(id);
    if (directory) await fs.rm(path.join(directory, id + '.json'), { force: true });
  }
  async function finish(room, record) {
    await publish(room, record.entry, record.entry.deliveries);
    if (record.entry.deliveries.some(pendingDelivery)) return;
    await discard(record.entry.id);
  }
  async function change(record, index, delivery, inFlight = null) {
    const group = record.groups?.[index];
    const deliveries = record.entry.deliveries.map((item, i) =>
      i === index || group && record.groups[i] === group && pendingDelivery(item) ? { ...delivery, target: item.target } : item);
    const next = { ...record, inFlight, unpublished: true, entry: { ...record.entry, deliveries } };
    await persist(next);
    return next;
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
      let dirty = false;
      if (Number.isInteger(record.inFlight)) {
        const i = record.inFlight, item = record.entry.deliveries[i];
        record = await change(record, i, { target: item.target, runId: null, status: 'failed', reason: translate('上次投递中断，无法确认是否送达。') });
        dirty = true;
      }
      for (let i = 0; i < record.entry.deliveries.length; i++) {
        const item = record.entry.deliveries[i];
        if (!pendingDelivery(item)) continue;
        let delivery;
        if (item.status === 'waiting' && item.expiresAt <= now()) delivery = { status: 'failed', reason: translate('等了 24 小时仍未上线') };
        else if (item.status === 'queued' && record.entry.at + OFFLINE_TTL <= now()) delivery = { status: 'failed', reason: translate('排队 24 小时仍未送出') };
        else if (!room.segmentId) continue;
        else if (!(room.segmentIds ?? [room.segmentId]).includes(record.entry.segmentId)) {
          delivery = { status: 'failed', reason: translate('窗格已切换到新的对话。') };
        }
        else delivery = await retry(room, item, record, async () => { record = { ...record, inFlight: i }; await persist(record); });
        if (!delivery) continue;
        record = await change(record, i, { target: item.target, runId: null, ...delivery });
        dirty = true;
      }
      if (dirty || !record.entry.deliveries.some(pendingDelivery) || record.unpublished) {
        await finish(room, record);
        if (records.has(id)) await persist({ ...record, unpublished: false });
      }
    });
  }
  return {
    async add(room, entry, deliveries, images, groups) {
      await ready;
      const record = { projectId: room.project.id, entry: { ...entry, deliveries }, images, groups, inFlight: null, unpublished: true };
      await serialized(entry.id, async () => {
        await persist(record);
        schedule();
        await finish(room, record);
        await persist({ ...record, unpublished: false });
      });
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
        if (i < 0 || record.inFlight === i || record.entry.deliveries[i].expiresAt <= now()) throw new Error('这条留言已无法撤回。');
        const room = await scope(projectId, terminalId);
        const next = await change(record, i, { target, runId: null, status: 'withdrawn' });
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
    },
  };
}

module.exports = { createRoomPending, pendingDelivery, OFFLINE_TTL };
