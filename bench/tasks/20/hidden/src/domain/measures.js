// What can be measured at a well. `fold` says how the readings of a day become one figure on a sheet: a level is
// averaged, litres pumped before a sample are added up, because the discharge permit counts them.
import { invalid } from '../errors.js';

export const MEASURES = Object.freeze({
  level: { unit: 'm', title: 'Water level', min: -50, max: 50, decimals: 3, fold: 'mean' },
  salinity: { unit: 'PSU', title: 'Salinity', min: 0, max: 45, decimals: 2, fold: 'mean' },
  temperature: { unit: '°C', title: 'Temperature', min: -5, max: 60, decimals: 1, fold: 'mean' },
  acidity: { unit: 'pH', title: 'Acidity', min: 0, max: 14, decimals: 2, fold: 'mean' },
  turbidity: { unit: 'NTU', title: 'Turbidity', min: 0, max: 4000, decimals: 1, fold: 'max' },
  purge: { unit: 'L', title: 'Pumped before sampling', min: 0, max: 5000, decimals: 1, fold: 'sum' },
});

export const MEASURE_NAMES = Object.freeze(Object.keys(MEASURES));

export function requireMeasure(name) {
  if (typeof name !== 'string' || !Object.hasOwn(MEASURES, name)) {
    throw invalid(`a measure is one of ${MEASURE_NAMES.join(', ')}: ${name}`);
  }
  return name;
}

export function requireValue(measure, value) {
  const { min, max, unit } = MEASURES[requireMeasure(measure)];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw invalid(`${measure} goes from ${min} to ${max} ${unit}: ${value}`);
  }
  return value;
}

export const formatValue = (measure, value) => `${value.toFixed(MEASURES[measure].decimals)} ${MEASURES[measure].unit}`;

const FOLDS = {
  mean: values => values.reduce((sum, value) => sum + value, 0) / values.length,
  sum: values => values.reduce((sum, value) => sum + value, 0),
  max: values => Math.max(...values),
};

// The day's figure for a measure, rounded to its decimals; null when there is nothing to fold.
export function foldValues(measure, values) {
  if (!values.length) return null;
  const { fold, decimals } = MEASURES[measure];
  return Number(FOLDS[fold](values).toFixed(decimals));
}
