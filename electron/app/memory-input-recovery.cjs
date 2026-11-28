const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { mergeInputReceipt } = require('../features/terminal-events/memory-input.cjs');

function readReceipts({ cwd, userData, sshFolder, prefix, boundFrom }, { resolveDbPath, openMemoryDb }) {
  const location = resolveDbPath(cwd, { userData, sshFolder });
  if (!location) return null;
  const db = openMemoryDb(location.dbPath, { readOnly: true });
  if (!db.available) return db.reason === 'memory_db_missing' ? { pending: [], finalized: [] } : null;
  try {
    const glob = prefix + '*';
    const find = db.prepare(`SELECT id, kind, speaker_kind, speaker_agent, provider_session_id, turn_id, provenance, occurred_at, body, metadata_json
      FROM timeline WHERE id GLOB ? OR (provider_session_id = ? AND id GLOB ?) ORDER BY occurred_at, seq`);
    const pending = find.all(glob, boundFrom?.session ?? null, boundFrom ? boundFrom.prefix + '*' : null)
      .map(({ metadata_json, ...row }) => ({ ...row, metadata: JSON.parse(metadata_json) }));
    const finalized = db.prepare('SELECT timeline_id FROM timeline_aliases WHERE id GLOB ?').all(glob).map(row => row.timeline_id);
    return { pending, finalized };
  } finally { db.close(); }
}

if (!isMainThread && workerData?.inputReceiptLookup) {
  const storage = require('../features/memory/db.cjs');
  parentPort.postMessage(readReceipts(workerData.inputReceiptLookup, storage));
}

function readOffThread(scope) {
  return new Promise(resolve => {
    const worker = new Worker(__filename, { workerData: { inputReceiptLookup: scope } });
    worker.once('message', resolve);
    worker.once('error', () => resolve(null));
    worker.once('exit', () => resolve(null));
  });
}

function matchingReceipt(pending, entry, { id, time, boundFrom }) {
  const exact = pending.find(receipt => receipt.id === id);
  if (exact) return exact.body === entry.body ? exact : null;
  if (boundFrom && id) {
    const bound = pending.filter(receipt => receipt.id.startsWith(boundFrom.prefix) && receipt.id.endsWith(id.slice(-64)) && receipt.body === entry.body);
    return bound.length === 1 ? bound[0] : null;
  }
  if (!time) return null;
  const matching = pending.filter(receipt => receipt.body === entry.body && receipt.occurred_at >= entry.occurred_at - 30000
    && receipt.occurred_at <= entry.occurred_at + 500);
  // With no shared ID, consume equal inputs in order only when their source agrees.
  return matching.length && matching.every(receipt => receipt.speaker_kind === matching[0].speaker_kind) ? matching[0] : null;
}

function createMemoryInputRecovery(userData) {
  const sessions = new Map();
  async function recover(cwd, sshFolder, entry, lookup) {
    const key = JSON.stringify([cwd, sshFolder, lookup.prefix]);
    if (!sessions.has(key)) {
      const load = readOffThread({ cwd, sshFolder, userData, prefix: lookup.prefix, boundFrom: lookup.boundFrom }).catch(() => null).then(result => {
        if (!result && sessions.get(key) === load) sessions.delete(key);
        return result && { pending: result.pending, finalized: new Set(result.finalized) };
      });
      sessions.set(key, load);
      if (sessions.size > 32) sessions.delete(sessions.keys().next().value);
    }
    const state = await sessions.get(key);
    if (state?.finalized.has(entry.id)) return null;
    const receipt = state && matchingReceipt(state.pending, entry, lookup);
    if (!receipt) return lookup.only ? null : entry;
    const final = mergeInputReceipt(entry, receipt);
    if (final === entry) return lookup.only ? null : entry;
    state.pending.splice(state.pending.indexOf(receipt), 1);
    state.finalized.add(entry.id);
    return final;
  }
  return recover;
}

module.exports = { createMemoryInputRecovery };
