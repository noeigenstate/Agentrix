const { detectOwnerMention } = require('../features/agents/owner-mention.mjs');
const { createOwnerQuestionList, isHandback, keepRecord, recordSeen, speakerOf } = require('./owner-question-list.cjs');

const EXCERPT_LENGTH = 240;
const trackers = new WeakMap();

function notifyOwnerWaiting(host) {
  const window = host?.window;
  if (!window || window.isDestroyed() || window.isFocused()) return false;
  window.flashFrame(true);
  clearTimeout(host.attentionTimer);
  host.attentionTimer = setTimeout(() => {
    if (host.window && !host.window.isDestroyed()) host.window.flashFrame(false);
  }, 9000);
  host.attentionTimer.unref?.();
  return true;
}

// A question as the record has it, with nothing it does not know; null for what is none. toOwner: a handback to the owner. One without it is of an
// earlier version, which also marked what members handed back to the lead.
function recorded(question) {
  const { id, at, excerpt, speaker, toOwner } = question ?? {};
  if (typeof id !== 'string' || !id || !Number.isFinite(at) || typeof excerpt !== 'string' || isHandback(id) && toOwner !== true) return null;
  return { id, at, excerpt: excerpt.slice(0, EXCERPT_LENGTH), ...(speaker && { speaker: speakerOf(speaker) }) };
}
const toRecord = question => ({ ...recorded({ ...question, toOwner: true }), ...(isHandback(question.id) && { toOwner: true }) });

function createOwnerDecisions(initialHost = null, now = () => Date.now()) {
  // One open question of the lead and one of its roles per pane, the newest last: that one is shown.
  // standing: questions with an answer of their own (the team's), which stay until whoever keeps them leaves them out.
  // earlier: those an earlier run of the app left open. They are shown, and no update waits for them.
  // unshown: those whose session ended before the owner answered. They are shown again from the next start of the app on.
  const pending = new Map(), seen = new Map(), standing = new Map(), earlier = new WeakSet(), unshown = new WeakSet();
  const ofRole = item => item.speaker?.role === 'role';
  const shown = id => {
    const said = pending.get(id)?.findLast(item => !unshown.has(item)), held = standing.get(id)?.at(-1);
    return held && !(said?.at >= held.at) ? held : said ?? null;
  };
  let notifyHost = null, broadcastHost = null, record = null;
  // While the record cannot be read: what settled each pane's questions, as tests an item must pass to stay.
  const settled = new Map();
  function bindHost(host) {
    if (!host) return;
    // Hosts read the window through a getter that is still empty when they bind, before the window opens.
    if ('window' in host) notifyHost = host;
    if (host.broadcast || host.scheduleState) broadcastHost = host;
  }
  bindHost(initialHost);
  const publish = () => { (broadcastHost?.broadcast ?? broadcastHost?.scheduleState)?.(); };
  // Each question by itself, for the list of all projects. The marks here are of whole messages.
  const questions = createOwnerQuestionList(publish, now);

  // One pane's questions of the record, but for those settled since the start and those a newer one of the same side replaced.
  function putBack(id, asked) {
    const open = pending.get(id) ?? [], stays = settled.get(id) ?? [];
    const back = asked.filter(item => stays.every(stay => stay(item)) && !open.some(newer => ofRole(newer) === ofRole(item)));
    for (const question of back) { earlier.add(question); recordSeen(seen, id, question.id); }
    if (back.length) pending.set(id, [...back, ...open]);
  }

  // Puts back what the last run of the app left open, without a flash or a sound, and keeps the open questions in the file from here on.
  // has: whether the workspace has the pane. listFile: the list's own record, which a version without the list leaves as it is.
  function keepIn({ file, listFile, has, ...options }) {
    record = keepRecord({ ...options, file, publish, rows: () => [...pending].map(([id, asked]) => [id, asked.map(toRecord)]),
      take(rows) {
        for (const [id, asked] of rows) if (has(id)) putBack(id, asked.map(recorded).filter(Boolean));
        settled.clear();
      } });
    if (listFile) questions.keepIn({ ...options, file: listFile, has });
  }

  function observe(project, terminalId, { key, at, text, excerpt, speaker } = {}) {
    if (typeof terminalId !== 'string' || !terminalId || typeof key !== 'string' || !key) return false;
    if (seen.get(terminalId)?.has(key)) return false;
    let body = null;
    if (typeof text === 'string') {
      const found = detectOwnerMention(text);
      if (found) body = found.excerpt;
      else if (typeof excerpt === 'string') body = excerpt.trim().slice(0, 240);
      else return false;
    } else if (typeof excerpt === 'string') {
      body = excerpt.trim().slice(0, 240);
    } else return false;
    record?.load();
    if (!recordSeen(seen, terminalId, key)) return false;
    const decision = { id: key, at: Number.isFinite(at) ? at : now(), excerpt: body, ...(speaker && { speaker }) };
    pending.set(terminalId, [...(pending.get(terminalId) ?? []).filter(item => ofRole(item) !== ofRole(decision)), decision]);
    record?.save();
    publish();
    if (project && notifyHost) notifyOwnerWaiting(notifyHost);
    return true;
  }

  // Puts exactly these standing questions ({ id, at, excerpt, speaker }, the newest last) on a pane. No message or session state clears one.
  function stand(terminalId, questions, { alert = false } = {}) {
    const ids = list => list.map(item => item.id).join('\n');
    if (ids(standing.get(terminalId) ?? []) === ids(questions)) return;
    if (questions.length) standing.set(terminalId, questions); else standing.delete(terminalId);
    publish();
    if (alert && notifyHost) notifyOwnerWaiting(notifyHost);
  }

  // forget: the pane or its conversation is over, with all that waited there.
  // leadOnly, rolesOnly: only that side's question is settled; the other side's stays, or shows again.
  // listed: what becomes of the same questions in the list: 'write' where the owner wrote, 'drop' where the conversation is over, 'keep' where neither is so.
  function clear(terminalId, { at, forget = false, leadOnly = false, rolesOnly = false, questions: listed = forget ? 'drop' : 'write' } = {}) {
    if (typeof terminalId !== 'string' || !terminalId) return false;
    const stays = item => at != null && at < item.at || (ofRole(item) ? leadOnly : rolesOnly);
    if (listed === 'write') questions.write(terminalId, stays); else if (listed === 'drop') questions.drop(terminalId);
    const cleared = clearMarks(terminalId, stays);
    if (forget) { seen.delete(terminalId); questions.forget(terminalId); stand(terminalId, []); }
    return cleared;
  }

  function clearMarks(terminalId, stays) {
    record?.load();
    if (record?.unread) settled.set(terminalId, [...(settled.get(terminalId) ?? []), stays]);
    const open = pending.get(terminalId) ?? [], kept = open.filter(stays);
    const cleared = kept.length < open.length;
    if (cleared) {
      if (kept.length) pending.set(terminalId, kept);
      else pending.delete(terminalId);
      record?.save();
      publish();
    }
    return cleared;
  }

  // One question of the list needs no answer any more. The mark of its message goes on to what still waits there on the same side, or goes.
  function settleQuestion(id) {
    const removed = questions.remove(id);
    if (!removed) return;
    const { terminalId, messageId, lastCall } = removed, mark = pending.get(terminalId)?.find(item => item.id === messageId);
    const next = mark && questions.openCall(terminalId, ofRole(mark));
    if (next) moveMark(terminalId, mark, next); else if (lastCall) clearMarks(terminalId, item => item.id !== messageId);
  }
  function moveMark(terminalId, mark, { messageId, at, text, speaker, fresh }) {
    const moved = { id: messageId, at, excerpt: text.replace(/\s+/g, ' ').slice(0, EXCERPT_LENGTH), ...(speaker && { speaker }) };
    if (!fresh) earlier.add(moved);
    if (unshown.has(mark)) unshown.add(moved);
    pending.set(terminalId, pending.get(terminalId).map(item => item === mark ? moved : item));
    record?.save();
    publish();
  }
  // An agent has this message of the owner's: true where it answers a question of the list, which settles that one alone.
  function answered(messageId) {
    const answer = questions.answerOf(messageId);
    if (!answer) return false;
    answer.done = true;
    settleQuestion(answer.id);
    return true;
  }

  // The pane's session ended, which answers nothing. A question of an earlier run stays shown: its conversation may just not have opened.
  function endSession(terminalId) {
    const hidden = (pending.get(terminalId) ?? []).filter(item => !earlier.has(item) && !unshown.has(item));
    for (const item of hidden) unshown.add(item);
    if (hidden.length) publish();
  }

  function clearProject(project, forget = false) {
    if (!project) return;
    for (const id of [project.id, ...(project.terminals || []).map(item => item.id)]) clear(id, { forget });
  }

  function forProject(ids) {
    let newest = null;
    for (const id of ids || []) {
      const item = shown(id);
      if (item && (!newest || item.at > newest.at)) newest = item;
    }
    return newest;
  }

  // Whether something asked in this run of the app waits there: the automatic update waits for that.
  function hasForProject(project) {
    if (!project) return false;
    return [project.id, ...(project.terminals || []).map(item => item.id)]
      .some(id => standing.has(id) || !!pending.get(id)?.some(item => !earlier.has(item) && !unshown.has(item)));
  }

  return { bindHost, questions, settleQuestion, answered, keepIn, observe, stand, clear, endSession, clearProject, get: shown, forProject, hasForProject };
}

function ownerDecisionsOf(sessions) {
  if (!sessions || typeof sessions !== 'object') return null;
  let tracker = trackers.get(sessions);
  if (!tracker) trackers.set(sessions, tracker = createOwnerDecisions());
  return tracker;
}

module.exports = { createOwnerDecisions, ownerDecisionsOf, notifyOwnerWaiting };
