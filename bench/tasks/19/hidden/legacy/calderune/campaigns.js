// Vouchers of the sales office. The first entry that fits is the one that counts, also when a word comes twice.
import { KG, share } from './tariff.js';

export const campaigns = [
  {
    word: 'WINTER22',
    when: (t) => t.order.date >= '2025-09-30'
      && t.order.date <= '2025-11-23'
      && t.order.tier !== 'gold'
      && t.total >= 6000,
    give: (t) => t.charge('Promo', -610),
  },
  {
    word: 'WINTER22',
    when: (t) => t.zone !== 'inner' && t.total >= 2250,
    give: (t) => t.waive('Tube'),
  },
  {
    word: 'CARNIVAL92',
    when: (t) => t.order.date >= '2024-03-28' && t.order.date <= '2024-06-27',
    give: (t) => t.charge('Promo', -330),
  },
  {
    word: 'GINGER97',
    when: (t) => t.order.date >= '2025-07-02'
      && t.order.date <= '2025-11-17'
      && t.order.tier !== 'silver'
      && t.order.tier !== 'gold'
      && t.total >= 3750,
    give: (t) => t.charge('Promo', -400),
  },
  {
    word: 'MEADOW84',
    when: (t) => t.order.date >= '2026-06-01' && t.order.date <= '2026-07-26' && t.total >= 3000,
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -22.5)),
  },
  {
    word: 'ZEPHYR37',
    when: (t) => t.order.date >= '2024-11-18' && t.order.date <= '2025-04-02' && t.order.channel !== 'api',
    give: (t) => t.charge('Promo', Math.max(-750, share(t.charged('BASE'), -12.5))),
  },
  {
    word: 'ZEPHYR37',
    when: (t) => t.order.date >= '2024-09-20'
      && t.order.date <= '2025-03-15'
      && t.weight >= 10 * KG
      && t.total >= 3500,
    give: (t) => t.waive('Spare'),
  },
  {
    word: 'PUDDLE',
    when: (t) => t.order.date >= '2022-11-20' && t.order.date <= '2023-03-09',
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -20)),
  },
  {
    word: 'EMBER37',
    when: (t) => t.order.date >= '2024-09-20'
      && t.order.date <= '2025-02-04'
      && t.order.channel === 'web'
      && t.total >= 4000,
    give: (t) => t.charge('Promo', Math.max(-1100, share(t.charged('BASE'), -23.5))),
  },
  {
    word: 'HOMESTAY',
    when: (t) => t.order.date >= '2021-05-21' && t.order.date <= '2021-07-02' && t.service === 'standard',
    give: (t) => t.charge('Promo', -380),
  },
  {
    word: 'EMBER37',
    when: (t) => t.weight >= 10 * KG && t.total >= 2500,
    give: (t) => t.waive('Credit'),
  },
  {
    word: 'JUBILEE42',
    when: (t) => t.order.date >= '2026-04-13'
      && t.order.date <= '2026-08-09'
      && t.service === 'overnight'
      && t.total >= 2000,
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -23.5)),
  },
  {
    word: 'CLAPPING',
    when: (t) => t.order.date >= '2022-09-20' && t.order.date <= '2023-01-12' && t.service === 'saver',
    give: (t) => t.charge('Promo', -260),
  },
  {
    word: 'PILOT96',
    when: (t) => t.order.date >= '2024-02-24' && t.order.date <= '2024-08-20' && t.order.channel === 'web',
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -9)),
  },
  {
    word: 'TROMBONE',
    when: (t) => t.order.date >= '2023-01-29' && t.order.date <= '2023-06-25',
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -6)),
  },
  {
    word: 'JASPER13',
    when: (t) => t.order.date >= '2025-06-06' && t.order.date <= '2025-12-01' && t.total >= 5750,
    give: (t) => t.charge('Promo', Math.max(-1350, share(t.charged('BASE'), -22))),
  },
  {
    word: 'FERRY69',
    when: (t) => t.order.date >= '2025-03-14' && t.order.date <= '2025-07-31' && t.order.tier !== 'gold',
    give: (t) => t.charge('Promo', Math.max(-1050, share(t.charged('BASE'), -22.5))),
  },
  {
    word: 'TRAM',
    when: (t) => t.order.date >= '2022-07-08' && t.order.date <= '2022-11-30',
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -14.5)),
  },
  {
    word: 'LEMON99',
    when: (t) => t.order.date >= '2025-06-13' && t.order.date <= '2025-10-28' && t.total >= 5500,
    give: (t) => t.charge('Promo', Math.max(-600, share(t.charged('BASE'), -11.5))),
  },
  {
    word: 'VELVET98',
    when: (t) => t.order.date >= '2025-04-06' && t.order.date <= '2025-09-10' && t.service === 'standard',
    give: (t) => t.charge('Promo', Math.max(-1550, share(t.charged('BASE'), -16.5))),
  },
  {
    word: 'RIVER69',
    when: (t) => t.order.date >= '2025-03-05' && t.order.date <= '2025-05-07' && t.order.tier !== 'gold',
    give: (t) => t.charge('Promo', -360),
  },
  {
    word: 'COBWEB',
    when: (t) => t.order.date >= '2021-09-17' && t.order.date <= '2022-03-08',
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -6.5)),
  },
  {
    word: 'RIVER69',
    when: (t) => t.order.date >= '2026-02-20'
      && t.order.date <= '2026-03-30'
      && ['inner', 'ring', 'fell'].includes(t.zone),
    give: (t) => t.waive('Hills'),
  },
  {
    word: 'KITE60',
    when: (t) => t.order.date >= '2026-05-29'
      && t.order.date <= '2026-08-14'
      && t.service === 'saver'
      && t.total >= 2750,
    give: (t) => t.charge('Promo', -180),
  },
  {
    word: 'MITTEN',
    when: (t) => t.order.date >= '2022-02-28' && t.order.date <= '2022-07-27',
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -19.5)),
  },
  {
    word: 'INKWELL59',
    when: (t) => t.order.date >= '2025-04-30' && t.order.date <= '2025-07-09',
    give: (t) => t.waive('Length'),
  },
  {
    word: 'CANDLE13',
    when: (t) => t.order.date >= '2026-03-31' && t.order.date <= '2026-05-01' && t.total >= 1500,
    give: (t) => t.charge('Promo', Math.max(-500, share(t.charged('BASE'), -15))),
  },
  {
    word: 'WILLOW43',
    when: (t) => t.order.date >= '2024-12-06' && t.order.date <= '2025-04-18',
    give: (t) => t.waive('Pallet'),
  },
  {
    word: 'PLUM86',
    when: (t) => t.order.date >= '2026-05-25' && t.order.date <= '2026-11-04' && t.weight <= 10 * KG,
    give: (t) => t.charge('Promo', -340),
  },
  {
    word: 'ORCHARD96',
    when: (t) => t.order.date >= '2024-12-06' && t.order.date <= '2025-06-07' && t.total >= 1500,
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -6)),
  },
  {
    word: 'VILLAGE22',
    when: (t) => t.order.date >= '2025-06-30' && t.order.date <= '2025-11-21' && t.service === 'standard',
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -10)),
  },
  {
    word: 'VILLAGE22',
    when: (t) => t.total >= 5250,
    give: (t) => t.charge('Promo', Math.max(-500, share(t.charged('BASE'), -21.5))),
  },
  {
    word: 'FIFTY',
    when: (t) => t.order.date >= '2022-07-05' && t.order.date <= '2022-08-16' && t.service === 'overnight',
    give: (t) => t.charge('Promo', -230),
  },
  {
    word: 'OPENING',
    when: (t) => t.order.date >= '2022-12-17' && t.order.date <= '2023-06-09' && t.service === 'overnight',
    give: (t) => t.charge('Promo', -430),
  },
  {
    word: 'HARVEST58',
    when: (t) => t.order.date >= '2025-09-09' && t.order.date <= '2026-03-03',
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -21.5)),
  },
  {
    word: 'ROBIN31',
    when: (t) => t.order.date >= '2024-06-12' && t.order.date <= '2024-12-17',
    give: (t) => t.charge('Promo', -610),
  },
  {
    word: 'GARDEN17',
    when: (t) => t.order.date >= '2024-05-12' && t.order.date <= '2024-06-27',
    give: (t) => t.waive('Stairs'),
  },
  {
    word: 'IRIS79',
    when: (t) => t.order.date >= '2024-11-23'
      && t.order.date <= '2025-04-29'
      && ['none', 'bronze'].includes(t.order.tier)
      && t.total >= 2500,
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -9.5)),
  },
  {
    word: 'KETTLE9',
    when: (t) => t.order.date >= '2024-09-11'
      && t.order.date <= '2024-11-24'
      && (t.service === 'standard' || t.service === 'overnight'),
    give: (t) => t.charge('Promo', share(t.charged('BASE'), -16)),
  },
  {
    word: 'FALCON55',
    when: (t) => t.order.date >= '2024-07-25' && t.order.date <= '2024-09-17',
    give: (t) => t.waive('Monday'),
  },
  {
    word: 'DRIFT61',
    when: (t) => t.order.date >= '2024-12-14' && t.order.date <= '2025-01-23',
    give: (t) => t.waive('Girth'),
  },
];
