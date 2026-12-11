import { addUtcDays, diffUtcDays } from '../core/clock.js';
import { DEFAULT_POLICY } from './policy.js';

// `today` and every due date are `YYYY-MM-DD` UTC days.
export function computeDueDate(today, policy = DEFAULT_POLICY) {
  return addUtcDays(today, policy.loanDays);
}

export function computeRenewDueDate(loan, policy = DEFAULT_POLICY) {
  return addUtcDays(loan.dueDate, policy.renewDays);
}

// Whole days `asOf` lies past the due date, never below 0; the loan's status is not looked at.
export function overdueDays(loan, asOf) {
  return Math.max(0, diffUtcDays(loan.dueDate, asOf));
}

// Only an active loan can be overdue: on its due date it is not, the day after it is.
export function isLoanOverdue(loan, today) {
  return loan.status === 'active' && overdueDays(loan, today) > 0;
}
