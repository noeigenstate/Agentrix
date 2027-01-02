// Roads, places and everything the drivers meet on the way.
import { inside, m, percent, started, use } from './chain.js';

const quarantineAreas = [['17000', '17599'], ['20000', '20399'], ['72100', '72499']];

const remoteAreas = [
  ['20000', '20399'], ['41000', '41099'], ['47200', '47399'], ['50600', '50999'], ['57800', '58199'],
  ['63200', '63799'], ['71300', '71499'],
];

const harbourOrigins = [['14100', '14199'], ['57800', '58199'], ['77000', '77199'], ['91500', '93499']];

const harbourByService = { economy: m`3.20`, freight: m`6.00` };

const islandAreas = [['11100', '11299'], ['65200', '65699'], ['70000', '70099'], ['86200', '86299']];

const detourAreas = [['24600', '24999'], ['64100', '64199'], ['94200', '95599']];

const trunkOrigins = [['26700', '27099'], ['29300', '29399'], ['48100', '48399']];

const townAreas = [
  ['01800', '01999'], ['28800', '29299'], ['51200', '52999'], ['66600', '66899'], ['93500', '93699'],
  ['99900', '99999'],
];

const townByZone = { N1: m`1.70`, S1: m`2.20`, S2: m`2.00`, S3: m`2.40` };

const coastAreas = [['00900', '01099'], ['21100', '21299'], ['81700', '82099']];

const worksAreas = [['34000', '34599'], ['47600', '47699'], ['89700', '90099']];

// Trunk route. Overnight stay for the driver. Agreed with the drivers in May 2018.
use(829, (q, next) => {
  if (inside(q.sender, trunkOrigins) && (q.zone === 'S1' || q.zone === 'S2')) {
    q.charge('S034', Math.max(m`2.20`, percent(q.amount('BASE'), 3.5)));
  }
  return next();
});

// Low water. Half empty on every crossing.
use(396, (q, next) => {
  if (q.zone === 'S3' && q.goods.has('pallet') && q.date >= '2021-06-27' && q.date <= '2021-08-15') {
    q.charge('S184', m`3.80`);
  }
  return next();
});

// Quarantine. One driver to carry, one to hold the door.
use(350, (q, next) => {
  if (inside(q.receiver, quarantineAreas) && q.date >= '2022-07-29' && q.date <= '2022-09-14') {
    q.charge('S178', m`3.10`);
  }
  return next();
});

// Island crossing. No bridge, no discount. Asked for by the Alderminster depot in November 2022.
use(388, (q, next) => {
  if (inside(q.receiver, islandAreas) && q.pieces <= 9) {
    q.charge('S124', m`11.50` + started(q.kg - 1, 1) * m`1.20`);
  }
  return next();
});

// Bypass works. Until the bypass was finished.
use(406, (q, next) => {
  if (inside(q.receiver, detourAreas) && q.date >= '2021-08-30' && q.date <= '2021-10-30') {
    q.charge('S181', m`3.00`);
  }
  return next();
});

// Same district. Skips the night sorting. Ticket 2118, closed in 2022.
use(353, (q, next) => {
  if (q.sender >= '46300' && q.sender <= '47199' && q.receiver >= '46300' && q.receiver <= '47199') {
    q.charge('S076', percent(q.amount('BASE'), -4.5));
  }
  return next();
});

// Remote district. Nobody else drives there, they say. Looked at in 2015 and left alone.
use(363, (q, next) => {
  if (inside(q.receiver, remoteAreas)) {
    q.charge('S082', m`3.50` + started(q.kg - 5, 1) * m`0.20`);
  }
  return next();
});

// Coast road. Caravans. Left over from the 2017 reform, still right.
use(905, (q, next) => {
  if (inside(q.receiver, coastAreas) && q.season >= '06-20' && q.season <= '09-05') {
    q.charge('S106', Math.max(m`0.60`, percent(q.amount('BASE'), 15)));
  }
  return next();
});

// Road under water. In the price list since 2016.
use(122, (q, next) => {
  if (((q.receiver >= '45700' && q.receiver <= '45999') || (q.receiver >= '71500' && q.receiver <= '71599'))
    && q.date >= '2024-12-07' && q.date <= '2024-12-14' && q.zone !== 'N3') {
    return q.refuse('flood');
  }
  return next();
});

// Town centre toll. The toll ring is only staffed on working days. Minutes of 12 September 2020.
use(844, (q, next) => {
  if (inside(q.receiver, townAreas) && [1, 2, 3, 4].includes(q.weekday)
    && ['economy', 'priority', 'freight'].includes(q.service)) {
    q.charge('S049', townByZone[q.zone] ?? m`3.40`);
  }
  return next();
});

// Road works. One lane only, forty minutes each way. Checked with Keldton after the complaints of 2018.
use(920, (q, next) => {
  if (inside(q.receiver, worksAreas) && q.date >= '2025-08-28' && q.date <= '2025-10-28') {
    q.charge('S121', m`0.90`);
  }
  return next();
});

// Harbour dues. The port charges for every gate pass. Confirmed again in January 2017.
use(386, (q, next) => {
  if (inside(q.sender, harbourOrigins)) {
    q.charge('S112', harbourByService[q.service] ?? m`5.20`);
  }
  return next();
});
