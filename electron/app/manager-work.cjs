// What the Engineering Manager works on, as the owner's page lists it (project.work): the tasks handed over, each with the member runs started for it.
// The runs are kept in one private file per project, each with the number of its task, so an ended one still counts after a restart.
const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../atomic-write.cjs');
const { retryFileOperation } = require('../file-retry.cjs');
const { baseSeatId } = require('../features/agents/call-seat.cjs');
const { readLeadRolesSync } = require('../features/agents/lead-runs.cjs');
const { positionPanes } = require('../shared/positions.mjs');
const { ownerDecisionsOf } = require('./owner-decisions.cjs');
const { createTaskFiles } = require('./task-files.cjs');
const { createTurnFiles } = require('./turn-files.cjs');

const FORMAT = 'agentrix.manager-work';
// Finished tasks shown, and runs without a task kept.
const KEPT_TASKS = 10, KEPT_LOOSE = 50;
// How long a run that is on no board of this start of the app rests between two looks at its record.
const LOOK_AGAIN_MS = 60_000;
const OPEN = ['waiting', 'working'], STATES = [...OPEN, 'done', 'failed', 'stopped'];
const FIELDS = ['id', 'seat', 'title', 'cwd', 'state', 'startedAt', 'endedAt', 'session', 'taskId', 'readOnly', 'begun', 'owners', 'task'];
const isOpen = ({ state }) => OPEN.includes(state);
const validRun = run => typeof run?.id === 'string' && typeof run.seat === 'string' && typeof run.title === 'string' && STATES.includes(run.state)
  && Number.isFinite(run.startedAt) && (run.task == null || Number.isSafeInteger(run.task));

// How a run ended, by what its failure or its receipt says. A process that was lost was not stopped by anybody.
function endOf({ reason, exitCode, detail, stoppedBy, result }) {
  if (reason === 'killed' && (!detail || stoppedBy)) return 'stopped';
  // Handed back with a refused step still open: finished work.
  if (reason === 'permission' && result?.source === 'finish-role') return 'done';
  return exitCode || reason && reason !== 'exit' ? 'failed' : 'done';
}
function stateOf(call) {
  if (call.done) return call.failure ? endOf({ reason: 'error', ...call.failure }) : 'done';
  return call.starting || call.unconfirmed || call.awaiting || call.waitingFor ? 'waiting' : 'working';
}

// Whether `run` is `part` once more: its conversation goes on, or its task in the project's record is tried again. A check of that task is a part of its own.
function goesOn(part, run) {
  const last = part.at(-1);
  if (isOpen(last)) return false;
  if (run.session && part.some(({ session }) => session === run.session)) return true;
  return !!run.taskId && run.taskId === last.taskId && !(last.endedAt > run.startedAt)
    && run.readOnly === last.readOnly && (last.state !== 'done' || baseSeatId(run.seat) === baseSeatId(last.seat));
}

// The runs as parts, each a list of one run and those that went on with it, with its task: the one it was started for, else that of an earlier run on the
// same task of the project's record, else null.
function partsOf(runs) {
  const parts = [];
  for (const run of [...runs].sort((a, b) => a.startedAt - b.startedAt)) {
    const earlier = parts.findLast(({ task, runs }) => (run.task == null || run.task === task) && goesOn(runs, run));
    if (earlier) earlier.runs.push(run);
    // What the owner started itself, and a start that never became a run, are no work of the manager's.
    else if (!run.owners && (run.begun || isOpen(run))) {
      const about = run.task == null && run.taskId ? parts.findLast(({ runs }) => runs.some(({ taskId }) => taskId === run.taskId)) : null;
      parts.push({ task: run.task ?? about?.task ?? null, runs: [run] });
    }
  }
  return parts;
}
function shownPart({ runs }) {
  const { id, seat, title, state, startedAt, endedAt } = runs.at(-1);
  return { runId: id, seat, title, state, startedAt, endedAt };
}

// The work that has no number: from before the split, and what was started while no task was under way.
function looseWork(parts, letters) {
  const loose = letters.filter(letter => letter.task === undefined), report = loose.findLast(({ from }) => from === 'manager');
  if (!parts.length && !report) return [];
  const last = report ? { status: report.result ?? report.kind, text: report.text, at: report.at } : null;
  const answer = last?.status === 'question' && loose.slice(loose.indexOf(report)).find(({ from, state }) => from === 'researcher' && state === 'delivered');
  const active = parts.some(isOpen), times = parts.map(part => part.endedAt ?? part.startedAt);
  const state = active || answer ? 'working' : last?.status ?? (parts.some(part => part.state === 'done') ? 'done' : 'failed');
  return [{ no: null, title: '', state, at: Math.min(...parts.map(part => part.startedAt), last?.at ?? Infinity),
    since: active ? Math.min(...parts.filter(isOpen).map(part => part.startedAt)) : answer ? answer.deliveredAt ?? answer.at : last?.at ?? Math.max(...times), last, parts }];
}

// Every task as the page gets it but for `asks`, `files`, `fileCount` and `filesPartial`, with the ids of its ended runs (runIds).
function workOf(tasks, letters, runs) {
  const byTask = Map.groupBy(partsOf(runs), part => part.task), partsFor = no => byTask.get(no) ?? [];
  // A change on its way opens its task again: it is not over.
  const opening = new Set(letters.filter(({ kind, state }) => kind === 'change' && state === 'waiting').map(({ task }) => task));
  const ended = tasks.filter(({ no, state }) => ['done', 'failed'].includes(state) && !opening.has(no)).sort((a, b) => a.since - b.since).slice(0, -KEPT_TASKS);
  return [...looseWork(partsFor(null).map(shownPart), letters), ...tasks.filter(task => !ended.includes(task))].sort((a, b) => a.at - b.at)
    .map(({ no, title, state, at, since, last }) => ({ no, title, state, at, since, last, parts: partsFor(no).map(shownPart),
      letter: letters.findLast(({ task }) => task === (no ?? undefined))?.id ?? null, runIds: partsFor(no).flatMap(({ runs }) => runs.filter(run => !isOpen(run)).map(({ id }) => id)) }));
}

// Which task a question to the owner is about: that of the member run that asks, or of the manager's letters that opened the Researcher's turn.
function createQuestionTasks(host, taskOfRun) {
  // By pane of a Researcher: the last turn that began with letters, and the one task they are about; null where they name none or several.
  const rounds = new Map(), turnOf = id => host.sessions.get(id)?.activitySnapshot?.turnId ?? null;
  return {
    began(projectId, letters) {
      const panes = positionPanes(host.store.projects.find(({ id }) => id === projectId));
      if (!panes || !letters.length) return;
      const [task, ...others] = new Set(letters.map(letter => letter.task));
      rounds.set(panes.researcher, { turnId: turnOf(panes.researcher), task: others.length ? null : task ?? null });
    },
    of(terminalId, speaker) {
      const project = host.store.findTerminal(terminalId)?.project, panes = positionPanes(project);
      if (!panes) return null;
      if (speaker?.role === 'role') return taskOfRun(project, speaker.runId);
      const round = terminalId === panes.researcher && rounds.get(terminalId);
      return round && round.turnId !== null && round.turnId === turnOf(terminalId) ? round.task : null;
    },
  };
}

// host: the app shell (main.cjs), read on every call. of: a project's work, null without two positions. userData: the profile, for what the manager changes
// itself, which the host then hears of as `turnFiles`.
function createManagerWork(host, { folder, userData, now = Date.now }) {
  if (userData) host.turnFiles = createTurnFiles(host, { folder, userData, now });
  // By project: the saved runs by id, and the tasks last made of them, null once the letters changed. looked: when a run's record was last read, by run and session file.
  const states = new Map(), looked = new Map(), { filesOf } = createTaskFiles(host, { changed: () => host.broadcast(), now });
  let told = null;
  const fileOf = projectId => path.join(folder, `work-${projectId}.json`);
  function load(projectId) {
    if (states.has(projectId)) return states.get(projectId);
    let saved = null;
    try { saved = JSON.parse(retryFileOperation(() => fs.readFileSync(fileOf(projectId), 'utf8'), { read: true })); }
    catch (error) {
      if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
      if (error.code !== 'ENOENT') host.report(error);
    }
    const runs = saved?.format === FORMAT && saved.version === 1 && Array.isArray(saved.runs) ? saved.runs.filter(validRun) : [];
    const state = { runs: new Map(runs.map(run => [run.id, run])), work: null };
    states.set(projectId, state);
    return state;
  }
  function save(projectId, { runs }) {
    try { writeFileAtomic(fileOf(projectId), JSON.stringify({ format: FORMAT, version: 1, runs: [...runs.values()] }), undefined, { flush: true }); }
    catch (error) { host.report(error); }
  }

  // The number the manager's start was given lies in its signed run list before the run begins (letter-tools.cjs). Undefined while the list does not name the run.
  function taskOf(s, id) {
    let run;
    try { run = readLeadRolesSync(s.bootstrapFile, s).find(entry => entry.id === id); } catch { /* Asked again with the run's next change. */ }
    return run && (run.ownerTask ?? null);
  }
  // A start that never became a run is no part, but one the owner stopped before it began is.
  function read(s, call, known) {
    const run = { id: call.key, seat: call.seat ?? call.declaredSpelling ?? '', title: call.title ?? '', cwd: call.cwd, state: stateOf(call),
      startedAt: call.startedAt ?? known?.startedAt ?? now(), endedAt: call.done ? call.finishedAt ?? null : null, session: call.sessionId ?? null, taskId: call.taskId ?? null,
      readOnly: call.readOnly ?? ['调查', '审查'].includes(call.role), begun: known?.begun || !call.unconfirmed || call.failure?.stoppedBy === 'owner', owners: call.roomOwner === true, task: known?.task };
    const same = known && FIELDS.every(key => key === 'task' || (run[key] ?? null) === (known[key] ?? null));
    if (same) return known;
    if (run.task === undefined) run.task = taskOf(s, run.id);
    return Object.fromEntries(FIELDS.filter(key => run[key] !== undefined).map(key => [key, run[key]]));
  }
  // The runs on the manager's board into the saved ones. A step of a member changes none of them.
  function follow(s, runs) {
    let changed = false;
    for (const call of s?.calls?.calls?.values() ?? []) {
      if (!call.dispatch) continue;
      const known = runs.get(call.key), run = read(s, call, known);
      if (run === known) continue;
      runs.set(run.id, run);
      changed = true;
    }
    return changed;
  }
  // What the board still holds would only be read again.
  function prune(runs, tasks, board) {
    const numbers = new Set(tasks.map(({ no }) => no)), parts = partsOf(runs.values()).filter(part => !part.runs.some(run => isOpen(run) || board?.has(run.id)));
    const loose = parts.filter(({ task }) => task === null).slice(0, -KEPT_LOOSE), gone = parts.filter(({ task }) => task !== null && !numbers.has(task));
    for (const part of [...loose, ...gone]) for (const { id } of part.runs) runs.delete(id);
    return loose.length + gone.length > 0;
  }

  // A run saved as at work that no board of this start knows: its own record says how it ended, also before the manager is opened.
  async function settle(project, s, run) {
    const { view } = await host.readRunView(project, run.id, run.cwd) ?? {};
    let end = view?.endedAt != null && view;
    if (!end) {
      const receipt = await host.readRoleReceipt(run.cwd, run.id, s?.bootstrapFile);
      // Without the manager's session a receipt not found proves nothing: the project's folder may be away.
      if (receipt === null && s?.bootstrapFile) end = { state: 'stopped', endedAt: null };
      else if (receipt?.ended || receipt?.settled) end = { state: endOf(receipt.ended ?? { exitCode: receipt.exitCode }), endedAt: receipt.endedAt ?? receipt.ended?.at };
    }
    const state = states.get(project.id);
    if (!end || state?.runs.get(run.id) !== run) return;
    state.runs.set(run.id, { ...run, state: end.state, endedAt: end.endedAt ?? null });
    state.work = null;
    save(project.id, state);
    host.broadcast();
  }
  function settleLost(project, s, runs) {
    for (const run of runs.values()) {
      // The manager's session can prove more, so its first look waits for no earlier one.
      const look = `${run.id}\0${s?.bootstrapFile ?? ''}`;
      if (!isOpen(run) || s?.calls?.calls?.has(run.id) || now() - (looked.get(look) ?? -Infinity) < LOOK_AGAIN_MS) continue;
      looked.set(look, now());
      void settle(project, s, run).catch(host.report);
    }
  }

  // The questions and the files change without the work: both are read each time.
  function published(project) {
    const work = states.get(project.id)?.work;
    if (!work) return null;
    const open = ownerDecisionsOf(host.sessions).questions.of([project]).filter(({ task, written }) => task !== null && !written);
    const oldest = no => open.filter(({ task }) => task === no).reduce((first, question) => !first || question.at < first.at ? question : first, null);
    return { tasks: work.map(({ runIds, ...task }) => ({ ...task, asks: oldest(task.no)?.id ?? null, ...filesOf(project.id, task.no, runIds) })) };
  }

  function of(project) {
    const panes = positionPanes(project);
    if (!panes) return null;
    try {
      const state = load(project.id), s = host.sessions.get(panes.manager);
      const changed = follow(s, state.runs);
      settleLost(project, s, state.runs);
      if (changed || !state.work) {
        const tasks = host.letters.timedTasks(project.id);
        if (prune(state.runs, tasks, s?.calls?.calls) || changed) save(project.id, state);
        state.work = workOf(tasks, host.letters.all(project.id), state.runs.values());
      }
      told = null;
    } catch (error) {
      // Asked with every broadcast: one failure is told once.
      if (told !== error.message) host.report(error);
      told = error.message;
    }
    return published(project);
  }

  const partsNow = project => { of(project); return partsOf(states.get(project.id)?.runs.values() ?? []); };
  const partOf = (parts, runId) => parts.find(({ runs }) => runs.some(({ id }) => id === runId));
  const taskOfRun = (project, runId) => partOf(partsNow(project), runId)?.task ?? null;
  const questionTasks = createQuestionTasks(host, taskOfRun);
  ownerDecisionsOf(host.sessions).questions.knowTasks(questionTasks.of);

  return {
    of, taskOfRun,
    // The member runs that may have changed files in that time, each with its task. One whose end nobody saw may have gone on.
    runsDuring(project, from, to) {
      const parts = partsNow(project);
      return [...states.get(project.id)?.runs.values() ?? []].filter(run => run.begun && !run.readOnly && run.startedAt <= to && (run.endedAt ?? Infinity) >= from)
        .map(({ id }) => ({ id, task: partOf(parts, id)?.task ?? null }));
    },
    // The project's letters (native-session/letters.cjs): what changes them changes the work, and a removed project's work goes with them.
    hearLetters(letters) {
      const { remove, started } = letters;
      // The turn has begun although its save may have failed.
      const begin = (projectId, ids) => {
        const going = letters.waiting(projectId, 'researcher').filter(({ id }) => ids.includes(id));
        try { return started.call(letters, projectId, ids); } finally { questionTasks.began(projectId, going); }
      };
      const heard = change => (projectId, ...args) => {
        try { return change.call(letters, projectId, ...args); }
        finally {
          const state = states.get(projectId);
          if (state) state.work = null;
          host.broadcast();
        }
      };
      return Object.assign(letters, { add: heard(letters.add), started: heard(begin), handOver: heard(letters.handOver),
        remove(projectId) {
          states.delete(projectId);
          retryFileOperation(() => fs.rmSync(fileOf(projectId), { force: true }));
          host.turnFiles?.remove(projectId);
          return remove.call(letters, projectId);
        } });
    },
  };
}

module.exports = { createManagerWork };
