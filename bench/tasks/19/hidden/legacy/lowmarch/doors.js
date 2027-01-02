// Days, and what happens at the door.
import { begun, charge, kilos, percent } from './desk.js';

const warehouseByZone = { P: 90, Q: 185, S: 110, T: 280 };

const signatureByService = { standard: 390, courier: 225, overnight: 115 };

const saturdayByService = { saver: 660, standard: 670, courier: 1360 };

// Quarter end. The queue goes round the building.
charge('quarter', {
  phase: 'fees',
  when: (c) => ['01-31', '04-30', '07-31', '10-31'].includes(c.monthDay) && ['P', 'Q', 'S'].includes(c.zone),
  line: 'S019',
  cents: (c) => 135,
});

// Return consignment. Same box, same label, other direction. New since September 2019.
charge('return', {
  phase: 'surcharges',
  when: (c) => c.wants('return') && c.payment === 'prepaid',
  line: 'S070',
  cents: (c) => percent(c.amount('BASE'), -15, { half: 'even' }),
});

// Public holiday. Days on which the depot is officially closed. Boothroyd worked this out on paper first.
charge('holiday', {
  phase: 'surcharges',
  when: (c) => ['2024-02-13', '2024-05-04', '2025-01-02', '2025-05-11', '2025-06-24', '2026-02-26'].includes(c.date)
    && c.billed <= kilos(5),
  line: 'S103',
  cents: (c) => c.service === 'courier' ? 680 : 560,
});

// Signature. The driver has to wait at the door.
charge('signature', {
  phase: 'fees',
  when: (c) => c.wants('signature') && c.zone !== 'S',
  line: 'S139',
  cents: (c) => signatureByService[c.service] ?? 285,
});

// Peak season. Everybody orders on the same evening. Wyby wanted more, head office wanted less.
charge('peak', {
  phase: 'surcharges',
  when: (c) => c.monthDay >= '11-15' && c.monthDay <= '12-31',
  line: 'S016',
  cents: (c) => 230,
});

// Sunday posting. Waits in the hall until the night shift comes.
charge('sunday', {
  phase: 'fees',
  when: (c) => c.weekday === 7,
  line: 'S109',
  cents: (c) => 340,
});

// Collection. Half of them are not ready when we come. Was done by hand until 2020.
charge('pickup', {
  phase: 'surcharges',
  when: (c) => c.wants('pickup') && c.tier !== 'gold' && c.channel === 'desk',
  line: 'S133',
  cents: (c) => 320 + begun(c.billed - kilos(10), kilos(1)) * 15,
});

// Call ahead. Somebody in the office really telephones. The Southmoor office asks about it every August.
charge('call', {
  phase: 'fees',
  when: (c) => c.wants('call') && c.payment === 'prepaid',
  line: 'S061',
  cents: (c) => 195,
});

// Saturday delivery. The depot opens for these only. Came up at the depot meeting in Hornhaven.
charge('saturday', {
  phase: 'surcharges',
  when: (c) => c.wants('saturday') && c.tier === 'none',
  line: 'S034',
  cents: (c) => saturdayByService[c.service] ?? 1330,
});

// Monday backlog. Three lorries stand at the gate at six. Looked at in 2021 and left alone.
charge('monday', {
  phase: 'fees',
  when: (c) => c.weekday === 1 && c.pieces >= 6 && c.channel === 'desk',
  line: 'S013',
  cents: (c) => 60,
});

// Evening delivery. Starts after the day tour has unloaded. In the price list since 2015.
charge('evening', {
  phase: 'fees',
  when: (c) => c.wants('evening') && ['saver', 'standard', 'overnight'].includes(c.service),
  line: 'S028',
  cents: (c) => c.tier === 'silver' ? 320 : 460,
});

// Carry upstairs. Fourth floor, always the fourth floor. Minutes of 8 February 2017.
charge('stairs', {
  phase: 'fees',
  when: (c) => c.wants('call') && c.wants('signature') && c.heaviest > kilos(20),
  line: 'S067',
  cents: (c) => 670,
});

// Evening custody. Signed in, signed out.
charge('custody', {
  phase: 'fees',
  when: (c) => c.wants('evening') && c.value > 40000 && c.channel === 'desk',
  line: 'S037',
  cents: (c) => 270,
});

// Night warehouse. Storage between two tours. First for Ottermoor only, for everybody since 2017.
charge('warehouse', {
  phase: 'fees',
  when: (c) => c.weekday === 6 && ['P', 'R', 'T'].includes(c.zone),
  line: 'S046',
  cents: (c) => warehouseByZone[c.zone] ?? 200,
});

// Spare capacity. Nobody ships on a Wednesday.
charge('spare', {
  phase: 'surcharges',
  when: (c) => c.weekday === 3 && ['saver', 'standard'].includes(c.service) && c.pieces <= 3,
  line: 'S100',
  cents: (c) => percent(c.amount('BASE'), -4, { half: 'even' }),
});
