// The scheduled jobs of the leads. Each is kept on the disk and told to its conversation in a system notice when it is due, once: that it goes out is on the disk
// before it does. One the app's end or a lost answer left open is told once more, as uncertain, under its first key, by which the host finds one that was read. A job
// of a single time that is still open then is told a last time: at the next start of the app, or once the owner has written again.
const { randomUUID } = require('node:crypto');
const { positionPanes, positionOf } = require('../../shared/positions.mjs');
const { validWhen, whenText, localText, nextDue, dueBy, followClock, withTold } = require('./due.cjs');
const { createScheduleStore, TEXT_LIMIT } = require('./store.cjs');

const JOB_LIMIT = 20;
// How long the one timer sleeps at most: it does not run while the computer sleeps, and the clock can be set. And while something due waits for the end of a turn.
const LOOK_MS = 60_000, WAIT_MS = 2000;
// How long a notice may be on its way before its delivery is uncertain.
const SETTLE_MS = 5 * 60_000;
const REPEATED = 'It may have been handled already where it was due while the app was closed or its notice is uncertain: first check what cannot be done twice, such as a release or a sent message.';

const newKey = () => `schedule:${randomUUID()}`;
const refuse = words => { throw Object.assign(new Error(words), { refusal: words }); };
const sooner = (left, right) => left === null ? right : right === null ? left : Math.min(left, right);

// closed: whether the app was closed when it was first due, and isOver: whether it was open again when it was last due. unsure: an earlier notice may have been read.
function jobText({ id, text, when }, { first, last, closed, isOver, unsure }) {
  const due = localText(last), head = `Job ${id} (${whenText(when)})`, said = text.replaceAll('[Agentrix]', 'Agentrix');
  if (unsure) return `${head}, due ${due}, and it is uncertain whether its notice reached you:\n${said}`;
  if (!closed) return `${head}, due ${due}:\n${said}`;
  const away = ' while the app was closed';
  if (first === last) return `${head}, was due ${due}${away}:\n${said}`;
  return `${head}, was last due ${due}${isOver ? '' : away}, first ${localText(first)}${isOver ? away : ''}:\n${said}`;
}
const noticeText = told => [`[Agentrix] Scheduled jobs due: ${told.length}. Do them now, then go on with your work.`, ...told.map(({ job, due }) => jobText(job, due)),
  ...(told.some(({ due }) => due.closed || due.unsure) ? [REPEATED] : [])].join('\n\n');

// store: the app's projects, read on every look. rest(pane): 'idle', another word while it is busy, null where no conversation is open. isStopped(pane): what the host
// itself knows of the owner's stops. hasNotice(pane, key): whether the host knows a notice as read. wakeLead(pane, project, notice): the host's system notice.
function createSchedules({ folder, store, rest, wakeLead, isStopped = () => false, hasNotice = () => false, report = () => {}, now = Date.now,
  setTimeout: setTimer = globalThis.setTimeout, clearTimeout: clearTimer = globalThis.clearTimeout }) {
  const book = createScheduleStore({ folder, now, report }), startedAt = now();
  // By pane, the notice on its way: { key, at, projectId, jobs, writings, isVoid }. jobs: by id, each as it was before. writings: how often it went out and did not
  // come back. isVoid: it is not to go out any more.
  const underWay = new Map();
  // By pane, when its conversation last refused a notice.
  const refusedAt = new Map();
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
    const { jobs } = book.read(project.id), at = now(), followed = jobs.map(job => followClock(job, at));
    if (followed.some((job, index) => job !== jobs[index])) book.write(project.id, { jobs: followed });
  }
  const isOpen = ({ when, notice }) => !!notice && (notice.tries === 1 || !!when.at && !notice.final && !toldAgain.has(notice.key));
  function attend(project, pane) {
    const at = now(), sent = underWay.get(pane);
    if (sent && Math.abs(at - sent.at) < SETTLE_MS) return LOOK_MS;
    underWay.delete(pane);
    const own = jobsOf(project, pane), read = own.find(({ notice }) => notice && hasNotice(notice.pane ?? pane, notice.key))?.notice;
    if (read) { settle(project.id, read.pane ?? pane, read.key); return 1; }
    const { stopped } = book.read(project.id), jobs = own.filter(job => !stopped.includes(pane) && !stopped.includes(job.pane));
    const open = jobs.find(isOpen)?.notice.key, told = open ? jobs.filter(job => isOpen(job) && job.notice.key === open).map(job => ({ job, due: { last: job.notice.due, unsure: true } }))
      : jobs.map(job => ({ job, due: dueOf(job, at) })).filter(({ due }) => due);
    if (!told.length) return jobs.map(nextDue).filter(Boolean).reduce((wait, due) => sooner(wait, Math.min(due.at - at, LOOK_MS)), null);
    if (isStopped(pane)) return LOOK_MS;
    const state = rest(pane);
    if (state !== 'idle') { refusedAt.delete(pane); return state === null ? LOOK_MS : WAIT_MS; }
    if (Math.abs(at - refusedAt.get(pane)) < LOOK_MS) return LOOK_MS;
    tell(project, pane, told, open);
    return LOOK_MS;
  }
  function dueOf(job, at) {
    const due = dueBy(job, at);
    return due && { first: due.first.at, last: due.last.at, times: due, closed: due.first.at < startedAt, isOver: due.last.at >= startedAt };
  }
  // The key under which the pane is told an open notice again. Where a join or a split has parted its jobs, those that left the conversation it went to get a key of
  // their own: read there, the first one would settle them too.
  function keyAgain(project, pane, open) {
    const { jobs } = book.read(project.id), isIn = ({ notice }) => notice?.key === open, isHere = job => paneOf(project, job) === pane, own = jobs.filter(isIn);
    if (own.every(isHere)) return open;
    const stays = (own[0].notice.pane ?? pane) === pane, key = newKey();
    book.write(project.id, { jobs: jobs.map(job => isIn(job) && isHere(job) !== stays ? { ...job, notice: { ...job.notice, key } } : job) });
    return stays ? open : key;
  }
  function tell(project, pane, told, open) {
    const key = open ? keyAgain(project, pane, open) : newKey(), due = new Map(told.map(({ job, due }) => [job.id, due])), { jobs } = book.read(project.id);
    const sent = { key, at: now(), projectId: project.id, jobs: new Map(jobs.filter(({ id }) => due.has(id)).map(job => [job.id, job])), writings: 0, isVoid: false };
    book.write(project.id, { jobs: jobs.map(job => {
      if (!due.has(job.id)) return job;
      if (open) return { ...job, notice: { ...job.notice, pane, tries: 2, ...(job.notice.tries === 2 && { final: true }) } };
      const { last, times } = due.get(job.id);
      return { ...withTold(job, times), notice: { key, pane, due: last, tries: 1 } };
    }) });
    if (open) toldAgain.add(key);
    refusedAt.delete(pane);
    underWay.set(pane, sent);
    const notice = { key, text: noticeText(told), onlyIdle: true, expired: () => sent.isVoid || underWay.get(pane) !== sent, sent() { sent.writings++; },
      returned: () => cameBack(pane, sent), taken: () => { settle(project.id, pane, key); plan(1); } };
    try { void Promise.resolve(wakeLead(pane, project, notice)).catch(report); } catch (error) { report(error); }
  }
  // The conversation has none of it: each of its jobs is as it was, and what is still wanted is told anew.
  function takeBack(pane, { key, projectId, jobs: before }) {
    underWay.delete(pane);
    toldAgain.delete(key);
    book.note(projectId, { jobs: book.read(projectId).jobs.map(job => job.notice?.key === key ? before.get(job.id) ?? job : job) });
  }
  // The conversation refused it. One that went out before as well, with no word of that, stays uncertain.
  function cameBack(pane, sent) {
    sent.writings--;
    if (underWay.get(pane) !== sent) return;
    if (sent.writings) underWay.delete(pane); else takeBack(pane, sent);
    refusedAt.set(pane, now());
    plan(1);
  }
  // It is not to go out as it is. Where it has, its delivery or its refusal is still waited for.
  function withdraw(pane, sent) {
    sent.isVoid = true;
    if (!sent.writings) takeBack(pane, sent);
  }
  // The conversation has this notice: a job of a single time is over with it.
  function settle(projectId, pane, key) {
    if (underWay.get(pane)?.key === key) underWay.delete(pane);
    toldAgain.delete(key);
    const { jobs } = book.read(projectId), isIn = ({ notice }) => notice?.key === key;
    if (jobs.some(isIn)) book.note(projectId, { jobs: jobs.filter(job => !(isIn(job) && job.when.at)).map(job => isIn(job) ? { ...job, notice: undefined } : job) });
  }

  // A stop holds the jobs the pane has now, wherever a join or a split takes them, until the owner's next word to whoever has them then.
  function setStopped(pane, stops) {
    const project = store.findTerminal(pane)?.project;
    if (!running || !project || project.kind === 'ssh') return;
    if (stops && underWay.has(pane)) withdraw(pane, underWay.get(pane));
    const { stopped } = book.read(project.id), jobs = jobsOf(project, pane), held = new Set([pane, ...jobs.map(job => job.pane)]);
    const others = stopped.filter(id => !held.has(id)), next = stops && jobs.length ? [...others, ...held] : stops ? stopped : others;
    if (next.length === stopped.length) return;
    book.note(project.id, { stopped: next });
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
  const attempt = act => { try { act(); } catch (error) { report(error); } };
  const hear = (pane, stops) => attempt(() => { setStopped(pane, stops); if (!stops) allowLast(pane); });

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
      for (const [pane, sent] of underWay) if (sent.jobs.has(id)) withdraw(pane, sent);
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
      const { interrupt, stop, stopNow } = sessions;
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
        // The stop of a position, at work or not.
        stopNow(id, options) {
          if (options?.byOwner !== false) hear(id, true);
          return stopNow.call(sessions, id, options);
        },
      });
    },
    // Nobody writes to the manager of a split lead: work of the owner's that goes to it is the owner's word there (native-session/host.cjs).
    hearTask: pane => attempt(() => setStopped(pane, false)),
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
