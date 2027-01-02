import './roads.js';
import './goods.js';
import './doors.js';
import './money.js';
import './favours.js';
import './terms.js';
import './vouchers.js';
import { carriage } from './carriage.js';
import { Case, inOrder } from './desk.js';
import { billedWeight, refusal, zoneOf } from './gate.js';

export function settle(order) {
  const c = new Case(order);
  c.zone = zoneOf(c);
  c.billed = billedWeight(c);
  const refused = refusal(c);
  if (refused) return { refused };
  c.put('BASE', carriage(c));
  for (const one of inOrder()) {
    if (one.when && !one.when(c)) continue;
    if (one.closes) break;
    if (one.does) one.does(c);
    else if (one.strike) c.strike(...one.strike);
    else if (one.dearestOf) c.keepDearest(one.dearestOf);
    else if (one.instead) c.put(one.instead, one.cents(c));
    else c.add(one.line, one.cents(c));
  }
  return c.result();
}
