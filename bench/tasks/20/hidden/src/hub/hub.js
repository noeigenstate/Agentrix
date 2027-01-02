// The hub at the office: one log, the readings and sheets that follow from it, and the requests of the notebooks.
import { requireWell } from '../domain/wells.js';
import { TidewellError, isCode } from '../errors.js';
import { isListed, viewOf } from '../merge/merge.js';
import { createTable } from '../merge/table.js';
import { readLimits } from '../sync/limits.js';
import { answerOf, decodeRequest, refusalOf } from '../sync/messages.js';
import { requireDay } from '../time/day.js';
import { requireCount } from '../util/guard.js';
import { byText, byteLength } from '../util/text.js';
import { compact } from './compactor.js';
import { openEnrolment } from './enrolment.js';
import { createIntake } from './intake.js';
import { openLog } from './log.js';
import { createReceipts } from './receipts.js';
import { createSessions } from './sessions.js';
import { loadSheets, saveSheets } from './sheet-store.js';

const SEGMENT_OPS = 200;

export function openHub({ disk, now = Date.now, limits: given, segmentOps = SEGMENT_OPS, report = () => {} }) {
  const limits = readLimits(given);
  requireCount(segmentOps, 'segmentOps', { min: 1 });
  const log = openLog(disk, { segmentOps });
  const table = createTable();
  for (const { op } of log.entriesAfter(0)) table.apply(op);
  const sheets = loadSheets(disk, log, report);
  const receipts = createReceipts(log);
  const enrolment = openEnrolment(disk, { now });
  const sessions = createSessions({ now, sessionMs: limits.sessionMs });
  const intake = createIntake({ log, receipts, table, sheets, now, report });

  const requests = {
    open({ notebook }) {
      enrolment.require(notebook);
      return { session: sessions.open(notebook) };
    },
    deliver(message) { return intake.deliver(message, sessions.use(message.session)); },
    pull({ session, after, limit }) {
      sessions.use(session);
      try {
        requireCount(after, 'after');
        requireCount(limit, 'limit', { min: 1, max: 1000 });
      } catch (error) { throw new TidewellError('BAD_REQUEST', error.message); }
      return log.page(after, limit);
    },
  };

  function answer(text) {
    if (byteLength(text) > limits.maxBytes) throw new TidewellError('TOO_LARGE', `a request has at most ${limits.maxBytes} bytes`);
    const message = decodeRequest(text);
    if (!Object.hasOwn(requests, message.type)) throw new TidewellError('BAD_REQUEST', `no request ${message.type}`);
    return requests[message.type](message);
  }

  return {
    enrol: (id, owner) => enrolment.enrol(id, owner),
    notebooks: () => enrolment.list(),

    // Answers one request text with one answer text. Only trouble with the own disk is thrown.
    handle(text) {
      try { return answerOf(answer(text)); } catch (error) {
        if (!(error instanceof TidewellError) || isCode(error, 'POWER_CUT', 'DAMAGED')) throw error;
        return refusalOf(error);
      }
    },

    readings: options => table.views(options),
    reading(id) {
      const row = table.row(id);
      return row?.recorded ? viewOf(row) : null;
    },

    // The lines of a well's sheet for a station day, by the time they were taken. Withdrawn readings are left out.
    sheet(well, day) {
      requireWell(well);
      requireDay(day);
      return sheets.lines(well, day).map(id => table.row(id)).filter(isListed).map(viewOf)
        .sort((a, b) => a.takenAt - b.takenAt || byText(a.id, b.id));
    },
    sheets: () => sheets.keys(),

    // To be run now and then: drops what the log does not need and stores the sheet index.
    housekeeping() {
      const dropped = compact(log);
      saveSheets(disk, sheets);
      report('housekeeping', { dropped, lastSeq: log.lastSeq(), segments: log.segments().length });
      return { dropped };
    },

    status: () => ({ lastSeq: log.lastSeq(), segments: log.segments().length, deliveries: receipts.size(),
      readings: table.views().length, notebooks: enrolment.list().length, sessions: sessions.size() }),
  };
}
