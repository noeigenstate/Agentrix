// Vouchers. The first entry that fits is used and no other.
import { charge, kilos, percent } from './desk.js';

const VOUCHERS = [
  {
    word: 'OLIVE',
    when: (c) => c.date >= '2025-06-03' && c.date <= '2025-09-22' && c.sum >= 3000,
    off: (c) => Math.max(-1000, percent(c.amount('BASE'), -20.5)),
  },
  {
    word: 'OLIVE',
    when: (c) => c.date >= '2024-06-26' && c.date <= '2024-07-20' && c.sum >= 2500,
    off: (c) => -560,
  },
  {
    word: 'CLAPPING',
    when: (c) => c.date >= '2021-06-27' && c.date <= '2021-07-30' && c.service === 'standard',
    off: (c) => -470,
  },
  {
    word: 'HOMESTAY',
    when: (c) => c.date >= '2022-03-04' && c.date <= '2022-08-04',
    off: (c) => percent(c.amount('BASE'), -11.5),
  },
  {
    word: 'HARVEST',
    when: (c) => c.date >= '2024-12-25'
      && c.date <= '2025-06-02'
      && ['P', 'R', 'T'].includes(c.zone)
      && c.sum >= 5250,
    off: (c) => percent(c.amount('BASE'), -22.5),
  },
  {
    word: 'YARN',
    when: (c) => c.date >= '2024-02-01' && c.date <= '2024-05-28' && c.sum >= 4500,
    off: (c) => Math.max(-1800, percent(c.amount('BASE'), -7)),
  },
  {
    word: 'EMBER',
    when: (c) => c.date >= '2024-02-09' && c.date <= '2024-04-18' && c.zone === 'T',
    off: (c) => -240,
  },
  {
    word: 'EMBER',
    when: (c) => c.date >= '2025-11-01' && c.date <= '2026-03-13' && c.billed <= kilos(3),
    off: (c) => -190,
  },
  {
    word: 'PUDDLE',
    when: (c) => c.date >= '2021-04-20' && c.date <= '2021-09-20',
    off: (c) => percent(c.amount('BASE'), -6.5),
  },
  {
    word: 'GINGER',
    when: (c) => c.date >= '2024-01-26' && c.date <= '2024-05-21' && c.channel === 'web' && c.sum >= 2000,
    off: (c) => percent(c.amount('BASE'), -5.5),
  },
  {
    word: 'SUNDAY',
    when: (c) => c.date >= '2024-05-28'
      && c.date <= '2024-07-05'
      && ['none', 'bronze'].includes(c.tier)
      && c.sum >= 2250,
    off: (c) => -300,
  },
  {
    word: 'OPENING',
    when: (c) => c.date >= '2022-11-27' && c.date <= '2023-02-20',
    off: (c) => percent(c.amount('BASE'), -13),
  },
  {
    word: 'QUILL',
    when: (c) => c.date >= '2026-02-09' && c.date <= '2026-03-27' && c.billed <= kilos(3),
    off: (c) => -560,
  },
  {
    word: 'JUBILEE',
    when: (c) => c.date >= '2026-06-11' && c.date <= '2026-11-08' && c.zone === 'Q',
    off: (c) => percent(c.amount('BASE'), -20),
  },
  {
    word: 'RIBBON',
    when: (c) => c.date >= '2025-07-05'
      && c.date <= '2025-10-24'
      && ['saver', 'standard', 'courier'].includes(c.service)
      && c.sum >= 2500,
    off: (c) => -590,
  },
  {
    word: 'RIBBON',
    when: (c) => c.sum >= 2250,
    strike: ['S082'],
  },
  {
    word: 'FIFTY',
    when: (c) => c.date >= '2022-09-12' && c.date <= '2023-01-03' && c.service === 'standard',
    off: (c) => -190,
  },
  {
    word: 'BREEZE',
    when: (c) => c.date >= '2025-01-28' && c.date <= '2025-07-14' && c.sum >= 1500,
    off: (c) => Math.max(-1750, percent(c.amount('BASE'), -17.5)),
  },
  {
    word: 'BREEZE',
    when: (c) => c.date >= '2024-01-26' && c.date <= '2024-05-10' && c.zone !== 'R' && c.sum >= 5750,
    off: (c) => -470,
  },
  {
    word: 'UMBRA',
    when: (c) => c.date >= '2024-02-01' && c.date <= '2024-08-08',
    off: (c) => Math.max(-1650, percent(c.amount('BASE'), -21.5)),
  },
  {
    word: 'COBWEB',
    when: (c) => c.date >= '2022-12-30' && c.date <= '2023-04-21' && c.service === 'courier',
    off: (c) => -490,
  },
  {
    word: 'BALLOON',
    when: (c) => c.date >= '2021-12-03' && c.date <= '2022-01-20' && c.service === 'standard',
    off: (c) => -300,
  },
  {
    word: 'JASPER',
    when: (c) => c.date >= '2026-03-16' && c.date <= '2026-08-05' && c.channel === 'web',
    off: (c) => Math.max(-700, percent(c.amount('BASE'), -18)),
  },
  {
    word: 'ROBIN',
    when: (c) => c.date >= '2024-12-09' && c.date <= '2025-06-09',
    off: (c) => -470,
  },
  {
    word: 'PLUM',
    when: (c) => c.date >= '2024-06-21' && c.date <= '2024-08-18',
    strike: ['S109'],
  },
  {
    word: 'VELVET',
    when: (c) => c.date >= '2024-05-04' && c.date <= '2024-08-06' && ['none', 'bronze'].includes(c.tier),
    strike: ['S061'],
  },
  {
    word: 'TROMBONE',
    when: (c) => c.date >= '2023-02-16' && c.date <= '2023-03-11',
    off: (c) => percent(c.amount('BASE'), -20),
  },
  {
    word: 'MEADOW',
    when: (c) => c.date >= '2026-06-18' && c.date <= '2026-08-27' && c.billed <= kilos(15) && c.sum >= 4250,
    off: (c) => -440,
  },
  {
    word: 'MITTEN',
    when: (c) => c.date >= '2021-12-29' && c.date <= '2022-05-18',
    off: (c) => percent(c.amount('BASE'), -14.5),
  },
  {
    word: 'THISTLE',
    when: (c) => c.date >= '2024-05-24' && c.date <= '2024-07-23' && c.sum >= 5750,
    off: (c) => -160,
  },
  {
    word: 'RIVER',
    when: (c) => c.date >= '2025-11-25' && c.date <= '2026-03-08' && c.sum >= 2500,
    off: (c) => -460,
  },
  {
    word: 'LANTERN',
    when: (c) => c.date >= '2025-04-02' && c.date <= '2025-09-18' && c.zone === 'P',
    strike: ['S019'],
  },
  {
    word: 'ACORN',
    when: (c) => c.date >= '2024-08-02' && c.date <= '2024-10-21' && c.channel !== 'api' && c.sum >= 3750,
    strike: ['S058'],
  },
  {
    word: 'TEACUP',
    when: (c) => c.date >= '2025-12-20' && c.date <= '2026-06-05' && !['silver', 'gold'].includes(c.tier),
    off: (c) => Math.max(-1200, percent(c.amount('BASE'), -15)),
  },
  {
    word: 'ANCHOR',
    when: (c) => c.date >= '2024-12-12' && c.date <= '2025-05-21',
    strike: ['S112'],
  },
  {
    word: 'MARKET',
    when: (c) => c.date >= '2024-09-21' && c.date <= '2025-02-07' && c.sum >= 2500,
    off: (c) => percent(c.amount('BASE'), -6),
  },
  {
    word: 'RADISH',
    when: (c) => c.date >= '2025-04-23' && c.date <= '2025-09-23' && c.tier !== 'gold',
    off: (c) => Math.max(-1600, percent(c.amount('BASE'), -6)),
  },
];

charge('vouchers', {
  phase: 'vouchers',
  does(c) {
    const found = VOUCHERS.find(({ word, when }) => word === c.coupon && (!when || when(c)));
    if (found?.strike) c.strike(...found.strike);
    if (found?.off) c.add('C02', found.off(c));
  },
});
