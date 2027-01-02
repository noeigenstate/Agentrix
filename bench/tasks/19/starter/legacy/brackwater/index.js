import { Consignment } from './facts.js';
import { carriage, refusal, settle, weigh, zone } from './desk.js';
import { refusalByHand, weightByHand, zoneByHand } from './exceptions.js';

// Brackwater keeps its tariff in text files the office can edit. This only reads them out.
export function calculate(order) {
  const q = new Consignment(order);
  q.zone = zoneByHand(q) ?? zone(q.to);
  q.kg = weightByHand(q) ?? weigh(q);
  const no = refusal(q) ?? refusalByHand(q);
  if (no) return { refused: no };
  q.bill.set('BASE', carriage(q));
  settle(q);
  const lines = Object.fromEntries([...q.bill].filter(([, cents]) => cents));
  return { currency: 'BWT', lines, total: q.sum() };
}
