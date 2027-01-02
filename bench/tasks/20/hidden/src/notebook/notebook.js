// One field notebook: what the app on a tablet calls. Recording works without a connection; `sync` does the rest when
// there is one.
import { createStampClock } from '../clock/stamp-clock.js';
import { amendOp, recordOp, visitId, withdrawOp } from '../domain/ops.js';
import { completeFields } from '../domain/fields.js';
import { requireMeasure } from '../domain/measures.js';
import { requireWell } from '../domain/wells.js';
import { TidewellError, invalid } from '../errors.js';
import { viewOf } from '../merge/merge.js';
import { createSync } from '../sync/sync.js';
import { requireNotebookId, requireObject, requireTime } from '../util/guard.js';
import { openNumbers } from './numbers.js';
import { openOutbox } from './outbox.js';
import { openReplica } from './replica.js';
import { openTray } from './tray.js';

const RECORD_FIELDS = ['well', 'measure', 'value', 'note', 'quality', 'takenAt', 'visit'];
const AMEND_FIELDS = ['value', 'note', 'quality', 'visit'];

const realSleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });

export function openNotebook({ id, disk, link, now = Date.now, sleep = realSleep, limits, report = () => {} }) {
  requireNotebookId(id);
  const stampClock = createStampClock({ node: id, now });
  const numbers = openNumbers(disk), outbox = openOutbox(disk), tray = openTray(disk);
  const replica = openReplica(disk, { stampClock });
  const { table } = replica;
  // Power may have gone between the outbox and the replica.
  for (const op of outbox.pending()) if (!holds(op)) replica.takeOwn(op);
  const sync = createSync({ notebookId: id, disk, link, outbox, tray, replica, sleep, limits, report });

  // Whether the replica has met an op: every op leaves a stamp behind, or a later one in its place.
  function holds(op) {
    const row = table.row(op.reading);
    if (!row) return false;
    if (op.type === 'record' && !row.recorded) return false;
    if (op.type === 'withdraw') return row.withdrawn !== null && row.withdrawn >= op.stamp;
    return Object.keys(op.fields).every(name => row.fields[name]?.stamp >= op.stamp);
  }

  function keep(make) {
    const op = make({ notebook: id, number: numbers.take(), stamp: stampClock.next() });
    outbox.add(op);
    replica.takeOwn(op);
    report('op', { type: op.type, reading: op.reading, number: op.number, stamp: op.stamp, ...op.fields });
    return op;
  }

  function openRow(reading) {
    const row = table.row(reading);
    if (!row?.recorded) throw new TidewellError('NOT_FOUND', `no reading ${reading} in this notebook`);
    if (row.withdrawn) throw new TidewellError('WITHDRAWN', `reading ${reading} has been withdrawn`);
    return row;
  }

  return {
    id,

    // Arriving at a well. Everything recorded or amended with the returned visit belongs together.
    startVisit(well) {
      requireWell(well);
      return visitId(id, numbers.take());
    },

    // Records a reading and returns its id.
    record(input) {
      requireObject(input, 'a reading', RECORD_FIELDS);
      const { well, measure, takenAt = now(), visit = null, value, note, quality } = input;
      requireWell(well);
      requireMeasure(measure);
      requireTime(takenAt, 'takenAt');
      if (value === undefined) throw invalid('a reading has a value');
      const fields = completeFields({ value, ...(note !== undefined && { note }), ...(quality !== undefined && { quality }) }, measure);
      return keep(base => recordOp({ ...base, visit, well, takenAt, measure, fields })).reading;
    },

    // Changes some fields of a reading, whoever recorded it.
    amend(reading, changes) {
      const { visit = null, ...fields } = requireObject(changes, 'an amendment', AMEND_FIELDS);
      const { measure } = openRow(reading).recorded;
      amendOp({ measure, fields });
      keep(base => amendOp({ ...base, visit, reading, measure, fields }));
    },

    withdraw(reading, { visit = null } = {}) {
      openRow(reading);
      keep(base => withdrawOp({ ...base, visit, reading }));
    },

    readings: options => table.views(options),
    reading(reading) {
      const row = table.row(reading);
      return row?.recorded ? viewOf(row) : null;
    },

    // Exchanges changes with the hub. Never rejects for a bad line: `ok` is false and `reason` the error's code, and the
    // next call goes on from there.
    sync: () => sync.run(),

    status: () => ({ id, waiting: outbox.size(), refused: tray.size(), position: replica.position(), ahead: stampClock.ahead() }),
    refused: () => tray.entries(),
  };
}
