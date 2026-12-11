// Five-field cron expressions evaluated in UTC. Draft: nothing works yet.

export class CronError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CronError';
  }
}

export function parseCron(expression) {
  throw new Error('not implemented');
}

export function matchesCron(expressionOrParsed, date) {
  throw new Error('not implemented');
}

export function nextRuns(expressionOrParsed, fromDate, count = 1) {
  throw new Error('not implemented');
}

export function prevRuns(expressionOrParsed, fromDate, count = 1) {
  throw new Error('not implemented');
}

export function betweenRuns(expressionOrParsed, startDate, endDate, { limit = 1000 } = {}) {
  throw new Error('not implemented');
}
