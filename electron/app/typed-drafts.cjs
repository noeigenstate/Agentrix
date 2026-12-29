// The words typed in each terminal's message box and not sent, and the messages that were refused, for the next start of the app. The page says them (draft-keep.ts) and main writes them before it
// hears anything else of the page: a removal is on disk before the message it was made for goes out, so an app that is ended between the two never has it twice.
// The pictures of the box and of the refused messages lie beside the record, each a file of its own, and the record names them. New ones are written before the record and those it names no more go after
// it, so an app ended at any moment leaves the record of before or the new one, each with its pictures; what lies there unnamed goes at the next start.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../atomic-write.cjs');

// OURS: a picture's file, or what a write of one that never ended left (atomic-write.cjs); nothing else in the folder is touched.
// PICTURE_ROOM: the bytes the pictures of all terminals take at most: three of the largest a message takes. One with no room is left out, and its message says how many it lacks.
const MOST = 20, MOST_RETURNED = 10, MAX_LENGTH = 100_000, PICTURE_ROOM = 32_000_000, NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OURS = new RegExp(`${NAME.source.slice(0, -1)}(?:\\.${NAME.source.slice(1, -1)}\\.tmp)?$`);
// The pictures a message may take to a CLI (features/native-session/validate.cjs).
const isPicture = data => typeof data === 'string' && data.length <= 10 * 1024 * 1024 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(data);
const isQuote = quote => quote === null || typeof quote?.who === 'string' && typeof quote.excerpt === 'string';
const isTyped = typed => typeof typed?.text === 'string' && isQuote(typed.quote) && typed.text.length + (typed.quote ? typed.quote.who.length + typed.quote.excerpt.length : 0) <= MAX_LENGTH;
const isListOf = (list, sound) => list === undefined || Array.isArray(list) && list.every(sound);
const isTarget = target => [target?.seat, target?.name].every(word => typeof word === 'string') && (target.lead === undefined || target.lead === true)
  && (target.copy === undefined || ['runId', 'of', 'title'].every(part => typeof target.copy?.[part] === 'string'));
const isWhole = draft => isListOf(draft.pictures, picture => NAME.test(picture?.name)) && isListOf(draft.targets, isTarget) && isListOf(draft.gone, name => typeof name === 'string');
const isReturned = draft => isTyped(draft) && typeof draft.id === 'string' && isWhole(draft)
  && (draft.why === undefined || !!draft.why && Object.values(draft.why).every(reason => typeof reason === 'string'));
// returned: the messages beside the words, with why each was refused where it was. A record of an earlier version has none, and a damaged one is left out alone.
// Words whose recipients cannot be read are for nobody until the owner chooses, never for the lead.
function sound({ returned, ...typed }) {
  const { pictures, targets, gone, ...words } = typed, box = isWhole(typed) ? typed : { ...words, nobody: true };
  const whole = Array.isArray(returned) ? returned.filter(isReturned).slice(-MOST_RETURNED) : [];
  return whole.length ? { ...box, returned: whole } : box;
}
const namesIn = ({ returned = [], ...box }) => [box, ...returned].flatMap(({ pictures = [] }) => pictures.map(({ name }) => name));

// The message with those of its pictures that are there, and how many are not.
function lacking({ pictures = [], missing = 0, ...draft }, there) {
  const lost = missing + pictures.length - there.length;
  return { ...draft, ...(there.length && { pictures: there }), ...(lost && { missing: lost }) };
}

// The rows of a record of this module, none where it cannot be read. A damaged one is set aside as it is.
function readRows(file, report) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') report(error); return { rows: [], readable: error.code === 'ENOENT' }; }
  try {
    const rows = JSON.parse(text);
    if (Array.isArray(rows)) return { rows, readable: true };
    throw new Error('The record is no list.');
  } catch (error) {
    report(error);
    try { fs.renameSync(file, `${file}.${randomUUID()}.corrupt`); } catch (failed) { report(failed); }
    return { rows: [], readable: false };
  }
}
// What the next start of the app would find, by terminal.
const savedDrafts = (file, report) => new Map(readRows(file, report).rows.filter(row => Array.isArray(row) && isTyped(row[1])));

// has: whether the workspace has the terminal; talked: whether it keeps a conversation, which its session then goes on with.
// loaded: whether the project list could be read. While it could not, a terminal that is not there proves nothing: its words and pictures stay on the disk as they are.
function createTypedDrafts({ file, has, talked = () => false, loaded = () => true, report }) {
  const folder = path.join(path.dirname(file), 'typed-draft-pictures');
  // files: what lies in the folder, by name, with its size. held: the rows no terminal could be found for while the project list is unread, as they were written.
  let kept = null, files = new Map(), held = [];
  const named = () => new Set([...kept.values()].flatMap(namesIn));
  // A folder that leads elsewhere is somebody else's: nothing in it is read, written or removed, and a picture then counts as not kept.
  function isOwn() {
    try { return !fs.lstatSync(folder).isSymbolicLink(); } catch (error) { if (error.code !== 'ENOENT') report(error); return error.code === 'ENOENT'; }
  }
  // One that cannot be removed now goes with the next change or start.
  function sweep() {
    if (!files.size || !loaded() || !isOwn()) return;
    const wanted = named();
    for (const name of files.keys()) if (!wanted.has(name)) {
      try { fs.rmSync(path.join(folder, name), { force: true }); files.delete(name); } catch (error) { report(error); }
    }
  }
  function save() {
    const rows = [...held, ...[...kept].slice(-MOST)], wanted = named();
    // On the disk for good before a picture of the record before goes.
    const flush = wanted.size > 0 || files.size > 0;
    try { if (rows.length) writeFileAtomic(file, JSON.stringify(rows), undefined, { flush }); else fs.rmSync(file, { force: true }); }
    catch (error) {
      report(error);
      // Older words are worse than none, unless words of other terminals go with them.
      if (held.length) return;
      try { fs.rmSync(file, { force: true }); } catch (failed) { report(failed); return; }
    }
    sweep();
  }
  function read() {
    if (kept && !(held.length && loaded())) return kept;
    let rows = kept && [...held, ...kept], readable = true;
    if (!rows) ({ rows, readable } = readRows(file, report));
    const sized = name => [name, fs.lstatSync(path.join(folder, name)).size];
    try { if (isOwn()) files = new Map(fs.readdirSync(folder).filter(name => OURS.test(name)).map(sized)); } catch (error) { if (error.code !== 'ENOENT') report(error); }
    const found = rows, known = found.filter(row => Array.isArray(row) && has(row[0]) && isTyped(row[1]));
    kept = new Map(known.map(([id, typed]) => [id, sound(typed)]));
    held = loaded() ? [] : found.filter(row => !known.includes(row));
    if (known.length + held.length < found.length) save(); else if (readable) sweep();
    return kept;
  }
  // The box and the messages with their pictures on the disk: the page gives a picture whole once and by its name from then on.
  function withFiles({ returned = [], ...box }) {
    const wanted = new Set([...named(), ...namesIn({ ...box, returned })]), own = isOwn();
    let room = PICTURE_ROOM - [...files].reduce((sum, [name, size]) => sum + (wanted.has(name) ? size : 0), 0);
    const holds = ({ name, data }) => {
      if (!own) return false;
      if (files.has(name)) return true;
      if (!isPicture(data) || data.length > room) return false;
      try { writeFileAtomic(path.join(folder, name), data, undefined, { flush: true }); } catch (error) { report(error); return false; }
      files.set(name, data.length); room -= data.length;
      return true;
    };
    const [words, ...messages] = [box, ...returned].map(draft => lacking(draft, (draft.pictures ?? []).filter(holds).map(({ name }) => ({ name }))));
    return { ...words, ...(messages.length && { returned: messages }) };
  }
  function withData(draft) {
    const own = !!draft.pictures?.length && isOwn();
    return lacking(draft, (draft.pictures ?? []).flatMap(({ name }) => {
      let data;
      if (own) try { data = fs.readFileSync(path.join(folder, name), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') report(error); }
      return isPicture(data) ? [{ name, data }] : [];
    }));
  }
  const back = ({ returned, ...typed }) => ({ ...withData(typed), ...(returned && { returned: returned.map(withData) }) });
  // typed: null once the box holds none. at: when they were kept, for the page to tell a message sent since; the page says it of words it only hands on.
  function keep(terminalId, typed) {
    const had = read().delete(terminalId), holds = has(terminalId) && isTyped(typed);
    if (holds) {
      kept.set(terminalId, { ...withFiles(sound(typed)), at: Number.isFinite(typed.at) ? typed.at : Date.now() });
    }
    if (had || holds) save();
  }
  return {
    // started: when this app did, so the page knows a message replayed without its own time, which has the one it was read at.
    // With a terminal, the names of the pictures kept of it: the page offers one there was no room for again once there may be (draft-keep.ts).
    all: terminalId => terminalId !== undefined ? namesIn(read().get(terminalId) ?? {})
      : ({ started: Date.now() - Math.ceil(process.uptime() * 1000), kept: [...read()].map(([id, typed]) => [id, { ...back(typed), talked: talked(id) }]) }),
    keep,
    // A message main has and no conversation will get by itself, among the unsent ones of its terminal. True once it is on the disk whole; else all is as before.
    giveBack({ terminalId, command, message: { clientMessageId: id, text, images = [] } }) {
      const before = read().get(terminalId) ?? null, { returned = [], ...box } = before ?? { text: '', quote: null, revision: 0 }, others = returned.filter(draft => draft.id !== id);
      if (others.length >= MOST_RETURNED) return false;
      const pictures = images.map(data => ({ name: randomUUID(), data }));
      keep(terminalId, { ...box, returned: [...others, { id, text: command ? `!${text}` : text, quote: null, ...(pictures.length && { pictures }) }] });
      if (savedDrafts(file, report).get(terminalId)?.returned?.some(draft => draft.id === id && !draft.missing)) return true;
      keep(terminalId, before);
      return false;
    },
  };
}

const KEPT_LOOK_MS = 1000;
const isKept = row => typeof row?.terminalId === 'string' && typeof row.message?.clientMessageId === 'string' && typeof row.message.text === 'string'
  && isListOf(row.message.images, isPicture);

// The owner's messages no session had as the app closed for an update (router.cjs pauseTurns), for its next start. Each goes out once its pane has a
// conversation open, and is off the disk before. threadOf: the conversation a pane has, null while its CLI has no number for it.
// Nothing here ends the app or its start: what cannot be done now waits on the disk for a later start.
function createHeldMessages({ file, threadOf, has, loaded = () => true, report, setTimer = setTimeout }) {
  // left: the panes the last start left a message for, also once it is out.
  // waiting: the rows of a pane the running app has, held by itself or by a session whose CLI has not taken them.
  let rows = null, left = null, waiting = () => [];
  function read() {
    if (!rows) { rows = readRows(file, report).rows.filter(isKept); left = new Set(rows.map(({ terminalId }) => terminalId)); }
    return rows;
  }
  function write(next) {
    if (next.length) writeFileAtomic(file, JSON.stringify(next), undefined, { flush: true }); else fs.rmSync(file, { force: true });
    rows = next;
  }
  const others = ids => read().filter(({ message }) => !ids.includes(message.clientMessageId));
  function drop(ids) {
    const next = others(ids);
    if (next.length === read().length) return true;
    try { write(next); return true; } catch (error) { report(error); return false; }
  }
  return {
    drop,
    // One that cannot be written throws: its sender then has the words back.
    keep(row) { write([...others([row.message.clientMessageId]), { ...row, threadId: threadOf(row.terminalId) }]); },
    keptFor(terminalId) { read(); return left.has(terminalId); },
    readWaiting(accessor) { waiting = accessor; },
    // The owner's messages and `!` commands for a pane that no CLI has, saved here or waiting in the router: read only, and one may be in both.
    unsent: terminalId => [...read().filter(row => row.terminalId === terminalId), ...waiting(terminalId)]
      .map(({ command, message: { clientMessageId: id, text, images } }) => ({ id, text: command ? `!${text}` : text, pictures: images })),
    // Before the page asks for the unsent words. reopens: whether this start opens the pane by itself. A message whose conversation it does not open, or that had none
    // to open again, would wait unseen: giveBack (createTypedDrafts) shows it unsent instead.
    returnUnopened(reopens, giveBack) {
      try {
        if (!loaded()) return;
        for (const row of [...read()]) if (has(row.terminalId) && !(row.threadId && reopens(row.terminalId)) && giveBack(row)) {
          const ids = [row.message.clientMessageId];
          // The owner has it now, so this start does not send it either way.
          if (!drop(ids)) rows = others(ids);
        }
      } catch (error) { report(error); }
    },
    // sessions: the native sessions, read at every look.
    start(sessions) {
      const look = () => {
        try {
          for (const row of [...read()]) {
            const { terminalId, message } = row;
            if (loaded() && !has(terminalId)) drop([message.clientMessageId]);
            else if (sessions()?.takesKept(terminalId) && drop([message.clientMessageId])) void sessions().sendKept(row).catch(report);
          }
        } catch (error) { report(error); return; }
        if (read().length) setTimer(look, KEPT_LOOK_MS)?.unref?.();
      };
      look();
    },
  };
}

module.exports = { createTypedDrafts, createHeldMessages, savedDrafts };
