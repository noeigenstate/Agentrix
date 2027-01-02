// Edition of 2024. New price lists; everything else only where a line below says so.
import { after, before, begun, edit, instead, percent, weigh } from './tools.js';
import previous from './edition-2023.js';

const fees = {
  ...previous.fees,
  cold: 955,
  coldMore: 80,
  heat: 545,
  island: 1500, // island crossing
  islandMore: 65,
  mixed: 295,
  paperwork: 265,
  spotPriceWiddop: 870,
  peakMore: 75,
  saturday: 525,
  bridge: 180,
  tube: 290, // tubes
  pallet: 795,
  richCash: 1650,
  ceiling: 3320,
};

const rates = {
  ...previous.rates,
  standard: { ...previous.rates.standard, 2024: {
    upTo: [1000, 2000, 3000, 5000, 10000, 15000, 20000, 30000],
    zones: {
      A: [515, 575, 690, 745, 850, 915, 1090, 1250],
      B: [605, 660, 725, 850, 970, 1070, 1260, 1385],
      C: [700, 800, 900, 970, 1035, 1165, 1365, 1590],
      D: [780, 865, 940, 1060, 1190, 1300, 1425, 1595],
      E: [840, 905, 1005, 1085, 1245, 1425, 1645, 1885],
    },
    beyond: { step: 1000, A: 25, B: 60, C: 40, D: 75, E: 80 },
  } },
  express: { ...previous.rates.express, 2024: {
    upTo: [1000, 2000, 5000, 10000, 20000, 30000],
    zones: {
      A: [1095, 1290, 1480, 1685, 1995, 2300],
      B: [1215, 1350, 1545, 1755, 2055, 2165],
      C: [1325, 1440, 1550, 1810, 2025, 2375],
      D: [1490, 1685, 1840, 2030, 2295, 2605],
      E: [1620, 1780, 2030, 2165, 2325, 2440],
    },
    beyond: { step: 1000, A: 90, B: 70, C: 75, D: 75, E: 125 },
  } },
  saver: { ...previous.rates.saver, 2024: {
    upTo: [2000, 5000, 10000, 20000],
    zones: {
      A: [380, 430, 470, 570],
      B: [420, 480, 535, 635],
      C: [510, 575, 635, 675],
      D: [545, 600, 645, 725],
      E: [615, 700, 775, 900],
    },
    beyond: { step: 2000, A: 15, B: 45, C: 50, D: 60, E: 60 },
  } },
};

// New tours, other zones.
const moved = {
  Redminster: 'E', Ottercombe: 'E', Oakstoke: 'C', Hartton: 'B', Meremouth: 'A', Alderfield: 'A',
};

const charges = edit(previous.charges, [
  // Cooled transport. Ice packs are charged, the box is not. Ticket 1152, closed in 2014.
  before('stairs', 'cold', (q) => {
    if (q.options.includes('cold')) {
      q.add('cold-fee', q.fee.cold + begun(q.billable - 5_000, 5_000) * q.fee.coldMore);
    }
  }),

  // Standing order, Widdop Dental Supplies to Yarrowley. Same van, same day, same door since the start.
  after('paperwork', 'spotPriceWiddop', (q) => {
    if (q.customer === 'K8015' && q.to === '19472' && q.weekday === 2) {
      q.set('BASE', q.fee.spotPriceWiddop);
    }
  }),

  // Evening delivery. When people are at home, the traffic is as well. First for Shelfield only, for everybody
  // since 2018.
  after('customers', 'evening', (q) => {
    if (q.options.includes('evening')) {
      q.add('evening-fee', q.service === 'standard' ? 710 : 480);
    }
  }),

  // Same district. The same van collects and delivers. Asked for by the Hobbridge depot in August 2014.
  before('sunday', 'local', (q) => {
    if (((q.from >= '27800' && q.from <= '28299') || (q.from >= '76800' && q.from <= '76899'))
      && ((q.to >= '27800' && q.to <= '28299') || (q.to >= '76800' && q.to <= '76899'))) {
      q.add('local-fee', percent(q.of('BASE'), -7, 5, 'up'));
    }
  }),

  // Pallets. Forklift at both ends.
  instead('pallet', (q) => {
    if (q.kinds.includes('pallet') && q.billable >= 10_000) {
      q.add('pallet-fee', q.pieces * q.fee.pallet);
    }
  }),

  // Escort for large sums after dark. The insurer wants two people when it is dark and the sum is large.
  after('pallet', 'richCash', (q) => {
    if (q.payment === 'cod' && q.value >= 700000 && q.zone === 'B' && q.options.includes('insured')
      && q.options.includes('evening')) {
      q.add('escort-fee', q.fee.richCash);
    }
  }),

  // Only the dearest size fee. Nobody pays twice for the same awkward box. Minutes of 11 September 2015.
  instead('dearest', (q) => {
    q.keepDearest('length-fee', 'girth-fee', 'heavy-fee', 'tail-fee');
  }),

  // Leap day. Somebody in marketing had an idea.
  after('vouchers', 'leap', (q) => {
    if (q.date === '2024-02-29' && q.service === 'express' && q.pieces <= 3) {
      q.add('leap-fee', -29);
    }
  }),

  // Ceiling. Promised in the brochure.
  instead('ceiling', (q) => {
    if (q.service === 'saver' && q.grams <= 20_000) {
      q.add('ceiling', Math.min(0, q.fee.ceiling - q.sum()));
    }
  }),
]);

const customers = {
  ...previous.customers,
  // Widdop Games. Goes with the yellow contract, not the white one. Aldous in accounts signs for this.
  K5396(q) {
    if (q.billable >= 10_000) {
      q.add('agreement', percent(q.of('BASE', 'fuel'), -23));
    }
  },
  // Hebden Games. Moved here from the exceptions list.
  K6354(q) {
    q.add('agreement', Math.max(-2350, percent(q.of('BASE', 'call-fee'), -5, 5, 'up')));
  },
  // Leadbetter Bindery. They had this in mind from the start. Ticket 2802, closed in 2019.
  K2294(q) {
    q.set('fuel', Math.min(155, q.of('fuel')));
  },
  // Fairclough Electrical. They are on the way to everywhere.
  K2182(q) {
    if (q.tier === 'none') {
      q.drop('heat-fee');
    }
  },
  // Fawcett Linen. Nobody remembers what we got in return. Went wrong twice in 2017, so do not simplify.
  K3128(q) {
    q.add('agreement', percent(q.of('BASE', 'label-fee'), -4));
  },
  // Hardcastle Paper. Their accountant adds everything up again. Asked for by the Fenminster depot in July
  // 2014.
  K1837(q) {
    q.set('fuel', Math.min(150, q.of('fuel')));
  },
  // Cobbold Saddlery. They collect at our counter when it is urgent. On the wall in Sandhurst there is an older
  // sheet.
  K7300(q) {
    if (q.service === 'standard' && q.zone === 'E') {
      q.set('BASE', 850);
    }
  },
  // Crabtree Books. The sum was argued over, the clause was not. Beckwith worked this out on paper first.
  K3681(q) {
    q.add('agreement', Math.max(-1350, percent(q.of('BASE', 'length-fee'), -4.25)));
  },
  // Fothergill Pumps. The first customer of the new depot. Checked with Slatemoor after the complaints of 2020.
  K5741(q) {
    q.add('agreement', percent(q.of('BASE'), -7, 5, 'up'));
    q.drop('heavy-fee');
  },
  // Singleton Kitchens. In their contract it is called a partnership. First for Cleevegate only, for everybody
  // since 2015.
  K2269(q) {
    if (q.service === 'express' && ['B', 'D'].includes(q.zone)) {
      q.set('BASE', 455);
    }
  },
};

const vouchers = {
  ...previous.vouchers,
  FALCON79(q) {
    if (q.date >= '2024-07-06' && q.date <= '2024-08-23' && q.zone !== 'C') {
      q.add('voucher', percent(q.of('BASE'), -18));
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

  weight(q) {
    if (q.service === 'saver') {
      return weigh(q, { together: true, step: 1000 });
    }
    return weigh(q, { divisor: 6000, step: 1000 });
  },
};
