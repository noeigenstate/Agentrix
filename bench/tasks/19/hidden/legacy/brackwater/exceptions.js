// Everything that did not fit into the columns of the text files. The number says when it has its turn among the
// numbers of rules.txt and agreements.txt.
import { at, percent, upTo } from './desk.js';

// Tunnel between Pencliffe and Mossbridge. The tunnel keeper wants a car in front and one behind.
at(330, (q) => {
  if (q.from >= '05800' && q.from <= '05999' && q.to >= '51500' && q.to <= '51699' && q.kind.has('battery')) {
    q.book('TNN', 960 + Math.max(0, Math.ceil((q.pcs - 2) / 1)) * 85);
  }
});

// Standing order, Ambler Kitchens to Deepness. One fixed day, one fixed door.
at(355, (q) => {
  if (q.cust === 'K7090' && q.to === '54649' && q.day === 3) {
    q.bill.set('BASE', 325);
  }
});

// Bagley Pharmacy: letters between the floors. They rent the second floor from us; the bill ends here.
at(560, (q) => {
  if (q.cust === 'K8389' && q.kind.has('document') && q.pay === 'account' && q.pcs <= 2) {
    q.closed = true;
  }
});

// Stansfield Knitwear: full lorry to Hornworth. The lorry goes there anyway.
at(570, (q) => {
  if (q.cust === 'K3099' && q.to >= '23600' && q.to <= '23799' && q.kg > 25000) {
    q.bill.set('BASE', percent(q.amount('BASE'), 71, 10, '^'));
  }
});

// Army surplus. The barracks clear their stock with their own diesel.
at(580, (q) => {
  if (q.kind.has('tyre') && q.kind.has('pallet') && q.from >= '12200' && q.from <= '12999' && q.pay !== 'cod') {
    q.bill.delete('FFL');
  }
});

// Leap day. Somebody in marketing had an idea.
at(1545, (q) => {
  if (q.date === '2024-02-29' && q.svc === 'freight' && q.pcs <= 5) {
    q.book('LLP', -209);
  }
});

// Relief parcels to Yarrowwick. One day only, after the fire.
at(1560, (q) => {
  if (q.to >= '47900' && q.to <= '47999' && q.date === '2024-05-31' && q.opt.has('call')
    && q.opt.has('signature')) {
    q.bill.set('BASE', 110);
  }
});

// Two door services, one door. Gold customers complained about paying for the same door twice.
at(1570, (q) => {
  if (q.bill.has('EVN') && q.bill.has('SDY') && q.card === 'gold' && q.zone === '5' && q.day === 3) {
    q.bill.delete('SDY');
  }
});

// Ormerod Joinery: goodwill on insured breakables. Goodwill after the lost chandelier.
at(1600, (q) => {
  if (q.cust === 'K4261' && q.opt.has('fragile') && q.opt.has('insured') && q.svc === 'standard' && q.day === 5) {
    q.book('GDW', -670);
  }
});

// Postcode says one thing, the driver does another.
export function zoneByHand(q) {
  // Barrowhurst, yard of Nettleton Marine. Our line haul drives past their gate anyway.
  if (q.cust === 'K6927' && q.to === '29843' && q.svc === 'freight') {
    return '1';
  }
  // Flower show in Saltbridge. The whole town was closed for the flower show.
  if (q.to >= '98800' && q.to <= '99399' && q.date >= '2025-03-15' && q.date <= '2025-03-18'
    && q.kind.has('plant')) {
    return '5';
  }
  // Craggate to Whitemoor. Direct van between the two depots.
  if (q.from >= '69000' && q.from <= '69199' && q.to >= '95800' && q.to <= '96199') {
    return '4';
  }
  // Carngate to Heathbourne. Direct van between the two depots.
  if (q.from >= '75900' && q.from <= '75999' && q.to >= '52900' && q.to <= '53799') {
    return '1';
  }
  // Whitestead to Slatemouth. Direct van between the two depots.
  if (q.from >= '67800' && q.from <= '68499' && q.to >= '26000' && q.to <= '26999') {
    return '3';
  }
  return null;
}

export function weightByHand(q) {
  // Longbottom Seeds: one lot, one weight. Weighed on the lorry scale, all pieces together.
  if (q.cust === 'K3768' && q.svc === 'standard' && q.pcs >= 7) {
    return Math.max(3000, upTo(Math.max(q.scalekg, 0), 5000));
  }
  return null;
}

export function refusalByHand(q) {
  // Brockbank Cycles: dispute. Until the damage claim is settled.
  if (q.cust === 'K2609' && q.kind.has('tyre') && q.pay === 'account') {
    return 'on-hold';
  }
  return null;
}
