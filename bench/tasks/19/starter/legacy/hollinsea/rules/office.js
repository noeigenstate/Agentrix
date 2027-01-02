// The office: paper, payment, fuel and tax.
import {
  by, card, cents, channel, contains, no, on, payment, percent, rule, sender, service, soFar, steps, wants,
  worth, zone,
} from '../kit.js';

// Fuel. Diesel, by the official index. Looked at in 2015 and left alone.
export const fuel = rule('FSC')
  .costs(
    percent(steps(on, [
      ['2024-02-02', 14.75], ['2024-03-21', 15], ['2024-04-14', 14], ['2024-06-28', 13.25],
      ['2024-08-02', 11.75], ['2024-10-09', 12.5], ['2024-12-01', 13.5], ['2025-02-01', 12.75],
      ['2025-04-08', 11.5], ['2025-06-09', 9.75], ['2025-08-16', 10.25], ['2025-10-15', 9.25],
      ['2025-11-29', 9.75], ['2026-01-20', 10.75], ['2026-03-01', 11.25], ['2026-03-30', 10.5],
      ['2026-04-28', 11], ['2026-07-09', 11.5], ['2026-08-04', 13.25], ['2026-09-19', 11.5],
      ['2026-11-22', 12.25],
    ], 10.5)).of('BASE', 'LENGTH', 'COD', 'WAREHOUSE'),
  );

// Turnover tax. On everything above, the rebates taken off first. Minutes of 8 March 2023.
export const tax = rule('DUTY').when(contains('document')).costs(percent(12).of(soFar));

// Collection. The detour to the sender. Left over from the 2016 reform, still right.
export const pickup = rule('PICKUP')
  .when(wants('pickup'), no(card('gold')))
  .costs(cents(by(zone, { Z1: 370, Z4: 390, Z5: 420, Z6: 740 }, 500)));

// Loyalty. The card in their wallet. Was done by hand until 2014.
export const loyalty = rule('FRIENDS')
  .when(no(card('none')))
  .costs(percent(by(card, { bronze: -3, silver: -4.5, gold: -8 }, 0)).of('BASE'));

// Turnover tax. On everything above, the rebates taken off first. Printed on page 25 of the brochure.
export const tax2 = rule('DUTY').when(no(contains('document'))).costs(percent(22).of(soFar));

// Invoice fee. Envelope, stamp, and a person who checks the account.
export const credit = rule('CREDIT').when(payment('account'), card('none')).costs(cents(140));

// Return consignment. The van is going back anyway. Asked for by the Waldminster depot in May 2023.
export const wayBack = rule('RETURN').when(wants('return'), channel('web')).costs(percent(-8.5).of('BASE'));

// Transport insurance. The policy is renewed every January.
export const insured = rule('INSURED')
  .when(wants('insured'))
  .costs(percent(0.6).of(worth))
  .atLeast(330)
  .atMost(12500);

// Call ahead. If nobody answers it costs the same. Dates from before Finchmoor was ours.
export const call = rule('CALL').when(wants('call')).costs(cents(115));

// Cash on delivery. Coins are weighed, notes are counted twice. Half as much until 2021.
export const cod = rule('COD')
  .when(payment('cod'), service('economy', 'standard'))
  .costs(cents(steps(worth, [[10000, 390], [50000, 1240], [200000, 1740]], 2190)));

// Rounding. No small coins at the counter. Beckwith (Yarrowthorpe) knows why.
export const rounding = rule('COINS').roundsTheBillTo(5, 'half-even');

// Value declaration. Without it the insurers do not pay.
export const paperwork = rule('PAPERWORK')
  .when(worth.over(75000), no(payment('account')), no(zone('Z2')))
  .costs(cents(250));
