import { fits } from './conditions.js';
import { read, settingsFor } from './layers.js';
import { begun, charge, Consignment, weigh } from './sums.js';
import { specialCharges, specialRefusal, specialWeight, specialZone } from './special-cases.js';

const customers = read('customers.json'), refusals = read('refusals.json'), vouchers = read('vouchers.json');
const VOUCHER_TURN = 729;

function carriage(c, lists) {
  const list = lists.find(({ until }) => c.date <= until), prices = list[c.zone], place = list.kg.findIndex((kg) => c.kg <= kg);
  return place >= 0 ? prices[place] : prices.at(-1) + begun(c.kg - list.kg.at(-1), list.furtherKg) * list.further[c.zone];
}

export function quotation(order) {
  const c = new Consignment(order), known = settingsFor.zoneOf(c);
  if (!settingsFor.services.includes(c.service)) return { refused: 'service' };
  c.zone = specialZone(c) ?? known;
  const settings = settingsFor(c);
  c.kg = specialWeight(c) ?? weigh(c, settings.weight);
  const refused = refusals.find((one) => fits(c, one))?.reason ?? specialRefusal(c);
  if (refused) return { refused };
  c.book('BASE', carriage(c, settings.rates));
  const turns = [...specialCharges];
  for (const [name, one] of Object.entries(settings.charges)) if (!one.off) turns.push({ turn: one.turn, run: () => charge(c, one, name) });
  for (const one of customers[c.customer]?.terms ?? []) turns.push({ turn: one.turn, run: () => charge(c, one) });
  turns.push({ turn: VOUCHER_TURN, run: () => { const one = vouchers.find((v) => v.word === c.voucher && fits(c, v)); if (one) charge(c, one); } });
  for (const { run } of turns.sort((a, b) => a.turn - b.turn)) if (!c.closed) run(c);
  return c.answer();
}
