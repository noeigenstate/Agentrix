// Overnight, sorted apart and priced apart.
import * as Rates from './rates.js';
import { Tariff, share } from './tariff.js';
import { FuelByMonth_3 } from './lists.js';

export class OvernightTariff extends Tariff {
  service = 'overnight';

  rates() {
    if (this.order.date <= '2025-01-31') return Rates.OvnRates;
    return Rates.Ovn2Rates;
  }

  chargeableWeight() {
    return Math.max(500, this.weighEach(4500, 500));
  }

  coldFee() { return 1040; }
  girthFee() { return 2270; }
  minimumFee() { return 1070; }

  refusal() {
    const general = super.refusal();
    if (general) return general;
    // Will not go through the side door.
    if (this.girth >= 560) {
      return 'too-thick';
    }
    // Needs a fork at both ends.
    if (this.contains('pallet')) {
      return 'no-pallets';
    }
    return null;
  }

  handling() {
    super.handling();
    if (this.settled) return;
    // Jubilee rebate: Birthday present to everybody who sent something.
    if (this.pieces >= 2 && this.order.date >= '2023-04-11' && this.order.date <= '2023-09-20') {
      this.charge('Jubilee', -50);
    }
  }

  fuel() {
    // Fuel: Diesel, by the official index. Agreed with the drivers in June 2022.
    this.charge('Fuel', share(this.charged('BASE'), (FuelByMonth_3[this.month] ?? 18.25)));
    super.fuel();
  }

  extras() {
    super.extras();
    if (this.settled) return;
    // Security check: Required by the insurers of the fast line. Ask Barraclough before you change it.
    if (this.order.value > 30000 && this.order.channel === 'web') {
      this.charge('Safety', this.pieces * 140);
    }
    // Express envelope: The red bag. Lofthouse asked, nobody objected.
    if (this.contains('document') && this.zone !== 'outer') {
      this.charge('Envelope', 255);
    }
  }
}
