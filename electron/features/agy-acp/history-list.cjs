// The saved conversations of a folder. Only the app lists them, so the SSH dispatch runtime does not carry this file.
const path = require('node:path');
const { sameDirectory } = require('../../session-files.cjs');
const { initialize, SESSION_ID, errorWithCode } = require('./session.cjs');
const { cleanText } = require('./requests.cjs');
const { historyDirectory } = require('./history.cjs');

async function listHistory(connect, spec, { signal, clientVersion }) {
  const { cwd, env, geminiDir, rpcTimeoutMs } = spec;
  const remote = spec.kind === 'ssh';
  let connection;
  const checkOpen = () => { if (signal?.aborted) throw errorWithCode('session_closed'); };
  const abort = () => { void connection?.close().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    checkOpen();
    connection = await connect({ spec, purpose: 'history', signal, cwd, env, profile: geminiDir, rpcTimeoutMs, checkOpen });
    checkOpen();
    const { cwd: directory } = connection;
    await initialize(connection, clientVersion);
    const rows = new Map(), cursors = new Set();
    let cursor;
    for (let page = 0; page < 20; page++) {
      // The first page waits for agy's backend to start.
      const result = await connection.backendRequest('session/list', { cwd: directory, ...(cursor && { cursor }) });
      checkOpen();
      for (const session of Array.isArray(result?.sessions) ? result.sessions : []) {
        if (typeof session?.sessionId !== 'string' || !SESSION_ID.test(session.sessionId)) continue;
        const folder = historyDirectory(session.cwd, remote ? 'linux' : process.platform);
        if (!folder || !(remote ? path.posix.resolve(folder) === path.posix.resolve(directory) : sameDirectory(folder, directory))) continue;
        const id = session.sessionId, at = Date.parse(session.updatedAt);
        const title = typeof session.title === 'string' ? session.title.slice(0, 240) : null;
        if (!rows.has(id) || at > rows.get(id).at) rows.set(id, { id, title, at: Number.isFinite(at) ? at : null });
      }
      cursor = result?.nextCursor;
      if (typeof cursor !== 'string' || !cursor || cursor.length > 4096 || cursors.has(cursor)) break;
      cursors.add(cursor);
    }
    return [...rows.values()].sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity));
  } finally {
    signal?.removeEventListener('abort', abort);
    await connection?.close();
  }
}

// One page of what listHistory read. agy promises no order across its pages, so each call reads them all. A cursor is the last row's
// key: its time at a fixed width, then its ID.
function historyPage(rows, cursor) {
  const key = row => String(row.at ?? 0).padStart(16, '0') + row.id;
  const rest = rows.filter(row => !cursor || key(row) < cursor).sort((a, b) => key(a) < key(b) ? 1 : -1);
  return {
    sessions: rest.slice(0, 30).map(row => ({ ...row, title: Array.from(cleanText(row.title ?? '').replace(/\s+/g, ' ').trim()).slice(0, 200).join('') || null })),
    nextCursor: rest.length > 30 ? key(rest[29]) : null,
  };
}

module.exports = { listHistory, historyPage };
