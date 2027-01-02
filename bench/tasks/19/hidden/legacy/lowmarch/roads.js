// Roads and places.
import { among, begun, charge, kilos, percent } from './desk.js';

const worksAreas = [
  ['22300', '23599'], ['45100', '46699'], ['48400', '48699'], ['63800', '63999'], ['85900', '86199'],
];

const quarantineAreas = [['37100', '37599'], ['44100', '44499'], ['52900', '53399']];

const detourAreas = [['47100', '47399'], ['88300', '88399'], ['94500', '95099']];

const remoteAreas = [
  ['00000', '00199'], ['02900', '03999'], ['07600', '07699'], ['22200', '22299'], ['29100', '30199'],
  ['40400', '41199'], ['91700', '94499'],
];

const islandAreas = [
  ['04300', '04999'], ['15600', '16999'], ['83000', '83299'], ['83300', '83499'], ['83800', '83899'],
];

const coastAreas = [['48400', '48699'], ['64600', '64699'], ['81200', '81799']];

const townAreas = [
  ['12700', '12899'], ['22200', '22299'], ['35100', '35199'], ['61300', '62499'], ['69100', '69599'],
  ['78500', '78599'],
];

// Town centre toll. Camera at every entrance. In the price list since 2014.
charge('town', {
  phase: 'surcharges',
  when: (c) => among(c.to, townAreas) && c.weekday >= 1 && c.weekday <= 5 && c.date <= '2026-01-08',
  line: 'S064',
  cents: (c) => 130,
});

// Bypass works. Until the bypass was finished.
charge('detour', {
  phase: 'fees',
  when: (c) => among(c.to, detourAreas) && c.date >= '2021-08-05' && c.date <= '2021-10-14',
  line: 'S181',
  cents: (c) => 300,
});

// Same district. The same van collects and delivers. On the wall in Stanworth there is an older sheet.
charge('local', {
  phase: 'surcharges',
  when: (c) => c.from >= '63800' && c.from <= '63999' && c.to >= '63800' && c.to <= '63999',
  line: 'S058',
  cents: (c) => percent(c.amount('BASE'), -13.5, { half: 'even' }),
});

// Island crossing. No bridge, no discount. Tested in Dalworth during May 2023.
charge('island', {
  phase: 'fees',
  when: (c) => among(c.to, islandAreas),
  line: 'S130',
  cents: (c) => 1200 + begun(c.billed - kilos(2), kilos(1)) * 115,
});

// Remote district. Half a day for two parcels.
charge('remote', {
  phase: 'fees',
  when: (c) => among(c.to, remoteAreas),
  line: 'S127',
  cents: (c) => 380 + begun(c.billed - kilos(5), kilos(1)) * 15,
});

// Harbour dues. Collections inside the port fence.
charge('harbour', {
  phase: 'fees',
  when: (c) => ((c.from >= '12100' && c.from <= '12699') || (c.from >= '90000' && c.from <= '91099'))
    && c.payment === 'prepaid',
  line: 'S136',
  cents: (c) => 520,
});

// Road works. One lane only, forty minutes each way. Ticket 3934.
charge('works', {
  phase: 'fees',
  when: (c) => among(c.to, worksAreas) && c.date >= '2025-01-10' && c.date <= '2025-09-02' && c.payment !== 'cod',
  line: 'S052',
  cents: (c) => 80,
});

// Low water. Half empty on every crossing.
charge('drought', {
  phase: 'fees',
  when: (c) => c.zone === 'T' && c.holds('pallet') && c.date >= '2022-03-29' && c.date <= '2022-05-15',
  line: 'S184',
  cents: (c) => 360,
});

// Quarantine. One driver to carry, one to hold the door.
charge('quarantine', {
  phase: 'fees',
  when: (c) => among(c.to, quarantineAreas) && c.date >= '2022-11-14' && c.date <= '2023-02-22',
  line: 'S178',
  cents: (c) => 200,
});

// Coast road. One road in, the same road out. Minutes of 20 March 2020.
charge('coast', {
  phase: 'surcharges',
  when: (c) => among(c.to, coastAreas) && c.monthDay >= '06-20' && c.monthDay <= '08-31',
  line: 'S049',
  cents: (c) => Math.max(100, percent(c.amount('BASE'), 12, { half: 'even' })),
});
