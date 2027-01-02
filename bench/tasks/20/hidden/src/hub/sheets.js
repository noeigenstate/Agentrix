// The index behind the day sheets: which readings were recorded at a well on a station day. A sheet is a plain list, one
// line for each record entry of the log; every entry is posted once, and nothing here looks for one that is posted again.
import { dayOf } from '../time/day.js';
import { byText } from '../util/text.js';

export const sheetKey = (well, day) => `${well}|${day}`;

export function createSheets(stored = { through: 0, sheets: {} }) {
  const sheets = new Map(Object.entries(stored.sheets).map(([key, lines]) => [key, [...lines]]));
  let { through } = stored;

  return {
    post({ op }) {
      if (op.type !== 'record') return;
      const key = sheetKey(op.well, dayOf(op.takenAt));
      if (!sheets.has(key)) sheets.set(key, []);
      sheets.get(key).push(op.reading);
    },

    // The log number up to which entries are posted. Whoever posts moves it on.
    through: () => through,
    markThrough(seq) { through = seq; },

    lines: (well, day) => [...sheets.get(sheetKey(well, day)) ?? []],
    keys: () => [...sheets.keys()].sort(byText).map(key => {
      const [well, day] = key.split('|');
      return { well, day, lines: sheets.get(key).length };
    }),
    dump: () => ({ through, sheets: Object.fromEntries(sheets) }),
  };
}
