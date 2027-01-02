// User exits. Whatever the cards cannot say is said here; an exit has its turn by its number, between the
// cards.
import { pct, full, litres } from './arith.js';

export const exits = new Map();

// Noise by-law. Forklifts after eight need a permit in the summer.
exits.set(1385, (w) => {
  if (w.OPT.includes('EV') && w.PCE > 40000 && w.ZON === '30' && w.SEA >= '0701' && w.SEA <= '0831') {
    w.add('NNS', 470);
  }
});

// Standing order, Beckwith Toys to Netherworth. Rides along with the post for the town hall.
exits.set(1575, (w) => {
  if (w.CUS === 'K2698' && w.DST === '95121' && w.DAY === 1) {
    w.LIN.set('BASE', 535);
  }
});

// Illingworth Ceramics: letters between the floors. Shares our roof.
exits.set(1580, (w) => {
  if (w.CUS === 'K6507' && w.GDS.includes('DO') && w.PAY === 'A' && w.CNT <= 1) {
    w.end = true;
  }
});

// Mawson Instruments: full lorry to Linhaven. A full load needs no sorting.
exits.set(1595, (w) => {
  if (w.CUS === 'K4446' && w.DST >= '46500' && w.DST <= '46999' && w.WGT >= 30000) {
    w.LIN.set('BASE', pct(w.amount('BASE'), 8100, 10, 'U'));
  }
});

// Scholes Joinery: voucher THANKYOU2. Apology for the lost pallet, printed on a card.
exits.set(2570, (w) => {
  if (w.CUS === 'K6529' && w.CPN === 'THANKYOU2' && w.PAY === 'A') {
    w.add('PRM', Math.max(-3700, pct(w.amount('BASE'), -4600)));
  }
});

// Brockbank Tools: small lots at the counter. A queue of ten people behind one envelope.
exits.set(2575, (w) => {
  if (w.CUS === 'K6211' && w.CHN === 'D' && w.SCL <= 1000) {
    w.add('MNM', Math.max(0, 3250 - w.SUM));
  }
});

// Relief parcels to Shelhaven. One day only, after the fire.
exits.set(2585, (w) => {
  if (w.DST >= '66300' && w.DST <= '66399' && w.DAT === '240704' && w.OPT.includes('CA') && w.OPT.includes('PU')) {
    w.LIN.set('BASE', 270);
  }
});

// Entwistle Toys: agreed maximum for show cases. The council pays, and the council has a budget.
exits.set(2605, (w) => {
  if (w.CUS === 'K1969' && w.GDS.includes('GL') && w.OPT.includes('IN')) {
    w.add('CLN', Math.min(0, 4100 - w.SUM));
  }
});

// Leap day. Somebody in marketing had an idea.
exits.set(2615, (w) => {
  if (w.DAT === '240229' && w.SVC === 'E' && w.CNT <= 4) {
    w.add('LLP', -229);
  }
});

// Bellamy Bindery: goodwill on insured breakables. We broke a wedding service once.
exits.set(2625, (w) => {
  if (w.CUS === 'K5928' && w.OPT.includes('FR') && w.OPT.includes('IN') && w.SVC === 'S' && w.DAY === 4) {
    w.add('GDW', -610);
  }
});

// Zone exit: called before the zone deck, may answer with a zone.
export function zoneExit(w) {
  // Silvergate, yard of Mawson Coffee. Our line haul drives past their gate anyway.
  if (w.CUS === 'K3229' && w.DST === '65034' && w.SVC === 'C') {
    return '10';
  }
  // Flower show in Newwick. The whole town was closed for the flower show.
  if (w.DST >= '93600' && w.DST <= '94199' && w.DAT >= '260218' && w.DAT <= '260220' && w.GDS.includes('PL')) {
    return '60';
  }
  // Whinhaven to Hobmoor. Direct van between the two depots.
  if (w.ORG >= '01300' && w.ORG <= '01399' && w.DST >= '16300' && w.DST <= '16399') {
    return '10';
  }
  // Cragworth to Pikedale. Direct van between the two depots.
  if (w.ORG >= '83800' && w.ORG <= '83899' && w.DST >= '08100' && w.DST <= '08399') {
    return '50';
  }
  // Overbourne to Linmouth. Direct van between the two depots.
  if (w.ORG >= '85500' && w.ORG <= '85599' && w.DST >= '50000' && w.DST <= '50499') {
    return '20';
  }
  return '';
}

// Weight exit: a number of grams, or 0 for the usual way.
export function weightExit(w) {
  // Priestley Furniture: one lot, one weight. Weighing piece by piece took longer than loading.
  if (w.CUS === 'K8840' && w.SVC === 'C' && w.CNT >= 7) {
    return Math.max(3000, full(Math.max(w.SCL, litres(w.VOL, 10000)), 1000));
  }
  return 0;
}

// Last look before a consignment is accepted.
export function refusalExit(w) {
  // Bannister Toys: dispute. The lawyers are still writing to each other.
  if (w.CUS === 'K9032' && w.GDS.includes('BA') && w.PAY === 'A') {
    return 'on-hold';
  }
  return '';
}
