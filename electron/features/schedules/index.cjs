// The scheduled jobs of the leads. Each is kept on the disk and told to its conversation in a system notice when it is due, once: that it goes out is on the disk
// before it does. One the app's end or a lost answer left open is told once more, as uncertain, under its first key, by which the host finds one that was read. A job
// of a single time that is still open then is told a last time: at the next start of the app, or once the owner has written again.
const { randomUUID } = require('node:crypto');
const { positionPanes, positionOf } = require('../../shared/positions.mjs');
const { validWhen, whenText, localText, nextDue, dueBy } = require('./due.cjs');
const { createScheduleStore, TEXT_LIMIT } = require('./store.cjs');

const JOB_LIMIT = 20;
// How long the one timer sleeps at most: it does not run while the computer sleeps, and the clock can be set. And while something due waits for the end of a turn.
const LOOK_MS = 60_000, WAIT_MS = 2000;
// How long a notice may be on its way before its delivery is uncertain.
const SETTLE_MS = 5 * 60_000;
// A time told further ahead than this was told by a clock that was wrong.
const AHEAD_MS = 24 * 60 * 60_000;
const REPEATED = 'It may have been handled already where it was due while the app was closed or its notice is uncertain: first check what cannot be done twice, such as a release or a sent message.';

const refuse = words => { throw Object.assign(new Error(words), { refusal: words }); };
const sooner = (left, right) => left === null ? right : right === null ? left : Math.min(left, right);

// closed: whether the app was closed when it was last due. tries 2: an earlier notice of the same time may have been read.
function jobText({ id, text, when }, { first, last, closed, unsure }) {
  const due = localText(last), head = `Job ${id} (${whenText(when)})`, said = text.replaceAll('[Agentrix]', 'Agentrix');
  if (unsure) return `${head}, due ${due}, and it is uncertain whether its notice reached you:\n${said}`;
  if (!closed) return `${head}, due ${due}:\n${said}`;
  return `${head}, was ${first < last ? 'last ' : ''}due ${due} while the app was closed${first < last ? `, first ${localText(first)}` : ''}:\n${said}`;
}
const noticeText = told => [`[Agentrix] Scheduled jobs due: ${told.length}. Do them now, then go on with your work.`, ...told.map(({ job, due }) => jobText(job, due)),
  ...(told.some(({ due }) => due.closed || due.unsure) ? [REPEATED] : [])].join('\n\n');

// store: the app's projects, read on every look. rest(pane): 'idle', another word while it is busy, null where no conversation is open. isStopped(pane): what the host
// itself knows of the owner's stops. hasNotice(pane, key): whether the host knows a notice as read. wakeLead(pane, project, notice): the host's system notice.
function createSchedules({ folder, store, rest, wakeLead, isStopped = () => false, hasNotice = () => false, report = () => {}, now = Date.now,
  setTimeout: setTimer = globalThis.setTimeout, clearTimeout: clearTimer = globalThis.clearTimeout }) {
  const book = createScheduleStore({ folder, now, report }), startedAt = now();
  // By pane, the notice on its way: { key, at, projectId }.
  const underWay = new Map();
  // The keys of the notices told again in this run of the app, until the owner writes: their last telling waits for that, or for the next start.
  const toldAgain = new Set();
  let timer = null, running = false;

  // The conversation a job belongs to. One that is not there any more leaves it to the lead its project has now.
  function paneOf(project, { pane, position }) {
    const panes = positionPanes(project), own = [project.id, ...(project.terminals ?? []).map(({ id }) => id)];
    if (panes) return position ? panes[position] : positionOf(project, pane) ? pane : panes.manager;
    return own.includes(pane) ? pane : own.find(id => rest(id) !== null) ?? project.id;
  }
  const jobsOf = (project, pane) => book.read(project.id).jobs.filter(job => paneOf(project, job) === pane);

  function plan(ms) {
    clearTimer(timer);
    timer = null;
    if (!running || ms === null) return;
    timer = setTimer(look, Math.max(1, ms));
    timer?.unref?.();
  }
  function look() {
    let wait = null;
    for (const project of store.projects) if (project.kind !== 'ssh') {
      try { wait = sooner(wait, lookAt(project)); } catch (error) { report(error); wait = sooner(wait, LOOK_MS); }
    }
    plan(wait);
  }
  // Each answers how long until the next look, null for never.
  function lookAt(project) {
    mend(project);
    return [...new Set(book.read(project.id).jobs.map(job => paneOf(project, job)))].reduce((wait, pane) => sooner(wait, attend(project, pane)), null);
  }
  function mend(project) {
    const { jobs } = book.read(project.id), isAhead = ({ when, since, last }) => !when.at && (last?.at ?? since) > now() + AHEAD_MS;
    if (jobs.some(isAhead)) book.write(project.id, { jobs: jobs.map(job => isAhead(job) ? { ...job, since: now(), last: undefined } : job) });
  }
  const isOpen = ({ when, notice }) => !!notice && (notice.tries === 1 || !!when.at && !notice.final && !toldAgain.has(notice.key));
  function attend(project, pane) {
    const at = now(), sent = underWay.get(pane);
    if (sent && Math.abs(at - sent.at) < SETTLE_MS) return LOOK_MS;
    underWay.delete(pane);
    const jobs = jobsOf(project, pane), read = jobs.find(({ notice }) => notice && hasNotice(pane, notice.key));
    if (read) { settle(project.id, pane, read.notice.key); return 1; }
    const open = jobs.find(isOpen)?.notice.key, told = open ? jobs.filter(job => isOpen(job) && job.notice.key === open).map(job => ({ job, due: { last: job.notice.due, unsure: true } }))
      : jobs.map(job => ({ job, due: dueOf(job, at) })).filter(({ due }) => due);
    if (!told.length) return jobs.map(nextDue).filter(Boolean).reduce((wait, due) => sooner(wait, Math.min(due.at - at, LOOK_MS)), null);
    if (isStopped(pane) || book.read(project.id).stopped.includes(pane)) return LOOK_MS;
    const state = rest(pane);
    if (state !== 'idle') return state === null ? LOOK_MS : WAIT_MS;
    tell(project, pane, told, open);
    return LOOK_MS;
  }
  function dueOf(job, at) {
    const due = dueBy(job, at);
    return due && { first: due.first.at, last: due.last.at, day: due.last.day, closed: due.last.at < startedAt };
  }
  function tell(project, pane, told, open) {
    const key = open ?? `schedule:${randomUUID()}`, due = new Map(told.map(({ job, due }) => [job.id, due]));
    book.write(project.id, { jobs: book.read(project.id).jobs.map(job => {
      if (!due.has(job.id)) return job;
      if (open) return { ...job, notice: { ...job.notice, tries: 2, ...(job.notice.tries === 2 && { final: true }) } };
      const { last, day } = due.get(job.id);
      return { ...job, last: { at: last, day }, notice: { key, due: last, tries: 1 } };
    }) });
    if (open) toldAgain.add(key);
    underWay.set(pane, { key, at: now(), projectId: project.id });
    const notice = { key, text: noticeText(told), expired: () => underWay.get(pane)?.key !== key, taken: () => { settle(project.id, pane, key); plan(1); } };
    try { void Promise.resolve(wakeLead(pane, project, notice)).catch(report); } catch (error) { report(error); }
  }
  // The conversation has this notice: a job of a single time is over with it.
  function settle(projectId, pane, key) {
    if (underWay.get(pane)?.key === key) underWay.delete(pane);
    toldAgain.delete(key);
    const { jobs } = book.read(projectId), isIn = ({ notice }) => notice?.key === key;
    if (jobs.some(isIn)) book.note(projectId, { jobs: jobs.filter(job => !(isIn(job) && job.when.at)).map(job => isIn(job) ? { ...job, notice: undefined } : job) });
  }

  // The manager of a split lead is stopped and let go by the host alone, as nobody writes to it there.
  function setStopped(pane, stops) {
    const project = store.findTerminal(pane)?.project;
    if (!running || !project || project.kind === 'ssh' || positionOf(project, pane) === 'manager') return;
    const { stopped } = book.read(project.id);
    if (stopped.includes(pane) === stops || stops && !jobsOf(project, pane).length) return;
    book.note(project.id, { stopped: stops ? [...stopped, pane] : stopped.filter(id => id !== pane) });
    plan(1);
  }
  // The owner wrote: what was told again and not read may be told its last time. Nobody writes to the manager of a split lead, so words to its Researcher count for it.
  function allowLast(pane) {
    const project = store.findTerminal(pane)?.project;
    if (!running || !toldAgain.size || !project || project.kind === 'ssh') return;
    const panes = positionOf(project, pane) === 'researcher' ? [pane, positionPanes(project).manager] : [pane];
    const keys = panes.flatMap(id => jobsOf(project, id)).flatMap(({ notice }) => notice ? [notice.key] : []);
    if (keys.filter(key => toldAgain.delete(key)).length) plan(1);
  }
  const hear = (pane, stops) => { try { setStopped(pane, stops); if (!stops) allowLast(pane); } catch (error) { report(error); } };

  const shown = job => {
    const next = nextDue(job);
    return { id: job.id, text: job.text, when: job.when, ...(next && { next: localText(next.at) }), ...(job.notice && { uncertain: localText(job.notice.due) }) };
  };
  const actions = {
    list: ({ project, pane }) => ({ now: localText(now()), jobs: jobsOf(project, pane).map(shown) }),
    add({ project, pane, position }, { action: _action, text, ...when }) {
      if (typeof text !== 'string' || !text.trim() || [...text].length > TEXT_LIMIT) refuse(`A job needs a text of 1 to ${TEXT_LIMIT} characters.`);
      if (!validWhen(when)) {
        refuse('Give exactly one of: at "YYYY-MM-DD HH:MM", every { minutes } of 10 or more, daily "HH:MM", weekly { days: ["mon", …], time: "HH:MM" }. Nothing was added.');
      }
      const job = { id: book.newId(), text: text.trim(), when, pane, ...(position && { position }), since: now() };
      if (when.at && nextDue(job).at <= now()) refuse(`That time is over: it is ${localText(now())} now. Nothing was added.`);
      if (jobsOf(project, pane).length >= JOB_LIMIT) refuse(`This conversation has ${JOB_LIMIT} scheduled jobs, the most there can be. Remove one first.`);
      book.write(project.id, { jobs: [...book.read(project.id).jobs, job] });
      return { job: shown(job) };
    },
    remove({ project, pane }, { id }) {
      if (!jobsOf(project, pane).some(job => job.id === id)) refuse('This conversation has no scheduled job with that id. Nothing was removed.');
      book.write(project.id, { jobs: book.read(project.id).jobs.filter(job => job.id !== id) });
      return { removed: id };
    },
  };

  return {
    // The answer to the lead's tool. `lead` is the conversation the control connection is bound to (agents/dispatch-registration.cjs), never a field of the request.
    async request({ projectId: pane, project, position }, payload = {}) {
      try {
        if (!Object.hasOwn(actions, payload.action)) refuse('schedule takes add, list or remove.');
        const answer = actions[payload.action]({ project, pane, position }, payload);
        if (payload.action !== 'list') plan(1);
        return answer;
      } catch (error) {
        if (!error.refusal) report(error);
        return { refused: error.refusal ?? 'The scheduled jobs of this project cannot be used right now. Nothing was changed.' };
      }
    },
    // Once the terminals of the last run are being restored.
    start() { running = true; look(); },
    // Wraps the native sessions: a message taken back is no stop, nor is a waiting one sent now (keepQueue), nor one the sessions refuse.
    hearStops(sessions) {
      const { interrupt, stop } = sessions;
      return Object.assign(sessions, {
        interrupt(id, runtimeSessionId, options) {
          const answer = interrupt.call(sessions, id, runtimeSessionId, options);
          if (!options?.takeBack && !options?.keepQueue) hear(id, true);
          return answer;
        },
        stop(id, runtimeSessionId) {
          const answer = stop.call(sessions, id, runtimeSessionId);
          hear(id, true);
          return answer;
        },
      });
    },
    // Wraps host.rememberNativeInput, which hears every message on its way to a session.
    hearInput: remember => (spec, message, source) => {
      if (source === 'owner') hear(spec.terminalId, false);
      return remember(spec, message, source);
    },
    removeProject(projectId) {
      for (const [pane, sent] of underWay) if (sent.projectId === projectId) underWay.delete(pane);
      try { book.remove(projectId); } catch (error) { report(error); }
      if (running) look();
    },
    dispose() { running = false; plan(null); },
  };
}

module.exports = { createSchedules };
