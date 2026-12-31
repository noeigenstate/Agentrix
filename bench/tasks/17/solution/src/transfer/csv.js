// Tables as CSV: every list can be written, the three catalogue tables can be read back.
import { HallError } from '../errors.js';
import { catalog, FIELDS } from '../ops/catalog.js';
import * as check from '../check.js';
import { balanceOf, heldBy, materialRows, reservedOf, stockOf } from '../model.js';
import { lists } from '../reports.js';

const COLUMNS = {
  members: ['id', 'name', 'tier', 'balance', 'held'],
  machines: ['id', 'name', 'rate', 'buffer', 'guarded'],
  materials: ['id', 'name', 'stock', 'reserved'],
  bookings: ['id', 'seriesId', 'memberId', 'payerId', 'machineId', 'start', 'end', 'materials', 'note', 'status', 'cost', 'charged', 'offerUntil',
    'createdAt', 'closedAt'],
  ledger: ['seq', 'rev', 'at', 'account', 'ownerId', 'kind', 'amount', 'bookingId'],
};
const TIMES = new Set(['start', 'end', 'offerUntil', 'createdAt', 'closedAt', 'at']);
const IGNORED = new Set(['held', 'reserved']);

export const isExportKind = (kind) => typeof kind === 'string' && Object.hasOwn(COLUMNS, kind);
export const isImportKind = (kind) => typeof kind === 'string' && Object.hasOwn(FIELDS, kind);

function cell(row, column) {
  const value = row[column];
  if (value === null) return '';
  if (column === 'materials') return materialRows(row).map(([id, qty]) => `${id}:${qty}`).join(';');
  const text = TIMES.has(column) ? new Date(value).toISOString() : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function exportTable(state, kind) {
  const rows = kind === 'ledger' ? state.ledger : lists(state)[kind];
  return [COLUMNS[kind], ...rows.map((row) => COLUMNS[kind].map((column) => cell(row, column)))]
    .map((cells) => `${cells.join(',')}\r\n`).join('');
}

// Splits a text into records of { line, cells, isBad }; `line` is where the record begins. Blank lines are left out.
function parse(text) {
  const records = [];
  let at = text.startsWith('\uFEFF') ? 1 : 0, line = 1;
  while (at < text.length) {
    const record = { line, cells: [], isBad: false };
    const begin = at;
    for (let more = true; more;) {
      const isQuoted = text[at] === '"';
      let value = '';
      if (isQuoted) {
        const from = at + 1;
        let close = text.indexOf('"', from);
        while (close !== -1 && text[close + 1] === '"') close = text.indexOf('"', close + 2);
        if (close === -1) {
          record.isBad = true;
          close = text.length;
        }
        value = text.slice(from, close).replaceAll('""', '"');
        line += text.slice(from, close).split('\n').length - 1;
        at = close + 1;
      }
      const end = at;
      while (at < text.length && text[at] !== ',' && text[at] !== '\n') at += 1;
      const plain = text.slice(end, text[at] === '\n' && text[at - 1] === '\r' && at > end ? at - 1 : at);
      if (isQuoted ? plain : /["\r]/.test(plain)) record.isBad = true;
      record.cells.push(value + plain);
      more = text[at] === ',';
      at += 1;
    }
    line += 1;
    const source = text.slice(begin, at).replace(/\r?\n$/, '');
    if (source !== '') records.push(record);
  }
  return records;
}

const integer = (text) => (/^(0|-?[1-9]\d*)$/.test(text) ? Number(text) : check.invalid(`${text} is not a whole number`));
const READERS = {
  rate: integer, buffer: integer, balance: integer, stock: integer,
  guarded: (text) => (text === 'true' ? true : text === 'false' ? false : check.invalid('guarded is true or false')),
};

const OPS = {
  members: { add: 'addMember', update: 'updateMember', account: 'points', column: 'balance', now: balanceOf, bound: heldBy },
  machines: { add: 'addMachine', update: 'updateMachine' },
  materials: { add: 'addMaterial', update: 'updateMaterial', account: 'stock', column: 'stock', now: stockOf, bound: reservedOf },
};

function setQuantity(draft, { account, now, bound }, id, wanted) {
  if (!check.isInt(wanted, bound(draft, id))) check.invalid('less than bookings hold');
  draft.post(account, id, 'import', wanted - now(draft, id));
}

// Applies one row and says how it counts.
function applyRow(draft, kind, row) {
  const op = OPS[kind], { [op.column]: quantity, ...fields } = row;
  const isNew = !draft.tables[kind].has(row.id);
  const step = catalog[isNew ? op.add : op.update];
  const entries = draft.entries.length;
  const input = check.shape(fields, step.spec);
  if (isNew || Object.keys(input).length > 1) step.run(draft, input);
  if (quantity !== undefined) setQuantity(draft, op, row.id, quantity);
  if (isNew) return 'added';
  return draft.differs(kind, row.id) || draft.entries.length > entries ? 'updated' : 'unchanged';
}

export function importTable(draft, kind, text) {
  const records = parse(text), [header] = records;
  const names = header?.cells ?? [];
  const isKnown = names.every((name) => COLUMNS[kind].includes(name)) && new Set(names).size === names.length;
  if (!header || header.line !== 1 || header.isBad || !isKnown || !names.includes('id')) {
    throw new HallError('IMPORT', 'the first line does not name the columns', { problems: [{ line: 1 }] });
  }
  const counts = { added: 0, updated: 0, removed: 0, unchanged: 0 }, problems = [], seen = new Set();
  for (const { line, cells, isBad } of records.slice(1)) {
    try {
      const id = cells[names.indexOf('id')];
      const isRepeated = seen.has(id);
      seen.add(id);
      if (isBad || isRepeated || cells.length !== names.length) check.invalid('the row is not valid');
      const row = Object.fromEntries(names.map((name, index) => [name, cells[index]]).filter(([name]) => !IGNORED.has(name))
        .map(([name, value]) => [name, (READERS[name] ?? String)(value)]));
      counts[draft.attempt(() => applyRow(draft, kind, row))] += 1;
    } catch (error) {
      if (!(error instanceof HallError)) throw error;
      problems.push({ line });
    }
  }
  if (problems.length) throw new HallError('IMPORT', 'the table has problems', { problems });
  return () => counts;
}
