// Standard is what the base class was written for; only the differences are here.
import * as Rates from './rates.js';
import { Tariff, share } from './tariff.js';
import { FuelByMonth_2 } from './lists.js';

export class StandardTariff extends Tariff {
  service = 'standard';

  rates() {
    if (this.order.date <= '2023-12-31') return Rates.Standard2023Rates;
    if (this.order.date <= '2025-01-31') return Rates.StdRates;
    return Rates.Std2Rates;
  }

  coldFee() { return 940; }
  remoteFee() { return 530; }
  peakFee() { return 420; }
  townFee() { return 200; }
  girthFee() { return 1060; }
  coastFee() { return 360; }
  bulkyFee() { return 320; }
  minimumFee() { return 800; }

  refusal() {
    const general = super.refusal();
    if (general) return general;
    // Left lying about for days otherwise.
    if (this.wants('saturday') && this.weekday !== 4 && this.weekday !== 5) {
      return 'no-saturday';
    }
    // Leaves do not survive the chute.
    if (this.contains('plant') && this.dayOfYear <= '01-31') {
      return 'plant-frost';
    }
    return null;
  }

  fuel() {
    // Fuel: Follows the index, six weeks behind. Went wrong twice in 2016, so do not simplify.
    this.charge('Fuel', share(this.charged('BASE') + this.charged('Tyre') + this.charged('Remote') + this.charged('Insured'), (FuelByMonth_2[this.month] ?? 16.75)));
    super.fuel();
  }

  extras() {
    super.extras();
    if (this.settled) return;
    // Spare capacity: Midweek the vans are half empty. Was done by hand until 2016.
    if ((this.weekday === 2 || this.weekday === 3) && this.pieces <= 3 && this.order.channel === 'web') {
      this.charge('Spare', share(this.charged('BASE'), -3, { to: 10, mode: 'half-up' }));
    }
  }
}
