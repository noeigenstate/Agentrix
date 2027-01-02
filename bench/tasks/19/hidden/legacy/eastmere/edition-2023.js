// Edition of 2023: what the depots had collected during the first year.
import { after, before, begun, edit, graded, instead, isIn, percent } from './tools.js';
import previous from './edition-2022.js';

const islandAreas = [
  ['10900', '11399'], ['27500', '27799'], ['50800', '51499'], ['90900', '92699'], ['97200', '97499'],
];

const lengthSteps = [[160, 825], [200, 1400], [230, 1600], [Infinity, 2375]];

const bulkyByZone = { B: 410, C: 420, D: 230, E: 580 };

const remoteAreas = [
  ['08500', '08599'], ['10000', '10899'], ['14800', '15999'], ['21800', '21999'], ['23500', '23699'],
  ['52700', '52799'], ['60300', '60499'], ['62400', '62599'], ['74600', '74699'],
];

const remoteByZone = { B: 760, C: 530, D: 630, E: 320 };

const fees = {
  ...previous.fees,
  stairs: 580,
  heat: 500,
  island: 1325,
  islandMore: 60,
  label: 5,
  paperwork: 240,
  peakMore: 70,
  saturday: 485,
  saturdayMore: 75,
  bridgeMore: 20, // bridge closure
  pickup: 585,
  girth: 2300,
  tube: 265,
  minimum: 1090, // minimum charge
};

// New tours, other zones.
const moved = {
  Kirkness: 'B', Flintley: 'D', Caldbourne: 'E', Caldmoor: 'E', Swandale: 'D', Overcombe: 'A',
};

const charges = edit(previous.charges, [
  // Carry upstairs. Heavy, and to the door of the flat.
  before('quarantine', 'stairs', (q) => {
    if (q.options.includes('call') && q.options.includes('signature') && q.heaviest > 15_000) {
      q.add('stairs-fee', q.fee.stairs);
    }
  }),

  // Summer cooling. Nobody thought of summer when the fee was set.
  before('envelope', 'heat', (q) => {
    if (q.options.includes('cold') && q.monthDay >= '05-20' && q.monthDay <= '09-10') {
      q.add('heat-fee', q.fee.heat);
    }
  }),

  // Island crossing. No bridge, no discount. Came up at the depot meeting in Flinthaven.
  after('heavy', 'island', (q) => {
    if (isIn(q.to, islandAreas)) {
      q.add('island-fee', q.fee.island + begun(q.billable - 2_000, 1_000) * q.fee.islandMore);
    }
  }),

  // Over length. Skis, curtain rails, and once a flagpole. Ticket 2904.
  after('drought', 'length', (q) => {
    if (q.longest > 120 && (q.service === 'standard' || q.service === 'saver')) {
      q.add('length-fee', graded(q.longest, lengthSteps));
    }
  }),

  // Label printing. They send a list, we make labels. Was done by hand until 2018.
  after('desk', 'label', (q) => {
    if (q.channel !== 'api' && q.pieces >= 2 && q.date <= '2026-06-27') {
      q.add('label-fee', q.pieces * q.fee.label);
    }
  }),

  // Bulky but light. Lampshades. Ask Eastwood before you change it.
  instead('bulky', (q) => {
    if (q.girth > 220 && q.grams <= 5_000 && ['standard', 'saver'].includes(q.service)) {
      q.add('bulky-fee', bulkyByZone[q.zone] ?? 510);
    }
  }),

  // Value declaration. Above this the office fills in a form.
  instead('paperwork', (q) => {
    if (q.value > 75000 && q.payment !== 'account' && q.service === 'saver') {
      q.add('paperwork-fee', q.fee.paperwork);
    }
  }),

  // Jessop Dental Supplies: letters between the floors. They rent the second floor from us; the bill ends here.
  after('paperwork', 'staffJessop', (q) => {
    if (q.customer === 'K6146' && q.kinds.includes('document') && q.payment === 'prepaid' && q.pieces <= 2) {
      return 'done';
    }
  }),

  // Saturday delivery. Two drivers volunteered, the others are paid. Bellamy worked this out on paper first.
  instead('saturday', (q) => {
    if (q.options.includes('saturday')) {
      q.add('saturday-fee', q.fee.saturday + begun(q.billable - 5_000, 1_000) * q.fee.saturdayMore);
    }
  }),

  // Collection. Free only for the best customers.
  before('remote', 'pickup', (q) => {
    if (q.options.includes('pickup') && q.tier !== 'gold' && q.billable <= 15_000) {
      q.add('pickup-fee', q.fee.pickup);
    }
  }),

  // Remote district. Places the line haul does not reach. Half as much until 2018.
  instead('remote', (q) => {
    if (isIn(q.to, remoteAreas) && q.tier === 'none') {
      q.add('remote-fee', remoteByZone[q.zone] ?? 730);
    }
  }),

  // Large girth. The cage takes one of these instead of nine boxes.
  before('trunk', 'girth', (q) => {
    if (q.girth > 300) {
      q.add('girth-fee', q.fee.girth);
    }
  }),

  // Tubes. The sorter takes them for two parcels.
  instead('tube', (q) => {
    if (q.kinds.includes('tube') && q.longest >= 90 && ['standard', 'express'].includes(q.service)) {
      q.add('tube-fee', q.fee.tube);
    }
  }),

  // Sunday posting. Waits in the hall until the night shift comes. Dates from before Gorseley was ours.
  before('fragile', 'sunday', (q) => {
    if (q.weekday === 7) {
      q.add('sunday-fee', { A: 100, B: 200, E: 110 }[q.zone] ?? 90);
    }
  }),
]);

const customers = {
  ...previous.customers,
  // Duckett Dental Supplies. They would rather pay less than get a present at the end of the year.
  K8328(q) {
    if (q.date <= '2025-09-14') {
      q.add('agreement', percent(q.of('BASE', 'stairs-fee'), -5.75, 5, 'up'));
    }
    q.drop('heavy-fee');
  },
  // Sugden Dental Supplies. The director plays cards with ours. Eastwood (Foxwell) knows why.
  K1617(q) {
    if (q.pieces >= 5) {
      q.add('agreement', Math.max(-850, (q.pieces - 4) * -75));
    }
  },
  // Metcalfe Tiles. They send a list on Friday and it is always right. Came up at the depot meeting in
  // Brentstead.
  K1018(q) {
    q.drop('call-fee');
  },
  // Ramsden Joinery. Paid in advance for a whole year once. In the price list since 2021.
  K8847(q) {
    q.add('agreement', percent(q.of('BASE'), -22, 5, 'up'));
  },
  // Fenwick Tiles. The discount was theirs before we had a tariff.
  K4918(q) {
    q.add('agreement', percent(q.of('BASE', 'fuel'), -20));
  },
  // Oldroyd Seeds. They are better at forms than we are.
  K8078(q) {
    if (q.service === 'express' && q.zone === 'A') {
      q.set('BASE', 1020);
    }
  },
  // Lofthouse Lamps. They let us park there on Sundays.
  K1779(q) {
    if (['standard', 'saver'].includes(q.service)) {
      q.add('agreement', percent(q.of('BASE'), -24));
    }
  },
  // Stansfield Orchards. This survived two changes of owner.
  K6727(q) {
    if (q.service === 'standard' && ['A', 'C', 'E'].includes(q.zone)) {
      q.set('BASE', 905);
    }
    q.drop('bulky-fee');
  },
  // Ambler Saddlery. Counted among the founding customers.
  K9071(q) {
    q.add('agreement', percent(q.of('BASE'), -6));
  },
  // Barraclough Coffee. They know the price list better than we do.
  K4695(q) {
    q.add('agreement', percent(q.of('BASE', 'fuel'), -17.5));
  },
  // Askew Marine. Old terms, never cancelled.
  K8565(q) {
    q.add('agreement', percent(q.of('BASE', 'fuel'), -26, 5, 'up'));
    q.drop('mixed-fee');
  },
  // Aldous Cycles. Signed after the tender of the previous autumn.
  K6870(q) {
    q.add('agreement', percent(q.of('BASE', 'heat-fee'), -20.5));
  },
  // Duckett Books. Their goods are heavy and their patience is short.
  K1666(q) {
    q.drop('coast-fee', 'plant-fee');
  },
  // Fothergill Instruments. They want the invoice split, never the price.
  K5489(q) {
    if (q.channel === 'desk') {
      q.add('agreement', percent(q.of('BASE'), -5));
    }
  },
  // Bellamy Dairy. Agreed after two damaged consignments. Ask Dinsdale before you change it.
  K9549(q) {
    if (q.pieces >= 3) {
      q.add('agreement', Math.max(-800, (q.pieces - 2) * -95));
    }
  },
};

const vouchers = {
  ...previous.vouchers,
  ANCHOR91(q) {
    if (q.date >= '2025-09-28' && q.date <= '2025-12-07' && q.billable >= 15_000) {
      q.add('voucher', Math.max(-1000, percent(q.of('BASE'), -9)));
    }
  },
  HOLLY90(q) {
    if (q.date >= '2024-06-04' && q.date <= '2024-11-21') {
      return q.add('voucher', Math.max(-950, percent(q.of('BASE'), -24)));
    }
    if (q.billable >= 3_000) {
      q.add('voucher', -610);
    }
  },
  BREEZE58(q) {
    if (q.date >= '2025-08-14' && q.date <= '2025-09-12' && ['standard', 'saver'].includes(q.service)) {
      q.drop('fragile-fee');
    }
  },
  THISTLE56(q) {
    if (q.date >= '2025-08-15' && q.date <= '2025-09-17' && q.service === 'saver') {
      return q.add('voucher', percent(q.of('BASE'), -8.5));
    }
    if (q.date >= '2025-05-09' && q.date <= '2025-10-21' && q.zone === 'C') {
      q.add('voucher', Math.max(-1150, percent(q.of('BASE'), -12.5)));
    }
  },
};

export default {
  ...previous,
  fees,
  charges,
  customers,
  vouchers,
  districts: previous.districts.map(([first, last, name, zone]) => [first, last, name, moved[name] ?? zone]),

  refusal(q) {
    const known = previous.refusal(q);
    if (known) return known;
    // Who would pay whom?
    if (q.options.includes('return') && q.payment === 'cod' && ['C', 'D', 'E'].includes(q.zone)) {
      return 'return-cod';
    }
    // Anything longer went under the belt, not over it.
    if (q.kinds.includes('tube') && q.longest > 280) {
      return 'tube-length';
    }
    // The night shift is off on Fridays.
    if (q.options.includes('cold') && q.weekday === 6) {
      return 'cold-weekend';
    }
    // Nobody at the gate.
    if (((q.from >= '61400' && q.from <= '61899') || (q.from >= '77600' && q.from <= '78599'))
      && q.date >= '2026-05-01' && q.date <= '2026-05-05' && q.zone !== 'A') {
      return 'strike';
    }
    // Sticks out on both sides.
    if (q.longest > 200 && !q.kinds.includes('tube')) {
      return 'too-long';
    }
    // The nursery stopped asking.
    if (q.kinds.includes('plant') && q.monthDay <= '02-10' && (q.service === 'standard' || q.service === 'saver')) {
      return 'plant-frost';
    }
    // Broken twice, paid twice.
    if (q.kinds.includes('glass') && !q.options.includes('fragile') && q.pieces >= 6) {
      return 'glass-post';
    }
    // No evening tour out there.
    if (q.options.includes('evening') && (q.zone === 'A' || q.zone === 'B') && q.service === 'standard') {
      return 'no-evening';
    }
    return null;
  },

  zoneOf(q) {
    // Crabtree Optics: own depot in Garnwick. Our line haul drives past their gate anyway.
    if (q.customer === 'K3743' && q.to === '60135' && q.service === 'saver') {
      return 'A';
    }
    // Flower show in Oakley. Roads closed for the flower show, everything went round by the far side.
    if (q.to >= '38300' && q.to <= '38899' && q.date >= '2026-01-08' && q.date <= '2026-01-10'
      && q.kinds.includes('plant')) {
      return 'E';
    }
    // Whinshaw to Whinstoke. Never touches the hub.
    if (q.from >= '89200' && q.from <= '89299' && q.to >= '26200' && q.to <= '26599') {
      return 'D';
    }
    // Honeyby to Ravenbridge. Never touches the hub.
    if (q.from >= '97500' && q.from <= '98199' && q.to >= '90000' && q.to <= '90199') {
      return 'D';
    }
    // Brockmoor to Swanhaven. Never touches the hub.
    if (q.from >= '76900' && q.from <= '77599' && q.to >= '25700' && q.to <= '26099') {
      return 'D';
    }
    return previous.zoneOf(q);
  },
};
