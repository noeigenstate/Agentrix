// What Hollinsea does not take. The first that fits is the answer.
import {
  all, area, between, card, channel, contains, customer, heaviest, kg, longest, no, payment, pieces, sender,
  service, wants, weekday, worth, zone,
} from './kit.js';

export const refusals = [
  ['service', no(service('economy', 'standard', 'courier'))],
  // Nobody at the gate.
  ['strike', all(sender('26000-26099', '53300-53699'), between('2026-01-10', '2026-01-15'))],
  // The cage door is the measure.
  ['too-long', all(longest.over(250), no(contains('tube')))],
  // We only collect money for people we know.
  ['cod-desk', all(payment('cod'), channel('api'), card('none'))],
  // Ask for a lorry instead.
  ['too-many', all(pieces.from(45), service('economy', 'courier'))],
  // That size belongs to the tyre dealers.
  ['tyre-heavy', all(contains('tyre'), heaviest.over(kg(30)))],
  // Evenings only in town.
  ['no-evening', all(wants('evening'), zone('Z3', 'Z5'), channel('web'))],
  // In the handbook of the drivers.
  ['cod-limit', all(payment('cod'), worth.from(1200000))],
  // No lorry leaves before the weekend is over.
  ['cold-weekend', all(wants('cold'), weekday(5), no(zone('Z5')))],
  // Nobody can lift this.
  ['too-heavy', all(heaviest.over(kg(50)), no(contains('pallet')), channel('desk'))],
  // Longest tube the belt ever survived.
  ['tube-length', all(contains('tube'), longest.from(270))],
  // Road under water.
  ['flood', all(area('23800-24999', '39000-40299'), between('2024-11-13', '2024-11-20'))],
  // Above this the sender has to insure.
  ['uninsured', all(worth.from(1000000), no(wants('insured')))],
  // The ferry does not take them.
  ['battery-island', all(contains('battery'), area('26000-26099', '37100-37299'))],
  // Not allowed in the hold.
  ['battery-air', all(contains('battery'), service('courier'), pieces.from(5))],
  // An account needs a card.
  ['credit-stop', all(payment('account'), channel('desk'), card('none'), service('standard'))],
  // Who would pay whom?
  ['return-cod', all(wants('return'), payment('cod'))],
  // Saturday only for what is handed in on Thursday or Friday.
  ['no-saturday', all(wants('saturday'), no(weekday(4, 5)), service('economy', 'standard'), no(zone('Z4')))],
  // Lathom Lamps: claim still open. Until the damage claim is settled.
  ['on-hold', all(customer('K5883'), contains('battery'), payment('account'))],
];
