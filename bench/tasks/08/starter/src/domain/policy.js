// Library rules in one place. Money is in whole cents, periods in whole UTC days.
export const DEFAULT_POLICY = Object.freeze({
  loanDays: 14,
  maxRenewals: 2,
  renewDays: 7,
  defaultMaxLoans: 5,
  holdPickupDays: 3,
  maxActiveHoldsPerMember: 5,
  dailyFineCents: 100,
  maxFineCents: 2500,
  freezeThresholdCents: 500,
});
