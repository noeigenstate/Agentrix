// The members the owner's stop of the Engineering Manager ended with it, in one private file per pane: their ends wake nobody, and the manager is told of
// them once, when it goes on. A row stays until the member's end has come and the manager was told.
const fs = require('node:fs');
const path = require('node:path');
const { retryFileOperation } = require('../../file-retry.cjs');
const { readJson, writeJson } = require('./storage.cjs');
const { roleInputDirectory } = require('./host-inputs.cjs');

const ROWS = 256;
// The ends of a member that was stopped, however far it had come. One that finished or failed by itself meanwhile is told as ever.
const STOPPED = new Set(['killed', 'unconfirmed', 'lost', 'restart-interrupted']);
const isRow = row => typeof row?.id === 'string' && typeof row.title === 'string';
const oneLine = text => text.replace(/[\x00-\x1f\x7f-\x9f\s]+/g, ' ').replaceAll('[Agentrix]', 'Agentrix').trim().slice(0, 120);

function createCutOffs(deps) {
  const panes = new Map();
  const fileOf = id => { const directory = roleInputDirectory(deps, id); return directory && path.join(directory, 'cut-off'); };
  function rowsOf(id) {
    if (!panes.has(id)) {
      let saved = null;
      try { saved = fileOf(id) && readJson(fileOf(id), null); } catch (error) { deps.report(error); }
      panes.set(id, Array.isArray(saved) ? saved.filter(isRow) : []);
    }
    return panes.get(id);
  }
  function keep(id, rows) {
    rows = rows.filter(row => !(row.told && row.ended)).slice(-ROWS);
    panes.set(id, rows);
    const file = fileOf(id);
    try { if (file && rows.length) retryFileOperation(() => writeJson(file, rows)); else if (file) fs.rmSync(file, { force: true }); } catch (error) { deps.report(error); }
  }
  const find = (id, runId) => rowsOf(id).find(row => row.id === runId);
  const mark = (id, ids, change) => keep(id, rowsOf(id).map(row => ids.includes(row.id) ? { ...row, ...change } : row));
  const drop = (id, runId) => { if (find(id, runId)) keep(id, rowsOf(id).filter(row => row.id !== runId)); };
  const isEnd = (id, event) => STOPPED.has(event?.reason) && !!find(id, event.id);
  return {
    add(id, { id: runId, title, seat }) { if (!find(id, runId)) keep(id, [...rowsOf(id), { id: runId, title: oneLine(title || seat || ''), seat }]); },
    drop, isEnd,
    // The end as the board and the notices take it.
    endOf(id, event) {
      if (!find(id, event.id)) return event;
      if (!isEnd(id, event)) { drop(id, event.id); return event; }
      const { detail: _detail, ...end } = event;
      return { ...end, reason: 'killed', stoppedBy: 'owner' };
    },
    ended: (id, runId) => mark(id, [runId], { ended: true }),
    told: (id, ids) => mark(id, ids, { told: true }),
    untold: id => rowsOf(id).filter(row => !row.told),
    running: id => rowsOf(id).filter(row => !row.ended).map(row => row.id),
    // Worded as a wait's notice, which lead-runs.cjs isNoticeText reads back as Agentrix's own.
    noticeText: rows => `[Agentrix] Role wait ${rows[0].id}: the owner had stopped your work, and these members were cut off with it: `
      + `${rows.map(({ id, title, seat }) => `"${title}" (${seat ? `${seat}, ` : ''}run ${id})`).join(', ')}. What they had changed stays in the files. No other notice of their ends comes. `
      + "Start again what the owner's latest words still want done.",
    forget(id) { keep(id, []); panes.delete(id); },
  };
}

module.exports = { createCutOffs };
