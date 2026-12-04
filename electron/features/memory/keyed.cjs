const os = require('node:os');
const { isDeepStrictEqual } = require('node:util');
const { scrubText } = require('../../shared/privacy-scrub.cjs');
const { hasExtractions, hasKeyedMemories, insertRow, memoryError, prefixBytes } = require('./db.cjs');
const { OWNER_KEY_PREFIX, normalizeKey } = require('./keyed-schema.cjs');

const KEY_LIMIT = 80;
const SUMMARY_LIMIT = 240;
const CATALOG_LIMIT = 4000;
const CATALOG_TITLE = 'Project memory catalog';
const CATALOG_HELP = 'Use memory_recall for details by key. Use memory_search for entries outside this catalog.';
const invalid = message => memoryError('memory.invalid_keyed_memory', message);
const oneLine = text => text.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();

function localScrubContext() {
  const home = os.homedir();
  let user;
  try { user = os.userInfo().username; } catch {}
  return { homes: [home], users: [user] };
}

function checkedText(value, label, max, scrub, { optional = false, line = false } = {}) {
  if (optional && value === undefined) return null;
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || Buffer.byteLength(value) > max * 4) {
    throw invalid(`Invalid memory ${label}`);
  }
  const cleaned = scrub(value);
  const text = line ? oneLine(cleaned) : cleaned;
  if (!text.trim() || [...text].length > max) throw invalid(`Invalid memory ${label}`);
  return text;
}

function checkedKey(value, scrub) {
  const raw = checkedText(value, 'key', KEY_LIMIT, scrub).normalize('NFKC');
  const key = normalizeKey(raw);
  if (scrub(value) !== value || scrub(raw) !== raw || !key || [...key].length > KEY_LIMIT) {
    throw invalid('Memory key must be a short, non-sensitive name');
  }
  return key;
}

// Validate and scrub before the writer can put this operation in the on-disk queue.
function prepareRemember(actor, input) {
  if (!actor || !['orchestrator', 'role'].includes(actor.kind) || !actor.sessionId || (actor.kind === 'role' && !actor.seat)) {
    throw invalid('Project memory needs a bound conversation');
  }
  const context = localScrubContext();
  const scrub = value => scrubText(value, context).text;
  const key = checkedKey(input?.key, scrub);
  const summary = checkedText(input.summary, 'summary', SUMMARY_LIMIT, scrub, { line: true });
  const body = checkedText(input.text, 'text', 8000, scrub);
  const quote = checkedText(input.quote, 'quote', 3000, scrub, { optional: true });
  if (input.aliases !== undefined && (!Array.isArray(input.aliases) || input.aliases.length > 10)) throw invalid('Too many memory aliases');
  const aliases = [...new Set((input.aliases ?? []).map(alias => checkedText(alias, 'alias', 80, scrub, { line: true })))];
  const supersedes = input.supersedes === undefined ? null : checkedKey(input.supersedes, scrub);
  if (key === supersedes) throw invalid('A memory cannot replace its own key');
  return { key, summary, body, quote, aliases_json: JSON.stringify(aliases), supersedes,
    actor: actor.kind, seat: actor.seat ?? null, session_id: actor.sessionId, run_id: actor.runId ?? null };
}

const KEY_COLUMNS = `key, revision, summary, body, quote, aliases_json, actor, seat, session_id, run_id, source_id,
  authority, source_at, updated_at, status, superseded_by, expires_at, priority`;
const hasCatalog = db => hasKeyedMemories(db) && hasExtractions(db);

function keyRow(db, key) {
  return hasCatalog(db) ? db.prepare(`SELECT ${KEY_COLUMNS} FROM memory_key_current WHERE key=?`).get(key) : null;
}

function remember(db, context, input) {
  const { supersedes, ...data } = input;
  const current = keyRow(db, data.key);
  const prior = db.prepare('SELECT 1 FROM memory_key_revisions WHERE id=?').get(context.id);
  if (prior) return { key: data.key, summary: data.summary, updated: true };
  if (data.key.startsWith(OWNER_KEY_PREFIX) && !current) throw invalid('This key prefix is reserved for extracted owner memories');
  if (supersedes) {
    const old = keyRow(db, supersedes);
    if (!old) throw invalid('The memory key to replace was not found');
    if (old.superseded_by !== data.key && (current?.status === 'superseded' || old.status !== 'active')) {
      throw invalid('Both memory keys must be active to replace one with the other');
    }
    if (old.superseded_by !== data.key) insertRow(db, 'memory_key_edits', {
      id: context.id + ':link', key: supersedes, revision: null, summary: null, replacement: data.key, edited_at: context.at,
    });
  }
  const unchanged = current?.actor === data.actor && !supersedes
    && Object.keys(data).every(field => isDeepStrictEqual(current[field], data[field]));
  if (!unchanged) insertRow(db, 'memory_key_revisions', { id: context.id, ...data, saved_at: context.at });
  return { key: data.key, summary: unchanged ? current.summary : data.summary, updated: Boolean(current) };
}

function catalog(db, { maxBytes = Infinity, now = Date.now() } = {}) {
  if (!hasCatalog(db)) return { title: CATALOG_TITLE, items: [], lines: [], markdown: '' };
  const head = `## ${CATALOG_TITLE}\n`;
  const lines = [], items = [];
  let chars = [...head + CATALOG_HELP + '\n'].length;
  let bytes = Buffer.byteLength(head + CATALOG_HELP + '\n');
  const rows = db.prepare(`SELECT key,summary FROM memory_key_current WHERE status='active'
    AND (expires_at IS NULL OR expires_at>?) ORDER BY priority DESC,updated_at DESC,key LIMIT ?`).iterate(now, CATALOG_LIMIT);
  for (const row of rows) {
    const item = { key: row.key, summary: oneLine(row.summary) };
    const line = `${item.key} — ${item.summary}\n`;
    chars += [...line].length;
    bytes += Buffer.byteLength(line);
    if (chars > CATALOG_LIMIT || bytes > maxBytes) break;
    lines.push(line);
    items.push(item);
  }
  return { title: CATALOG_TITLE, items, lines, markdown: items.length ? head + lines.join('') + CATALOG_HELP + '\n' : '' };
}

function catalogSection(directory) {
  return directory.lines.length ? { title: directory.title, head: '## ' + directory.title + '\n',
    items: directory.lines, footer: CATALOG_HELP + '\n' } : null;
}

function dreamKeyRows(db, now, limit) {
  return db.prepare(`SELECT ${KEY_COLUMNS} FROM memory_key_current WHERE status='active'
    ORDER BY priority DESC,(expires_at IS NULL OR expires_at>?) DESC,updated_at DESC,key LIMIT ?`).all(now, limit);
}

function keyDistance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (const [i, first] of a.entries()) {
    const next = [i + 1];
    for (const [j, second] of b.entries()) next.push(Math.min(row[j + 1] + 1, next[j] + 1, row[j] + Number(first !== second)));
    row = next;
  }
  return row[b.length];
}

function closestKeys(db, key) {
  const closest = [], target = [...key];
  for (const { key: candidate, summary } of db.prepare(`SELECT key,summary FROM memory_key_current
    ORDER BY status='active' DESC,updated_at DESC,key`).iterate()) {
    const score = keyDistance(target, [...candidate]);
    closest.push({ key: candidate, summary, score });
    closest.sort((a, b) => a.score - b.score);
    if (closest.length > 5) closest.pop();
  }
  return closest.map(({ score, ...result }) => result);
}

function recall(db, { key: input }) {
  const key = checkedKey(input, value => scrubText(value, localScrubContext()).text);
  if (!hasCatalog(db)) return { found: false, key, suggestions: [] };
  const row = keyRow(db, key);
  if (!row) return { found: false, key, suggestions: closestKeys(db, key) };
  const { actor, seat, session_id, run_id, source_id, source_at, authority } = row;
  const supersedes = db.prepare('SELECT key FROM memory_key_current WHERE superseded_by=? ORDER BY key').all(key).map(item => item.key);
  return { found: true, key, summary: row.summary, text: row.body, quote: row.quote, aliases: JSON.parse(row.aliases_json),
    source: { actor, seat, session_id, run_id, source_id, at: source_at, authority },
    status: row.status, supersedes, superseded_by: row.superseded_by };
}

function searchKeys(db, args, terms, limit, offset, count = false) {
  if (args.file != null || !hasCatalog(db)) return count ? 0 : [];
  const where = [], values = [];
  for (const term of terms) {
    const normalized = term.normalize('NFKC').toLowerCase();
    where.push(`(instr(lower(key || ' ' || summary || ' ' || body),?) > 0
      OR EXISTS (SELECT 1 FROM json_each(aliases_json) WHERE instr(lower(value),?) > 0))`);
    values.push(normalized, normalized);
  }
  if (args.seat != null) { where.push('seat=?'); values.push(args.seat); }
  if (args.status != null) { where.push('status=?'); values.push(args.status); }
  if (args.since_ms != null) { where.push('source_at>=?'); values.push(args.since_ms); }
  const from = ' FROM memory_key_current WHERE ' + (where.join(' AND ') || '1');
  if (count) return db.prepare('SELECT count(*) AS n' + from).get(...values).n;
  return db.prepare('SELECT key,summary,status,superseded_by,seat,source_at' + from
    + " ORDER BY status='active' DESC,priority DESC,updated_at DESC,key LIMIT ? OFFSET ?")
    .all(...values, limit, offset).map(row => ({ entity_type: 'memory', entity_id: row.key, ...row, summary: prefixBytes(row.summary, 1000) }));
}

module.exports = { KEY_LIMIT, SUMMARY_LIMIT, CATALOG_TITLE, CATALOG_HELP, catalog, catalogSection, dreamKeyRows, keyRow, prepareRemember, recall, remember, searchKeys };
