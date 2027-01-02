import './areas.js';
import './weights.js';
import './rates.js';
import './gate.js';
import './hall.js';
import './tours.js';
import './office.js';
import './agreements.js';
import './vouchers.js';
import './hotfix.js';
import { Query, run } from './chain.js';

export function ask(order) {
  const q = new Query(order);
  run(q);
  return q.answer();
}
