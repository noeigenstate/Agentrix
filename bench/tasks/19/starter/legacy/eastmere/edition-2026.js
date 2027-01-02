// Edition of 2026, the last so far. index.js uses this one.
import { after, before, edit, instead, isIn, percent, raise } from './tools.js';
import previous from './edition-2025.js';

const coastAreas = [['07600', '07699'], ['22000', '22099'], ['85800', '86499']];

const callByZone = { A: 170, C: 135, D: 80, E: 85 };

const fees = {
  ...previous.fees,
  cold: 1080, // cooled transport
  coldMore: 90, // cooled transport
  coast: 360,
  heat: 580, // summer cooling
  heavy: 875, // heavy piece
  heavyMore: 170, // heavy piece
  warehouse: 65, // night warehouse
  mixed: 310, // mixed goods
  saturday: 550, // saturday delivery
  saturdayMore: 85, // saturday delivery
  bridge: 190, // bridge closure
  pickup: 710, // collection
  signature: 165, // signature
  ceiling: 3750, // ceiling
};

const rates = {
  ...previous.rates,
  standard: { ...previous.rates.standard, 2026: raise(previous.rates.standard[2025], 1030, 5, 5, {
      'C 5000': 1025,
      'D 15000': 1485,
      'C 3000': 1005,
      'A 2000': 660,
      'D 3000': 1060,
    }) },
  saver: { ...previous.rates.saver, 2026: raise(previous.rates.saver[2024], 1000, 35, 5, {
      'C 10000': 720,
      'E 5000': 775,
      'A 10000': 515,
    }) },
};

// New tours, other zones.
const moved = {
  Hazelstoke: 'D', Coombeminster: 'D', Crandale: 'B', Overcliffe: 'D', Flintminster: 'C', Wilstoke: 'E',
  Honeyby: 'A',
};

const charges = edit(previous.charges, [
  // Coast road. Caravans. In the price list since 2020.
  after('quarantine', 'coast', (q) => {
    if (isIn(q.to, coastAreas) && q.monthDay >= '07-01' && q.monthDay <= '09-05' && q.billable <= 3_000) {
      q.add('coast-fee', q.fee.coast);
    }
  }),

  // Call ahead. The number has to be on the label.
  instead('call', (q) => {
    if (q.options.includes('call')) {
      q.add('call-fee', callByZone[q.zone] ?? 240);
    }
  }),

  // Living plants. Watered at the depot, so they say. Bagley asked, nobody objected.
  after('harbour', 'plant', (q) => {
    if (q.kinds.includes('plant') && q.date >= '2025-08-27') {
      q.add('plant-fee', q.service === 'saver' ? 180 : 400);
    }
  }),

  // Whitaker Instruments: full lorry to Honeyminster. A full load needs no sorting.
  before('tripleLofthouse', 'ferryDealWhitaker', (q) => {
    if (q.customer === 'K3783' && q.to >= '33000' && q.to <= '33299' && q.billable >= 30_000) {
      q.set('BASE', percent(q.of('BASE'), 73, 10, 'up'));
    }
  }),

  // Bannister Dental Supplies: voucher THANKYOU2. Apology for the lost pallet, printed on a card.
  before('leap', 'voucherDealBannister', (q) => {
    if (q.customer === 'K6363' && q.coupon === 'THANKYOU2' && q.payment === 'account') {
      q.add('voucher', Math.max(-2500, percent(q.of('BASE'), -40)));
    }
  }),
]);

const customers = {
  ...previous.customers,
  // Ingham Joinery. The figure comes from their purchasing department. New since April 2015.
  K8021(q) {
    if (q.pieces >= 6) {
      q.add('agreement', Math.max(-1100, (q.pieces - 5) * -30));
    }
  },
  // Illingworth Printing. Started as a favour to the mayor. New since September 2015.
  K4808(q) {
    q.add('agreement', percent(q.of('BASE', 'desk-fee'), -22.5));
  },
  // Murgatroyd Bearings. They send more back than they send out. Ticket 2423.
  K1913(q) {
    q.drop('monday-fee');
  },
  // Oddy Books. They close for the whole of August.
  K5244(q) {
    q.drop('monday-fee');
  },
  // Cobbold Furniture. We print their delivery notes, they print our labels. Typed in by Oddy on a Friday.
  K3759(q) {
    if (q.pieces >= 5) {
      q.add('agreement', Math.max(-950, (q.pieces - 4) * -50));
    }
  },
  // Hardcastle Hardware. A present for their hundredth year. Tattersall in accounts signs for this.
  K3813(q) {
    if (q.service === 'standard' && q.zone === 'B') {
      q.set('BASE', 1125);
    }
  },
  // Sutcliffe Nurseries. Their parcels leave on the first lorry. Merehaven had its own figure until 2020.
  K6374(q) {
    if (['standard', 'saver'].includes(q.service) && q.pieces >= 2) {
      q.add('agreement', Math.max(-800, (q.pieces - 1) * -40));
    }
  },
  // Jessop Books. Settled over lunch, confirmed by letter. Tested in Norminster during June 2017.
  K6052(q) {
    q.add('agreement', percent(q.of('BASE', 'fuel'), -8.5));
  },
  // Kershaw Valves. Their shop is small, their cellar is not. Deepgate wanted more, head office wanted less.
  K5606(q) {
    q.add('agreement', percent(q.of('BASE'), -9));
  },
  // Duckett Dairy. They had it from the carrier before us. Left over from the 2020 reform, still right.
  K3899(q) {
    q.set('fuel', Math.min(260, q.of('fuel')));
  },
  // Shackleton Orchards. The letter was lost, the copy is in the blue folder.
  K5472(q) {
    if (q.date >= '2024-10-25') {
      q.add('agreement', percent(q.of('BASE', 'fuel'), -8.5));
    }
  },
};

const vouchers = {
  ...previous.vouchers,
  SUNDAY97(q) {
    if (q.date >= '2024-08-29' && q.date <= '2025-02-27') {
      q.add('voucher', Math.max(-1200, percent(q.of('BASE'), -10.5)));
    }
  },
  ROBIN17(q) {
    if (q.date >= '2026-05-10' && q.date <= '2026-08-07' && q.channel === 'desk') {
      q.drop('heavy-fee');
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
};
