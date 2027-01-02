// Saver: slow, heavy things welcome, weighed in one go.
import * as Rates from './rates.js';
import { Tariff, KG, share } from './tariff.js';
import { FuelByMonth } from './lists.js';

export class SaverTariff extends Tariff {
  service = 'saver';

  rates() {
    if (this.order.date <= '2023-12-31') return Rates.Saver2023Rates;
    if (this.order.date <= '2025-09-30') return Rates.SavRates;
    return Rates.Sav2Rates;
  }

  chargeableWeight() {
    if (!this.contains('tyre') && !this.contains('pallet')) return Math.max(2 * KG, this.weighTogether(7000, 1 * KG));
    return super.chargeableWeight();
  }

  batteryFee() { return 450; }
  coastFee() { return 300; }
  minimumFee() { return 860; }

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

  handling() {
    super.handling();
    if (this.settled) return;
    // Return consignment: The van is going back anyway.
    if (this.wants('return')) {
      this.charge('Return', share(this.charged('BASE'), -12));
    }
    // Glass: Breakage is ours unless it travels upright. Asked for by the Honeystead depot in April 2021.
    if (this.contains('glass')) {
      this.charge('Glass', Math.min(3900, this.pieces * 265));
    }
  }

  fuel() {
    // Fuel: Follows the index, six weeks behind. Looked at in 2019 and left alone.
    this.charge('Fuel', share(this.charged('BASE') + this.charged('Tyre') + this.charged('Remote') + this.charged('Insured'), (FuelByMonth[this.month] ?? 16.75)));
    super.fuel();
  }

  extras() {
    super.extras();
    if (this.settled) return;
    // Spare capacity: Midweek the vans are half empty. Bagley worked this out on paper first.
    if ([2, 3].includes(this.weekday) && this.pieces <= 3 && this.order.channel === 'web') {
      this.charge('Spare', share(this.charged('BASE'), -3, { to: 10, mode: 'half-up' }));
    }
  }
}
