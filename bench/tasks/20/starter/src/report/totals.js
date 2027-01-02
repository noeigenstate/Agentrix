// Figures over a list of readings. A bad reading is shown but not counted.
import { MEASURES, MEASURE_NAMES, foldValues } from '../domain/measures.js';

const counts = reading => reading.quality !== 'bad';

// One figure per measure that occurs, in the order of the measures: { measure, count, figure, fold }.
export function totalsOf(readings) {
  return MEASURE_NAMES.flatMap(measure => {
    const taken = readings.filter(reading => reading.measure === measure);
    if (!taken.length) return [];
    const values = taken.filter(counts).map(reading => reading.value);
    return [{ measure, count: taken.length, figure: foldValues(measure, values), fold: MEASURES[measure].fold }];
  });
}

export const litresPumped = readings =>
  foldValues('purge', readings.filter(reading => reading.measure === 'purge' && counts(reading)).map(({ value }) => value)) ?? 0;
