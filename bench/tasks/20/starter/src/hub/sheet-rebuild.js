// Brings the sheet index in line with the log: from where it stands, or from nothing.
import { createSheets } from './sheets.js';

// Posts what the log holds behind the index's mark.
export function catchUp(sheets, log) {
  for (const entry of log.entriesAfter(sheets.through())) sheets.post(entry);
  sheets.markThrough(log.lastSeq());
  return sheets;
}

// Builds the index anew. Sealed segments are read file by file; the open one is caught up with as after any start.
export function rebuildSheets(log) {
  const sheets = createSheets();
  let posted = 0;
  for (const { entries } of log.sealed()) {
    entries.forEach(sheets.post);
    posted += entries.length;
  }
  sheets.markThrough(posted);
  return catchUp(sheets, log);
}
