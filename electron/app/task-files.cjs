// The files the members of a task changed, as the owner's page lists them (WorkTask.files). The project record names them for each run that ended
// (its changed-files fact: what changed in the run's scope while it ran). They never change again, so each run is read once and kept.
const ENDED = ['done', 'failed', 'stopped'];
const MOST = 200;
// How long a run that the record does not know as ended rests between two looks.
const LOOK_AGAIN_MS = 60_000;

// host: the app shell (main.cjs), read on every call. changed(projectId): a look found files the last answer did not have.
function createTaskFiles(host, { changed, now = Date.now }) {
  // By run: its files once it ended, and when it was last looked up before that.
  const files = new Map(), looked = new Map();

  // Null while the record cannot say: not ended, not known, or not readable now.
  async function read(project, runId) {
    const { view } = await host.readRunState?.(project, runId) ?? {};
    if (!ENDED.includes(view?.state)) return null;
    const { available, facts } = await host.readRunFiles?.(project, runId) ?? {};
    // A run with too many files to list is recorded with its scope's globs instead; those are no files.
    return available ? facts.flatMap(fact => fact.files).filter(file => !file.includes('*')) : null;
  }
  // One after the other and told once: after a start the runs of every task are asked for together.
  async function look(project, runIds) {
    let found = false;
    for (const runId of runIds) {
      const list = await read(project, runId).catch(host.report);
      if (!list) continue;
      files.set(runId, list);
      looked.delete(runId);
      found ||= list.length > 0;
    }
    if (found) changed(project.id);
  }

  // Answers at once with what is known, sorted; what is not is read in the background.
  function filesOfRuns(projectId, runIds) {
    const project = host.store.projects.find(({ id }) => id === projectId);
    // The record of a run on a server stays there.
    if (!project || project.kind === 'ssh') return [];
    const at = now(), due = runIds.filter(id => !files.has(id) && at - (looked.get(id) ?? -Infinity) >= LOOK_AGAIN_MS);
    for (const id of due) looked.set(id, at);
    if (due.length) void look(project, due).catch(host.report);
    return [...new Set(runIds.flatMap(id => files.get(id) ?? []))].sort().slice(0, MOST);
  }

  return { filesOfRuns };
}

module.exports = { createTaskFiles };
