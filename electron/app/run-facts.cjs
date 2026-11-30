// Dispatched runs' facts (dispatch-input, control-receipt, intervention, stop, withdrawn) for the split view's readers.
// What this process recorded is shown at once; the project record supplies the rest after a restart. A record that is
// unavailable or slow gives only the remembered facts, never an error or a wait longer than `wait`.
const keyOf = fact => JSON.stringify([fact.type, fact.id, fact.messageId ?? fact.entryId, fact.type === 'dispatch-input' ? fact.sessionId : fact.status]);
const validFact = fact => fact && typeof fact === 'object' && typeof fact.type === 'string' && typeof fact.id === 'string';
const scopeOf = (project, terminalId) => JSON.stringify(project ? [project.kind, project.id, project.path, project.ssh?.host] : [terminalId]);

function createRunFacts({ memory, projectOf, wait = 1500, limit = 4096 }) {
  const recent = [];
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
    recent.push(...accepted.map(fact => ({ scope, fact }))); recent.splice(0, Math.max(0, recent.length - limit));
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
    const cached = recent.filter(entry => entry.scope === scope).map(entry => entry.fact);
    const runs = new Set([runId, ...[...stored, ...cached].filter(fact => sessionId && fact.sessionId === sessionId)
      .map(fact => fact.id)]);
    const messages = new Set(messageIds);
    const seen = new Set(), facts = [];
    for (const fact of [...stored, ...cached.filter(fact => runs.has(fact.id) || messages.has(fact.messageId))]) {
      const key = keyOf(fact);
      if (types && !types.includes(fact.type) || seen.has(key)) continue;
      seen.add(key); facts.push(fact);
    }
    return facts.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  }
  // The Claude sessions roles ran in, recorded for this folder's project.
  async function workerSessions(cwd) {
    const result = await bounded(() => memory.openProjectMemory({ kind: 'local', path: cwd }, 'worker-sessions', { agent: 'claude' }, cwd));
    return result?.available && Array.isArray(result.sessions) ? result.sessions : [];
  }
  return { record, recordControl, read, workerSessions };
}

module.exports = { createRunFacts };
