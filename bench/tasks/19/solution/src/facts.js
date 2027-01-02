// What the rules may ask about an order.
const greatest = (parcels, measure) => Math.max(...parcels.map(measure));
const total = (parcels, measure) => parcels.reduce((sum, parcel) => sum + parcel.count * measure(parcel), 0);
const volume = ({ length, width, height }) => length * width * height;

function girth({ length, width, height }) {
  const [longest, ...others] = [length, width, height].sort((a, b) => b - a);
  return longest + 2 * (others[0] + others[1]);
}

export function orderFacts(order) {
  const { date, parcels } = order;
  return {
    date, month: date.slice(0, 7), monthDay: date.slice(5), weekday: new Date(date + 'T00:00:00Z').getUTCDay() || 7,
    service: order.service, from: order.from, to: order.to, customer: order.customer, tier: order.tier,
    channel: order.channel, payment: order.payment, coupon: order.coupon ?? '', value: order.value,
    options: new Set(order.options), kinds: new Set(parcels.map(({ kind }) => kind)),
    pieces: total(parcels, () => 1), grams: total(parcels, ({ grams }) => grams),
    heaviest: greatest(parcels, ({ grams }) => grams), girth: greatest(parcels, girth),
    longest: greatest(parcels, ({ length, width, height }) => Math.max(length, width, height)),
  };
}

export function billableGrams({ per, divisor, step, min = 0 }, parcels) {
  const counted = (grams, cubic) => {
    const volumetric = divisor === null ? 0 : Math.ceil(cubic * 1000 / divisor);
    return Math.ceil(Math.max(grams, volumetric) / step) * step;
  };
  const grams = per === 'order'
    ? counted(total(parcels, (parcel) => parcel.grams), total(parcels, volume))
    : total(parcels, (parcel) => counted(parcel.grams, volume(parcel)));
  return Math.max(grams, min);
}
