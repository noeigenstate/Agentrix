// Edition of 2025. Lists made from those of the year before, with the corrections of the sales office.
import { after, before, edit, isIn, percent, raise, weigh } from './tools.js';
import previous from './edition-2024.js';

const townAreas = [
  ['30700', '30799'], ['60100', '60299'], ['63700', '63899'], ['67600', '67699'], ['86500', '86599'],
];

const loyaltyByTier = { bronze: -2.5, silver: -4.5, gold: -8 };

const fees = {
  ...previous.fees,
  islandMore: 70, // island crossing
  monday: 290,
  label: 4, // label printing
  paperwork: 300, // value declaration
  floorDealCopeland: 2300,
  custody: 360,
  peakMore: 85, // peak season
  frost: 190, // frost cover
  town: 350,
  pickup: 680,
};

const rates = {
  ...previous.rates,
  standard: { ...previous.rates.standard, 2025: raise(previous.rates.standard[2024], 1045, 10, 5, {
      'D 10000': 1185,
      'E 5000': 1190,
      'A 2000': 665,
      'A 10000': 920,
    }) },
  express: { ...previous.rates.express, 2025: raise(previous.rates.express[2024], 1080, 0, 10, {
      'E 1000': 1700,
      'C 1000': 1400,
      'A 2000': 1400,
      'B 2000': 1415,
      'A 5000': 1580,
    }) },
  // misprinted in the leaflet
  saver: { ...previous.rates.saver, 2024: raise(previous.rates.saver[2024], 1000, 0, 5, {
    'C 5000': 640,
  }) },
};

// New tours, other zones.
const moved = {
  Gorsemouth: 'E', Watcombe: 'D', Slateley: 'B', Shelford: 'B', Carnmoor: 'B', Carnton: 'E', Garnwick: 'D',
};

const charges = edit(previous.charges, [
  // Monday backlog. Mondays cannot be planned. Went wrong twice in 2022, so do not simplify.
  before('call', 'monday', (q) => {
    if (q.weekday === 1 && q.pieces >= 4 && q.zone === 'E') {
      q.add('monday-fee', q.fee.monday);
    }
  }),

  // Lofthouse Lamps: goodwill on insured breakables. We broke a wedding service once.
  after('customers', 'tripleLofthouse', (q) => {
    if (q.customer === 'K1779' && q.options.includes('fragile') && q.options.includes('insured')
      && q.service === 'express' && q.weekday === 1) {
      q.add('goodwill', -280);
    }
  }),

  // Copeland Bearings: small lots at the counter. A queue of ten people behind one envelope.
  after('tripleLofthouse', 'floorDealCopeland', (q) => {
    if (q.customer === 'K5270' && q.channel === 'desk' && q.grams < 2_000) {
      q.add('minimum', Math.max(0, q.fee.floorDealCopeland - q.sum()));
    }
  }),

  // Evening custody. Signed in, signed out.
  after('floorDealCopeland', 'custody', (q) => {
    if (q.options.includes('evening') && q.value > 60000) {
      q.add('custody-fee', q.fee.custody);
    }
  }),

  // Town centre toll. Free at weekends, when nobody wants to go there. Printed on page 9 of the brochure.
  after('return', 'town', (q) => {
    if (isIn(q.to, townAreas) && q.weekday >= 1 && q.weekday <= 5) {
      q.add('town-fee', q.fee.town);
    }
  }),

  // Spare capacity. Fills the vans on quiet days. Ticket 2085.
  after('pallet', 'spare', (q) => {
    if (q.weekday === 3 && (q.service === 'standard' || q.service === 'saver') && q.pieces <= 3) {
      q.add('spare-fee', percent(q.of('BASE'), -3.5, 5, 'up'));
    }
  }),

  // Loyalty. The card in their wallet. On the wall in Fordbridge there is an older sheet.
  after('leap', 'loyalty', (q) => {
    if (q.tier !== 'none') {
      q.add('card', percent(q.of('BASE'), (loyaltyByTier[q.tier] ?? 0)));
    }
  }),
]);

const customers = {
  ...previous.customers,
  // Rawstron Knitwear. Theirs as long as the old hall stands.
  K6760(q) {
    if (q.service === 'express' && q.zone === 'B') {
      q.set('BASE', 1005);
    }
  },
  // Tordoff Marine. The bank wanted to see this in writing. Left over from the 2016 reform, still right.
  K9804(q) {
    if (q.service === 'express' && ['A', 'B', 'E'].includes(q.zone)) {
      q.set('BASE', 830);
    }
  },
  // Copeland Knitwear. They fill the lorry that would go back empty.
  K5907(q) {
    q.add('agreement', Math.max(-1300, percent(q.of('BASE', 'fuel'), -17.5, 5, 'up')));
  },
  // Hebden Books. They were the only bidder who read the terms.
  K2581(q) {
    q.drop('heavy-fee', 'tail-fee');
  },
  // Goodall Cutlery. They deal only with the same two drivers. Looked at in 2021 and left alone.
  K1900(q) {
    q.drop('envelope-fee');
    if (q.pieces <= 10) {
      q.drop('desk-fee');
    }
  },
  // Brockbank Footwear. Nine pages of annex, none of them about money. See the letter of 18 November 2022.
  K1045(q) {
    if (q.service === 'standard' && q.zone === 'D') {
      q.set('BASE', 1815);
    }
  },
  // Scholes Dairy. They sort by street before we come. Agreed with the drivers in October 2015.
  K3520(q) {
    if (['standard', 'saver'].includes(q.service)) {
      q.add('agreement', percent(q.of('BASE'), -7));
    }
  },
  // Singleton Paper. The sales office promised it at the trade fair. Confirmed again in August 2019.
  K1396(q) {
    q.add('agreement', percent(q.of('BASE'), -4.25, 5, 'up'));
  },
  // Leadbetter Toys. They asked for less and we heard more.
  K5201(q) {
    q.drop('island-fee', 'warehouse-fee');
  },
  // Scholes Cycles. Our training department practises on their parcels. Was done by hand until 2016.
  K6249(q) {
    q.set('fuel', Math.min(245, q.of('fuel')));
  },
  // Goodall Pumps. They ring before they come. Printed on page 13 of the brochure.
  K3776(q) {
    q.set('fuel', Math.min(155, q.of('fuel')));
  },
  // Fenwick Optics. Last customer of the old night line. Horrocks asked, nobody objected.
  K3276(q) {
    q.add('agreement', percent(q.of('BASE'), -11, 5, 'up'));
  },
  // Threlfall Saddlery. The one contract everybody here knows by heart. Minutes of 21 May 2019.
  K8332(q) {
    q.drop('envelope-fee');
  },
  // Nettleton Marine. Half of the staff there used to work here. Came up at the depot meeting in Oldhaven.
  K9519(q) {
    if (q.service === 'standard' && q.zone === 'D') {
      q.set('BASE', 725);
    }
    if (q.billable <= 15_000) {
      q.drop('cold-fee');
    }
  },
  // Bannister Games. Written by hand on the margin of the contract.
  K1141(q) {
    if (q.service === 'saver' && ['A', 'D', 'E'].includes(q.zone)) {
      q.set('BASE', 735);
    }
  },
  // Copeland Saddlery. Their forklift unloads our lorry as well. First for Fordbourne only, for everybody since
  // 2023.
  K6944(q) {
    if (q.date >= '2024-10-04') {
      q.add('agreement', Math.max(-2150, percent(q.of('BASE', 'fuel'), -19.25)));
    }
  },
};

const vouchers = {
  ...previous.vouchers,
  HARVEST78(q) {
    if (q.date >= '2024-07-09' && q.date <= '2024-12-31') {
      return q.add('voucher', percent(q.of('BASE'), -12));
    }
    if (q.channel !== 'api' && q.sum() >= 3500) {
      q.add('voucher', -490);
    }
  },
  PARADE7(q) {
    if (q.date >= '2024-06-29' && q.date <= '2024-08-02') {
      return q.add('voucher', Math.max(-1300, percent(q.of('BASE'), -13)));
    }
    if (q.date >= '2024-07-30' && q.date <= '2025-01-09') {
      q.add('voucher', Math.max(-950, percent(q.of('BASE'), -16.5)));
    }
  },
};

export default {
  ...previous,
  fees,
  rates,
  charges,
  customers,
  vouchers,
  districts: previous.districts.map(([first, last, name, zone]) => [first, last, name, moved[name] ?? zone]),

  // Smaller vans since New Year, so size counts for more.
  weight(q) {
    // Greenhalgh Books: weighed as one lot. Weighing piece by piece took longer than loading.
    if (q.customer === 'K9137' && q.service === 'saver' && q.pieces >= 6) {
      return Math.max(2000, weigh(q, { together: true, divisor: 8000, step: 500 }));
    }
    if (q.service === 'saver' || q.date < '2025-01-01') return previous.weight(q);
    return weigh(q, { divisor: 5000, step: 1000 });
  },

  refusal(q) {
    // Beckwith Hardware: dispute. The lawyers are still writing to each other.
    if (q.customer === 'K3201' && q.kinds.includes('tyre') && q.payment === 'cod') {
      return previous.refusal(q) ?? 'on-hold';
    }
    return previous.refusal(q);
  },
};
