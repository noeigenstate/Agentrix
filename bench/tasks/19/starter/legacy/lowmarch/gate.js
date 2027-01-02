// Before anything is charged: where to, how heavy, and whether at all.
import { among, apart, kilos, NO_VOLUME, together } from './desk.js';
import { zoneByPostcode } from './places.js';

const batteryIslandAreas = [['27300', '27599'], ['48700', '48999'], ['66400', '66599']];

export function zoneOf(c) {
  // Deepwell, yard of Oldroyd Footwear. Their own depot stands beside ours.
  if (c.customer === 'K5631' && c.to === '36832' && c.service === 'standard') {
    return 'P';
  }
  // Flower show in Harethorpe. The whole town was closed for the flower show.
  if (c.to >= '82500' && c.to <= '82999' && c.date >= '2024-11-15' && c.date <= '2024-11-16' && c.holds('plant')) {
    return 'T';
  }
  // Grimsworth to Stoneness. These two share a lorry every evening.
  if (c.from >= '27300' && c.from <= '27599' && c.to >= '64200' && c.to <= '64399') {
    return 'S';
  }
  // Halworth to Holmminster. These two share a lorry every evening.
  if (c.from >= '47800' && c.from <= '48099' && c.to >= '29100' && c.to <= '30199') {
    return 'P';
  }
  // Quarnham to Langbridge. These two share a lorry every evening.
  if (c.from >= '89400' && c.from <= '89599' && c.to >= '14700' && c.to <= '15099') {
    return 'R';
  }
  return zoneByPostcode(c.to);
}

// The first that fits.
export function billedWeight(c) {
  // Uttley Joinery: weighed as one lot. Weighed on the lorry scale, all pieces together.
  if (c.customer === 'K9072' && c.service === 'courier' && c.pieces >= 8) {
    return Math.max(kilos(3), together(c, 10000, kilos(0.5)));
  }
  if (c.service === 'overnight') {
    return Math.max(kilos(1), apart(c, 4000, kilos(0.5)));
  }
  if (c.service === 'courier') {
    return apart(c, NO_VOLUME, kilos(0.1));
  }
  return together(c, 6000, kilos(1));
}

export function refusal(c) {
  if (!['saver', 'standard', 'courier', 'overnight'].includes(c.service)) return 'service';
  // The cage door is the measure.
  if (c.longest > 240 && !c.holds('tube')) return 'too-long';
  // Brown at the edges after one night.
  if (c.holds('plant') && c.monthDay <= '01-31' && ['saver', 'standard'].includes(c.service)) return 'plant-frost';
  // Who would pay whom?
  if (c.wants('return') && c.payment === 'cod' && c.channel !== 'api') return 'return-cod';
  // Nobody can lift this.
  if (c.heaviest > kilos(70) && !c.holds('pallet')) return 'too-heavy';
  // Everybody is at home.
  if (['2024-12-08', '2025-10-09', '2025-11-07', '2026-02-16', '2026-11-29'].includes(c.date)) return 'closed';
  // Evenings only in town.
  if (c.wants('evening') && ['P', 'S'].includes(c.zone)) return 'no-evening';
  // No lorry leaves before the weekend is over.
  if (c.wants('cold') && c.weekday === 5 && c.channel === 'web') return 'cold-weekend';
  // The ferry does not take them.
  if (c.holds('battery') && among(c.to, batteryIslandAreas)) return 'battery-island';
  // Saturday only for what is handed in on Thursday or Friday.
  if (c.wants('saturday') && ![4, 5].includes(c.weekday) && ['saver', 'standard'].includes(c.service)) {
    return 'no-saturday';
  }
  // Longest tube the belt ever survived.
  if (c.holds('tube') && c.longest >= 270) return 'tube-length';
  // Road under water.
  if (c.to >= '61300' && c.to <= '62499' && c.date >= '2024-09-24' && c.date <= '2024-09-30') return 'flood';
  // Pallets go with the slow lorry.
  if (c.holds('pallet') && ['courier', 'overnight'].includes(c.service)) return 'no-pallets';
  // An account needs a card.
  if (c.payment === 'account' && c.channel === 'desk' && c.tier === 'none' && c.zone !== 'S') return 'credit-stop';
  // Above this the sender has to insure.
  if (c.value > 1500000 && !c.wants('insured')) return 'uninsured';
  // The red label is not a decoration.
  if (c.holds('glass') && !c.wants('fragile') && c.pieces >= 5 && c.zone === 'R') return 'glass-post';
  // Not allowed in the hold.
  if (c.holds('battery') && ['courier', 'overnight'].includes(c.service) && c.pieces >= 7) return 'battery-air';
  // Ask for a lorry instead.
  if (c.pieces >= 41) return 'too-many';
  // Nothing of the kind for Blenkin Paper. Until the damage claim is settled.
  if (c.customer === 'K5072' && c.holds('glass') && c.payment === 'account') return 'on-hold';
  return null;
}
