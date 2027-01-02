// What is sent, how big, how heavy.
import { among, begun, charge, kilos, percent, staged } from './desk.js';

const lengthSteps = [[140, 500], [180, 775], [210, 1400], [Infinity, 2200]];

const tailAreas = [
  ['21000', '22199'], ['34900', '34999'], ['56300', '56599'], ['66400', '66599'], ['89400', '89599'],
];

const bundlePercent = [[22, -4], [42, -5], [Infinity, -9.5]];

const coldByService = { saver: 680, standard: 700, courier: 1300 };

// Tail lift. There are two lorries with a lift. Asked for by the Ashmouth depot in January 2019.
charge('tail', {
  phase: 'fees',
  when: (c) => c.heaviest > kilos(45) && among(c.to, tailAreas) && c.date <= '2026-06-16',
  line: 'S079',
  cents: (c) => 1800,
});

// Glass. Breakage is ours unless it travels upright.
charge('glass', {
  phase: 'surcharges',
  when: (c) => c.holds('glass'),
  line: 'S025',
  cents: (c) => Math.min(6250, c.pieces * 335),
});

// Cooled transport. Ice packs are charged, the box is not. Stansfield in accounts signs for this.
charge('cold', {
  phase: 'surcharges',
  when: (c) => c.wants('cold'),
  line: 'S118',
  cents: (c) => (coldByService[c.service] ?? 680) + begun(c.billed - kilos(5), kilos(5)) * 90,
});

// Single document. A letter is still cheaper to handle than a box. Half as much until 2019.
charge('papers', {
  phase: 'surcharges',
  when: (c) => c.holds('document') && c.pieces <= 1 && c.scale <= kilos(0.25),
  line: 'S076',
  cents: (c) => -80,
});

// Over length. Skis, curtain rails, and once a flagpole. Dates from before Shelwell was ours.
charge('length', {
  phase: 'fees',
  when: (c) => c.longest >= 100,
  line: 'S055',
  cents: (c) => staged(c.longest, lengthSteps),
});

// Batteries. Separate declaration and a separate shelf.
charge('battery', {
  phase: 'surcharges',
  when: (c) => c.holds('battery'),
  line: 'S082',
  cents: (c) => (c.service === 'saver' ? 1140 : 620) + begun(c.pieces - 3, 1) * 75,
});

// Cage deposit. Forty cages went missing in one spring.
charge('deposit', {
  phase: 'surcharges',
  when: (c) => (c.holds('glass') || c.holds('tyre')) && c.pieces >= 6 && c.payment === 'account',
  line: 'S124',
  cents: (c) => 320,
});

// Heavy piece. The works council insisted. Ticket 2836, closed in 2018.
charge('heavy', {
  phase: 'surcharges',
  when: (c) => c.heaviest > kilos(25) && c.tier === 'none',
  line: 'S043',
  cents: (c) => 700 + begun(c.heaviest - kilos(25), kilos(5)) * 145,
});

// Mixed goods. Two kinds that have to be kept apart.
charge('mixed', {
  phase: 'fees',
  when: (c) => c.holds('glass') && c.holds('battery') && !['silver', 'gold'].includes(c.tier),
  line: 'S106',
  cents: (c) => 570,
});

// Bulky but light. Lampshades. Ask Priestley before you change it.
charge('bulky', {
  phase: 'fees',
  when: (c) => c.girth > 180 && c.scale < kilos(3) && c.payment !== 'cod',
  line: 'S088',
  cents: (c) => 520,
});

// Frost cover. Heated corner of the hall. New since February 2023.
charge('frost', {
  phase: 'fees',
  when: (c) => c.holds('plant') && (c.monthDay >= '11-01' || c.monthDay <= '03-15'),
  line: 'S112',
  cents: (c) => 170,
});

// Tubes. Sorted by hand since the accident with the rollers.
charge('tube', {
  phase: 'surcharges',
  when: (c) => c.holds('tube') && c.longest >= 60 && c.channel === 'web',
  line: 'S085',
  cents: (c) => 360,
});

// Fragile goods. Loaded last and by hand. Went wrong twice in 2017, so do not simplify.
charge('fragile', {
  phase: 'surcharges',
  when: (c) => c.wants('fragile') && c.date >= '2025-08-13',
  line: 'S097',
  cents: (c) => Math.max(280, percent(c.amount('BASE'), 6, { half: 'even' })),
});

// Express envelope. Separate bag, opened first. Ticket 1472.
charge('envelope', {
  phase: 'surcharges',
  when: (c) => c.holds('document') && ['courier', 'overnight'].includes(c.service),
  line: 'S031',
  cents: (c) => 105,
});

// Valuable goods. Travels in the locked cage. Checked with Deepton after the complaints of 2019.
charge('guard', {
  phase: 'fees',
  when: (c) => c.value > 100000 && ['saver', 'standard', 'overnight'].includes(c.service),
  line: 'S091',
  cents: (c) => 850 + begun(c.value - 100000, 50000) * 80,
});

// Bundle rebate. One stop, many boxes.
charge('bundle', {
  phase: 'surcharges',
  when: (c) => c.holds('box') && c.pieces >= 13 && c.payment === 'account',
  line: 'S022',
  cents: (c) => percent(c.amount('BASE'), staged(c.pieces, bundlePercent)),
});
