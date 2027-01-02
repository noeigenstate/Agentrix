// Asks the old engine of a region. Every engine has its own entrance; they never agreed on a name.
import { quote } from './ardenfell/index.js';
import { calculate } from './brackwater/index.js';
import { priceOrder } from './calderune/index.js';
import { ask } from './dunmarrow/index.js';
import { price } from './eastmere/index.js';
import { main } from './fenholt/index.js';
import { quotation } from './greywater/index.js';
import { tariff } from './hollinsea/index.js';
import { islemoor } from './islemoor/index.js';
import { workbook } from './jorvane/index.js';
import { readOut } from './kestrelby/index.js';
import { settle } from './lowmarch/index.js';

const engines = {
  ardenfell: quote,
  brackwater: calculate,
  calderune: priceOrder,
  dunmarrow: ask,
  eastmere: price,
  fenholt: main,
  greywater: quotation,
  hollinsea: tariff,
  islemoor,
  jorvane: workbook,
  kestrelby: readOut,
  lowmarch: settle,
};

export const regions = Object.keys(engines);
export const legacyQuote = (region, order) => engines[region](structuredClone(order));
