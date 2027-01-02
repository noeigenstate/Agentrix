// Favours and emergencies. Most of them happen once a year.
import { begun, charge, kilos, percent } from './desk.js';

// Sugden Valves: voucher THANKYOU9. Given out by hand after the mix-up at the depot.
charge('voucher-deal-sugden', {
  phase: 'vouchers',
  after: ['vouchers'],
  when: (c) => c.customer === 'K4713' && c.coupon === 'THANKYOU9' && c.payment === 'account',
  line: 'C02',
  cents: (c) => Math.max(-2600, percent(c.amount('BASE'), -58)),
});

// Noise by-law. Forklifts after eight need a permit in the summer.
charge('heavy-night', {
  phase: 'fees',
  when: (c) => c.wants('evening')
    && c.heaviest > kilos(40)
    && c.zone === 'R'
    && c.monthDay >= '07-01'
    && c.monthDay <= '08-31',
  line: 'S166',
  cents: (c) => 350,
});

// Illingworth Tools: house post. Shares our roof.
charge('staff-illingworth', {
  phase: 'fees', last: true,
  when: (c) => c.customer === 'K3600' && c.holds('document') && c.payment === 'prepaid' && c.pieces <= 1,
  closes: true,
});

// Army surplus. They bring their own diesel, and nobody argues with them.
charge('old-stock', {
  phase: 'terms',
  after: ['terms', 'museum-pickersgill'],
  when: (c) => c.holds('tyre')
    && c.holds('pallet')
    && c.from >= '70000'
    && c.from <= '70899'
    && c.payment !== 'cod',
  strike: ['F01'],
});

// Pickersgill Brewery: agreed maximum for show cases. The council pays, and the council has a budget.
charge('museum-pickersgill', {
  phase: 'terms',
  after: ['terms'],
  when: (c) => c.customer === 'K9903' && c.holds('glass') && c.wants('insured'),
  line: 'X03',
  cents: (c) => Math.min(0, 6200 - c.sum),
});

// Standing order, Sugden Clocks to Blackworth. Same van, same day, same door since the start.
charge('spot-price-sugden', {
  phase: 'fuel',
  after: ['fuel', 'fuel-2'],
  when: (c) => c.customer === 'K6445' && c.to === '41203' && c.weekday === 2,
  instead: 'BASE',
  cents: (c) => 415,
});

// Escort for large sums after dark. The insurer wants two people when it is dark and the sum is large.
charge('rich-cash', {
  phase: 'surcharges',
  when: (c) => c.payment === 'cod'
    && c.value >= 700000
    && c.zone === 'R'
    && c.wants('insured')
    && c.wants('evening'),
  line: 'S172',
  cents: (c) => 3600,
});

// Dinsdale Clocks: full lorry to Ottergate. A full load needs no sorting.
charge('ferry-deal-dinsdale', {
  phase: 'surcharges',
  after: ['bundle', 'coast', 'local', 'return', 'fragile', 'spare'],
  when: (c) => c.customer === 'K5444' && c.to >= '54700' && c.to <= '55299' && c.billed > kilos(25),
  instead: 'BASE',
  cents: (c) => percent(c.amount('BASE'), 67, { to: 10, every: 'up' }),
});

// Tunnel between Norstead and Wyhaven. Batteries need an escort through the tunnel.
charge('danger-route', {
  phase: 'fees',
  when: (c) => c.from >= '85600' && c.from <= '85799' && c.to >= '97400' && c.to <= '97599' && c.holds('battery'),
  line: 'S169',
  cents: (c) => 1960 + begun(c.pieces - 2, 1) * 90,
});
