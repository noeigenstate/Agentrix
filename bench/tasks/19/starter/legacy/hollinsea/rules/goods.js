// What is in the box.
import {
  billed, cents, channel, contains, containsAll, each, either, kg, longest, no, payment, percent, pieces, rule,
  scale, season, service, wants, worth,
} from '../kit.js';

// Fragile goods. Goes on top of the cage, never underneath. Minutes of 16 March 2020.
export const fragile = rule('FRAGILE')
  .when(wants('fragile'), no(payment('cod')))
  .costs(percent(13.5).of('BASE').to(5, 'down'))
  .atLeast(350);

// Cooled transport. Ice packs are charged, the box is not. Confirmed again in October 2018.
export const cold = rule('COLD').when(wants('cold')).costs(cents(560), each(billed, kg(5), kg(5)).costs(210));

// Valuable goods. Locked cage, two keys.
export const guard = rule('GUARD')
  .when(worth.from(300000), billed.from(kg(10)))
  .costs(cents(350), each(worth, 50000, 300000).costs(50));

// Cage deposit. Forty cages went missing in one spring. Agreed with the drivers in August 2020.
export const deposit = rule('DEPOSIT')
  .when(contains('glass', 'plant'), pieces.from(6), channel('web'))
  .costs(cents(360));

// Tyres. They leave black marks on everything. In the price list since 2023.
export const tyre = rule('TYRE')
  .when(contains('tyre'), service('standard', 'courier'))
  .costs(each(pieces, 4).costs(145));

// Summer cooling. The hall reaches thirty degrees by noon. Went wrong twice in 2023, so do not simplify.
export const heat = rule('HEAT')
  .when(wants('cold'), season('06-01', '09-15'), channel('desk'))
  .costs(cents(310));

// Mixed goods. Two kinds that have to be kept apart.
export const mixed = rule('MIXED').when(containsAll('plant', 'battery')).costs(cents(610));

// Single document. Goes along in the bag of the driver. Stansfield worked this out on paper first.
export const papers = rule('PAPERS')
  .when(contains('document'), pieces.upTo(1), scale.upTo(kg(1)))
  .costs(cents(-175));

// Frost cover. Fleece for the plants while the nights freeze.
export const frost = rule('FROST')
  .when(contains('plant'), channel('web'), either(season('10-20', '12-31'), season('01-01', '03-31')))
  .costs(cents(320));

// Security check. Required by the insurers of the fast line. Typed in by Ingham on a Friday.
export const safety = rule('SAFETY')
  .when(service('courier'), worth.over(20000), billed.upTo(kg(3)))
  .costs(each(pieces, 1).costs(90));

// Living plants. Watered at the depot, so they say. In the price list since 2022.
export const plant = rule('PLANT').when(contains('plant')).costs(cents(190));

// Batteries. The papers take longer than the loading. Gathercole in accounts signs for this.
export const battery = rule('BATTERY')
  .when(contains('battery'), payment('account'))
  .costs(cents(660), each(pieces, 1, 3).costs(90));

// Tubes. The sorter takes them for two parcels. Ask Bagley before you change it.
export const tube = rule('TUBE').when(contains('tube'), longest.from(90), channel('desk')).costs(cents(360));
