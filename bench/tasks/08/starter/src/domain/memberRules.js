import { StateError, ValidationError } from '../core/errors.js';
import { requireNonEmptyString, requirePositiveInt } from '../core/validate.js';
import { DEFAULT_POLICY } from './policy.js';

export function normalizeEmail(raw) {
  const email = requireNonEmptyString(raw, 'email', { max: 120 }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ValidationError(`invalid email: ${raw}`);
  return email;
}

export function validateMemberInput(input, policy = DEFAULT_POLICY) {
  if (input === null || typeof input !== 'object') throw new ValidationError('member must be an object');
  return {
    name: requireNonEmptyString(input.name, 'name', { max: 80 }),
    email: normalizeEmail(input.email),
    maxLoans: input.maxLoans === undefined ? policy.defaultMaxLoans : requirePositiveInt(input.maxLoans, 'maxLoans'),
  };
}

export function assertMemberCanBorrow(member, activeLoanCount) {
  if (member.status === 'frozen') throw new StateError(`member ${member.id} is frozen`);
  if (activeLoanCount >= member.maxLoans) throw new StateError(`member ${member.id} reached the loan limit of ${member.maxLoans}`);
}
