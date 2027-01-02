// Brings typed-up paper sheets into a notebook. Columns: well, time, measure, value, unit, note; the unit may be one of the
// older ones. Either every line is good or nothing is recorded.
import { toStored } from '../domain/units.js';
import { MEASURES, requireValue } from '../domain/measures.js';
import { MAX_NOTE } from '../domain/fields.js';
import { requireWell } from '../domain/wells.js';
import { invalid, isCode } from '../errors.js';
import { parseTime } from '../time/format.js';
import { requireText } from '../util/guard.js';
import { readCsv } from './csv-reader.js';

const COLUMNS = ['well', 'time', 'measure', 'value', 'unit', 'note'];
const NUMBER = /^-?\d+([.,]\d+)?$/;

function readLine(cells) {
  if (cells.length !== COLUMNS.length) throw invalid(`${cells.length} cells instead of ${COLUMNS.length}`);
  const [well, time, measure, value, unit, note] = cells.map(cell => cell.trim());
  requireWell(well);
  if (!NUMBER.test(value)) throw invalid(`not a number: ${value}`);
  const stored = toStored(measure, Number(value.replace(',', '.')), unit || MEASURES[measure]?.unit);
  requireValue(measure, stored);
  requireText(note, 'note', { max: MAX_NOTE });
  return { well, takenAt: parseTime(time), measure, value: stored, note };
}

// The readings of a sheet; with any bad line an INVALID error whose `problems` are { line, message }.
export function readPaperSheet(text) {
  const [head, ...rows] = readCsv(text);
  if (head?.cells.map(cell => cell.trim().toLowerCase()).join() !== COLUMNS.join()) {
    throw invalid(`the first line must be ${COLUMNS.join(',')}`);
  }
  const problems = [];
  const readings = rows.flatMap(({ line, cells }) => {
    try { return [readLine(cells)]; } catch (error) {
      if (!isCode(error, 'INVALID', 'NOT_FOUND')) throw error;
      problems.push({ line, message: error.message });
      return [];
    }
  });
  if (problems.length) throw invalid(`${problems.length} bad lines, the first is line ${problems[0].line}: ${problems[0].message}`, { problems });
  return readings;
}

// Readings that follow each other at the same well become one visit.
export function importPaperSheet(notebook, text) {
  let well = null, visit = null;
  return readPaperSheet(text).map(reading => {
    if (reading.well !== well) {
      ({ well } = reading);
      visit = notebook.startVisit(well);
    }
    return notebook.record({ ...reading, visit });
  });
}
