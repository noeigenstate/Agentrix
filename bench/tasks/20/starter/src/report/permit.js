// The monthly discharge report: litres pumped per well before samples were taken. It is made from the day sheets, line by
// line, because that is what the water authority compares it with.
import { formatValue } from '../domain/measures.js';
import { litresPumped } from './totals.js';
import { textTable } from './text-table.js';

const PERMIT_LITRES = 20_000;

// `hub` gives the sheets; the month is 2026-03 and so on.
export function permitRows(hub, month) {
  const perWell = new Map();
  for (const { well, day } of hub.sheets()) {
    if (!day.startsWith(`${month}-`)) continue;
    const litres = litresPumped(hub.sheet(well, day));
    const row = perWell.get(well) ?? { well, days: 0, litres: 0 };
    if (litres > 0) row.days += 1;
    row.litres += litres;
    perWell.set(well, row);
  }
  return [...perWell.values()].filter(({ litres }) => litres > 0);
}

export function permitText(hub, month) {
  const rows = permitRows(hub, month);
  const total = rows.reduce((sum, { litres }) => sum + litres, 0);
  const table = textTable([{ title: 'Well' }, { title: 'Days', right: true }, { title: 'Pumped', right: true }],
    [...rows.map(row => [row.well, String(row.days), formatValue('purge', row.litres)]), ['all', '', formatValue('purge', total)]]);
  const verdict = total > PERMIT_LITRES ? 'ABOVE the permitted' : 'within the permitted';
  return `Discharge ${month}\n\n${table}\n${verdict} ${PERMIT_LITRES} L\n`;
}
