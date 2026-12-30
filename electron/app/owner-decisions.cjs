const fs = require('node:fs');
const { writeFileAtomic } = require('../atomic-write.cjs');
const { retryFileOperation } = require('../file-retry.cjs');
const { detectOwnerMention } = require('../features/agents/owner-mention.mjs');

const MAX_SEEN = 512, EXCERPT_LENGTH = 240, SPEAKER_FIELDS = ['kind', 'role', 'seatId', 'seatName', 'agent', 'model', 'runId'];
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

function recordSeen(seen, terminalId, key) {
  let keys = seen.get(terminalId);
  if (!keys) seen.set(terminalId, keys = new Set());
  if (keys.has(key)) return false;
  keys.add(key);
  if (keys.size > MAX_SEEN) keys.delete(keys.values().next().value);
  return true;
}

// A question as the record has it, with nothing it does not know; null for what is none.
function recorded(question) {
  const { id, at, excerpt, speaker } = question ?? {};
  if (typeof id !== 'string' || !id || !Number.isFinite(at) || typeof excerpt !== 'string') return null;
  const said = SPEAKER_FIELDS.filter(field => typeof speaker?.[field] === 'string').map(field => [field, speaker[field]]);
  return { id, at, excerpt: excerpt.slice(0, EXCERPT_LENGTH), ...(speaker && { speaker: Object.fromEntries(said) }) };
}

// The rows [terminalId, questions] of the record; null while the disk does not give it. What is damaged in it is left out alone.
function readQuestions(file, report) {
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
    return rows.filter(row => Array.isArray(row) && Array.isArray(row[1])).map(([id, questions]) => [id, questions.map(recorded).filter(Boolean)]);
  } catch (error) {
    report(error);
    return [];
  }
}

const retryLater = (run, delay) => { setTimeout(run, delay).unref(); };

function createOwnerDecisions(initialHost = null) {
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
  let notifyHost = null, broadcastHost = null, load = () => {}, save = () => {};
  // While the record cannot be read: what settled each pane's questions, as tests an item must pass to stay.
  let settled = null;
  function bindHost(host) {
    if (!host) return;
    // Hosts read the window through a getter that is still empty when they bind, before the window opens.
    if ('window' in host) notifyHost = host;
    if (host.broadcast || host.scheduleState) broadcastHost = host;
  }
  bindHost(initialHost);
  const publish = () => { (broadcastHost?.broadcast ?? broadcastHost?.scheduleState)?.(); };

  // One pane's questions of the record, but for those settled since the start and those a newer one of the same side replaced.
  function putBack(id, questions) {
    const now = pending.get(id) ?? [], stays = settled?.get(id) ?? [];
    const back = questions.filter(item => stays.every(stay => stay(item)) && !now.some(newer => ofRole(newer) === ofRole(item)));
    for (const question of back) { earlier.add(question); recordSeen(seen, id, question.id); }
    if (back.length) pending.set(id, [...back, ...now]);
  }

  // Puts back what the last run of the app left open, without a flash or a sound, and keeps the open questions in the file from here on.
  // has: whether the workspace has the pane. closing: whether the app is quitting: the panes it closes then answer nothing.
  // A record that cannot be read yet is never written over: it is tried again, before each change too.
  function keepIn({ file, has, closing, report, later = retryLater }) {
    let written = null, delay = 1000, told = false;
    const tell = error => { if (!told) report(error); told = true; };
    load = () => {
      const rows = readQuestions(file, tell);
      if (!rows) { settled ??= new Map(); return; }
      load = () => {};
      for (const [id, questions] of rows) if (has(id)) putBack(id, questions);
      settled = null;
    };
    const again = () => {
      if (closing()) return;
      load();
      if (settled) { later(again, delay = Math.min(delay * 2, 60_000)); return; }
      save();
      publish();
    };
    load();
    if (settled) later(again, delay);
    save = () => {
      if (closing() || settled) return;
      const text = JSON.stringify([...pending].map(([id, questions]) => [id, questions.map(recorded)]));
      if (text === written) return;
      try { writeFileAtomic(file, text, undefined, { flush: true }); written = text; } catch (error) { report(error); }
    };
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
    load();
    if (!recordSeen(seen, terminalId, key)) return false;
    const decision = { id: key, at: Number.isFinite(at) ? at : Date.now(), excerpt: body, ...(speaker && { speaker }) };
    pending.set(terminalId, [...(pending.get(terminalId) ?? []).filter(item => ofRole(item) !== ofRole(decision)), decision]);
    save();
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
  function clear(terminalId, { at, forget = false, leadOnly = false, rolesOnly = false } = {}) {
    if (typeof terminalId !== 'string' || !terminalId) return false;
    load();
    const stays = item => at != null && at < item.at || (ofRole(item) ? leadOnly : rolesOnly);
    settled?.set(terminalId, [...(settled.get(terminalId) ?? []), stays]);
    const open = pending.get(terminalId) ?? [], kept = open.filter(stays);
    const cleared = kept.length < open.length;
    if (cleared) {
      if (kept.length) pending.set(terminalId, kept);
      else pending.delete(terminalId);
      save();
      publish();
    }
    if (forget) { seen.delete(terminalId); stand(terminalId, []); }
    return cleared;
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

  return { bindHost, keepIn, observe, stand, clear, endSession, clearProject, get: shown, forProject, hasForProject };
}

function ownerDecisionsOf(sessions) {
  if (!sessions || typeof sessions !== 'object') return null;
  let tracker = trackers.get(sessions);
  if (!tracker) trackers.set(sessions, tracker = createOwnerDecisions());
  return tracker;
}

module.exports = { createOwnerDecisions, ownerDecisionsOf, notifyOwnerWaiting };
