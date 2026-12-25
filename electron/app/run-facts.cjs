const { resolveDbPath, openMemoryDb } = require('../features/memory/db.cjs');

// Dispatched runs' facts (dispatch-input, control-receipt, intervention, stop, withdrawn) for the split view's readers.
// What this process recorded is shown at once; the project record supplies the rest after a restart. A record that is
// unavailable or slow gives only the remembered facts, never an error or a wait longer than `wait`.
const keyOf = fact => JSON.stringify([fact.type, fact.id, fact.messageId ?? fact.entryId, fact.type === 'dispatch-input' ? fact.sessionId : fact.status]);
const validFact = fact => fact && typeof fact === 'object' && typeof fact.type === 'string' && typeof fact.id === 'string';
const scopeOf = (project, terminalId) => JSON.stringify(project ? [project.kind, project.id, project.path, project.ssh?.host] : [terminalId]);

function createRunFacts({ memory, projectOf, userData, wait = 1500, limit = 4096 }) {
  const recent = [];
  const recentByScope = new Map();
  const usedSeats = new WeakMap();
  const pendingUsedSeats = new WeakMap();
  async function bounded(request) {
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, wait, null); timer.unref?.(); });
    try { return await Promise.race([Promise.resolve().then(request), late]); } catch { return null; } finally { clearTimeout(timer); }
  }
  function remember(terminalId, facts) {
    const accepted = (Array.isArray(facts) ? facts : []).filter(validFact);
    if (!accepted.length) return { project: null, accepted };
    const project = projectOf(terminalId);
    const scope = scopeOf(project, terminalId);
    let bucket = recentByScope.get(scope);
    if (!bucket) recentByScope.set(scope, bucket = []);
    for (const fact of accepted) {
      recent.push({ scope, fact });
      bucket.push(fact);
    }
    const overflow = recent.length - limit;
    if (overflow > 0) {
      for (const evicted of recent.splice(0, overflow)) {
        const list = recentByScope.get(evicted.scope);
        if (!list) continue;
        list.shift();
        if (!list.length) recentByScope.delete(evicted.scope);
      }
    }
    return { project, accepted };
  }
  function record(terminalId, cwd, facts) {
    const { project, accepted } = remember(terminalId, facts);
    // `entries` stays empty: the facts are not timeline rows.
    try { if (project && accepted.length) memory.record(project, cwd || project.path, { entries: [], facts: accepted }); } catch {}
  }
  function recordControl(terminalId, cwd, fact) {
    const { project } = remember(terminalId, [fact]);
    return memory.recordControlFact(project, cwd || project?.path, fact);
  }
  // Read by run, worker session or exact message IDs, within one project and oldest first.
  async function read(terminalId, cwd, { runId, sessionId = null, messageIds = [], types }) {
    const project = projectOf(terminalId);
    const scope = scopeOf(project, terminalId);
    const query = { runId, sessionId, messageIds, types };
    const result = project && await bounded(() => memory.openProjectMemory(project, 'run-facts', query, cwd || project.path));
    const stored = result?.available && Array.isArray(result.facts) ? result.facts.filter(validFact) : [];
    const cached = recentByScope.get(scope);
    const runs = new Set([runId]);
    if (sessionId) {
      for (const fact of stored) if (fact.sessionId === sessionId) runs.add(fact.id);
      if (cached) for (const fact of cached) if (fact.sessionId === sessionId) runs.add(fact.id);
    }
    const messages = messageIds.length ? new Set(messageIds) : null;
    const seen = new Set(), facts = [];
    const collect = fact => {
      if (types && !types.includes(fact.type)) return;
      const key = keyOf(fact);
      if (seen.has(key)) return;
      seen.add(key); facts.push(fact);
    };
    for (const fact of stored) collect(fact);
    if (cached) {
      for (const fact of cached) if (runs.has(fact.id) || messages?.has(fact.messageId)) collect(fact);
    }
    return facts.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  }
  // The Claude sessions roles ran in, recorded for this folder's project.
  async function workerSessions(cwd) {
    const result = await bounded(() => memory.openProjectMemory({ kind: 'local', path: cwd }, 'worker-sessions', { agent: 'claude' }, cwd));
    return result?.available && Array.isArray(result.sessions) ? result.sessions : [];
  }
  function readUsedSeats(project) {
    if (usedSeats.has(project)) return usedSeats.get(project);
    try {
      const sshFolder = project.kind === 'ssh' ? `ssh://${project.ssh?.host}${project.path}` : undefined;
      const location = resolveDbPath(project.path, { userData, sshFolder, fromFiles: true });
      if (!location) return [];
      const db = openMemoryDb(location.dbPath, { readOnly: true, waitForLock: false });
      try {
        if (!db.available && db.reason !== 'memory_db_missing') return [];
        const seats = db.available ? db.prepare("SELECT DISTINCT CASE WHEN seat GLOB '*#[2-9]' THEN substr(seat,1,length(seat)-2) ELSE seat END AS seat "
          + 'FROM runs WHERE seat IS NOT NULL AND started_at IS NOT NULL ORDER BY seat')
          .all().map(row => row.seat) : [];
        usedSeats.set(project, seats);
        return seats;
      } finally { db.close(); }
    } catch { return []; }
  }
  async function readUsedSeatsAsync(project) {
    if (!project) return [];
    if (usedSeats.has(project)) return usedSeats.get(project);
    if (!memory?.openProjectMemory) return readUsedSeats(project);
    let request = pendingUsedSeats.get(project);
    if (!request) {
      request = bounded(() => memory.openProjectMemory(project, 'used-seats', {}, project.path)).then(result => {
        if (result?.available && Array.isArray(result.seats)) {
          usedSeats.set(project, result.seats);
          return result.seats;
        }
        return [];
      }).finally(() => {
        if (pendingUsedSeats.get(project) === request) pendingUsedSeats.delete(project);
      });
      pendingUsedSeats.set(project, request);
    }
    return request;
  }
  return { record, recordControl, read, workerSessions, readUsedSeats, readUsedSeatsAsync };
}

module.exports = { createRunFacts };
