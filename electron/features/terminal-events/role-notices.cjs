const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { isNoticeText, readLeadRoles } = require('../agents/lead-runs.cjs');

const noticeId = id => typeof id === 'string' && /^[\w-]{1,100}$/.test(id);
// 'waiting' keys come only from older journals (the retired role-wait notice); keyed apart so they never match an end.
const noticeKey = ({ id, kind, sequence }) => kind === 'waiting' ? `${id}:wait:${sequence}` : kind === 'system' ? `${id}:system` : `${id}:end`;
// A batch an earlier Claude Code terminal lead received (its prompt hook, transcript record or queue enqueue).
const received = notice => !!(notice.hook || notice.record || notice.queue);
const validJournal = data => data?.version === 1 && Array.isArray(data.runs) && Array.isArray(data.notices);

function parseJournal(text) {
  const data = JSON.parse(text);
  if (!validJournal(data)) throw new Error('Invalid terminal role notices');
  return data;
}

function indexTyped(typed, id, data) {
  const threads = new Map();
  for (const { thread, record } of data.notices) {
    if (!record) continue;
    if (!threads.has(thread)) threads.set(thread, new Set());
    threads.get(thread).add('u:' + record);
  }
  if (threads.size) typed.set(id, threads);
  else typed.delete(id);
}

// Keep only the older typed records and the ids of the journals and batch folders found at startup.
async function indexJournals(deps, folder, journals, forgotten, typed) {
  const ids = new Set(), failed = new Set();
  let files;
  try {
    if (!(await fs.promises.lstat(folder)).isDirectory()) return [];
    files = await fs.promises.readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') deps.report(error);
    return [];
  }
  for (const file of files) {
    if (deps.quitting) break;
    if (file.isDirectory() && file.name.endsWith('.batches')) {
      const id = file.name.slice(0, -8);
      if (noticeId(id) && !forgotten.has(id) && !failed.has(id) && journals.get(id) !== null) ids.add(id);
      continue;
    }
    const id = file.name.slice(0, -5);
    if (!file.isFile() || !file.name.endsWith('.json') || !noticeId(id) || forgotten.has(id)) continue;
    try {
      if (!journals.has(id)) {
        const data = parseJournal(await fs.promises.readFile(path.join(folder, file.name), 'utf8'));
        // A pane may have loaded or closed while the read was pending.
        if (!journals.has(id) && !forgotten.has(id)) indexTyped(typed, id, data);
      }
      if (journals.get(id) !== null) ids.add(id);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        failed.add(id);
        ids.delete(id);
        deps.report(error);
      }
    }
  }
  return [...ids];
}

// Which role and system notices a pane's lead was told, one journal per pane, so each is told once across restarts. The
// journals keep the name of the terminal-lead era: older records stay readable, and their typed batches still read as
// Agentrix's own words in a conversation's history.
function createRoleNotices(deps) {
  // journals: a pane's journal, read when that pane is first asked about. typed: per pane, the older typed records by thread.
  const journals = new Map(), typed = new Map(), forgotten = new Set(), journalIndexes = new WeakMap();
  const verified = new Map();
  let indexing;
  const directory = () => deps.directory ?? deps.app.getPath('userData');
  const folder = () => path.join(directory(), 'terminal-role-notices');
  const fileOf = id => path.join(folder(), id + '.json');
  // Each member of a signed batch can be delivered separately. Only the desktop writes these receipts.
  const batchFolder = id => path.join(folder(), id + '.batches');
  const receipt = (id, run) => path.join(batchFolder(id), run + '.json');
  const hasReceipt = (id, run) => noticeId(run) && fs.existsSync(receipt(id, run));
  const saveReceipt = (id, run, batch) => writeFileAtomic(receipt(id, run), JSON.stringify({ batch, id: run }));
  function indexFor(data) {
    let idx = journalIndexes.get(data);
    if (idx) return idx;
    const keys = new Set(data.nativeNotices ?? []);
    for (const notice of data.notices) if (received(notice)) for (const role of notice.roles ?? []) keys.add(noticeKey(role));
    idx = { keys, batches: new Set(data.batchNotices ?? []) };
    journalIndexes.set(data, idx);
    return idx;
  }
  function journal(id) {
    if (!noticeId(id)) return null;
    // A closed primary pane can start again under the project's id.
    if (forgotten.has(id)) {
      if (!deps.sessions?.has(id)) return null;
      forgotten.delete(id);
    }
    if (!journals.has(id)) {
      let data = { version: 1, runs: [], notices: [] };
      try { data = parseJournal(fs.readFileSync(fileOf(id), 'utf8')); }
      catch (error) {
        if (error.code !== 'ENOENT') {
          deps.report(error);
          return null;
        }
      }
      journals.set(id, data);
      indexTyped(typed, id, data);
    }
    return journals.get(id);
  }
  function inJournal(data, key) {
    if (key.closedFor && data.closedWaits?.[key.closedFor]?.includes(noticeKey(key))) return true;
    const idx = indexFor(data);
    if (key.kind === 'finished' && idx.batches.has(key.id)) return true;
    return idx.keys.has(noticeKey(key));
  }
  function hasRoleNotice(id, key, data = journal(id)) {
    return !!data && (key.kind === 'finished' && (verified.get(id)?.has(key.id) || hasReceipt(id, key.id)) || inJournal(data, key));
  }
  // Older panes kept only the last 512 notices. Preserve those and the inbox's verified deliveries without
  // appending to the journal: even one new notice could evict the next batch's only receipt.
  async function restoreBatchNotices({ terminalId, sessionKey, bootstrapFile }, delivered, current) {
    const data = journal(terminalId);
    if (!data) return;
    const runs = await readLeadRoles(bootstrapFile, { terminalId, sessionKey });
    for (const { id, batch } of runs) {
      if (!current()) return;
      if (!noticeId(batch?.id) || hasReceipt(terminalId, id)) continue;
      if (!inJournal(data, { id, kind: 'finished' }) && !await delivered(id)) continue;
      if (!current()) return;
      try { saveReceipt(terminalId, id, batch.id); }
      catch (error) {
        // A failed migration cannot undo the delivery the inbox just verified.
        if (!verified.has(terminalId)) verified.set(terminalId, new Set());
        verified.get(terminalId).add(id);
        deps.report(error);
      }
    }
  }
  function markRoleNotice(id, key) {
    const data = journal(id);
    if (!data) return false;
    if (!hasRoleNotice(id, key, data)) {
      let next = null;
      const edit = () => (next ??= { ...data });
      // Closed registrations guard a live run against an older wait file. They cannot evict delivered
      // handbacks, and a run that has finished needs no further wait checks.
      if (key.closedFor) {
        const prior = data.closedWaits?.[key.closedFor] ?? [];
        edit().closedWaits = { ...data.closedWaits, [key.closedFor]: [...prior, noticeKey(key)] };
      } else {
        // A batch already has its own receipt. A second copy here could evict the only proof
        // for a conversation that hasn't been opened since the upgrade.
        if (key.kind === 'finished' && noticeId(key.id) && noticeId(key.batch)) saveReceipt(id, key.id, key.batch);
        // An interrupted reply or an end refused after a switch can precede binding its batch.
        else if (key.kind === 'finished' && (key.answered || key.refused)) edit().batchNotices = [...(data.batchNotices ?? []), key.id];
        else {
          // Only a receipt on disk can replace a legacy end when the journal rolls over.
          let prior = data.nativeNotices ?? [];
          if (prior.length >= 512 && fs.existsSync(batchFolder(id))) {
            prior = prior.filter(name => typeof name !== 'string' || !name.endsWith(':end') || !hasReceipt(id, name.slice(0, -4)));
          }
          edit().nativeNotices = [...prior, noticeKey(key)].slice(-512);
        }
        if (key.kind === 'finished' && data.closedWaits?.[key.id]) {
          const closedWaits = { ...data.closedWaits };
          delete closedWaits[key.id];
          edit().closedWaits = closedWaits;
        }
      }
      if (next) {
        // Atomic rename keeps the journal whole; a crash before the disk catches up at worst repeats one notice.
        writeFileAtomic(fileOf(id), JSON.stringify(next));
        journals.set(id, next);
      }
    }
    if (key.kind === 'finished') void deps.settleRoleDelivery?.(id, key.id);
  }
  const warmRoleNotices = () => indexing ??= indexJournals(deps, folder(), journals, forgotten, typed);
  function roleNoticeSender(thread, entry) {
    if (entry.role !== 'user' || !thread) return entry;
    void warmRoleNotices();
    // A record typed before notices were tagged, or one whose echo was never matched, is known by its text alone.
    const system = [...typed.values()].some(threads => threads.get(thread)?.has(entry.id)) || isNoticeText(entry.text);
    return system ? { ...entry, sender: { kind: 'system' }, internal: true } : entry;
  }
  function forget(id) {
    journals.delete(id);
    verified.delete(id);
    typed.delete(id);
    forgotten.add(id);
  }
  const ready = () => !deps.quitting && deps.workspaceLoaded !== false;
  // A closed pane's journal goes with it. On quit only memory is dropped: restored panes must not be told again.
  function forgetRoleNotices(id) {
    if (!noticeId(id)) return;
    forget(id);
    if (!ready()) return;
    try { fs.rmSync(fileOf(id), { force: true }); fs.rmSync(batchFolder(id), { force: true, recursive: true }); } catch (error) { deps.report(error); }
  }
  async function pruneOrphanRoleNotices(liveTerminalIds) {
    if (!ready() || !Array.isArray(liveTerminalIds) && !(liveTerminalIds instanceof Set)) return;
    const live = new Set(liveTerminalIds);
    for (const id of await warmRoleNotices()) {
      if (!ready()) return;
      if (live.has(id) || deps.store?.findTerminal?.(id) || deps.sessions?.has(id) || forgotten.has(id)) continue;
      forget(id);
      try { await fs.promises.rm(fileOf(id), { force: true }); await fs.promises.rm(batchFolder(id), { force: true, recursive: true }); } catch (error) { deps.report(error); }
    }
  }
  return { roleNoticeSender, hasRoleNotice, markRoleNotice, restoreBatchNotices, forgetRoleNotices, warmRoleNotices, pruneOrphanRoleNotices };
}

module.exports = { createRoleNotices };
