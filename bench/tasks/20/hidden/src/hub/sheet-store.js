// Keeps the sheet index in a file, so that a start does not have to read the whole log for it. The log is what counts: an
// index that is missing, damaged or ahead of the log is built anew.
import { readCell, writeCell } from '../disk/cell.js';
import { isCode } from '../errors.js';
import { catchUp, rebuildSheets } from './sheet-rebuild.js';
import { createSheets } from './sheets.js';

export const FILE = 'sheets.json';
const VERSION = 2;

function readStored(disk) {
  try { return readCell(disk, FILE); } catch (error) {
    if (isCode(error, 'DAMAGED')) return null;
    throw error;
  }
}

export function loadSheets(disk, log, report = () => {}) {
  const stored = readStored(disk);
  if (stored?.version === VERSION && stored.through <= log.lastSeq()) return catchUp(createSheets(stored), log);
  const sheets = rebuildSheets(log);
  report('sheets-rebuilt', { through: sheets.through(), sheets: sheets.keys().length });
  return sheets;
}

export const saveSheets = (disk, sheets) => writeCell(disk, FILE, { version: VERSION, ...sheets.dump() });
