// An op is one change made in a notebook. It never changes again once it is made: it travels to the hub and from there to
// every other notebook exactly as it is.
import { invalid } from '../errors.js';
import { isStamp } from '../clock/stamps.js';
import { requireCount, requireNotebookId, requireObject, requireTime } from '../util/guard.js';
import { FIELD_NAMES, completeFields, pickFields } from './fields.js';
import { requireMeasure } from './measures.js';
import { isWellId } from './wells.js';

const COMMON = ['number', 'notebook', 'type', 'reading', 'visit', 'stamp'];
const ALLOWED = {
  record: [...COMMON, 'well', 'takenAt', 'measure', 'fields'],
  amend: [...COMMON, 'fields'],
  withdraw: COMMON,
};
const READING_ID = /^[a-z][a-z0-9]{1,15}:\d+$/;
const VISIT_ID = /^[a-z][a-z0-9]{1,15}-v\d+$/;

export const readingId = (notebook, number) => `${notebook}:${number}`;
export const visitId = (notebook, number) => `${notebook}-v${number}`;

export function recordOp({ number, notebook, visit, stamp, well, takenAt, measure, fields }) {
  return { number, notebook, type: 'record', reading: readingId(notebook, number), visit, stamp, well, takenAt, measure,
    fields: completeFields(fields, measure) };
}

export function amendOp({ number, notebook, visit, stamp, reading, measure, fields }) {
  const changed = pickFields(fields, measure);
  if (!Object.keys(changed).length) throw invalid(`an amendment changes at least one of ${FIELD_NAMES.join(', ')}`);
  return { number, notebook, type: 'amend', reading, visit, stamp, fields: changed };
}

export const withdrawOp = ({ number, notebook, visit, stamp, reading }) =>
  ({ number, notebook, type: 'withdraw', reading, visit, stamp });

function checkFields({ type, fields }) {
  requireObject(fields, 'fields', FIELD_NAMES);
  const names = Object.keys(fields);
  if (!names.length) throw invalid('an op without fields');
  if (type === 'record' && names.length !== FIELD_NAMES.length) throw invalid('a record op carries every field');
}

// Checks an op that came over the line. Values are checked where they are typed in, not again here.
export function checkOp(op) {
  if (!Object.hasOwn(ALLOWED, op?.type ?? '')) throw invalid(`not an op type: ${op?.type}`);
  requireObject(op, `a ${op.type} op`, ALLOWED[op.type]);
  requireCount(op.number, 'number', { min: 1 });
  requireNotebookId(op.notebook);
  if (!isStamp(op.stamp)) throw invalid(`not a stamp: ${op.stamp}`);
  if (typeof op.reading !== 'string' || !READING_ID.test(op.reading)) throw invalid(`not a reading id: ${op.reading}`);
  if (op.visit !== null && !VISIT_ID.test(op.visit)) throw invalid(`not a visit id: ${op.visit}`);
  if (op.type === 'record') {
    if (!isWellId(op.well)) throw invalid(`not a well id: ${op.well}`);
    requireTime(op.takenAt, 'takenAt');
    requireMeasure(op.measure);
  }
  if (op.type !== 'withdraw') checkFields(op);
  return op;
}
