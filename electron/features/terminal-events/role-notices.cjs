const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { isNoticeText } = require('../agents/lead-runs.cjs');

const noticeId = id => typeof id === 'string' && /^[\w-]{1,100}$/.test(id);
// 'waiting' keys come only from older journals (the retired role-wait notice); keyed apart so they never match an end.
const noticeKey = ({ id, kind, sequence }) => kind === 'waiting' ? `${id}:wait:${sequence}` : kind === 'system' ? `${id}:system` : `${id}:end`;
// A batch an earlier Claude Code terminal lead received (its prompt hook, transcript record or queue enqueue).
const received = notice => !!(notice.hook || notice.record || notice.queue);
const validJournal = data => data?.version === 1 && Array.isArray(data.runs) && Array.isArray(data.notices);

// Which role and system notices a pane's lead was told, one journal per pane, so each is told once across restarts. The
// journals keep the name of the terminal-lead era: older records stay readable, and their typed batches still read as
// Agentrix's own words in a conversation's history.
function createRoleNotices(deps) {
  // journals: a pane's journal, read when that pane is first asked about. typed: per pane, the older typed records by thread.
  const journals = new Map(), typed = new Map();
  let indexed = false;
  const directory = () => deps.directory ?? deps.app.getPath('userData');
  const folder = () => path.join(directory(), 'terminal-role-notices');
  const fileOf = id => path.join(folder(), id + '.json');
  function indexTyped(id, data) {
    const threads = new Map();
    for (const { thread, record } of data.notices) {
      if (!record) continue;
      if (!threads.has(thread)) threads.set(thread, new Set());
      threads.get(thread).add('u:' + record);
    }
    if (threads.size) typed.set(id, threads);
    else typed.delete(id);
  }
  function readJournal(id) {
    const data = JSON.parse(fs.readFileSync(fileOf(id), 'utf8'));
    if (!validJournal(data)) throw new Error('Invalid terminal role notices');
    return data;
  }
  function journal(id) {
    if (!noticeId(id)) return null;
    if (!journals.has(id)) {
      let data = { version: 1, runs: [], notices: [] };
      try { data = readJournal(id); }
      catch (error) {
        if (error.code !== 'ENOENT') {
          journals.set(id, null);
          deps.report(error);
          return null;
        }
      }
      journals.set(id, data);
      indexTyped(id, data);
    }
    return journals.get(id);
  }
  function hasRoleNotice(id, key, data = journal(id)) {
    return data?.nativeNotices?.includes(noticeKey(key)) || data?.notices.some(notice => received(notice) &&
      notice.roles?.some(role => noticeKey(role) === noticeKey(key)));
  }
  function markRoleNotice(id, key) {
    const data = journal(id);
    if (data && !hasRoleNotice(id, key, data)) {
      const next = { ...data, nativeNotices: [...(data.nativeNotices ?? []), noticeKey(key)].slice(-512) };
      // Atomic rename keeps the journal whole; a crash before the disk catches up at worst repeats one notice.
      writeFileAtomic(fileOf(id), JSON.stringify(next));
      journals.set(id, next);
    }
    if (data && key.kind === 'finished') void deps.settleRoleDelivery?.(id, key.id);
  }
  // Older typed records are indexed once, without keeping the other panes' journals in memory.
  function indexAll() {
    let files;
    try { files = fs.readdirSync(folder()); }
    catch (error) {
      // A fresh profile has no notice records until the first one is saved.
      if (error.code === 'ENOENT') return true;
      deps.report(error);
      return false;
    }
    for (const file of files) {
      const id = file.slice(0, -5);
      if (!file.endsWith('.json') || !noticeId(id) || journals.has(id)) continue;
      try { indexTyped(id, readJournal(id)); } catch (error) { deps.report(error); }
    }
    return true;
  }
  function roleNoticeSender(thread, entry) {
    if (entry.role !== 'user' || !thread) return entry;
    if (!indexed && !(indexed = indexAll())) return entry;
    // A record typed before notices were tagged, or one whose echo was never matched, is known by its text alone.
    const system = [...typed.values()].some(threads => threads.get(thread)?.has(entry.id)) || isNoticeText(entry.text);
    return system ? { ...entry, sender: { kind: 'system' }, internal: true } : entry;
  }
  // A closed pane's journal goes with it. On quit only memory is dropped: restored panes must not be told again.
  function forgetRoleNotices(id) {
    journals.delete(id);
    typed.delete(id);
    if (!noticeId(id) || deps.quitting) return;
    try { fs.rmSync(fileOf(id), { force: true }); } catch (error) { deps.report(error); }
  }
  return { roleNoticeSender, hasRoleNotice, markRoleNotice, forgetRoleNotices };
}

module.exports = { createRoleNotices };
