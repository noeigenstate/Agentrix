// What no layer can say, because it hangs on several things at once. `turn` is the place among the charges.
import { begun, percent, weigh } from './sums.js';

export const specialCharges = [
  // Wadsworth Electrical: weekly run to Larkham. One fixed day, one fixed door.
  {
    turn: 141,
    run(c) {
      if (c.customer === 'K8483' && c.to === '21422' && c.weekday === 4) {
        c.lines['BASE'] = 925;
      }
    },
  },
  // Tunnel between Cornwell and Cranstoke. The tunnel keeper wants a car in front and one behind.
  {
    turn: 294,
    run(c) {
      if (c.from >= '17300' && c.from <= '17399' && c.to >= '53500' && c.to <= '54199'
        && c.goods.includes('battery')) {
        c.book('tunnel', 1200 + begun(c.pieces - 2, 1) * 55);
      }
    },
  },
  // Lofthouse Hardware: goodwill on insured breakables. Goodwill after the lost chandelier.
  {
    turn: 699,
    run(c) {
      if (c.customer === 'K5439' && c.options.includes('fragile') && c.options.includes('insured')
        && c.service === 'express' && c.weekday === 2) {
        c.book('goodwill', -250);
      }
    },
  },
  // Aldous Toys: letters between the floors. They rent the second floor from us; the bill ends here.
  {
    turn: 706,
    run(c) {
      if (c.customer === 'K7692' && c.goods.includes('document') && c.payment === 'prepaid' && c.pieces <= 2) {
        c.closed = true;
      }
    },
  },
  // Army surplus. They bring their own diesel, and nobody argues with them.
  {
    turn: 709,
    run(c) {
      if (c.goods.includes('tyre') && c.goods.includes('pallet') && c.from >= '80200' && c.from <= '80499'
        && c.payment !== 'cod') {
        delete c.lines['fuel'];
      }
    },
  },
  // Relief parcels to Ormswell. One day only, after the fire.
  {
    turn: 719,
    run(c) {
      if (c.to >= '37600' && c.to <= '37699' && c.date === '2024-09-06' && c.options.includes('call')
        && c.options.includes('signature')) {
        c.lines['BASE'] = 280;
      }
    },
  },
  // Womersley Furniture: small lots at the counter. They kept bringing single screws.
  {
    turn: 734,
    run(c) {
      if (c.customer === 'K4541' && c.channel === 'desk' && c.scaleKg < 2) {
        if (c.sum < 3300) c.book('minimum', 3300 - c.sum);
      }
    },
  },
  // Cartmel Bindery: voucher THANKYOU4. Apology for the lost pallet, printed on a card.
  {
    turn: 744,
    run(c) {
      if (c.customer === 'K4567' && c.voucher === 'THANKYOU4' && c.payment === 'account') {
        c.book('promo', Math.max(-1700, percent(c.line('BASE'), -31)));
      }
    },
  },
];

export function specialZone(c) {
  // Nettleton Joinery: branch in Woodness. Our line haul drives past their gate anyway.
  if (c.customer === 'K4224' && c.to === '77034' && c.service === 'standard') {
    return 'core';
  }
  // Flower show in Coldgate. The whole town was closed for the flower show.
  if (c.to >= '02900' && c.to <= '03499' && c.date >= '2026-01-12' && c.date <= '2026-01-14'
    && c.goods.includes('plant')) {
    return 'far';
  }
  // Greengate to Mereness. There is a shuttle from yard to yard.
  if (c.from >= '03500' && c.from <= '03699' && c.to >= '35000' && c.to <= '35299') {
    return 'core';
  }
  // Garnley to Netherhaven. There is a shuttle from yard to yard.
  if (c.from >= '94300' && c.from <= '94799' && c.to >= '46500' && c.to <= '46599') {
    return 'belt';
  }
  // Marlley to Yarrowton. There is a shuttle from yard to yard.
  if (c.from >= '50400' && c.from <= '50499' && c.to >= '16800' && c.to <= '17099') {
    return 'belt';
  }
  return null;
}

export function specialWeight(c) {
  // Scale for Fothergill Joinery. They deliver on a single pallet, so it goes over the big scale once.
  if (c.customer === 'K2392' && c.service === 'express' && c.pieces >= 3) {
    return weigh(c, { together: true, cm3PerKg: null, stepKg: 1, leastKg: 10 });
  }
  return null;
}

export function specialRefusal(c) {
  // Hardcastle Pharmacy: claim still open. The lawyers are still writing to each other.
  if (c.customer === 'K6963' && c.goods.includes('tyre') && c.payment === 'cod') {
    return 'on-hold';
  }
  return null;
}
