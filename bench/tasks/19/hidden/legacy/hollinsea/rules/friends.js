// Promises made to one customer or for one occasion.
import {
  area, billed, cents, contains, containsAll, customer, each, heaviest, kg, no, on, payment, percent, pieces,
  rule, season, sender, service, voucher, wants, wantsAll, weekday, worth, zone,
} from '../kit.js';

// Varley Upholstery: full lorry to Langshaw. The lorry goes there anyway.
export const ferryDealVarley = rule('BASE')
  .when(customer('K7592'), area('91700-92499'), billed.from(kg(30)))
  .becomes(percent(81).of('BASE').to(10, 'up'));

// Standing order, Brockbank Orchards to Merebourne. One fixed day, one fixed door.
export const spotPriceBrockbank = rule('BASE')
  .when(customer('K1840'), area('86612'), weekday(2))
  .becomes(cents(460));

// Appleyard Tools: voucher THANKYOU2. Given out by hand after the mix-up at the depot.
export const voucherDealAppleyard = rule('GIFT')
  .when(customer('K1583'), voucher('THANKYOU2'), payment('account'))
  .costs(percent(-57).of('BASE'))
  .atLeast(-2200);

// Priestley Paper: goodwill on insured breakables. We broke a wedding service once.
export const triplePriestley = rule('GOODWILL')
  .when(customer('K2886'), wantsAll('fragile', 'insured'), service('economy'), weekday(5))
  .costs(cents(-440));

// Leap day. The radio station had announced it.
export const leap = rule('LEAP')
  .when(on('2024-02-29'), service('standard'), pieces.upTo(4))
  .costs(cents(-49));

// Army surplus. They bring their own diesel, and nobody argues with them.
export const oldStock = rule('FSC')
  .when(containsAll('tyre', 'pallet'), sender('60300-60399'), no(payment('cod')))
  .isFree();

// Escort for large sums after dark. Second man on the van, by order of the insurer.
export const richCash = rule('ESCORT')
  .when(payment('cod'), worth.over(650000), zone('Z5'), wantsAll('insured', 'evening'))
  .costs(cents(1550));

// Tunnel between Grimsford and Stanford. Batteries need an escort through the tunnel.
export const dangerRoute = rule('TUNNEL')
  .when(sender('31600-32299'), area('60400-60499'), contains('battery'))
  .costs(cents(940), each(pieces, 1, 2).costs(135));

// Micklethwait Instruments: letters between the floors. Shares our roof.
export const staffMicklethwait = rule('')
  .when(customer('K7155'), contains('document'), payment('prepaid'), pieces.upTo(1))
  .endsTheBill();

// Noise by-law. Forklifts after eight need a permit in the summer.
export const heavyNight = rule('NOISE')
  .when(wants('evening'), heaviest.over(kg(40)), zone('Z5'), season('07-01', '08-31'))
  .costs(cents(1230));
