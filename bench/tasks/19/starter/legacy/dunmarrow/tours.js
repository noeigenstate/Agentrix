// Days, tours and what happens at the door.
import { m, percent, use } from './chain.js';

const holidayDays = [
  '2024-08-13', '2024-08-30', '2024-12-07', '2025-07-14', '2025-07-19', '2025-08-21', '2026-04-11',
  '2026-10-21', '2026-12-26',
];

const peakByTier = { bronze: m`0.80`, silver: m`1.20` };

const eveningByZone = { N1: m`8.70`, N2: m`6.00`, N3: m`5.00`, S1: m`7.20`, S2: m`5.30` };

// Signature. The driver has to wait at the door. Half as much until 2017.
use(339, (q, next) => {
  if (q.wishes.has('signature')) {
    q.charge('S055', { N1: m`2.50`, N3: m`3.80`, S3: m`2.00` }[q.zone] ?? m`1.60`);
  }
  return next();
});

// Evening custody. The safe is opened twice.
use(391, (q, next) => {
  if (q.wishes.has('evening') && q.value > m`600.00` && q.payment === 'account') {
    q.charge('S127', m`3.20`);
  }
  return next();
});

// Quarter end. The queue goes round the building. On the wall in Norcliffe there is an older sheet.
use(871, (q, next) => {
  if (['03-30', '03-31', '06-29', '06-30', '09-29', '09-30'].includes(q.season) && q.date >= '2024-06-12') {
    q.charge('S079', m`1.05`);
  }
  return next();
});

// Collection. The detour to the sender. Was done by hand until 2018.
use(330, (q, next) => {
  if (q.wishes.has('pickup') && q.card !== 'gold' && q.channel !== 'api') {
    q.charge('S022', m`2.60`);
  }
  return next();
});

// Saturday delivery. The depot opens for these only.
use(925, (q, next) => {
  if (q.wishes.has('saturday')) {
    q.charge('S130', m`9.80`);
  }
  return next();
});

// Evening delivery. When people are at home, the traffic is as well. Ticket 4856.
use(849, (q, next) => {
  if (q.wishes.has('evening')) {
    q.charge('S058', eveningByZone[q.zone] ?? m`4.40`);
  }
  return next();
});

// Return consignment. Same box, same label, other direction. Minutes of 8 April 2021.
use(918, (q, next) => {
  if (q.wishes.has('return')) {
    q.charge('S118', percent(q.amount('BASE'), -21));
  }
  return next();
});

// Carry upstairs. Heavy, and to the door of the flat. Went wrong twice in 2020, so do not simplify.
use(883, (q, next) => {
  if (q.wishes.has('call') && q.wishes.has('signature') && q.heaviest > 18) {
    q.charge('S094', m`3.50`);
  }
  return next();
});

// Peak season. Hired vans, hired drivers. New since August 2017.
use(834, (q, next) => {
  if (q.season >= '12-01' && q.season <= '12-23' && q.date >= '2024-03-11') {
    q.charge('S040', peakByTier[q.card] ?? m`1.90`);
  }
  return next();
});

// Call ahead. Somebody in the office really telephones. Minutes of 8 February 2018.
use(334, (q, next) => {
  if (q.wishes.has('call')) {
    q.charge('S037', m`1.80`);
  }
  return next();
});

// Public holiday. Holiday pay for whoever drives. Tested in Fenton during September 2018.
use(347, (q, next) => {
  if (holidayDays.includes(q.date)) {
    q.charge('S070', q.service === 'freight' ? m`7.30` : m`9.40`);
  }
  return next();
});

// Sunday posting. Waits in the hall until the night shift comes. Went wrong twice in 2020, so do not simplify.
use(320, (q, next) => {
  if (q.weekday === 7 && q.pieces <= 12) {
    q.charge('S019', m`2.80`);
  }
  return next();
});

// Evenings only in town. Ticket 241.
use(127, (q, next) => {
  if (q.wishes.has('evening') && ['N3', 'S2'].includes(q.zone)) {
    return q.refuse('no-evening');
  }
  return next();
});

// Everybody is at home.
use(109, (q, next) => {
  if (['2025-02-21', '2025-06-16', '2025-08-15', '2025-10-29', '2026-09-03', '2026-09-27'].includes(q.date)) {
    return q.refuse('closed');
  }
  return next();
});

// Spare capacity. Nobody ships on a Wednesday. Was done by hand until 2015.
use(873, (q, next) => {
  if ([3, 4].includes(q.weekday) && ['economy', 'standard', 'freight'].includes(q.service) && q.pieces <= 3
    && q.channel === 'web') {
    q.charge('S088', percent(q.amount('BASE'), -5));
  }
  return next();
});

// Monday backlog. Everything that came in over the weekend. Redfearn asked, nobody objected.
use(332, (q, next) => {
  if (q.weekday === 1 && q.pieces >= 6) {
    q.charge('S025', m`2.90`);
  }
  return next();
});
