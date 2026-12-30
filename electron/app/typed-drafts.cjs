// The words typed in each terminal's message box and not sent, and the messages that were refused, for the next start of the app. The page says them (draft-keep.ts) and main writes them before it
// hears anything else of the page: a removal is on disk before the message it was made for goes out, so an app that is ended between the two never has it twice.
// The pictures of the box and of the refused messages lie beside the record, each a file of its own, and the record names them. New ones are written before the record and those it names no more go after
// it, so an app ended at any moment leaves the record of before or the new one, each with its pictures; what lies there unnamed goes at the next start.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../atomic-write.cjs');

const MONTH = 30 * 24 * 3600 * 1000;

// A record kept for its messages alone.
const isBlankBox = ({ text, quote, revision: _revision, at: _at, ...more }) => !text && !quote && !Object.keys(more).length;
// OURS: a picture's file, or what a write of one that never ended left (atomic-write.cjs); nothing else in the folder is touched.
// PICTURE_ROOM: the bytes the pictures of all terminals take at most: three of the largest a message takes. One with no room is left out, and its message says how many it lacks.
// MAX_LENGTH: the longest message a CLI is sent (features/native-session/validate.cjs), with the `!` of a command: one that came back is kept whole. What the page types is kept up to its own limit.
const MOST = 20, MAX_LENGTH = 262_145, PICTURE_ROOM = 32_000_000, NAME = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const OURS = new RegExp(`${NAME.source.slice(0, -1)}(?:\\.${NAME.source.slice(1, -1)}\\.tmp)?$`);
// The pictures a message may take to a CLI (features/native-session/validate.cjs).
const isPicture = data => typeof data === 'string' && data.length <= 10 * 1024 * 1024 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(data);
const isQuote = quote => quote === null || typeof quote?.who === 'string' && typeof quote.excerpt === 'string';
const isTyped = typed => typeof typed?.text === 'string' && isQuote(typed.quote) && typed.text.length + (typed.quote ? typed.quote.who.length + typed.quote.excerpt.length : 0) <= MAX_LENGTH;
const isListOf = (list, sound) => list === undefined || Array.isArray(list) && list.every(sound);
const isTarget = target => [target?.seat, target?.name].every(word => typeof word === 'string') && (target.lead === undefined || target.lead === true)
  && (target.copy === undefined || ['runId', 'of', 'title'].every(part => typeof target.copy?.[part] === 'string'));
// The video of a draft (KeptClip, src/features/native-session/draft-clip.ts): what is said of it, and its pictures as those of the draft are, the cover first.
const isNamed = picture => NAME.test(picture?.name), isWords = value => value === null || typeof value === 'string';
const isClip = clip => typeof clip?.name === 'string' && [clip.seconds, clip.width, clip.height].every(Number.isFinite) && isWords(clip.path) && isWords(clip.said)
  && typeof clip.quiet === 'string' && clip.name.length + (clip.said?.length ?? 0) <= MAX_LENGTH && Array.isArray(clip.pictures) && clip.pictures.length > 0 && clip.pictures.every(isNamed);
// The files that go with it, each by its path (AttachedFile, src/shared/types.ts), with the most a message takes (src/features/native-session/attached-files.ts).
const MOST_FILES = 10;
const isFile = file => [file?.name, file?.path].every(word => typeof word === 'string' && word) && (file.size === null || Number.isSafeInteger(file.size) && file.size >= 0)
  && (file.folder === undefined || file.folder === true);
const areFiles = files => isListOf(files, isFile) && (files?.length ?? 0) <= MOST_FILES;
const isAimed = ({ targets, gone }) => isListOf(targets, isTarget) && isListOf(gone, name => typeof name === 'string');
const isWhy = why => why === undefined || !!why && Object.values(why).every(reason => typeof reason === 'string');
// missing: how many of its pictures or files are gone. reading: how many videos, pictures or files of it are being read now, as the page says it.
// notRead: how many of them had not been read whole as the app or the page ended; unread: what was said of those, or of one that failed; stands: why a message that was
// to go did not (KeptWords, src/shared/types.ts, which has `room` too). These three stay until the owner sees to them, and hold nothing up.
const isNumber = number => number === undefined || Number.isSafeInteger(number) && number > 0;
const isSaid = words => words === undefined || typeof words === 'string' && words.length <= MAX_LENGTH;
const isWhole = draft => (draft.id === undefined || typeof draft.id === 'string') && isWhy(draft.doubt) && isListOf(draft.pictures, isNamed) && (draft.clip === undefined || isClip(draft.clip)) && areFiles(draft.files) && isAimed(draft)
  && isWhy(draft.why) && [draft.missing, draft.reading, draft.notRead].every(isNumber) && [draft.unread, draft.stands, draft.room].every(isSaid);
const isMessage = draft => isTyped(draft) && typeof draft.id === 'string';
// How many pictures a message lacks without this video: the sheets, which are what goes with it.
const sheetsOf = clip => Math.max(1, (Array.isArray(clip?.pictures) ? clip.pictures.length : 0) - 1);
// A damaged draft with all of it that is sound, and in `missing` how many of its parts are not. Words whose recipients cannot be read, or that name none and lack
// something, are for nobody until the owner chooses, never for the lead.
function mended(draft) {
  if (isWhole(draft)) return draft;
  const { id, pictures, clip, files, targets, gone, why, doubt, room, missing, reading, notRead, unread, stands, ...words } = draft, aimed = isAimed(draft);
  const partsOf = (list, isSound) => Array.isArray(list) ? list.filter(isSound) : [], countOf = list => Array.isArray(list) ? list.length : list === undefined ? 0 : 1;
  const own = partsOf(pictures, isNamed), named = partsOf(files, isFile).slice(0, MOST_FILES), film = isClip(clip);
  const lost = countOf(pictures) - own.length + countOf(files) - named.length + (film || clip === undefined ? 0 : sheetsOf(clip)) + (isNumber(missing) ? missing ?? 0 : 0);
  // A doubt that cannot be read is still one.
  return { ...(typeof id === 'string' && { id }), ...words, ...(doubt !== undefined && { doubt: isWhy(doubt) ? doubt : { '': '' } }), ...(room && isSaid(room) && { room }), ...(own.length && { pictures: own }), ...(film && { clip }), ...(named.length && { files: named }), ...(aimed && { ...(targets && { targets }), ...(gone && { gone }) }),
    ...(why && isWhy(why) && { why }), ...(lost && { missing: lost }), ...(reading && isNumber(reading) && { reading }),
    ...(notRead && isNumber(notRead) && { notRead }), ...(unread && isSaid(unread) && { unread }), ...(stands && isSaid(stands) && { stands }), ...(!(aimed && targets?.length) && { nobody: true }) };
}
// returned: the messages beside the words, with why each was refused where it was. A record of an earlier version has none, and one whose words cannot be read is left out alone.
const isIntact = ({ returned = [], ...box }) => isWhole(box) && Array.isArray(returned) && returned.every(draft => isMessage(draft) && isWhole(draft));
function sound({ returned, ...box }) {
  const messages = Array.isArray(returned) ? returned.filter(isMessage).map(mended) : [];
  return { ...mended(box), ...(messages.length && { returned: messages }) };
}
// A row of the record as a start finds it: what was being read as the app ended was not read, and nothing is read now. The same row where nothing was.
function atStart(row) {
  const [id, box] = Array.isArray(row) ? row : [], returned = Array.isArray(box?.returned) ? box.returned : [];
  const wasRead = draft => !!draft?.reading && isNumber(draft.reading);
  if (![box, ...returned].some(wasRead)) return row;
  const cut = draft => {
    if (!wasRead(draft)) return draft;
    const { reading, ...rest } = draft;
    return { ...rest, notRead: reading + (rest.notRead && isNumber(rest.notRead) ? rest.notRead : 0) };
  };
  return [id, { ...cut(box), ...(returned.length && { returned: returned.map(cut) }) }];
}
const namesIn = ({ returned = [], ...box }) => [box, ...returned].flatMap(({ pictures = [], clip }) => [...pictures, ...clip?.pictures ?? []].map(({ name }) => name));

// What the page says of a message that waited where a CLI may have read it: the doubt of the lead's way ('') in src/features/native-session/draft-handoff.ts.
const UNSURE = '上次投递中断，无法确认是否送达。';

// Whether the lead may have a draft already: main knows it by its id then, and looks for it in the agent's saved conversation. Of others the draft names it says so in `doubt`.
const mayHaveIt = ({ id, doubt, waited }) => typeof id === 'string' && (waited === 'unsure' || typeof doubt?.[''] === 'string');
const without = (reasons = {}) => { const { '': _, ...others } = reasons; return Object.keys(others).length ? others : null; };
// A message as main marks it from what the page says and what it was before. waited: main itself gave it back and it still waits (true, or 'unsure' where a CLI may have read
// it), or, with a doubt of the lead in the page's words, the page said that the lead may have it: 'unsure' as well, by which version 1.7.5-beta.11 keeps the warning.
const isGiven = ({ waited, doubt }) => !!waited && doubt?.[''] === undefined;
function marked({ doubt: said, ...rest }, before) {
  const doubt = said && Object.fromEntries(Object.entries(said).map(([way, reason]) => [way, reason || UNSURE])), draft = { ...rest, ...(doubt && { doubt }) }, others = without(doubt);
  if (before && isGiven(before)) return { ...rest, waited: before.waited, ...(others && { doubt: others }) };
  return mayHaveIt(draft) ? { ...draft, waited: 'unsure' } : draft;
}
// What is left of a draft once the lead has it: the same for the others who may lack it, else nothing.
function forOthers({ waited, doubt, targets = [], ...draft }) {
  const others = without(doubt);
  return others || draft.why ? { ...draft, ...(others && { doubt: others }), targets: targets.filter(({ lead }) => !lead) } : null;
}

// Those of the pictures that fit in what is left of the room, in their order.
function fitting(room) {
  return pictures => pictures.filter(({ length }) => length <= room && (room -= length, true));
}

// The message with those of its pictures that are there (of: what is there of a list of them), and how many are not. A video needs all of its own: without one it is
// left out, and its sheets, which are what goes with the message, count among those.
function lacking({ pictures = [], missing = 0, clip, ...draft }, of) {
  const there = of(pictures), parts = clip ? of(clip.pictures) : [], whole = !!clip && parts.length === clip.pictures.length;
  const lost = missing + pictures.length - there.length + (clip && !whole ? sheetsOf(clip) : 0);
  return { ...draft, ...(there.length && { pictures: there }), ...(whole && { clip: { ...clip, pictures: parts } }), ...(lost && { missing: lost }) };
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
    return { rows: [], readable: false, damaged: true };
  }
}
// Of what was set aside as damaged, that which has lain so for a month goes: `<name>.corrupt`, isOurs saying which names are ours. A new name leaves a file the time it was
// written at, so its age counts from the later of that and its last change of any kind. Asked for only once the record that stands was read whole.
function clearSetAside(folder, isOurs, report) {
  let names;
  try { names = fs.readdirSync(folder); } catch (error) { if (error.code !== 'ENOENT') report(error); return; }
  for (const name of names) if (name.endsWith('.corrupt') && isOurs(name.slice(0, -'.corrupt'.length))) try {
    const file = path.join(folder, name), info = fs.lstatSync(file);
    if (info.isFile() && Date.now() - Math.max(info.mtimeMs, info.ctimeMs) > MONTH) fs.rmSync(file, { force: true });
  } catch (error) { report(error); }
}
function clearRecordsAside(file, report) {
  const start = `${path.basename(file)}.`;
  clearSetAside(path.dirname(file), name => name.startsWith(start) && NAME.test(name.slice(start.length)), report);
}
// What the next start of the app would find, by terminal.
const savedDrafts = (file, report) => new Map(readRows(file, report).rows.filter(row => Array.isArray(row) && isTyped(row[1])));

// has: whether the workspace has the terminal; talked: whether it keeps a conversation, which its session then goes on with.
// loaded: whether the project list could be read. While it could not, a terminal that is not there proves nothing: its words and pictures stay on the disk as they are.
function createTypedDrafts({ file, has, talked = () => false, loaded = () => true, report }) {
  const folder = path.join(path.dirname(file), 'typed-draft-pictures');
  // files: what lies in the folder, by name, with its size. held: the rows no terminal could be found for while the project list is unread, as they were written.
  // hurt: the record was damaged, and its pictures are not set aside yet. stale: the record could be neither written nor removed, so it is an older one.
  // unheld: the terminals with a picture the page has and the disk does not, as the page last said them: only that is lost with the page. One a draft says it lacks is gone already.
  let kept = null, files = new Map(), held = [], hurt = false, stale = false;
  const unheld = new Set();
  const named = () => new Set([...kept.values()].flatMap(namesIn));
  // A folder that leads elsewhere is somebody else's: nothing in it is read, written or removed, and a picture then counts as not kept.
  function isOwn() {
    try { return !fs.lstatSync(folder).isSymbolicLink(); } catch (error) { if (error.code !== 'ENOENT') report(error); return error.code === 'ENOENT'; }
  }
  function isOnDisk(name) {
    try { return fs.lstatSync(path.join(folder, name)).size > 0; } catch { return false; }
  }
  // One that cannot be removed now goes with the next change or start.
  function sweep() {
    if (!isOwn()) return;
    if (hurt) setPicturesAside();
    if (!loaded() || !files.size) return;
    const wanted = named();
    for (const name of files.keys()) if (!wanted.has(name)) {
      try { fs.rmSync(path.join(folder, name), { force: true }); files.delete(name); } catch (error) { report(error); }
    }
  }
  // A damaged record says no more which pictures were its own, so none that lies there unnamed is deleted: under its new name nothing here touches it.
  // Also while the project list is unread: the next start finds a whole record and would delete them. A row held as it was written may be damaged itself, so its text is asked.
  function setPicturesAside() {
    hurt = false;
    const wanted = named(), heldText = JSON.stringify(held);
    for (const name of [...files.keys()]) if (NAME.test(name) && !wanted.has(name) && !heldText.includes(name)) {
      files.delete(name);
      try { fs.renameSync(path.join(folder, name), path.join(folder, `${name}.corrupt`)); } catch (error) { report(error); }
    }
  }
  function save() {
    const rows = [...held, ...[...kept].slice(-MOST)], wanted = named();
    // On the disk for good before a picture of the record before goes.
    const flush = wanted.size > 0 || files.size > 0;
    stale = false;
    try { if (rows.length) writeFileAtomic(file, JSON.stringify(rows), undefined, { flush }); else fs.rmSync(file, { force: true }); }
    catch (error) {
      report(error);
      // Older words are worse than none, unless words of other terminals go with them.
      stale = true;
      if (held.length) return;
      try { fs.rmSync(file, { force: true }); stale = false; } catch (failed) { report(failed); return; }
    }
    sweep();
  }
  function read() {
    if (kept && !(held.length && loaded())) return kept;
    let rows = kept && [...held, ...kept], readable = true, damaged = false, ended = false;
    if (!rows) {
      ({ rows, readable, damaged = false } = readRows(file, report));
      const now = rows.map(atStart);
      ended = now.some((row, index) => row !== rows[index]); rows = now;
    }
    const sized = name => [name, fs.lstatSync(path.join(folder, name)).size];
    try { if (isOwn()) files = new Map(fs.readdirSync(folder).filter(name => OURS.test(name)).map(sized)); } catch (error) { if (error.code !== 'ENOENT') report(error); }
    const found = rows, known = found.filter(row => Array.isArray(row) && has(row[0]) && isTyped(row[1]));
    const broken = found.some(row => !Array.isArray(row) || has(row[0]) && !(isTyped(row[1]) && isIntact(row[1])));
    // The record as it was found, for a look by hand: what is written next has only what could be read.
    if (broken) try { fs.copyFileSync(file, `${file}.${randomUUID()}.corrupt`); } catch (error) { report(error); }
    hurt ||= broken || damaged;
    const whole = readable && !hurt && loaded();
    kept = new Map(known.map(([id, typed]) => [id, sound(typed)]));
    held = loaded() ? [] : found.filter(row => !known.includes(row));
    if (broken || ended || known.length + held.length < found.length) save(); else if (readable || damaged) sweep();
    if (whole) {
      clearRecordsAside(file, report);
      if (isOwn()) clearSetAside(folder, name => NAME.test(name), report);
    }
    return kept;
  }
  // What is left for others beside these pictures, by name.
  function roomBeside(names) {
    const wanted = new Set(names);
    return PICTURE_ROOM - [...files].reduce((sum, [name, size]) => sum + (wanted.has(name) ? size : 0), 0);
  }
  // The box and the messages with their pictures on the disk: the page gives a picture whole once and by its name from then on.
  function withFiles({ returned = [], ...box }) {
    const own = isOwn();
    let room = roomBeside([...named(), ...namesIn({ ...box, returned })]);
    const holds = ({ name, data }) => {
      if (!own) return false;
      if (files.has(name)) return true;
      if (!isPicture(data) || data.length > room) return false;
      try { writeFileAtomic(path.join(folder, name), data, undefined, { flush: true }); } catch (error) { report(error); return false; }
      files.set(name, data.length); room -= data.length;
      return true;
    };
    const [words, ...messages] = [box, ...returned].map(draft => lacking(draft, pictures => pictures.filter(holds).map(({ name }) => ({ name }))));
    return { ...words, ...(messages.length && { returned: messages }) };
  }
  function withData({ waited, doubt, ...draft }, t) {
    const own = namesIn(draft).length > 0 && isOwn();
    const whole = lacking(draft, pictures => pictures.flatMap(({ name }) => {
      let data;
      if (own) try { data = fs.readFileSync(path.join(folder, name), 'utf8'); } catch (error) { if (error.code !== 'ENOENT') report(error); }
      return isPicture(data) ? [{ name, data }] : [];
    }));
    const unsure = { ...(waited === 'unsure' && { '': UNSURE }), ...doubt }, said = Object.entries(unsure).map(([way, reason]) => [way, reason === UNSURE ? t(UNSURE) : reason]);
    return said.length ? { ...whole, doubt: Object.fromEntries(said) } : whole;
  }
  const back = ({ returned, ...typed }, t) => ({ ...withData(typed, t), ...(returned && { returned: returned.map(draft => withData(draft, t)) }) });
  // typed: null once the box holds none. at: when they were kept, for the page to tell a message sent since; the page says it of words it only hands on.
  function keep(terminalId, typed) {
    const { returned: before = [] } = read().get(terminalId) ?? {}, was = new Map(before.map(draft => [draft.id, draft]));
    const had = read().delete(terminalId), holds = has(terminalId) && isTyped(typed);
    if (holds) {
      const { returned, ...box } = withFiles(sound(typed));
      kept.set(terminalId, { ...marked(box), ...(returned && { returned: returned.map(draft => marked(draft, was.get(draft.id))) }), at: Number.isFinite(typed.at) ? typed.at : Date.now() });
    }
    if (had || holds) save();
  }
  function keepOfPage(terminalId, typed) {
    keep(terminalId, typed);
    const own = isOwn(), row = read().has(terminalId) ? sound(typed) : {};
    if (namesIn(row).some(name => !own || !files.has(name))) unheld.add(terminalId); else unheld.delete(terminalId);
  }
  return {
    // started: when this app did, so the page knows a message replayed without its own time, which has the one it was read at.
    // With a terminal, the names of the pictures kept of it: the page offers one there was no room for again once there may be (draft-keep.ts).
    all: (terminalId, t = text => text) => terminalId !== undefined ? namesIn(read().get(terminalId) ?? {})
      : ({ started: Date.now() - Math.ceil(process.uptime() * 1000), kept: [...read()].map(([id, typed]) => [id, { ...back(typed, t), talked: talked(id) }]) }),
    keep: keepOfPage,
    // Whether the end of the page would lose a picture of an unsent message. Another program may have removed or emptied one written here.
    unheld: () => stale || [...unheld].some(id => read().has(id)) || (read(), [...named()].some(name => files.has(name) && !isOnDisk(name))),
    // Whether a message given back below still waits there: one the owner took into the box, sent again or discarded does not.
    // The page is told of the mark only what UNSURE says.
    stands: terminalId => !!read().get(terminalId)?.returned?.some(isGiven),
    // The ids of those a CLI may have read, the box's words among them; and one of them its agent's own saved conversation has (router.cjs arrived): it is unsent no more.
    unsure(terminalId) {
      const { returned = [], ...box } = read().get(terminalId) ?? {};
      return [box, ...returned].filter(mayHaveIt).map(({ id }) => id);
    },
    arrived(terminalId, id) {
      const { returned = [], ...box } = read().get(terminalId) ?? {}, has = draft => draft.id === id && mayHaveIt(draft);
      if (![box, ...returned].some(has)) return;
      const { revision, at } = box, left = returned.flatMap(draft => has(draft) ? forOthers(draft) ?? [] : draft);
      const words = has(box) ? forOthers(box) ?? { text: '', quote: null, revision, at } : box;
      if (left.length || !isBlankBox(words)) kept.set(terminalId, { ...words, ...(left.length && { returned: left }) }); else kept.delete(terminalId);
      save();
    },
    // How many drafts have something attached that is still being read.
    attaching: () => [...read().values()].flatMap(({ returned = [], ...box }) => [box, ...returned]).filter(({ reading }) => reading).length,
    // A message main has and no conversation will get by itself, among the unsent ones of its terminal. True once it is on the disk, whole but for the pictures there is
    // no room for beside the others; else all is as before. unsure: a CLI may have read it. missing: how many of its pictures were left out before.
    giveBack({ terminalId, command, unsure, message: { clientMessageId: id, text, images = [], missing: lost = 0 } }) {
      const before = read().get(terminalId) ?? null, { returned = [], ...box } = before ?? { text: '', quote: null, revision: 0 }, others = returned.filter(draft => draft.id !== id);
      // The page may have it already, whole, as one that may have been delivered: then it is there once, and says so.
      if (box.id === id && mayHaveIt(box)) return savedDrafts(file, report).get(terminalId)?.id === id;
      const known = returned.find(draft => draft.id === id && mayHaveIt(draft) && !draft.missing);
      if (known) {
        const { doubt, ...rest } = known, more = without(doubt);
        kept.set(terminalId, { ...before, returned: returned.map(draft => draft === known ? { ...rest, waited: 'unsure', ...(more && { doubt: more }) } : draft) }); save();
        return !!savedDrafts(file, report).get(terminalId)?.returned?.some(draft => draft.id === id);
      }
      const pictures = fitting(roomBeside(named()))(images).map(data => ({ name: randomUUID(), data })), missing = lost + images.length - pictures.length;
      const draft = { id, text: command ? `!${text}` : text, quote: null, waited: unsure ? 'unsure' : true, ...(pictures.length && { pictures }), ...(missing && { missing }) };
      keep(terminalId, { ...box, returned: [...others, draft] });
      if (savedDrafts(file, report).get(terminalId)?.returned?.some(kept => kept.id === id && (kept.missing ?? 0) === missing)) return true;
      keep(terminalId, before);
      return false;
    },
  };
}

const KEPT_LOOK_MS = 1000;
const isKept = row => typeof row?.terminalId === 'string' && typeof row.message?.clientMessageId === 'string' && typeof row.message.text === 'string'
  && isListOf(row.message.images, isPicture);

const idOf = ({ message }) => message.clientMessageId, countOf = rows => rows.filter(({ unsent }) => unsent).length;
// The rows as they were before those a quit wrote (added) and marked.
const beforeQuit = (rows, quit) => rows.filter(row => !quit?.added.has(idOf(row))).map(row => {
  if (!quit?.marked.has(idOf(row))) return row;
  const { unsent, unsure, ...before } = row;
  return before;
});
// The rows (next) with these messages marked as not sent and the others as they are, or marked as well (all). quit: which of them were added and marked.
function markUnsent(before, items, all) {
  const fits = fitting(PICTURE_ROOM), marked = new Map(items.map(row => {
    const { images = [], ...message } = row.message, kept = fits(images), missing = images.length - kept.length;
    return [idOf(row), { ...row, unsent: true, message: { ...message, images: kept, ...(missing && { missing }) } }];
  }));
  const ids = new Set(before.map(idOf)), sent = new Set(before.filter(({ unsent }) => !unsent).map(idOf));
  const next = [...before.filter(row => !marked.has(idOf(row))).map(row => all ? { ...row, unsent: true } : row), ...marked.values()];
  return { next, quit: { added: new Set(next.map(idOf).filter(id => !ids.has(id))), marked: new Set(next.filter(row => row.unsent && sent.has(idOf(row))).map(idOf)) } };
}

// The rows of kept messages, here as on the disk. left: the panes the last start left one for, also once it is out. stale: the disk still has rows that are gone here, for want of a write.
function createRowFile(file, report) {
  let rows = null, left = null, stale = false;
  function read() {
    if (!rows) {
      const found = readRows(file, report);
      rows = found.rows.filter(isKept); left = new Set(rows.map(({ terminalId }) => terminalId));
      if (found.readable && rows.length === found.rows.length) clearRecordsAside(file, report);
    }
    return rows;
  }
  function write(next) {
    if (next.length) writeFileAtomic(file, JSON.stringify(next), undefined, { flush: true }); else fs.rmSync(file, { force: true });
    rows = next; stale = false;
  }
  const others = ids => read().filter(row => !ids.includes(idOf(row)));
  return { read, write, others,
    // As write, for what must be gone here either way: where the disk does not take it, the next write does.
    settle(next) { try { write(next); } catch (error) { report(error); rows = next; stale = true; } },
    drop(ids) {
      const next = others(ids);
      if (next.length === read().length) return true;
      try { write(next); return true; } catch (error) { report(error); return false; }
    },
    paneLeft(terminalId) { read(); return left.has(terminalId); },
    isStale: () => stale };
}

// The owner's messages no session had as the app closed for an update (router.cjs pauseTurns), for its next start. Each goes out once its pane has a
// conversation open, and is off the disk before. Those no CLI had taken at a quit (router.cjs leaveWaiting) lie here too, marked `unsent`: a CLI may have
// read one, so the next start only shows them, and none is sent by itself. threadOf: the conversation a pane has, null while its CLI has no number for it.
// Nothing here ends the app or its start: what cannot be done now waits on the disk for a later start.
function createHeldMessages({ file, threadOf, has, loaded = () => true, report, setTimer = setTimeout }) {
  // waiting: the rows of a pane the running app has, held by itself or by a session whose CLI has not taken them.
  // standing: whether a message given back still waits among the unsent ones of a pane. attaching: how many drafts wait for what is attached to them: the app's end cuts
  // that off, so they are not sent either.
  // quit: the messages leaveUnsent wrote (added) and the rows it marked, by id, until it is called again or released.
  const { read, write, settle, drop, others, paneLeft, isStale } = createRowFile(file, report);
  // given: those given back, where they lie (createTypedDrafts).
  let waiting = () => [], standing = () => false, attaching = () => 0, given = null, quit = null;
  const marking = (items, all) => markUnsent(beforeQuit(read(), quit), items.map(row => ({ ...row, threadId: threadOf(row.terminalId) })), all);
  return {
    drop,
    // One that cannot be written throws: its sender then has the words back.
    keep(row) {
      write([...others([idOf(row)]), { ...row, threadId: threadOf(row.terminalId) }]);
      // It is a row of its own now, whatever leaveUnsent made of it.
      quit?.added.delete(idOf(row)); quit?.marked.delete(idOf(row));
    },
    keptFor: paneLeft,
    readWaiting(accessor) { waiting = accessor; },
    readStanding(accessor) { standing = accessor; },
    readAttaching(accessor) { attaching = accessor; },
    readGiven(drafts) { given = drafts; },
    // The ids of the messages of this pane nobody can tell the arrival of since an earlier start, and one of them that did arrive: it stands nowhere any more.
    unsure: terminalId => [...read().filter(row => row.unsent && row.unsure && row.terminalId === terminalId).map(idOf), ...given?.unsure(terminalId) ?? []],
    arrived(terminalId, id) {
      if (read().some(row => row.unsent && row.unsure && row.terminalId === terminalId && idOf(row) === id)) settle(others([id]));
      given?.arrived(terminalId, id);
    },
    // Whether a message for this pane stands as not sent, until the owner has seen to it.
    stands: terminalId => read().some(row => row.unsent && row.terminalId === terminalId) || standing(terminalId),
    // The app is about to end: these messages lie here for the owner alone, in place of those of an earlier call, with pictures as far as PICTURE_ROOM goes.
    // all: so do the rows an update left and nobody has yet. count: how many stand here then; error: why the disk did not take them, all being as before.
    leaveUnsent(items, all) {
      let count = items.length + attaching();
      try {
        const { next, quit: changed } = marking(items, all);
        count = countOf(next) + attaching();
        if (next.length || quit || isStale()) write(next);
        quit = changed;
        return { count };
      } catch (error) { report(error); return { count, error }; }
    },
    countUnsent: items => countOf(marking(items, true).next) + attaching(),
    // The app stays after all: everything as before leaveUnsent, without these messages, which go their way now.
    release(ids = []) {
      if (quit || ids.length) settle(beforeQuit(read(), quit).filter(row => !ids.includes(idOf(row))));
      quit = null;
    },
    // The owner's messages and `!` commands for a pane that no CLI has, saved here or waiting in the router: read only, and one may be in both.
    unsent: terminalId => [...read().filter(row => row.terminalId === terminalId), ...waiting(terminalId)]
      .map(({ command, message: { clientMessageId: id, text, images } }) => ({ id, text: command ? `!${text}` : text, pictures: images })),
    // Before the page asks for the unsent words. reopens: whether this start opens the pane by itself. A message whose conversation it does not open, or that had none
    // to open again, would wait unseen: giveBack (createTypedDrafts) shows it unsent instead, as it does every one a quit left.
    returnUnopened(reopens, giveBack) {
      try {
        if (!loaded()) return;
        for (const row of [...read()]) if (has(row.terminalId) && (row.unsent || !(row.threadId && reopens(row.terminalId))) && giveBack(row)) {
          // The owner has it now, so this start does not send it either way.
          settle(others([idOf(row)]));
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
            else if (!row.unsent && sessions()?.takesKept(terminalId) && drop([message.clientMessageId])) void sessions().sendKept(row).catch(report);
          }
        } catch (error) { report(error); return; }
        if (read().length) setTimer(look, KEPT_LOOK_MS)?.unref?.();
      };
      look();
    },
  };
}

module.exports = { createTypedDrafts, createHeldMessages, savedDrafts };
