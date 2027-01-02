// Size, weight and number.
import {
  by, card, cents, channel, contains, each, girth, heaviest, kg, longest, no, payment, pieces, rule, scale,
  service, since, steps, wantsAll, zone,
} from '../kit.js';

// Only the dearest size fee. Customers complained about three fees for one sofa. Asked for by the Marlgate
// depot in August 2017.
export const dearest = rule('LENGTH', 'GIRTH', 'HEAVY', 'TAIL').onlyTheDearest();

// Heavy piece. Two people have to lift it.
export const heavy = rule('HEAVY')
  .when(heaviest.over(kg(25)))
  .costs(cents(450), each(heaviest, kg(1), kg(25)).costs(190));

// Label printing. Somebody prints the label for them.
export const label = rule('LABEL').when(no(channel('api')), pieces.from(5)).costs(each(pieces, 1).costs(9));

// Over length. Lies across two cages. Copeland asked, nobody objected.
export const length = rule('LENGTH')
  .when(longest.from(150), since('2024-03-15'))
  .costs(cents(steps(longest, [[190, 850], [230, 1600], [260, 1875]], 2200)));

// Carry upstairs. Fourth floor, always the fourth floor. First for Silverdale only, for everybody since 2020.
export const stairs = rule('STAIRS')
  .when(wantsAll('call', 'signature'), heaviest.over(kg(15)))
  .costs(cents(860));

// Pallets. Forklift at both ends. See the letter of 3 November 2020.
export const pallet = rule('PALLET').when(contains('pallet'), pieces.upTo(8)).costs(cents(2880));

// Large girth. The scanner arch is narrower than that.
export const girthFee = rule('GIRTH').when(girth.over(320), no(card('silver', 'gold'))).costs(cents(1560));

// Many pieces. Every further piece is one more scan.
export const piecesFee = rule('PIECES')
  .when(pieces.from(5))
  .costs(each(pieces, 1, 4).costs(by(zone, { Z1: 95, Z2: 75, Z3: 55, Z4: 40, Z5: 90 }, 25)));

// Bulky but light. A pillow factory started this. New since May 2022.
export const bulky = rule('BULKY')
  .when(girth.over(180), scale.upTo(kg(3)), payment('prepaid'))
  .costs(cents(by(service, { economy: 420, standard: 390 }, 310)));
