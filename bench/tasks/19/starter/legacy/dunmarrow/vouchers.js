// Vouchers by word. Where a word has several lines the first that fits is the one.
import { commercially, m, percent, use } from './chain.js';

use(965, (q, next) => {
  switch (q.voucher) {
    case 'ANCHOR':
      if (q.date >= '2024-12-13' && q.date <= '2025-03-02' && q.kg >= 15) {
        q.charge('S151', m`-4.90`);
        break;
      }
      break;
    case 'BALLOON':
      if (q.date >= '2022-06-22' && q.date <= '2022-08-27' && q.service === 'priority') {
        q.charge('S151', m`-4.30`);
        break;
      }
      break;
    case 'BISCUIT':
      if (q.date >= '2024-09-17' && q.date <= '2025-01-02') {
        q.charge('S151', percent(q.amount('BASE'), -6.5, commercially));
        break;
      }
      break;
    case 'CLAPPING':
      if (q.date >= '2021-09-01' && q.date <= '2022-01-14') {
        q.charge('S151', percent(q.amount('BASE'), -16.5, commercially));
        break;
      }
      break;
    case 'COBWEB':
      if (q.date >= '2021-10-23' && q.date <= '2022-04-26') {
        q.charge('S151', percent(q.amount('BASE'), -12, commercially));
        break;
      }
      break;
    case 'COMET':
      if (q.date >= '2024-02-18' && q.date <= '2024-03-21' && q.sum >= m`32.50`) {
        q.charge('S151', m`-6.30`);
        break;
      }
      break;
    case 'COPPER':
      if (q.date >= '2024-05-29' && q.date <= '2024-07-01') {
        q.charge('S151', m`-5.90`);
        break;
      }
      break;
    case 'DOORSTEP':
      if (q.date >= '2024-10-01' && q.date <= '2025-01-14') {
        q.charge('S151', m`-4.70`);
        break;
      }
      break;
    case 'FIFTY':
      if (q.date >= '2023-03-24' && q.date <= '2023-07-08') {
        q.charge('S151', percent(q.amount('BASE'), -7, commercially));
        break;
      }
      break;
    case 'GARDEN':
      if (q.date >= '2025-12-23' && q.date <= '2026-05-15' && ['priority', 'freight'].includes(q.service)) {
        q.charge('S151', Math.max(m`-16.50`, percent(q.amount('BASE'), -9.5, commercially)));
        break;
      }
      break;
    case 'HAMPER':
      if (q.date >= '2026-06-24' && q.date <= '2026-09-09' && q.sum >= m`25.00`) {
        q.put('S031', 0);
        break;
      }
      if (q.kg <= 10) {
        q.put('S055', 0);
        break;
      }
      break;
    case 'HARVEST':
      if (q.date >= '2024-03-15' && q.date <= '2024-08-18' && (q.zone === 'N1' || q.zone === 'N2')) {
        q.charge('S151', percent(q.amount('BASE'), -16, commercially));
        break;
      }
      break;
    case 'HOLLY':
      if (q.date >= '2026-06-09' && q.date <= '2026-11-30' && q.card !== 'gold') {
        q.put('S064', 0);
        break;
      }
      break;
    case 'HOMESTAY':
      if (q.date >= '2022-07-29' && q.date <= '2023-02-03') {
        q.charge('S151', percent(q.amount('BASE'), -19.5, commercially));
        break;
      }
      break;
    case 'INKWELL':
      if (q.date >= '2024-02-18' && q.date <= '2024-04-19' && q.channel === 'desk') {
        q.charge('S151', m`-4.60`);
        break;
      }
      if (q.date >= '2026-03-25' && q.date <= '2026-08-12' && q.channel === 'web') {
        q.charge('S151', percent(q.amount('BASE'), -17.5, commercially));
        break;
      }
      break;
    case 'KETTLE':
      if (q.date >= '2024-04-18' && q.date <= '2024-08-02' && ['economy', 'priority'].includes(q.service)) {
        q.charge('S151', Math.max(m`-15.00`, percent(q.amount('BASE'), -21, commercially)));
        break;
      }
      break;
    case 'LEMON':
      if (q.date >= '2024-02-15' && q.date <= '2024-04-22') {
        q.charge('S151', percent(q.amount('BASE'), -18, commercially));
        break;
      }
      break;
    case 'MAPLE':
      if (q.date >= '2024-04-02' && q.date <= '2024-09-23' && q.service === 'priority' && q.sum >= m`47.50`) {
        q.put('S070', 0);
        break;
      }
      if (q.date >= '2025-12-04' && q.date <= '2026-02-04' && q.sum >= m`27.50`) {
        q.charge('S151', Math.max(m`-11.00`, percent(q.amount('BASE'), -23, commercially)));
        break;
      }
      break;
    case 'MITTEN':
      if (q.date >= '2021-08-02' && q.date <= '2021-09-01') {
        q.charge('S151', percent(q.amount('BASE'), -9.5, commercially));
        break;
      }
      break;
    case 'MOSAIC':
      if (q.date >= '2026-02-14' && q.date <= '2026-05-02') {
        q.charge('S151', Math.max(m`-16.00`, percent(q.amount('BASE'), -24.5, commercially)));
        break;
      }
      if (q.date >= '2024-04-23' && q.date <= '2024-05-20') {
        q.charge('S151', Math.max(m`-11.50`, percent(q.amount('BASE'), -18.5, commercially)));
        break;
      }
      break;
    case 'NUTMEG':
      if (q.date >= '2024-04-03' && q.date <= '2024-06-09' && q.sum >= m`22.50`) {
        q.put('S067', 0);
        break;
      }
      break;
    case 'ORCHARD':
      if (q.date >= '2024-11-25' && q.date <= '2025-03-24' && q.channel === 'web' && q.sum >= m`47.50`) {
        q.charge('S151', m`-5.00`);
        break;
      }
      break;
    case 'PEBBLE':
      if (q.date >= '2025-09-09' && q.date <= '2026-03-10') {
        q.charge('S151', percent(q.amount('BASE'), -23.5, commercially));
        break;
      }
      break;
    case 'PLUM':
      if (q.date >= '2026-04-18' && q.date <= '2026-08-21') {
        q.charge('S151', m`-3.00`);
        break;
      }
      break;
    case 'PUDDLE':
      if (q.date >= '2021-04-03' && q.date <= '2021-10-07' && q.service === 'economy') {
        q.charge('S151', m`-1.10`);
        break;
      }
      break;
    case 'QUILL':
      if (q.date >= '2024-05-08' && q.date <= '2024-09-25' && q.channel === 'web') {
        q.charge('S151', percent(q.amount('BASE'), -5, commercially));
        break;
      }
      if (q.service === 'freight') {
        q.charge('S151', Math.max(m`-6.00`, percent(q.amount('BASE'), -7, commercially)));
        break;
      }
      break;
    case 'RIVER':
      if (q.date >= '2024-07-27' && q.date <= '2025-01-17' && q.channel !== 'api') {
        q.charge('S151', m`-1.00`);
        break;
      }
      break;
    case 'ROBIN':
      if (q.date >= '2026-05-16' && q.date <= '2026-11-16') {
        q.put('S115', 0);
        break;
      }
      break;
    case 'SKYLARK':
      if (q.date >= '2021-12-13' && q.date <= '2022-01-15') {
        q.charge('S151', percent(q.amount('BASE'), -20, commercially));
        break;
      }
      break;
    case 'THISTLE':
      if (q.date >= '2025-05-11' && q.date <= '2025-08-10' && q.sum >= m`32.50`) {
        q.charge('S151', Math.max(m`-14.50`, percent(q.amount('BASE'), -6, commercially)));
        break;
      }
      break;
    case 'TROMBONE':
      if (q.date >= '2022-05-27' && q.date <= '2022-10-04' && q.service === 'economy') {
        q.charge('S151', m`-4.20`);
        break;
      }
      break;
    case 'UMBRA':
      if (q.date >= '2025-03-01' && q.date <= '2025-03-31'
        && ['economy', 'standard', 'freight'].includes(q.service)) {
        q.charge('S151', Math.max(m`-8.50`, percent(q.amount('BASE'), -16, commercially)));
        break;
      }
      break;
    case 'VELVET':
      if (q.date >= '2024-08-25' && q.date <= '2024-10-10' && ['standard', 'freight'].includes(q.service)) {
        q.charge('S151', m`-4.40`);
        break;
      }
      break;
    case 'VILLAGE':
      if (q.date >= '2025-11-20' && q.date <= '2026-01-31') {
        q.charge('S151', Math.max(m`-16.50`, percent(q.amount('BASE'), -18, commercially)));
        break;
      }
      break;
    case 'YARN':
      if (q.date >= '2024-08-03' && q.date <= '2025-01-03'
        && ['economy', 'priority', 'freight'].includes(q.service)) {
        q.charge('S151', percent(q.amount('BASE'), -25, commercially));
        break;
      }
      break;
    case 'ZEPHYR':
      if (q.date >= '2025-09-06' && q.date <= '2025-11-22' && q.card !== 'gold' && q.sum >= m`57.50`) {
        q.charge('S151', percent(q.amount('BASE'), -14, commercially));
        break;
      }
      if (q.date >= '2024-02-18' && q.date <= '2024-06-29' && q.card === 'none') {
        q.charge('S151', Math.max(m`-6.00`, percent(q.amount('BASE'), -20.5, commercially)));
        break;
      }
      break;
  }
  return next();
});
