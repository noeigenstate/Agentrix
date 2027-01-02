import { OvernightTariff } from './overnight.js';
import { SaverTariff } from './saver.js';
import { StandardTariff } from './standard.js';

const tariffs = { saver: SaverTariff, standard: StandardTariff, overnight: OvernightTariff };

export function priceOrder(order) {
  const Chosen = Object.hasOwn(tariffs, order.service) ? tariffs[order.service] : null;
  return Chosen ? new Chosen(order).quote() : { refused: 'service' };
}
