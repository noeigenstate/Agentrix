// How a consignment is weighed: the first line that fits.
import { all, contains, customer, kg, pieces, service } from './kit.js';

const WAYS = [
  // Rawstron Tiles: weighed as one lot. Weighing piece by piece took longer than loading.
  [all(customer('K1892'), service('standard'), pieces.from(5)), { asOneLot: true, cubic: 10000, full: kg(1), atLeast: kg(2) }],
  [all(contains('pallet')), { asOneLot: true, cubic: 4000, full: kg(5), atLeast: kg(20) }],
  [all(service('courier')), { cubic: 5000, full: kg(0.5) }],
  [all(), { cubic: 7000, full: kg(1) }],
];

const size = ({ length, width, height }) => length * width * height;

export function weigh(job) {
  const { asOneLot, cubic, full, atLeast = 0 } = WAYS.find(([fits]) => fits(job))[1];
  const one = (grams, cm3) => Math.ceil(Math.max(grams, cubic ? Math.ceil(cm3 * 1000 / cubic) : 0) / full) * full;
  const sum = (value) => job.parcels.reduce((total, parcel) => total + parcel.count * value(parcel), 0);
  return Math.max(atLeast, asOneLot ? one(job.scale, sum(size)) : sum((parcel) => one(parcel.grams, size(parcel))));
}
