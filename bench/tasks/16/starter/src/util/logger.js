import { ErrorCode, RaftKVError } from '../errors.js';

const levels = ['debug', 'info', 'warn', 'error'];

export function createLogger({ level = 'silent', sink = console.error } = {}) {
  const threshold = level === 'silent' ? levels.length : levels.indexOf(level);
  if (threshold < 0 || typeof sink !== 'function') {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid logger level or sink');
  }
  function logAt(name, index) {
    return [name, (...args) => {
      if (index >= threshold) sink(name, ...args);
    }];
  }
  return Object.fromEntries(levels.map(logAt));
}
