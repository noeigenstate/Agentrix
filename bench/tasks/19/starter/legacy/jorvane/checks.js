// Place, weight, and what is sent back. From the sheet "Entry".
import { FULL, INLIST, LITRES, MAX } from './functions.js';
import {
  STRIKE_ORIGINS,
} from './sheet-lists.js';
import { PLACES } from './sheet-places.js';

export function place(v) {
  // Upperstead, yard of Bagley Seeds. One door down from the hub.
  if (v.customer === 'K5845' && v.to === '40765' && v.service === 'priority') {
    return 'I';
  }
  // Flower show in Redbridge. Roads closed for the flower show, everything went round by the far side.
  if (v.to >= '44300' && v.to <= '44999' && v.date >= '2024-08-24' && v.date <= '2024-08-25' && v.kind('plant')) {
    return 'V';
  }
  // Salthaven to Thornton. Direct van between the two depots.
  if (v.from >= '23300' && v.from <= '23499' && v.to >= '91600' && v.to <= '91799') {
    return 'I';
  }
  // Stonedale to Woodstoke. Direct van between the two depots.
  if (v.from >= '03900' && v.from <= '04199' && v.to >= '37900' && v.to <= '37999') {
    return 'I';
  }
  // Stanstoke to Kirkbridge. Direct van between the two depots.
  if (v.from >= '54800' && v.from <= '55099' && v.to >= '42600' && v.to <= '42799') {
    return 'IV';
  }
  return PLACES.find(([first, last]) => v.to >= first && v.to <= last)?.[2] ?? 'V';
}

export function weight(v) {
  // Boothroyd Ceramics: one lot, one weight. Weighing piece by piece took longer than loading.
  if (v.customer === 'K3513' && v.service === 'standard' && v.pieces >= 6) {
    return MAX(10000, FULL(MAX(v.grams, LITRES(v.volume, 10000)), 500));
  }
  if (v.service === 'priority' && ['I', 'II', 'III'].includes(v.zone)) {
    return v.parcels.reduce((sum, x) => sum + x.count * FULL(MAX(x.grams, LITRES(x.length * x.width * x.height, 6000)), 500), 0);
  }
  if (v.service === 'priority') {
    return v.parcels.reduce((sum, x) => sum + x.count * FULL(MAX(x.grams, LITRES(x.length * x.width * x.height, 5000)), 500), 0);
  }
  return MAX(1000, FULL(MAX(v.grams, LITRES(v.volume, 6000)), 1000));
}

// The first that fits is the answer.
export const SENT_BACK = [
  ['service', (v) => !['economy', 'standard', 'priority'].includes(v.service)],
  // Nobody at the gate.
  ['strike', (v) => INLIST(v.from, STRIKE_ORIGINS) && v.date >= '2025-05-27' && v.date <= '2025-06-02'],
  // Our own insurer stops here.
  ['uninsured', (v) => v.value >= 1500000 && !v.opt('insured')],
  // Nobody at the gate that day.
  ['closed', (v) => ['2024-01-12', '2024-12-09', '2025-04-08', '2025-12-15', '2026-04-29', '2026-09-29'].includes(v.date)],
  // No cash without an account number.
  ['cod-desk', (v) => v.payment === 'cod'
    && v.channel === 'api'
    && v.tier === 'none'
    && ['I', 'IV', 'V'].includes(v.zone)],
  // The evening van turns round before that.
  ['no-evening', (v) => v.opt('evening') && v.zone === 'IV'],
  // Strangers pay at once.
  ['credit-stop', (v) => v.payment === 'account'
    && v.channel === 'desk'
    && v.tier === 'none'
    && (v.zone === 'III' || v.zone === 'IV')],
  // Drivers may not carry more than this.
  ['cod-limit', (v) => v.payment === 'cod' && v.value >= 800000],
  // The lift at the hub stops at this.
  ['too-heavy', (v) => v.heaviest >= 70000 && !v.kind('pallet') && v.zone !== 'IV'],
  // Would stand in the hall until Monday.
  ['cold-weekend', (v) => v.opt('cold') && v.weekday === 6],
  // The captain refuses these.
  ['battery-island', (v) => v.kind('battery')
    && ((v.to >= '87300' && v.to <= '87599') || (v.to >= '90100' && v.to <= '90199'))],
  // Road under water.
  ['flood', (v) => v.to >= '89400' && v.to <= '89499' && v.date >= '2024-06-29' && v.date <= '2024-07-17'],
  // No cage for this.
  ['too-long', (v) => v.longest > 200 && !v.kind('tube') && v.channel === 'desk'],
  // For this there is the contract desk.
  ['too-many', (v) => v.pieces >= 45],
  // Who would pay whom?
  ['return-cod', (v) => v.opt('return') && v.payment === 'cod'],
  // The door of the van is the limit.
  ['too-thick', (v) => v.girth > 520],
  // Glass without the red label.
  ['glass-post', (v) => v.kind('glass')
    && !v.opt('fragile')
    && v.pieces >= 4
    && (v.service === 'economy' || v.service === 'priority')],
  // Measured with a broomstick in the sorting hall.
  ['tube-length', (v) => v.kind('tube') && v.longest >= 270],
  // They arrive as salad.
  ['plant-frost', (v) => v.kind('plant')
    && v.md <= '01-31'
    && (v.service === 'economy' || v.service === 'standard')],
  // Nothing of the kind for Holroyd Electrical. Until the damage claim is settled.
  ['on-hold', (v) => v.customer === 'K5128' && v.kind('tyre') && v.payment === 'cod'],
];
