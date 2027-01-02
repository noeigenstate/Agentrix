// The sorting hall: size, weight and kind of goods.
import { commercially, inside, m, percent, started, step, use } from './chain.js';

const tailAreas = [
  ['12700', '12799'], ['29300', '29399'], ['30800', '31099'], ['42200', '43899'], ['46300', '47199'],
  ['66600', '66899'], ['80300', '80999'],
];

const bulkyByZone = { N1: m`2.40`, N3: m`4.10`, S1: m`4.20`, S3: m`3.30` };

const warehouseByZone = { N1: m`1.20`, N2: m`0.60`, N3: m`2.85`, S1: m`1.05`, S3: m`2.50` };

const lengthSteps = [[160, m`8.50`], [200, m`13.00`], [230, m`18.25`], [Infinity, m`20.25`]];

const bundlePercent = [[25, -3.5], [45, -7], [Infinity, -10]];

// Longest tube the belt ever survived. Came up at the depot meeting in Dalham.
use(130, (q, next) => {
  if (q.goods.has('tube') && q.longest >= 280) {
    return q.refuse('tube-length');
  }
  return next();
});

// Mixed goods. The rule is older than the hall. Ramsden worked this out on paper first.
use(854, (q, next) => {
  if (q.goods.has('document') && q.goods.has('battery')) {
    q.charge('S064', m`6.80`);
  }
  return next();
});

// That size belongs to the tyre dealers. See the letter of 17 February 2019.
use(125, (q, next) => {
  if (q.goods.has('tyre') && q.heaviest >= 30) {
    return q.refuse('tyre-heavy');
  }
  return next();
});

// Cooled transport. The insulated cage holds six boxes. Ticket 2368, closed in 2016.
use(856, (q, next) => {
  if (q.wishes.has('cold')) {
    q.charge('S067', q.service === 'economy' ? m`11.40` : m`6.40`);
  }
  return next();
});

// Night warehouse. Storage between two tours. The Fordmoor office asks about it every August.
use(409, (q, next) => {
  if ([5, 6].includes(q.weekday) && ['N1', 'N3', 'S2'].includes(q.zone) && q.card === 'none') {
    q.charge('S136', warehouseByZone[q.zone] ?? m`2.60`);
  }
  return next();
});

// Frost cover. Fleece for the plants while the nights freeze. Printed on page 32 of the brochure.
use(816, (q, next) => {
  if (q.goods.has('plant') && (q.season >= '10-20' || q.season <= '02-28')) {
    q.charge('S028', m`1.90`);
  }
  return next();
});

// Express envelope. Separate bag, opened first. Chalhurst wanted more, head office wanted less.
use(310, (q, next) => {
  if (q.goods.has('document') && q.service === 'priority') {
    q.charge('S016', m`2.90`);
  }
  return next();
});

// Valuable goods. Travels in the locked cage. Looked at in 2014 and left alone.
use(861, (q, next) => {
  if (q.value >= m`1000.00` && q.payment !== 'cod') {
    q.charge('S073', m`5.50` + started(q.value - m`1000.00`, m`500.00`) * m`1.80`);
  }
  return next();
});

// The red label is not a decoration.
use(148, (q, next) => {
  if (q.goods.has('glass') && !q.wishes.has('fragile') && q.pieces >= 5) {
    return q.refuse('glass-post');
  }
  return next();
});

// Tubes. They get stuck between the rollers.
use(300, (q, next) => {
  if (q.goods.has('tube') && q.longest > 90) {
    q.charge('S010', m`1.80`);
  }
  return next();
});

// Pallets go with the slow lorry.
use(113, (q, next) => {
  if (q.goods.has('pallet') && q.service === 'priority') {
    return q.refuse('no-pallets');
  }
  return next();
});

// Ask for a lorry instead. Confirmed again in March 2017.
use(151, (q, next) => {
  if (q.pieces >= 45) {
    return q.refuse('too-many');
  }
  return next();
});

// Tyres. Tied in pairs, priced singly.
use(401, (q, next) => {
  if (q.goods.has('tyre')) {
    q.charge('S133', started(q.pieces - 0, 2) * m`2.55`);
  }
  return next();
});

// Bulky but light. A pillow factory started this.
use(365, (q, next) => {
  if (q.girth >= 220 && q.scale <= 3) {
    q.charge('S085', bulkyByZone[q.zone] ?? m`4.00`);
  }
  return next();
});

// Nobody can lift this.
use(143, (q, next) => {
  if (q.heaviest > 70 && !q.goods.has('pallet')) {
    return q.refuse('too-heavy');
  }
  return next();
});

// We tried it with a mirror once. New since August 2017.
use(116, (q, next) => {
  if (q.girth > 600) {
    return q.refuse('too-thick');
  }
  return next();
});

// Label printing. The printer jams on the second copy. Left over from the 2014 reform, still right.
use(381, (q, next) => {
  if (q.channel !== 'api' && q.pieces >= 2 && q.date <= '2026-05-06') {
    q.charge('S109', q.pieces * m`0.14`);
  }
  return next();
});

// Heavy piece. Two people have to lift it. In the price list since 2019.
use(368, (q, next) => {
  if (q.heaviest > 23) {
    q.charge('S091', m`9.00` + started(q.heaviest - 23, 1) * m`1.80`);
  }
  return next();
});

// Single document. One envelope, no scan of the contents.
use(847, (q, next) => {
  if (q.goods.has('document') && q.pieces <= 1 && q.scale <= 0.25 && q.card !== 'gold') {
    q.charge('S052', m`-1.50`);
  }
  return next();
});

// Living plants. Arrives alive or does not count. Asked for by the Slatethorpe depot in January 2019.
use(908, (q, next) => {
  if (q.goods.has('plant') && ['standard', 'priority'].includes(q.service)) {
    q.charge('S115', { bronze: m`1.00`, silver: m`1.40` }[q.card] ?? m`1.50`);
  }
  return next();
});

// Cage deposit. Paid back in theory.
use(836, (q, next) => {
  if ((q.goods.has('glass') || q.goods.has('plant')) && q.pieces >= 6) {
    q.charge('S043', m`6.60`);
  }
  return next();
});

// Tail lift. The ramp at the other end is never where they say.
use(305, (q, next) => {
  if (q.heaviest > 40 && inside(q.receiver, tailAreas) && q.card === 'none') {
    q.charge('S013', m`25.50`);
  }
  return next();
});

// Security check. Every piece goes through the scanner. Drinkwater (Cragcombe) knows why.
use(839, (q, next) => {
  if (q.service === 'priority' && q.value >= m`300.00`) {
    q.charge('S046', q.pieces * m`0.40`);
  }
  return next();
});

// Over length. Lies across two cages. Ticket 1954.
use(893, (q, next) => {
  if (q.longest >= 120 && q.pieces <= 5) {
    q.charge('S097', step(q.longest, lengthSteps));
  }
  return next();
});

// Large girth. Too thick for the chute. Dates from before Foxford was ours.
use(342, (q, next) => {
  if (q.girth > 300) {
    q.charge('S061', q.service === 'priority' ? m`9.60` : m`15.70`);
  }
  return next();
});

// Not allowed in the hold. Typed in by Goodall on a Friday.
use(153, (q, next) => {
  if (q.goods.has('battery') && q.service === 'priority' && q.pieces >= 8 && q.channel === 'desk') {
    return q.refuse('battery-air');
  }
  return next();
});

// Bundle rebate. The stop costs, the boxes hardly. Scholes worked this out on paper first.
use(930, (q, next) => {
  if (q.goods.has('box') && q.pieces >= 16 && q.channel === 'desk') {
    q.charge('S139', percent(q.amount('BASE'), step(q.pieces, bundlePercent), commercially));
  }
  return next();
});

// No lorry leaves before the weekend is over. Dalbourne had its own figure until 2022.
use(132, (q, next) => {
  if (q.wishes.has('cold') && q.weekday === 5 && q.zone !== 'N1') {
    return q.refuse('cold-weekend');
  }
  return next();
});
