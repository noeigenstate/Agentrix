// The scheduled jobs of each project, in one private file per project. Main is the only writer, so what was read once stays in memory.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../../atomic-write.cjs');
const { retryFileOperation } = require('../../file-retry.cjs');
const { POSITIONS } = require('../../shared/positions.mjs');
const { validWhen, localText } = require('./due.cjs');

const FORMAT = 'agentrix.schedules', VERSION = 1;
const TEXT_LIMIT = 4000;
const SAVE_MS = 1000, SHARING = new Set(['EPERM', 'EACCES', 'EBUSY']);

const text = value => typeof value === 'string' && !!value.trim();
const moment = value => Number.isSafeInteger(value);
const optional = (value, test) => value === undefined || test(value);
const validNotice = notice => text(notice?.key) && moment(notice.due) && [1, 2].includes(notice.tries) && optional(notice.pane, text);
const validLast = (last, when) => optional(last, () => moment(last?.at) && (!(when.daily || when.weekly) || text(last.day)));
const validJob = job => text(job?.id) && text(job.text) && validWhen(job.when) && text(job.pane) && moment(job.since)
  && optional(job.position, position => POSITIONS.includes(position)) && optional(job.notice, validNotice)
  && validLast(job.last, job.when) && optional(job.from, moment)
  && optional(job.courses, courses => Array.isArray(courses) && courses.every(each => moment(each?.from) && moment(each.since) && validLast(each.last, job.when)));
const validState = state => state?.format === FORMAT && state.version === VERSION && Array.isArray(state.jobs) && state.jobs.every(validJob)
  && Array.isArray(state.stopped) && state.stopped.every(text);

const newId = () => randomUUID().slice(0, 8);

function save(file, state) {
  const until = Date.now() + SAVE_MS;
  for (;;) {
    try { return writeFileAtomic(file, JSON.stringify(state), undefined, { flush: true }); }
    // On Windows writeFileAtomic has itself waited between its tries.
    catch (error) { if (process.platform !== 'win32' || !SHARING.has(error.code) || Date.now() >= until) throw error; }
  }
}

// A state: { jobs, stopped }. A job: { id, text, when, pane, position, since, last, from, courses, notice }, see due.cjs for all of its times. pane, position: the
// conversation that added it. notice: the one it was last told in, until it is known as read: { key, pane, due, tries, final }, pane: where it went last, which
// an earlier version left out; final: told a third and last time (not tries 3, which an earlier version would take for a damaged file). stopped: the panes the
// owner stopped, with those whose jobs they had: a job waits with the pane that added it, whoever has it after a join or a split.
function createScheduleStore({ folder, now = Date.now, report = () => {} }) {
  const states = new Map();
  const fileOf = projectId => {
    if (typeof projectId !== 'string' || !/^[\w-]{1,100}$/.test(projectId)) throw new Error('Invalid project id');
    return path.join(folder, `${projectId}.json`);
  };
  // The one job of a new file beside a damaged one: the project's conversation hears of the loss as of any job, and so once.
  function lossOf(projectId, damaged) {
    return { id: newId(), pane: projectId, position: POSITIONS[0], since: now(), when: { at: localText(now() + 60_000) },
      text: `The scheduled jobs of this project could not be read and are gone from the list. Their file is kept: ${damaged}. Tell the owner, and set again those still wanted.` };
  }
  // A file that cannot be read or moved stays where it is: this throws, and nothing is written over it.
  function read(projectId) {
    const known = states.get(projectId);
    if (known) return known;
    const file = fileOf(projectId);
    let state = { format: FORMAT, version: VERSION, jobs: [], stopped: [] }, content;
    try { content = retryFileOperation(() => fs.readFileSync(file, 'utf8'), { read: true }); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (content !== undefined) {
      let saved;
      try { saved = JSON.parse(content); } catch { /* Damaged, as below. */ }
      if (validState(saved)) state = saved;
      else {
        const damaged = `${file}.${now()}-${randomUUID()}.damaged`;
        retryFileOperation(() => fs.renameSync(file, damaged));
        state = { ...state, jobs: [lossOf(projectId, damaged)] };
        // Written at once: a restart before it is told would otherwise know nothing of it.
        try { save(file, state); } catch (error) { report(error); }
        report(new Error(`The scheduled jobs of a project could not be read. Their file is kept as ${path.basename(damaged)}.`));
      }
    }
    states.set(projectId, state);
    return state;
  }
  return {
    read, newId,
    // Throws where the disk refuses it, and then all is as before.
    write(projectId, change) {
      const state = { ...read(projectId), ...change };
      save(fileOf(projectId), state);
      states.set(projectId, state);
    },
    // Of something that has happened already: where the disk refuses it, it counts in this run of the app.
    note(projectId, change) {
      const state = { ...read(projectId), ...change };
      states.set(projectId, state);
      try { save(fileOf(projectId), state); } catch (error) { report(error); }
    },
    remove(projectId) {
      const name = path.basename(fileOf(projectId));
      states.delete(projectId);
      let names = [];
      try { names = fs.readdirSync(folder); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      for (const entry of names) if (entry.startsWith(name)) retryFileOperation(() => fs.rmSync(path.join(folder, entry), { force: true }));
    },
  };
}

module.exports = { createScheduleStore, TEXT_LIMIT };
