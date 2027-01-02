// When a job is due, by this computer's local time. Nothing here keeps a moment of a local time for later: it is worked out again at each look, so a change
// of the clocks or of the time zone moves it by itself. A time the clocks skip comes an hour later, one they repeat counts the first time alone.
const MINUTE = 60_000;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MIN_MINUTES = 10, MAX_MINUTES = 366 * 24 * 60;
// How many days hold one of a weekly job for certain, also where the last one told was named by another time zone's day.
const LOOK_DAYS = 9;
// A time told further ahead than this was told by another clock than the one of now.
const AHEAD_MS = 24 * 60 * MINUTE;
// How many earlier courses of a job are kept, the oldest forgotten first.
const COURSE_LIMIT = 50;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/, MOMENT = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)$/;

const two = number => String(number).padStart(2, '0');
const dayOf = date => `${String(date.getFullYear()).padStart(4, '0')}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
const localText = at => { const date = new Date(at); return `${dayOf(date)} ${two(date.getHours())}:${two(date.getMinutes())}`; };
function momentOf(day, time) {
  const [year, month, date] = day.split('-').map(Number), [hours, minutes] = time.split(':').map(Number);
  return new Date(year, month - 1, date, hours, minutes).getTime();
}
function validMoment(text) {
  const [, day, time] = MOMENT.exec(text) ?? [];
  return !!day && TIME.test(time) && dayOf(new Date(momentOf(day, '12:00'))) === day;
}

const VALID = {
  at: validMoment,
  every: value => Number.isSafeInteger(value?.minutes) && value.minutes >= MIN_MINUTES && value.minutes <= MAX_MINUTES,
  daily: value => TIME.test(value),
  weekly: value => Array.isArray(value?.days) && value.days.length > 0 && value.days.every(day => DAYS.includes(day)) && TIME.test(value.time),
};
// A job's `when` has exactly one of them.
function validWhen(when) {
  const [kind, ...more] = Object.keys(when ?? {});
  return more.length === 0 && Object.hasOwn(VALID, kind) && VALID[kind](when[kind]);
}
function whenText({ at, every, daily, weekly }) {
  if (at) return 'once';
  return every ? `every ${every.minutes} minutes` : daily ? `daily ${daily}` : `weekly ${weekly.days.join(', ')} ${weekly.time}`;
}

// A daily or weekly job on the day that lies `offset` days from a moment: { at, day }, null where that is none of its days.
function onDay({ daily, weekly }, from, offset) {
  const start = new Date(from), date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, 12), day = dayOf(date);
  return weekly && !weekly.days.includes(DAYS[date.getDay()]) ? null : { at: momentOf(day, daily ?? weekly.time), day };
}

// The first time of a job that was not told yet, as { at, day }, null for none. `since`: when it was added. `last`: the time that was told last.
function nextDue({ when, since, last }) {
  if (when.at) return last ? null : { at: momentOf(...MOMENT.exec(when.at).slice(1)) };
  const from = last?.at ?? since;
  if (when.every) return { at: from + when.every.minutes * MINUTE };
  for (let offset = 0; offset <= LOOK_DAYS; offset++) {
    const due = onDay(when, from, offset);
    if (due && due.at > from && !(last && due.day <= last.day)) return due;
  }
  return null;
}

// What is due by now: { first, last } of all the times not told yet, null for none.
function dueBy(job, now) {
  const first = nextDue(job), { when } = job;
  if (!first || first.at > now) return null;
  if (when.at) return { first, last: first };
  if (when.every) {
    const step = when.every.minutes * MINUTE;
    return { first, last: { at: first.at + Math.floor((now - first.at) / step) * step } };
  }
  for (let offset = 0; offset <= LOOK_DAYS; offset++) {
    const due = onDay(when, now, -offset);
    if (due && due.at <= now && due.at > first.at) return { first, last: due };
  }
  return { first, last: first };
}

// A course: the times told one after the other under one clock, all between `from` and `last`. A job whose record is of an earlier version knows its last one alone.
const courseOf = ({ since, last, from = last?.at ?? since }) => ({ from, since, last });
const withCourse = (job, course, past) => ({ ...job, last: undefined, ...course, courses: past.slice(-COURSE_LIMIT) });

// Which clock was the wrong one nobody can tell once it was set back. So the job follows the newest of its courses that has begun by the clock of now, or begins
// another, and keeps the others: what was told in them is not told again, and one of a clock that was ahead silences nothing before it.
function followClock(job, now) {
  const own = courseOf(job), { courses = [] } = job;
  if (job.when.at || own.from > now && (own.last?.at ?? own.since) <= now + AHEAD_MS) return job;
  const [course = { from: now, since: now }] = [own, ...courses].filter(({ from }) => from <= now).sort((left, right) => right.from - left.from);
  return course === own ? job : withCourse(job, course, [...courses.filter(each => each !== course), own]);
}
// The job with these of its times told. Those left out between may be a jump of the clock where they span more than a day: another course begins then.
function withTold(job, { first, last }) {
  const own = courseOf(job);
  return last.at - first.at <= AHEAD_MS ? { ...job, from: own.from, last }
    : withCourse(job, { from: last.at, since: own.since, last }, [...job.courses ?? [], { ...own, last: first }]);
}

module.exports = { followClock, withTold, DAYS, MIN_MINUTES, MAX_MINUTES, validWhen, whenText, localText, nextDue, dueBy };
