// The parts of a reading that can be amended. Where and when it was taken and what was measured cannot: a reading at the
// wrong well is withdrawn and recorded again.
import { invalid } from '../errors.js';
import { requireText } from '../util/guard.js';
import { requireValue } from './measures.js';

export const FIELD_NAMES = Object.freeze(['value', 'note', 'quality']);
export const QUALITIES = Object.freeze(['good', 'doubtful', 'bad']);
export const MAX_NOTE = 400;

const CHECKS = {
  value: (value, measure) => requireValue(measure, value),
  note: value => requireText(value, 'note', { max: MAX_NOTE }),
  quality: value => {
    if (!QUALITIES.includes(value)) throw invalid(`quality is one of ${QUALITIES.join(', ')}: ${value}`);
    return value;
  },
};

// The given fields in their fixed order, each checked. Fields left out or undefined are not part of the change.
export function pickFields(given, measure) {
  const fields = {};
  for (const name of FIELD_NAMES) {
    if (given[name] !== undefined) fields[name] = CHECKS[name](given[name], measure);
  }
  return fields;
}

export const completeFields = (given, measure) => pickFields({ note: '', quality: 'good', ...given }, measure);
