import { fail } from '../core/errors.js';
import { isPlainObject } from '../core/validate.js';
import { upgradeState } from './migrate.js';

export function encodeState(state) {
  const jobs = state.jobs.map((job) => (job.status === 'sending' ? { ...job, status: 'pending' } : job));
  return Buffer.from(JSON.stringify({ version: 2, jobs, nonces: state.nonces }));
}

export function decodeState(bytes, endpoints, now) {
  let data;
  try {
    data = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('BAD_STATE');
  }
  if (!isPlainObject(data)) fail('BAD_STATE');
  return upgradeState(data, endpoints, now);
}
