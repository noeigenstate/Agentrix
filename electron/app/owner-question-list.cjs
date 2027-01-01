// The list of what waits for the owner's answer: an entry for each question of an agent's message, kept until it is answered or settled.
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('../atomic-write.cjs');
const { retryFileOperation } = require('../file-retry.cjs');
const { noLead } = require('../features/agents/interventions.cjs');
const { OWNER_LINE, createFenceReader } = require('../features/agents/owner-mention.mjs');
const { POSITION_NAMES, positionOf } = require('../shared/positions.mjs');

const MOST = 50, MAX_TEXT = 4000, WRITTEN_MS = 24 * 3600 * 1000, MAX_SEEN = 512, MAX_MESSAGE = 262_144, MOST_OPTIONS = 6, MAX_OPTION = 300;
const SPEAKER_FIELDS = ['kind', 'role', 'seatId', 'seatName', 'agent', 'model', 'runId'];

const ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])\s+/;
// Inline Markdown that shows as words alone: code, a link, bold and the reading view's marks (src/features/reading/markdown-marks.ts).
const INLINE = /(`+)(?!`)(.+?)(?<!`)\1(?!`)|\[([^\]]+)\]\([^()\s]+\)|(?<![\w*])(\*\*|==|!!|\+\+|\?\?)(?=\S)(.+?)(?<=\S)\4(?!\w)/g;
const plainOf = text => text.replace(INLINE, (_all, _tick, code, link, _mark, marked) => code ?? plainOf(link ?? marked));
const indentOf = line => /^\s*/.exec(line)[0].length;
const cut = (text, most) => text.length > most ? text.slice(0, most).replace(/[\ud800-\udbff]$/, '') : text;

function kindsOf(lines) {
  const inFence = createFenceReader();
  return lines.map(line => {
    if (inFence(line)) return 'code';
    if (!line.trim()) return 'blank';
    if (OWNER_LINE.test(line)) return 'call';
    if (/^(?: {4}|\t)/.test(line)) return 'deep';
    if (/^ {0,3}>/.test(line)) return 'quote';
    return /^ {0,3}#{1,6}\s/.test(line) ? 'heading' : ITEM.test(line) ? 'item' : 'text';
  });
}

// Where the list that begins at a line ends.
function listEnd(lines, kinds, from) {
  let end = from + 1;
  for (let at = end; at < lines.length; at++) {
    if (kinds[at] === 'blank') continue;
    const runsOn = kinds[at] === 'text' && at === end;
    if (kinds[at] === 'call' || kinds[at] !== 'item' && !runsOn && !/^\s/.test(lines[at])) break;
    end = at + 1;
  }
  return end;
}

// The items of a list, each as its lines: what is indented to the words of an item belongs to it.
function itemsOf(lines, kinds) {
  const items = [];
  let width = 0;
  lines.forEach((line, at) => {
    if (kinds[at] !== 'item' || items.length && indentOf(line) >= width) { items.at(-1).push(line); return; }
    items.push([line]);
    [{ length: width }] = ITEM.exec(line);
  });
  return items;
}
const optionOf = lines => cut(plainOf(lines.map(line => line.replace(ITEM, '').trim()).filter(Boolean).join(' ')), MAX_OPTION);

// The questions of a message, in order: each paragraph that calls the owner, and as its options the items of the list right under it. Items past the most
// options stay in the text, and so does a list under no words at all. An @ word alone calls for the paragraph after it.
function ownerQuestions(text) {
  if (typeof text !== 'string' || !text.includes('@')) return [];
  const lines = text.split(/\r?\n/), kinds = kindsOf(lines), found = [];
  const paragraphEnd = at => { while (['text', 'deep'].includes(kinds[at])) at++; return at; };
  const afterBlank = at => { while (kinds[at] === 'blank') at++; return at; };
  for (let from = 0; from < lines.length; from++) {
    if (kinds[from] !== 'call') continue;
    const first = lines[from].replace(OWNER_LINE, '').replace(/^[\s:：,，、]+/, '');
    let end = paragraphEnd(from + 1);
    if (!first && end === from + 1) end = paragraphEnd(afterBlank(end));
    const asked = [first, ...lines.slice(from + 1, end)].join('\n').trim(), list = afterBlank(end);
    const listed = kinds[list] === 'item' ? listEnd(lines, kinds, list) : list;
    const items = kinds[list] === 'item' ? itemsOf(lines.slice(list, listed), kinds.slice(list, listed)) : [];
    const options = asked ? items.splice(0, MOST_OPTIONS).map(optionOf).filter(Boolean) : [];
    const words = cut([asked, ...items.flat()].join('\n').trim(), MAX_TEXT);
    if (words) found.push({ text: words, options });
  }
  return found;
}

function recordSeen(seen, terminalId, key) {
  let keys = seen.get(terminalId);
  if (!keys) seen.set(terminalId, keys = new Set());
  if (keys.has(key)) return false;
  keys.add(key);
  if (keys.size > MAX_SEEN) keys.delete(keys.values().next().value);
  return true;
}

// Who said it, with nothing a record does not know.
const speakerOf = speaker => Object.fromEntries(SPEAKER_FIELDS.filter(field => typeof speaker?.[field] === 'string').map(field => [field, speaker[field]]));

// The key of what a member handed back (room-entries.cjs).
const isHandback = messageId => messageId.startsWith('role:handback:');

// The rows [terminalId, items] of a record; null while the disk does not give it. What is damaged in it is left out alone.
function readRows(file, report) {
  let text;
  try { text = retryFileOperation(() => fs.readFileSync(file, 'utf8'), { read: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    report(error);
    return null;
  }
  try {
    const rows = JSON.parse(text);
    if (!Array.isArray(rows)) throw new Error('The record is no list.');
    return rows.filter(row => Array.isArray(row) && Array.isArray(row[1]));
  } catch (error) {
    report(error);
    return [];
  }
}

const retryLater = (run, delay) => { setTimeout(run, delay).unref(); };

// A record by pane that outlasts the app. take: gets the rows of the last run, once. rows: what stands now. closing: whether the app is quitting: the panes
// it closes then settle nothing. A record that cannot be read yet is never written over: it is tried again, before each change too.
function keepRecord({ file, closing, report, take, rows, publish, later = retryLater }) {
  let written = null, delay = 1000, told = false, unread = true;
  const tell = error => { if (!told) report(error); told = true; };
  function load() {
    const found = unread && readRows(file, tell);
    if (!found) return;
    unread = false;
    take(found);
  }
  function save() {
    if (closing() || unread) return;
    const text = JSON.stringify(rows());
    if (text === written) return;
    try { writeFileAtomic(file, text, undefined, { flush: true }); written = text; } catch (error) { report(error); }
  }
  function again() {
    if (closing()) return;
    load();
    if (unread) { later(again, delay = Math.min(delay * 2, 60_000)); return; }
    save();
    publish();
  }
  load();
  if (unread) later(again, delay);
  return { load, save, get unread() { return unread; } };
}

// An entry as the record has it; null for what is none. answerId: the message that answers it, from before that goes out until it is refused.
// task: the manager's task it is about, where main knew it as it was asked.
// One without options is of an earlier version, which also listed what a ??mark?? held (no calls) and what members handed back to the lead.
function recorded(entry) {
  const { id, messageId, at, text, options, calls, speaker, writtenAt, answerId, task } = entry ?? {};
  if (![id, messageId, text].every(word => typeof word === 'string' && word) || !Number.isFinite(at)) return null;
  if (options === undefined && (calls !== true || isHandback(messageId))) return null;
  const known = Array.isArray(options) ? options.filter(option => typeof option === 'string' && option) : [];
  return { id, messageId, at, text: cut(text, MAX_TEXT), options: known.slice(0, MOST_OPTIONS).map(option => cut(option, MAX_OPTION)),
    ...(speaker && { speaker: speakerOf(speaker) }), ...(Number.isFinite(writtenAt) && { writtenAt }), ...(typeof answerId === 'string' && { answerId }),
    ...(Number.isSafeInteger(task) && task > 0 && { task }) };
}

function createOwnerQuestionList(publish, now) {
  // panes: the entries of each, the newest last. missed: while the record cannot be read, what each pane's entries went through, as steps.
  // answers: by the message that answers it, the entry and whether an agent has that message. fresh: the messages heard in this run of the app.
  const panes = new Map(), heard = new Map(), missed = new Map(), answers = new Map(), fresh = new Set();
  // taskOf: the number of the manager's task a message is about, null where it is not known (manager-work.cjs).
  let record = null, taskOf = () => null;
  const stands = ({ writtenAt }) => writtenAt === undefined || now() - writtenAt < WRITTEN_MS;
  const find = id => { for (const [terminalId, items] of panes) for (const item of items) if (item.id === id) return { ...item, terminalId }; };

  function put(terminalId, items) {
    const kept = items.filter(stands);
    while (kept.length > MOST) kept.splice(Math.max(0, kept.findIndex(item => item.writtenAt !== undefined)), 1);
    if (kept.length) panes.set(terminalId, kept); else panes.delete(terminalId);
  }
  function noteAnswer(messageId, id) {
    answers.set(messageId, { id, done: false });
    if (answers.size > MAX_SEEN) answers.delete(answers.keys().next().value);
  }
  function take(rows, has) {
    for (const [terminalId, items] of rows) {
      if (!has(terminalId)) continue;
      const steps = missed.get(terminalId) ?? [];
      const back = items.map(recorded).filter(item => item && !heard.get(terminalId)?.has(item.messageId))
        .flatMap(item => steps.reduce((left, step) => left && step(left), item) ?? []);
      for (const { id, messageId, answerId } of back) { recordSeen(heard, terminalId, messageId); if (answerId) noteAnswer(answerId, id); }
      put(terminalId, [...back, ...(panes.get(terminalId) ?? [])]);
    }
    missed.clear();
  }
  // step: what becomes of an entry, null where it leaves.
  function change(terminalId, step) {
    record?.load();
    if (record?.unread) missed.set(terminalId, [...(missed.get(terminalId) ?? []), step]);
    const before = panes.get(terminalId) ?? [], after = before.map(step);
    if (after.every((item, index) => item === before[index])) return;
    put(terminalId, after.filter(Boolean));
    record?.save();
    publish();
  }
  const changeOne = ({ terminalId, id }, step) => change(terminalId, item => item.id === id ? step(item) : item);

  return {
    find,
    knowTasks(known) { taskOf = known; },
    keepIn({ has, ...options }) { record = keepRecord({ ...options, publish, take: rows => take(rows, has), rows: () => [...panes] }); },
    // A whole message of an agent, live: whatever in it is a question is listed, once.
    hear(terminalId, { key, at, text, speaker }) {
      const found = ownerQuestions(text);
      if (!found.length) return;
      record?.load();
      if (!recordSeen(heard, terminalId, key)) return;
      fresh.add(key);
      const task = taskOf(terminalId, speaker);
      const said = { messageId: key, at: Number.isFinite(at) ? at : now(), ...(speaker && { speaker: speakerOf(speaker) }), ...(task !== null && { task }) };
      put(terminalId, [...(panes.get(terminalId) ?? []), ...found.map((question, index) => ({ id: `${key}#${index}`, ...said, ...question }))]);
      record?.save();
      publish();
    },
    // The owner wrote there by hand; stays: the entries that is no answer to.
    write: (terminalId, stays) => change(terminalId, item => stays(item) || item.writtenAt !== undefined ? item : { ...item, writtenAt: now() }),
    drop: terminalId => change(terminalId, () => null),
    forget: terminalId => heard.delete(terminalId),
    // What still waits there, unanswered, of the lead or of its members (ofRole): the first such question of the newest message.
    openCall(terminalId, ofRole) {
      const open = (panes.get(terminalId) ?? []).filter(item => item.writtenAt === undefined && (item.speaker?.role === 'role') === ofRole);
      const first = open.find(item => item.messageId === open.at(-1).messageId);
      return first && { ...first, fresh: fresh.has(first.messageId) };
    },
    // Takes one entry out; its message calls the owner no more once it has no other entry (lastCall).
    remove(id) {
      const entry = find(id);
      if (!entry) return null;
      changeOne(entry, () => null);
      const { terminalId, messageId } = entry;
      return { terminalId, messageId, lastCall: !panes.get(terminalId)?.some(item => item.messageId === messageId) };
    },
    // The id its answer goes by, on the disk before the answer goes out: one that may have arrived is sent again under the same id, which is never taken twice.
    beginAnswer(entry) {
      const answerId = entry.answerId ?? randomUUID();
      noteAnswer(answerId, entry.id);
      changeOne(entry, item => item.answerId === answerId ? item : { ...item, answerId });
      return answerId;
    },
    refuseAnswer: entry => changeOne(entry, ({ answerId: _refused, ...item }) => item),
    answerOf: messageId => answers.get(messageId),
    wasAnswered: id => [...answers.values()].some(answer => answer.done && answer.id === id),
    // The entries of these projects as the window gets them (Workspace.ownerQuestions), the newest first.
    of: projects => projects.flatMap(({ id: projectId, terminals = [] }) => [projectId, ...terminals.map(({ id }) => id)].flatMap(terminalId =>
      (panes.get(terminalId) ?? []).filter(stands).map(({ id, at, text, options, messageId, speaker, writtenAt, task = null }) =>
        ({ id, projectId, terminalId, at, text, options, messageId, ...(speaker && { speaker }), written: writtenAt !== undefined, task })))).sort((a, b) => b.at - a.at),
  };
}

const QUOTE_LINES = 6, QUOTE_CHARS = 400;
// The answer under the question it is for, as the message box writes a quote (src/features/reading/message-quote.ts), so the conversation shows it as one.
function underQuote(question, who, words) {
  const lines = question.split('\n'), first = lines.slice(0, QUOTE_LINES).join('\n').trimEnd(), gist = cut(first, QUOTE_CHARS).trimEnd();
  const excerpt = lines.length > QUOTE_LINES || gist !== first ? `${gist}…` : gist;
  return `${[`**${who.replace(/[*\r\n]+/g, ' ').trim()}**：`, ...excerpt.split('\n')].map(line => line ? `> ${line}` : '>').join('\n')}\n\n${words}`;
}

const TAKEN = new Set(['queued', 'delivered', 'consumed', 'waiting', 'started', 'resumed']);
const UNSURE = '上次投递中断，无法确认是否送达。', GONE = '这条提问已经不在了。';
// The codes a refusal comes with most, in words; another code says nothing to the owner.
const REASONS = { switch_in_progress: '会话正在切换，请稍后重试。', interrupted: '本轮已停止，这条消息没有发出。需要的话，请再发一次。' };
const inWords = (reason, project, terminalId) => reason === 'session_closed' ? noLead(project, terminalId) : REASONS[reason]
  ?? (reason && !/^[a-z][\w.-]*$/i.test(reason) ? reason : '没有说明原因，请再发一次。');

// The owner's answers from the list, sent as the message box sends: to the member that asked, or to the lead.
function createOwnerAnswers(host, decisions) {
  const { questions } = decisions, sending = new Map();

  function toLead(project, terminalId, clientMessageId, text) {
    const s = host.sessions.get(terminalId);
    if (!s?.nativeStructured || s.status === 'exited' || !s.nativeRuntimeSessionId || !host.nativeSessions) throw new Error(noLead(project, terminalId));
    return host.nativeSessions.send(terminalId, s.nativeRuntimeSessionId, { clientMessageId, text }, 'owner');
  }
  async function toMember(projectId, terminalId, target, messageId, text) {
    try { return (await host.roomHost.send(projectId, terminalId, { messageId, text, targets: [target] })).deliveries[0]; }
    // The room has it from the time before.
    catch (error) { if (error.message === '留言编号重复。') return { status: 'unknown' }; throw error; }
  }
  async function send(entry, words) {
    const { id, terminalId, speaker } = entry, project = host.findProject(terminalId), { id: projectId } = project, isMember = speaker?.role === 'role';
    const target = isMember ? await host.roomHost.answerTarget(projectId, terminalId, speaker) : null;
    const asker = speaker?.seatName || (isMember ? '角色' : POSITION_NAMES[positionOf(project, terminalId)] ?? '总指挥');
    const text = underQuote(entry.text, host.t(asker), words);
    if (text.length > MAX_MESSAGE || text.includes('\0')) throw new Error('无效的文字。');
    // It may have been settled, or its conversation left, meanwhile.
    const asked = questions.find(id);
    if (!asked) throw new Error(GONE);
    const messageId = questions.beginAnswer(asked);
    let receipt;
    try { receipt = await (target ? toMember(projectId, terminalId, target, messageId, text) : toLead(project, terminalId, messageId, text)); }
    catch (error) { throw new Error(inWords(error.message, project, terminalId), { cause: error }); }
    if (TAKEN.has(receipt?.status)) { decisions.answered(messageId); return null; }
    if (receipt?.status === 'unknown') throw new Error(UNSURE);
    questions.refuseAnswer(asked);
    throw new Error(inWords(receipt?.reason, project, terminalId));
  }

  return {
    // A second click gets the answer of the first.
    async answer(id, text) {
      const words = typeof text === 'string' ? text.trim() : '';
      if (!words) throw new Error('消息是空的。请输入文字或附上图片再发送。');
      if (sending.has(id)) return sending.get(id);
      if (questions.wasAnswered(id)) return null;
      const entry = questions.find(id);
      if (!entry) throw new Error(GONE);
      const sent = send(entry, words);
      sending.set(id, sent);
      try { return await sent; } finally { sending.delete(id); }
    },
    settle(id) { decisions.settleQuestion(id); return null; },
  };
}

module.exports = { ownerQuestions, createOwnerQuestionList, createOwnerAnswers, isHandback, keepRecord, recordSeen, speakerOf };
