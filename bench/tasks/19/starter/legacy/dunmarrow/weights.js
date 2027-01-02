// What is charged is the heavier of the scale and the tape measure.
import { use } from './chain.js';

const full = (kg, step) => Math.ceil(kg / step) * step;
const bySize = (cm3, perKilo) => (perKilo ? Math.ceil(cm3 * 1000 / perKilo) / 1000 : 0);
const size = (one) => one.length * one.width * one.height;

// every piece by itself
const single = (q, perKilo, step) => q.parcels.reduce((kg, one) => kg + one.count * full(Math.max(one.grams / 1000, bySize(size(one), perKilo)), step), 0);
// the whole lot on the big scale
const lot = (q, perKilo, step) => full(Math.max(q.scale, bySize(q.parcels.reduce((sum, one) => sum + one.count * size(one), 0), perKilo)), step);

use(40, (q, next) => {
  if (q.service === 'freight' && q.goods.has('pallet')) {
    q.kg = Math.max(50, lot(q, 3000, 10));
  }
  else if (['priority', 'freight'].includes(q.service)) {
    q.kg = lot(q, 5000, 0.5);
  }
  q.kg ??= single(q, 6000, 0.5);
  return next();
});

export const lotOf = lot;
