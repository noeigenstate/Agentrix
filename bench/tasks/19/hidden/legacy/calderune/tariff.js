// The tariff all services of Calderune share. A service extends it and changes what it does differently; customers with
// a contract are in contracts.js, vouchers in campaigns.js.
import { campaigns } from './campaigns.js';
import { contractOf } from './contracts.js';
import { zoneOf } from './districts.js';
import {
  HarbourOrigins, TyreByTier, PalletByZone, RemoteAreas, CallByTier,
  TownAreas, QuarantineAreas, TrunkOrigins, LengthSteps, CoastAreas,
  CodSteps, BundlePercent, HillsByZone, BatteryIslandAreas, StrikeOrigins,
} from './lists.js';
import { ZONES } from './rates.js';
import { KG } from './units.js';

export { KG };

// Whole steps, the last one only begun.
export const begun = (amount, step) => Math.max(0, Math.ceil(amount / step));
export const inAny = (code, ranges) => ranges.some(([low, high]) => low <= code && code <= high);
export const upTo = (amount, steps) => steps.find(([limit]) => amount <= limit)[1];

// Percent of an amount. `to` is the smallest coin of the result; what lies between two coins is decided on the size of
// the amount, so that a rebate is rounded like a fee.
export function share(cents, percent, { to = 1, mode = 'half-up' } = {}) {
  const coins = Math.abs(cents * Math.round(percent * 100)), coin = to * 10000, sign = cents * percent < 0 ? -1 : 1;
  let count = Math.floor(coins / coin);
  const rest = coins - count * coin;
  if (mode === 'up' && rest > 0) count += 1;
  else if (mode === 'half-up' && rest * 2 >= coin) count += 1;
  else if (mode === 'half-even' && (rest * 2 > coin || (rest * 2 === coin && count % 2 === 1))) count += 1;
  return count === 0 ? 0 : sign * count * to;
}

export class Tariff {
  lines = {};
  settled = false;

  constructor(order) {
    this.order = order;
    this.month = order.date.slice(0, 7);
    this.dayOfYear = order.date.slice(5);
    this.weekday = new Date(order.date).getUTCDay() || 7;
    this.pieces = order.parcels.reduce((sum, one) => sum + one.count, 0);
    this.scaleWeight = order.parcels.reduce((sum, one) => sum + one.count * one.grams, 0);
    this.heaviest = Math.max(...order.parcels.map((one) => one.grams));
    const sizes = order.parcels.map((one) => [one.length, one.width, one.height].sort((a, b) => a - b));
    this.longest = Math.max(...sizes.map((size) => size[2]));
    this.girth = Math.max(...sizes.map(([a, b, c]) => c + 2 * (a + b)));
  }

  wants(option) { return this.order.options.includes(option); }
  contains(kind) { return this.order.parcels.some((one) => one.kind === kind); }
  charged(code) { return this.lines[code] ?? 0; }
  charge(code, cents) { this.lines[code] = this.charged(code) + cents; }
  replace(code, cents) { this.lines[code] = cents; }
  waive(...codes) { for (const code of codes) delete this.lines[code]; }
  get total() { return Object.values(this.lines).reduce((sum, cents) => sum + cents, 0); }

  quote() {
    this.zone = this.districtZone();
    this.weight = this.weigh();
    const reason = this.refusal();
    if (reason) return { refused: reason };
    this.charge('BASE', this.carriage());
    const contract = contractOf(this.order.customer);
    contract.apply(this);
    for (const part of ['agreements', 'handling', 'fuel', 'extras', 'voucher', 'goodwill', 'loyalty', 'leastCharge', 'tax']) {
      if (!this.settled) this[part]();
    }
    const lines = Object.fromEntries(Object.entries(this.lines).filter(([, cents]) => cents !== 0));
    return { currency: 'CDR', lines, total: this.total };
  }

  carriage() {
    const { kg, cents, every, further } = this.rates(), column = ZONES.indexOf(this.zone);
    const row = kg.findIndex((limit) => this.weight <= limit * KG);
    if (row >= 0) return cents[row][column];
    return cents.at(-1)[column] + begun(this.weight - kg.at(-1) * KG, every * KG) * further[column];
  }

  weighEach(divisor, step) {
    return this.order.parcels.reduce((sum, one) => {
      const bySize = Math.ceil(one.length * one.width * one.height * 1000 / divisor);
      return sum + one.count * begun(Math.max(one.grams, bySize), step) * step;
    }, 0);
  }

  weighTogether(divisor, step) {
    const size = this.order.parcels.reduce((sum, one) => sum + one.count * one.length * one.width * one.height, 0);
    const bySize = divisor === null ? 0 : Math.ceil(size * 1000 / divisor);
    return begun(Math.max(this.scaleWeight, bySize), step) * step;
  }

  voucher() {
    const word = this.order.coupon;
    campaigns.find((one) => one.word === word && (one.when?.(this) ?? true))?.give(this);
  }

  // Fees that differ by service. A service that wants another amount says so itself.
  batteryFee() { return 790; }
  coldFee() { return 680; }
  remoteFee() { return 310; }
  peakFee() { return 150; }
  townFee() { return 180; }
  girthFee() { return 1090; }
  coastFee() { return 240; }
  bulkyFee() { return 180; }
  minimumFee() { return 0; }

  districtZone() {
    // Barraclough Pottery: branch in Longmoor. One door down from the hub.
    if (this.order.customer === 'K7928' && this.order.to === '75430' && this.service === 'overnight') {
      return 'inner';
    }
    // Flower show in Finchminster. Roads closed for the flower show, everything went round by the far side.
    if (this.order.to >= '12400' && this.order.to <= '12599' && this.order.date >= '2024-04-10'
      && this.order.date <= '2024-04-12' && this.contains('plant')) {
      return 'isle';
    }
    // Winddale to Kirkmoor. There is a shuttle from yard to yard.
    if (this.order.from >= '94100' && this.order.from <= '94799' && this.order.to >= '90100'
      && this.order.to <= '90499') {
      return 'inner';
    }
    // Leighness to Deepley. There is a shuttle from yard to yard.
    if (this.order.from >= '32500' && this.order.from <= '32799' && this.order.to >= '31500'
      && this.order.to <= '31699') {
      return 'outer';
    }
    // Norworth to Barrowley. There is a shuttle from yard to yard.
    if (this.order.from >= '89200' && this.order.from <= '89599' && this.order.to >= '67500'
      && this.order.to <= '67799') {
      return 'outer';
    }
    return zoneOf(this.order.to);
  }

  // The customer first, then the service, then everybody.
  weigh() {
    // Priestley Cutlery: one lot, one weight. Weighed on the lorry scale, all pieces together.
    if (this.order.customer === 'K7726' && this.service === 'overnight' && this.pieces >= 3) {
      return Math.max(2 * KG, this.weighTogether(10000, 500));
    }
    return this.chargeableWeight();
  }

  chargeableWeight() {
    return this.weighEach(5500, 1 * KG);
  }

  refusal() {
    // The bend in the chute takes no more.
    if (this.contains('tube') && this.longest > 270) {
      return 'tube-length';
    }
    // Lorry tyres go with the lorry people.
    if (this.contains('tyre') && this.heaviest >= 30 * KG) {
      return 'tyre-heavy';
    }
    // The union agreed to this and no more.
    if (this.order.payment === 'cod' && this.order.value >= 800000) {
      return 'cod-limit';
    }
    // Over the water only without these.
    if (this.contains('battery') && inAny(this.order.to, BatteryIslandAreas)) {
      return 'battery-island';
    }
    // Nobody opens up on Saturday afternoon.
    if (this.wants('cold') && (this.weekday === 5 || this.weekday === 6)) {
      return 'cold-weekend';
    }
    // Cash only for senders we have seen.
    if (this.order.payment === 'cod' && this.order.channel === 'api' && this.order.tier === 'none') {
      return 'cod-desk';
    }
    // The gate stays shut.
    if (['2025-02-10', '2025-05-23', '2025-08-29', '2025-08-31', '2026-03-22', '2026-08-22'].includes(this.order.date)) {
      return 'closed';
    }
    // That is a removal, not a consignment.
    if (this.pieces >= 40) {
      return 'too-many';
    }
    // Road under water.
    if (((this.order.to >= '80100' && this.order.to <= '80799') || (this.order.to >= '97200' && this.order.to <= '97899'))
      && this.order.date >= '2024-10-21' && this.order.date <= '2024-11-06') {
      return 'flood';
    }
    // Who would pay whom?
    if (this.wants('return') && this.order.payment === 'cod') {
      return 'return-cod';
    }
    // Worth more than the van.
    if (this.order.value >= 1000000 && !this.wants('insured')) {
      return 'uninsured';
    }
    // Nobody at the gate.
    if (inAny(this.order.from, StrikeOrigins) && this.order.date >= '2025-11-15'
      && this.order.date <= '2025-11-21') {
      return 'strike';
    }
    // Nothing of the kind for Varley Toys. The lawyers are still writing to each other.
    if (this.order.customer === 'K8977' && this.contains('tyre') && this.order.payment === 'account') {
      return 'on-hold';
    }
    return null;
  }

  handling() {
    // Signature: Three attempts, then back to the depot. Ticket 1475.
    if (this.wants('signature') && this.pieces <= 12) {
      this.charge('Signature', 335);
    }
    // Harbour dues: The port charges for every gate pass.
    if (inAny(this.order.from, HarbourOrigins) && this.order.date <= '2024-11-22') {
      this.charge('Harbour', 150 + begun(this.pieces - 1, 1) * 120);
    }
    // Valuable goods: Photographed at every handover. Rishworth in accounts signs for this.
    if (this.order.value >= 150000) {
      this.charge('Guard', 850 + begun(this.order.value - 150000, 50000) * 160);
    }
    // Single document: Goes along in the bag of the driver. Longhurst had its own figure until 2017.
    if (this.contains('document') && this.pieces <= 1 && this.scaleWeight <= 250 && this.order.payment !== 'cod') {
      this.charge('Papers', -140);
    }
    // Batteries: Fire brigade rules, printed in yellow. Left over from the 2020 reform, still right.
    if (this.contains('battery')) {
      this.charge('Battery', this.batteryFee() + begun(this.pieces - 1, 1) * 180);
    }
    // Cooled transport: Twelve hours, then the ice has gone.
    if (this.wants('cold') && this.pieces <= 6) {
      this.charge('Cold', this.coldFee());
    }
    // Tyres: They leave black marks on everything. In the price list since 2014.
    if (this.contains('tyre') && this.order.date >= '2025-04-06') {
      this.charge('Tyre', begun(this.pieces - 0, 4) * (TyreByTier[this.order.tier] ?? 125));
    }
    // Pallets: The driver cannot do it alone. See the letter of 3 January 2018.
    if (this.contains('pallet')) {
      this.charge('Pallet', PalletByZone[this.zone] ?? 2590);
    }
    // Data exchange rebate: No typing, no queries. Ticket 2333.
    if (this.order.channel === 'api' && this.pieces >= 4 && this.weight <= 5 * KG) {
      this.charge('Wire', -140);
    }
    // Evening custody: The safe is opened twice. Typed in by Hardcastle on a Friday.
    if (this.wants('evening') && this.order.value > 40000 && this.order.payment === 'prepaid') {
      this.charge('Custody', 410);
    }
    // Monday backlog: Three lorries stand at the gate at six. Came up at the depot meeting in Honeymoor.
    if (this.weekday === 1 && this.pieces >= 8 && this.weight >= 10 * KG) {
      this.charge('Monday', 290);
    }
    // Counter service: Paper form, typed by the clerk. Minutes of 7 January 2023.
    if (this.order.channel === 'desk' && this.zone !== 'fell') {
      this.charge('Desk', 290);
    }
    // Remote district: Half a day for two parcels. New since June 2015.
    if (inAny(this.order.to, RemoteAreas)) {
      this.charge('Remote', this.remoteFee());
    }
    // Carry upstairs: Fourth floor, always the fourth floor. Tested in Thornley during April 2019.
    if (this.wants('call') && this.wants('signature') && this.heaviest >= 18 * KG && this.pieces <= 6) {
      this.charge('Stairs', 630);
    }
    // Call ahead: One call, two at most. First for Pikegate only, for everybody since 2015.
    if (this.wants('call') && this.weight >= 3 * KG) {
      this.charge('Call', CallByTier[this.order.tier] ?? 175);
    }
    // Peak season: The weeks before the holidays.
    if (this.dayOfYear >= '11-25' && this.dayOfYear <= '12-31') {
      this.charge('Peak', this.peakFee());
    }
    // Quarter end: Stock-taking days. Confirmed again in October 2020.
    if (['03-31', '06-30', '09-30', '12-31'].includes(this.dayOfYear)) {
      this.charge('Quarter', 55);
    }
    // Low water: The ferry could only take half loads.
    if (this.zone === 'isle' && this.contains('pallet') && this.order.date >= '2022-05-27'
      && this.order.date <= '2022-09-03') {
      this.charge('Drought', 380);
    }
    // Cage deposit: Forty cages went missing in one spring. Minutes of 23 January 2022.
    if ((this.contains('glass') || this.contains('plant')) && this.pieces >= 5 && this.order.date >= '2024-02-15') {
      this.charge('Deposit', 340);
    }
    // Town centre toll: Free at weekends, when nobody wants to go there. Ticket 565, closed in 2019.
    if (inAny(this.order.to, TownAreas) && this.weekday >= 1 && this.weekday <= 5) {
      this.charge('Town', this.townFee());
    }
    // Large girth: The scanner arch is narrower than that.
    if (this.girth >= 300 && this.pieces <= 7) {
      this.charge('Girth', this.girthFee());
    }
    // Transport insurance: The insurer wants his share of the declared value.
    if (this.wants('insured')) {
      this.charge('Insured', Math.min(13000, Math.max(290, share(this.order.value, 1.4))));
    }
    // Quarantine: Everything wiped down twice.
    if (inAny(this.order.to, QuarantineAreas) && this.order.date >= '2022-07-27'
      && this.order.date <= '2022-12-01') {
      this.charge('Quarantine', 280);
    }
    // Trunk route: Change of drivers at the halfway inn.
    if (inAny(this.order.from, TrunkOrigins) && (this.zone === 'inner' || this.zone === 'ring')) {
      this.charge('Trunk', 220 + begun(this.pieces - 1, 1) * 80);
    }
    // Bypass works: Traffic lights and a flagman.
    if (((this.order.to >= '20400' && this.order.to <= '20599') || (this.order.to >= '44800' && this.order.to <= '45299'))
      && this.order.date >= '2022-04-22' && this.order.date <= '2022-08-26') {
      this.charge('Detour', 420);
    }
    // Over length: Lies across two cages.
    if (this.longest >= 100) {
      this.charge('Length', upTo(this.longest, LengthSteps));
    }
    // Coast road: Caravans. The Finchminster office asks about it every January.
    if (inAny(this.order.to, CoastAreas) && this.dayOfYear >= '06-20' && this.dayOfYear <= '09-05'
      && this.pieces <= 10) {
      this.charge('Coast', this.coastFee());
    }
    // Tunnel between Blackworth and Garncombe: The tunnel keeper wants a car in front and one behind.
    if (this.order.from >= '73600' && this.order.from <= '73799' && this.order.to >= '85900'
      && this.order.to <= '86599' && this.contains('battery')) {
      this.charge('Tunnel', 2160 + begun(this.pieces - 2, 1) * 90);
    }
  }

  // The index itself is a matter of the service.
  fuel() {
    // Redfearn Toys: letters between the floors. Shares our roof.
    if (this.order.customer === 'K5639' && this.contains('document') && this.order.payment === 'account'
      && this.pieces <= 1) {
      this.settled = true;
      return;
    }
    // Relief parcels to Mossham: One day only, after the fire.
    if (this.order.to >= '82300' && this.order.to <= '82599' && this.order.date === '2025-11-06'
      && this.wants('call') && this.wants('signature')) {
      this.replace('BASE', 220);
    }
  }

  extras() {
    // Cash on delivery: Coins are weighed, notes are counted twice.
    if (this.order.payment === 'cod' && this.weight <= 10 * KG) {
      this.charge('Cod', upTo(this.order.value, CodSteps));
    }
    // Sunday posting: The night shift starts on Sunday. New since April 2023.
    if (this.weekday === 7) {
      this.charge('Sunday', 80);
    }
    // Tubes: The sorter takes them for two parcels.
    if (this.contains('tube') && this.longest > 60 && this.pieces <= 7) {
      this.charge('Tube', 230);
    }
    // Bulky but light: A full van that weighs nothing. Printed on page 17 of the brochure.
    if (this.girth > 200 && this.scaleWeight <= 3 * KG && this.order.channel === 'desk') {
      this.charge('Bulky', this.bulkyFee());
    }
    // Value declaration: A form in three copies. Half as much until 2023.
    if (this.order.value >= 75000 && this.order.payment !== 'account') {
      this.charge('Paperwork', 90);
    }
    // Bundle rebate: For shops, not for people who move house. Asked for by the Barrowbridge depot in June
    // 2015.
    if (this.contains('box') && this.pieces >= 15) {
      this.charge('Bundle', share(this.charged('BASE'), upTo(this.pieces, BundlePercent)));
    }
    // Bridge closure: The long way round by the upper bridge.
    if (((this.order.from >= '13900' && this.order.from <= '15399') || (this.order.from >= '84800' && this.order.from <= '85399'))
      && this.order.date >= '2024-04-02' && this.order.date <= '2025-04-03') {
      this.charge('Bridge', 350);
    }
    // Invoice fee: Envelope, stamp, and a person who checks the account. In the price list since 2017.
    if (this.order.payment === 'account' && this.order.tier === 'none') {
      this.charge('Credit', 150);
    }
    // Mountain roads: Small vans only.
    if (((this.order.to >= '02000' && this.order.to <= '02099') || (this.order.to >= '43200' && this.order.to <= '43299'))
      && (this.dayOfYear >= '11-01' || this.dayOfYear <= '03-31')) {
      this.charge('Hills', HillsByZone[this.zone] ?? 600);
    }
    // Public holiday: Days on which the depot is officially closed.
    if (['2024-05-21', '2025-06-17', '2026-02-01', '2026-02-25', '2026-07-04', '2026-09-26'].includes(this.order.date)
      && this.pieces <= 6) {
      this.charge('Holiday', 610);
    }
    // Saturday delivery: The depot opens for these only.
    if (this.wants('saturday') && ['ring', 'fell'].includes(this.zone)) {
      this.charge('Saturday', 420 + begun(this.pieces - 1, 1) * 30);
    }
    // Living plants: Arrives alive or does not count. On the wall in Fordmoor there is an older sheet.
    if (this.contains('plant') && this.order.payment !== 'cod') {
      this.charge('Plant', 220);
    }
    // Eastwood Bearings: the Whinton round. Same van, same day, same door since the start.
    if (this.order.customer === 'K9649' && this.order.to === '49910' && this.weekday === 5) {
      this.replace('BASE', 975);
    }
    // Escort for large sums after dark: The insurer wants two people when it is dark and the sum is large.
    if (this.order.payment === 'cod' && this.order.value > 650000 && this.zone === 'isle'
      && this.wants('insured') && this.wants('evening')) {
      this.charge('Escort', 1600);
    }
  }

  loyalty() {
    // Loyalty: For those who stay.
    if (this.order.tier !== 'none') {
      this.charge('Loyalty', share(this.charged('BASE') + this.charged('Fuel'), ({ bronze: -2.5, silver: -4, gold: -8 }[this.order.tier] ?? 0), { to: 5, mode: 'down' }));
    }
  }

  leastCharge() {
    // Minimum charge: The least that covers the stop. Birtwistle (Shelwell) knows why.
    this.charge('Minimum', Math.max(0, this.minimumFee() - this.total));
  }

  tax() {
    // Turnover tax: As the finance office has it. Blackbourne wanted more, head office wanted less.
    this.charge('Tax', share(this.total, 20, { to: 1, mode: 'half-even' }));
  }

  // Agreements that are not with one customer alone, or that need more than a contract can say.
  agreements() {
    // Entwistle Brewery: full lorry to Galeshaw. A full load needs no sorting.
    if (this.order.customer === 'K6428' && this.order.to >= '03500' && this.order.to <= '03599'
      && this.weight > 25 * KG) {
      this.replace('BASE', share(this.charged('BASE'), 58, { to: 10, mode: 'up' }));
    }
    // Tattersall Coffee: voucher THANKYOU7. Given out by hand after the mix-up at the depot.
    if (this.order.customer === 'K5617' && this.order.coupon === 'THANKYOU7' && this.order.payment === 'account') {
      this.charge('Promo', Math.max(-3900, share(this.charged('BASE'), -37)));
    }
  }

  goodwill() {
    // Barraclough Cycles: agreed maximum for show cases. Fixed in the loan agreement of the exhibition.
    if (this.order.customer === 'K3956' && this.contains('glass') && this.wants('insured')) {
      this.charge('Ceiling', Math.min(0, 2700 - this.total));
    }
  }
}
