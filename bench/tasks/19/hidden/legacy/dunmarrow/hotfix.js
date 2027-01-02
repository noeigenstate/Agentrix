// Put in on the telephone, never moved to where it belongs. The number decides when it runs, not this file.
import { m, percent, started, use } from './chain.js';
import { lotOf } from './weights.js';

// Ormerod Tiles: small lots at the counter. They kept bringing single screws.
use(978, (q, next) => {
  if (q.customer === 'K3186' && q.channel === 'desk' && q.scale < 2) {
    q.charge('S172', Math.max(0, m`35.50` - q.sum));
  }
  return next();
});

// Relief parcels to Carnham. One day only, after the fire.
use(811, (q, next) => {
  if (q.receiver >= '74900' && q.receiver <= '75399' && q.date === '2025-07-01' && q.wishes.has('call')
    && q.wishes.has('pickup')) {
    q.put('BASE', m`3.50`);
  }
  return next();
});

// Bellamy Nurseries: agreed maximum for show cases. Fixed in the loan agreement of the exhibition.
use(975, (q, next) => {
  if (q.customer === 'K8139' && q.goods.has('glass') && q.wishes.has('insured')) {
    if (q.sum > m`51.00`) q.charge('S157', m`51.00` - q.sum);
  }
  return next();
});

// Swithenbank Kitchens: goodwill on insured breakables. Goodwill after the lost chandelier.
use(988, (q, next) => {
  if (q.customer === 'K1250' && q.wishes.has('fragile') && q.wishes.has('insured') && q.service === 'freight'
    && q.weekday === 2) {
    q.charge('S175', m`-5.90`);
  }
  return next();
});

// Tunnel between Hobham and Fenmoor. Batteries need an escort through the tunnel.
use(947, (q, next) => {
  if (q.sender >= '11300' && q.sender <= '11899' && q.receiver >= '40100' && q.receiver <= '40599'
    && q.goods.has('battery')) {
    q.charge('S169', m`17.00` + started(q.pieces - 2, 1) * m`1.65`);
  }
  return next();
});

// Goodall Dairy: claim still open. Until the damage claim is settled.
use(155, (q, next) => {
  if (q.customer === 'K1352' && q.goods.has('tyre') && q.payment === 'cod') {
    return q.refuse('on-hold');
  }
  return next();
});

// Crabtree Upholstery: full lorry to Millmoor. A full load needs no sorting.
use(950, (q, next) => {
  if (q.customer === 'K6037' && q.receiver >= '79700' && q.receiver <= '79999' && q.kg >= 20) {
    q.put('BASE', percent(q.amount('BASE'), 52, { to: 10, mode: 'up' }));
  }
  return next();
});

// Hebden Hardware: the Oakthorpe round. One fixed day, one fixed door.
use(942, (q, next) => {
  if (q.customer === 'K6520' && q.receiver === '03638' && q.weekday === 3) {
    q.put('BASE', m`6.20`);
  }
  return next();
});

// Bannister Instruments: house post. They rent the second floor from us; the bill ends here.
use(806, (q, next) => {
  if (q.customer === 'K3009' && q.goods.has('document') && q.payment === 'account' && q.pieces <= 1) {
    return;
  }
  return next();
});

// Army surplus. The barracks clear their stock with their own diesel.
use(814, (q, next) => {
  if (q.goods.has('tyre') && q.goods.has('pallet') && q.sender >= '96900' && q.sender <= '97099'
    && q.payment !== 'cod') {
    q.put('S145', 0);
  }
  return next();
});

// Dunworth, yard of Womersley Furniture. Their own depot stands beside ours.
use(16, (q, next) => {
  if (q.customer === 'K7899' && q.receiver === '71317' && q.service === 'priority') {
    q.zone = 'N1';
  }
  return next();
});

// Flower show in Sandthorpe. Roads closed for the flower show, everything went round by the far side.
use(15, (q, next) => {
  if (q.receiver >= '65900' && q.receiver <= '66599' && q.date >= '2026-07-03' && q.date <= '2026-07-05'
    && q.goods.has('plant')) {
    q.zone = 'S3';
  }
  return next();
});

// Holroyd Bearings: weighed as one lot. They deliver on a single pallet, so it goes over the big scale once.
use(41, (q, next) => {
  if (q.customer === 'K3910' && q.service === 'freight' && q.pieces >= 5) {
    q.kg = Math.max(2, lotOf(q, 10000, 1));
  }
  return next();
});
