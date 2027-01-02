import { total } from './common.js';
import { express } from './express.js';
import { saver } from './saver.js';
import { standard } from './standard.js';

export function islemoor(order) {
  let answer;
  switch (order.service) {
    case 'saver': answer = saver(order); break;
    case 'standard': answer = standard(order); break;
    case 'express': answer = express(order); break;
    default: return { refused: 'service' };
  }
  if (answer.refused) return answer;
  const lines = {};
  for (const [code, amount] of Object.entries(answer.bill)) if (amount) lines[code] = amount;
  return { currency: 'ISM', lines, total: total(lines) };
}
