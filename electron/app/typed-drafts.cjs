// The words typed in each terminal's message box and not sent, and the messages that were refused, for the next start of the app. The page says them (draft-keep.ts) and main writes them before it
// hears anything else of the page: a removal is on disk before the message it was made for goes out, so an app that is ended between the two never has it twice.
const fs = require('node:fs');
const { writeFileAtomic } = require('../atomic-write.cjs');

const MOST = 20, MOST_RETURNED = 10, MAX_LENGTH = 100_000;
const isQuote = quote => quote === null || typeof quote?.who === 'string' && typeof quote.excerpt === 'string';
const isTyped = typed => typeof typed?.text === 'string' && isQuote(typed.quote) && typed.text.length + (typed.quote ? typed.quote.who.length + typed.quote.excerpt.length : 0) <= MAX_LENGTH;
const isReturned = draft => isTyped(draft) && typeof draft.id === 'string'
  && (draft.why === undefined || !!draft.why && Object.values(draft.why).every(reason => typeof reason === 'string'));
// returned: the messages beside the words, with why each was refused where it was. A record of an earlier version has none, and a damaged one is left out alone.
function sound({ returned, ...typed }) {
  const whole = Array.isArray(returned) ? returned.filter(isReturned).slice(-MOST_RETURNED) : [];
  return whole.length ? { ...typed, returned: whole } : typed;
}

// has: whether the workspace has the terminal; talked: whether it keeps a conversation, which its session then goes on with.
function createTypedDrafts({ file, has, talked = () => false, report }) {
  let kept = null;
  function save() {
    const rows = [...kept].slice(-MOST);
    try { if (rows.length) writeFileAtomic(file, JSON.stringify(rows)); else fs.rmSync(file, { force: true }); }
    catch (error) {
      report(error);
      // Older words are worse than none.
      try { fs.rmSync(file, { force: true }); } catch (failed) { report(failed); }
    }
  }
  function read() {
    if (kept) return kept;
    let rows = [];
    try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') report(error); }
    const found = Array.isArray(rows) ? rows : [], known = found.filter(row => Array.isArray(row) && has(row[0]) && isTyped(row[1]));
    kept = new Map(known.map(([id, typed]) => [id, sound(typed)]));
    if (known.length < found.length) save();
    return kept;
  }
  return {
    // started: when this app did, so the page knows a message replayed without its own time, which has the one it was read at.
    all: () => ({ started: Date.now() - Math.ceil(process.uptime() * 1000), kept: [...read()].map(([id, typed]) => [id, { ...typed, talked: talked(id) }]) }),
    // typed: null once the box holds none. at: when they were kept, for the page to tell a message sent since; the page says it of words it only hands on.
    keep(terminalId, typed) {
      const had = read().delete(terminalId), holds = has(terminalId) && isTyped(typed);
      if (holds) kept.set(terminalId, { ...sound(typed), at: Number.isFinite(typed.at) ? typed.at : Date.now() });
      if (had || holds) save();
    },
  };
}

module.exports = { createTypedDrafts };
