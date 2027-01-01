// The files changed on a task, as the owner's page lists them (WorkTask.files, fileCount, filesPartial): those of its member runs and the manager's own (turn-files.cjs).
// The project record names them for each run that ended (its changed-files fact: what changed in the run's scope while it ran). They never change again, so each
// run is read once and kept.
const ENDED = ['done', 'failed', 'stopped'];
const MOST = 200;
// How long a run that the record does not know as ended rests between two looks.
const LOOK_AGAIN_MS = 60_000;

// What stands for a run with too many files to record (memory/team-evidence.cjs runScopeFiles): its scopes, their number, and the names that still fitted. A record
// from before the number was kept has the scopes alone: no name in it is surely a file, and how many there are is not known (count: null).
const NUMBER = /^\.agentrix\/changed-files\/(\d+)\/\*$/;
function changeOf(names) {
  const at = names.findIndex(name => NUMBER.test(name));
  if (at >= 0) return { files: names.slice(at + 1), scopes: names.slice(0, at), count: Number(NUMBER.exec(names[at])[1]) };
  return names.some(name => name.includes('*')) ? { files: [], scopes: names, count: null } : { files: names, scopes: [], count: names.length };
}

// host: the app shell (main.cjs), read on every call. changed(projectId): a look found what the last answer did not have.
function createTaskFiles(host, { changed, now = Date.now }) {
  // By run: what it changed once it ended, and when it was last looked up before that.
  const changes = new Map(), looked = new Map();

  // Null while the record cannot say: not ended, not known, or not readable now.
  async function read(project, runId) {
    const { view } = await host.readRunState?.(project, runId) ?? {};
    if (!ENDED.includes(view?.state)) return null;
    const { available, facts } = await host.readRunFiles?.(project, runId) ?? {};
    return available ? changeOf(facts.flatMap(fact => fact.files)) : null;
  }
  // One after the other and told once: after a start the runs of every task are asked for together. `others`: runs that only held back what the manager changed.
  async function look(project, runIds, others) {
    let found = false;
    for (const runId of runIds) {
      const change = await read(project, runId).catch(host.report);
      if (!change) continue;
      changes.set(runId, change);
      looked.delete(runId);
      found ||= change.files.length > 0 || change.count > 0 || others.has(runId);
    }
    if (found) changed(project.id);
  }

  // Answers at once with what is known, sorted; what is not is read in the background. Of the runs recorded with the same scopes, mostly one that went on, the
  // largest counts for the files that have no name here.
  function filesOf(projectId, no, runIds) {
    const project = host.store.projects.find(({ id }) => id === projectId);
    // The record of a run on a server stays there.
    if (!project || project.kind === 'ssh') return { files: [], fileCount: 0 };
    const others = new Set(), own = host.turnFiles?.of(project, no, id => { others.add(id); return changes.get(id) ?? null; }) ?? { files: [], partial: false };
    const at = now(), due = [...new Set([...runIds, ...others])].filter(id => !changes.has(id) && at - (looked.get(id) ?? -Infinity) >= LOOK_AGAIN_MS);
    for (const id of due) looked.set(id, at);
    if (due.length) void look(project, due, others).catch(host.report);
    const known = runIds.flatMap(id => changes.get(id) ?? []), files = [...new Set([...known.flatMap(change => change.files), ...own.files])].sort(), unnamed = {};
    for (const { scopes, count, files: named } of known) unnamed[scopes] = Math.max(unnamed[scopes] ?? 0, count - named.length);
    return { files: files.slice(0, MOST), fileCount: Object.values(unnamed).reduce((sum, more) => sum + more, files.length),
      ...((own.partial || known.some(({ count }) => count === null)) && { filesPartial: true }) };
  }

  return { filesOf };
}

module.exports = { createTaskFiles };
