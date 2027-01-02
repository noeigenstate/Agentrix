// Older paper sheets use feet, Fahrenheit and gallons. Everything is stored in the unit of its measure.
import { invalid } from '../errors.js';
import { MEASURES, requireMeasure } from './measures.js';

const TO_STORED = {
  'm': { unit: 'm', convert: value => value },
  'cm': { unit: 'm', convert: value => value / 100 },
  'ft': { unit: 'm', convert: value => value * 0.3048 },
  'in': { unit: 'm', convert: value => value * 0.0254 },
  'PSU': { unit: 'PSU', convert: value => value },
  'ppt': { unit: 'PSU', convert: value => value },
  '°C': { unit: '°C', convert: value => value },
  'C': { unit: '°C', convert: value => value },
  'F': { unit: '°C', convert: value => (value - 32) / 1.8 },
  'pH': { unit: 'pH', convert: value => value },
  'NTU': { unit: 'NTU', convert: value => value },
  'L': { unit: 'L', convert: value => value },
  'gal': { unit: 'L', convert: value => value * 3.785411784 },
};

export function toStored(measure, value, unit) {
  const wanted = MEASURES[requireMeasure(measure)];
  const from = Object.hasOwn(TO_STORED, unit) ? TO_STORED[unit] : null;
  if (from?.unit !== wanted.unit) throw invalid(`${measure} cannot be given in ${unit}`);
  return Number(from.convert(value).toFixed(wanted.decimals));
}
