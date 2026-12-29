// The saved threads of a folder. Only the app looks them up, so the SSH dispatch runtime does not carry this file.
const path = require('node:path');
const { physicalDirectory, sameDirectory } = require('../../session-files.cjs');
const { scrubText } = require('../../shared/privacy-scrub.cjs');
const { OPEN_DEADLINE } = require('./codex-rpc.cjs');

const NEWEST_THREADS = { sortKey: 'updated_at', sortDirection: 'desc', archived: false };
const inFolder = (thread, cwd, remote) => typeof thread?.id === 'string' && typeof thread.cwd === 'string' && path.isAbsolute(thread.cwd)
  && (remote ? thread.cwd === cwd : sameDirectory(thread.cwd, cwd));

// The thread the session names, else the folder's newest one.
async function findThread(spec, rpc, check, cwd, remote) {
  const rows = new Map();
  // Retain threads recorded under the caller's old alias as well as new
  // threads created with the physical cwd. SSH paths stay remote-only.
  for (const directory of new Set(remote ? [cwd] : [cwd, spec.cwd, physicalDirectory(spec.cwd)])) {
    const page = await rpc.request('thread/list', { ...NEWEST_THREADS, cwd: directory, limit: 100, sourceKinds: ['cli', 'vscode'] },
      OPEN_DEADLINE);
    if (!Array.isArray(page.data)) throw new Error('invalid_history');
    for (const row of page.data) {
      if (!inFolder(row, cwd, remote)) continue;
      if (!rows.has(row.id) || row.updatedAt > rows.get(row.id).updatedAt) rows.set(row.id, row);
    }
  }
  const ordered = [...rows.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  let thread = ordered.find(thread => thread.id === spec.providerSessionId) || ordered[0];
  if (spec.providerSessionId && thread?.id !== spec.providerSessionId) {
    try { thread = (await rpc.request('thread/read', { threadId: spec.providerSessionId, includeTurns: false }, OPEN_DEADLINE)).thread; }
    catch (error) { if (!error.missingThread) throw error; }
  }
  if (!inFolder(thread, cwd, remote)) return null;
  check();
  return { id: thread.id, title: String(thread.name || thread.preview || '').slice(0, 200), at: Number.isSafeInteger(thread.updatedAt) ? thread.updatedAt * 1000 : null };
}

// The folder's saved conversations, a page at a time in Codex's own order: newest first.
async function historyPage(spec, options, rpc, check, cwd, remote) {
  const cursor = options?.cursor ?? null, folders = [...new Set(remote ? [cwd] : [cwd, spec.cwd, physicalDirectory(spec.cwd)])];
  const page = await rpc.request('thread/list', { ...NEWEST_THREADS, cwd: folders.length > 1 ? folders : cwd, cursor, limit: 30,
    sourceKinds: ['cli', 'vscode', 'appServer'] }, OPEN_DEADLINE);
  check();
  if (!Array.isArray(page?.data)) throw new Error('invalid_history');
  return {
    sessions: page.data.filter(row => inFolder(row, cwd, remote)).map(row => {
      const title = scrubText(String(row.name || row.preview || '').slice(0, 2000), { secretsOnly: true }).text.replace(/\s+/g, ' ').trim();
      return { id: row.id, title: Array.from(title).slice(0, 200).join('') || null, at: Number.isSafeInteger(row.updatedAt) ? row.updatedAt * 1000 : null };
    }),
    nextCursor: page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : null,
  };
}

module.exports = { findThread, historyPage };
