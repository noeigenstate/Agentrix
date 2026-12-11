// Layer 2 — the rules for logging time, over the repo of layer 1.
// Contract: docs/interfaces.md, "2. 服务层".
import { NotFoundError, ValidationError } from '../errors.js';

const DAY_MINUTES = 1440;

function isDate(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

const defined = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

function checkRange({ from, to }) {
  for (const [name, value] of [['from', from], ['to', to]]) {
    if (value !== undefined && !isDate(value)) throw new ValidationError(`${name} must be a date (YYYY-MM-DD)`);
  }
  if (from !== undefined && to !== undefined && from > to) throw new ValidationError('from must not be after to');
}

function checkEntry({ project, minutes, note }) {
  if (typeof project !== 'string' || !project.trim() || project.trim().length > 40) {
    throw new ValidationError('project must be 1 to 40 characters');
  }
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > DAY_MINUTES) {
    throw new ValidationError('minutes must be a whole number from 1 to 1440');
  }
  if (note !== undefined && (typeof note !== 'string' || note.trim().length > 200)) {
    throw new ValidationError('note must be text of at most 200 characters');
  }
}

export function createTimeService(repo, { now = () => new Date() } = {}) {
  const today = () => now().toISOString().slice(0, 10);
  return {
    logTime({ project, minutes, date, note } = {}) {
      checkEntry({ project, minutes, note });
      const day = date === undefined ? today() : date;
      if (!isDate(day)) throw new ValidationError('date must be a date (YYYY-MM-DD)');
      if (day > today()) throw new ValidationError('date must not be in the future');
      const logged = repo.list({ from: day, to: day }).reduce((sum, entry) => sum + entry.minutes, 0);
      if (logged + minutes > DAY_MINUTES) throw new ValidationError(`only ${DAY_MINUTES - logged} minutes left on ${day}`);
      return repo.add({ project: project.trim(), minutes, date: day, note: note === undefined ? '' : note.trim() });
    },
    listEntries(filter = {}) {
      const { project, from, to } = filter;
      checkRange({ from, to });
      if (project !== undefined && (typeof project !== 'string' || !project.trim())) {
        throw new ValidationError('project must not be empty');
      }
      return repo.list(defined({ project: project?.trim(), from, to }));
    },
    deleteEntry(id) {
      if (!Number.isInteger(id) || id < 1) throw new ValidationError('id must be a positive integer');
      if (!repo.remove(id)) throw new NotFoundError(`entry ${id} not found`);
    },
    summary({ from, to } = {}) {
      checkRange({ from, to });
      const totals = new Map();
      for (const entry of repo.list(defined({ from, to }))) {
        const total = totals.get(entry.project) ?? { project: entry.project, minutes: 0, entries: 0 };
        total.minutes += entry.minutes;
        total.entries += 1;
        totals.set(entry.project, total);
      }
      const projects = [...totals.values()]
        .sort((a, b) => b.minutes - a.minutes || (a.project < b.project ? -1 : a.project > b.project ? 1 : 0));
      const totalMinutes = projects.reduce((sum, item) => sum + item.minutes, 0);
      return { from: from ?? null, to: to ?? null, totalMinutes, projects };
    },
  };
}
