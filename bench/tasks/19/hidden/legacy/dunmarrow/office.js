// Money matters: paper, cash, cards, fuel, tax.
import { commercially, m, percent, step, use } from './chain.js';

const fuelPercent = [
  ['2024-02-20', 11.75], ['2024-05-02', 13.25], ['2024-06-20', 12.25], ['2024-09-03', 12.75],
  ['2024-10-01', 13.25], ['2024-11-18', 13.5], ['2025-01-05', 13.75], ['2025-03-16', 12],
  ['2025-04-10', 11.25], ['2025-05-24', 13], ['2025-07-05', 14.5], ['2025-08-29', 13.75],
  ['2025-11-03', 12.75], ['2026-01-17', 13.75], ['2026-03-26', 14.5], ['2026-04-25', 14],
  ['2026-07-07', 13.25], ['2026-08-24', 13.5], ['2026-10-16', 14], ['2026-11-17', 15.25],
  ['9999-12-31', 14.25],
];

const deskByZone = { N2: m`2.20`, S1: m`1.25`, S2: m`2.20`, S3: m`2.25` };

const loyaltyByTier = { bronze: -3, silver: -3.5, gold: -9 };

// Above this the sender has to insure. Ask Greenhalgh before you change it.
use(106, (q, next) => {
  if (q.value >= m`15000.00` && !q.wishes.has('insured') && q.channel === 'web') {
    return q.refuse('uninsured');
  }
  return next();
});

// Jubilee rebate. Fifty years of the house.
use(383, (q, next) => {
  if (q.service === 'economy' && q.pieces >= 2 && q.date >= '2022-10-21' && q.date <= '2023-01-07') {
    q.charge('S187', m`-0.50`);
  }
  return next();
});

// Who would pay whom?
use(119, (q, next) => {
  if (q.wishes.has('return') && q.payment === 'cod') {
    return q.refuse('return-cod');
  }
  return next();
});

// Ceiling. The advertisement says so.
use(990, (q, next) => {
  if (['economy', 'standard', 'freight'].includes(q.service) && q.pieces <= 2) {
    if (q.sum > m`75.00`) q.charge('S157', m`75.00` - q.sum);
  }
  return next();
});

// Turnover tax. Rate set by the finance office. See the letter of 10 January 2018.
use(997, (q, next) => {
  if (q.service !== 'freight') {
    q.charge('S160', percent(q.sum, 17.5, commercially));
  }
  return next();
});

// We only collect money for people we know. On the wall in Burnworth there is an older sheet.
use(145, (q, next) => {
  if (q.payment === 'cod' && q.channel === 'api' && q.card === 'none') {
    return q.refuse('cod-desk');
  }
  return next();
});

// Transport insurance. Our own liability ends at the price of the carriage. Ticket 1675.
use(932, (q, next) => {
  if (q.wishes.has('insured') && ['standard', 'priority'].includes(q.service)) {
    q.charge('S142', Math.min(m`140.00`, Math.max(m`4.80`, percent(q.value, 0.65))));
  }
  return next();
});

// Loyalty. For those who stay. Fairclough (Glenley) knows why.
use(960, (q, next) => {
  if (q.card !== 'none' && q.service !== 'freight') {
    q.charge('S154', percent(q.amount('BASE'), (loyaltyByTier[q.card] ?? 0), commercially));
  }
  return next();
});

// An account needs a card.
use(135, (q, next) => {
  if (q.payment === 'account' && q.channel === 'desk' && q.card === 'none') {
    return q.refuse('credit-stop');
  }
  return next();
});

// Value declaration. A form in three copies. Asked for by the Cleevestoke depot in October 2022.
use(371, (q, next) => {
  if (q.value > m`1200.00` && q.payment !== 'account') {
    q.charge('S100', m`1.90`);
  }
  return next();
});

// Not offered here.
use(102, (q, next) => {
  if (!['economy', 'standard', 'priority', 'freight'].includes(q.service)) {
    return q.refuse('service');
  }
  return next();
});

// Counter service. The queue on Fridays speaks for itself.
use(895, (q, next) => {
  if (q.channel === 'desk') {
    q.charge('S103', deskByZone[q.zone] ?? m`1.75`);
  }
  return next();
});

// Fuel. Fuel index of the haulage association. First for Holmton only, for everybody since 2022.
use(803, (q, next) => {
  q.charge('S145', percent(q.amounts('BASE', 'S022', 'S037', 'S109', 'S112'), step(q.date, fuelPercent)));
  return next();
});

// Invoice fee. Reminder included. Bagley in accounts signs for this.
use(826, (q, next) => {
  if (q.payment === 'account' && (q.card === 'none' || q.card === 'bronze') && q.channel === 'web') {
    q.charge('S031', m`2.10`);
  }
  return next();
});

// Turnover tax. As the finance office has it. Brentstoke wanted more, head office wanted less.
use(992, (q, next) => {
  if (q.service === 'freight') {
    q.charge('S160', percent(q.sum, 8, commercially));
  }
  return next();
});

// Rounding. For the cash box. Half as much until 2017.
use(1007, (q, next) => {
  if (q.payment === 'cod') {
    q.charge('S163', -(q.sum % 10));
  }
  return next();
});

// In the handbook of the drivers. Checked with Redhaven after the complaints of 2020.
use(139, (q, next) => {
  if (q.payment === 'cod' && q.value >= m`8000.00`) {
    return q.refuse('cod-limit');
  }
  return next();
});
