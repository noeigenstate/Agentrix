const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { isNoticeText } = require('../agents/lead-runs.cjs');

const noticeId = id => typeof id === 'string' && /^[\w-]{1,100}$/.test(id);
// 'waiting' keys come only from older journals (the retired role-wait notice); keyed apart so they never match an end.
const noticeKey = ({ id, kind, sequence }) => kind === 'waiting' ? `${id}:wait:${sequence}` : kind === 'system' ? `${id}:system` : `${id}:end`;
// A batch an earlier Claude Code terminal lead received (its prompt hook, transcript record or queue enqueue).
const received = notice => !!(notice.hook || notice.record || notice.queue);

// Which role and system notices a pane's lead was told, one journal per pane, so each is told once across restarts. The
// journals keep the name of the terminal-lead era: older records stay readable, and their typed batches still read as
// Agentrix's own words in a conversation's history.
function createRoleNotices(deps) {
  const journals = new Map(), records = new Map();
  let loadedRecords = false;
  const directory = () => deps.directory ?? deps.app.getPath('userData');
  const folder = () => path.join(directory(), 'terminal-role-notices');
  const fileOf = id => path.join(folder(), id + '.json');
  const indexRecords = data => {
    for (const { thread, record } of data.notices) {
      if (!record) continue;
      if (!records.has(thread)) records.set(thread, new Set());
      records.get(thread).add('u:' + record);
    }
  };
  function journal(id) {
    if (!noticeId(id)) return null;
    if (!journals.has(id)) {
      let data = { version: 1, runs: [], notices: [] };
      try {
        data = JSON.parse(fs.readFileSync(fileOf(id), 'utf8'));
        if (data.version !== 1 || !Array.isArray(data.runs) || !Array.isArray(data.notices)) throw new Error('Invalid terminal role notices');
      } catch (error) {
        if (error.code !== 'ENOENT') {
          journals.set(id, null);
          deps.report(error);
          return null;
        }
      }
      journals.set(id, data);
      indexRecords(data);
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
      writeFileAtomic(fileOf(id), JSON.stringify(next), undefined, { flush: true });
      journals.set(id, next);
    }
    if (data && key.kind === 'finished') void deps.settleRoleDelivery?.(id, key.id);
  }
  function roleNoticeSender(thread, entry) {
    if (entry.role !== 'user' || !thread) return entry;
    if (!loadedRecords) {
      try {
        for (const file of fs.readdirSync(folder())) {
          if (file.endsWith('.json')) {
            try { journal(file.slice(0, -5)); } catch (error) { deps.report(error); }
          }
        }
      } catch (error) {
        // A fresh profile has no notice records until the first one is saved.
        if (error.code !== 'ENOENT') { deps.report(error); return entry; }
      }
      loadedRecords = true;
    }
    // A record typed before notices were tagged, or one whose echo was never matched, is known by its text alone.
    const system = records.get(thread)?.has(entry.id) || isNoticeText(entry.text);
    return system ? { ...entry, sender: { kind: 'system' }, internal: true } : entry;
  }
  return { roleNoticeSender, hasRoleNotice, markRoleNotice };
}

module.exports = { createRoleNotices };
