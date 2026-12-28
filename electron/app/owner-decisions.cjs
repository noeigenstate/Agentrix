const { detectOwnerMention } = require('../features/agents/owner-mention.mjs');

const MAX_SEEN = 512;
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

function createOwnerDecisions(initialHost = null) {
  // One open question of the lead and one of its roles per pane, the newest last: that one is shown.
  // standing: questions with an answer of their own (the team's), which stay until whoever keeps them leaves them out.
  const pending = new Map(), seen = new Map(), standing = new Map();
  const ofRole = item => item.speaker?.role === 'role';
  const shown = id => {
    const said = pending.get(id)?.at(-1), held = standing.get(id)?.at(-1);
    return held && !(said?.at >= held.at) ? held : said ?? null;
  };
  let notifyHost = null, broadcastHost = null;
  function bindHost(host) {
    if (!host) return;
    // Hosts read the window through a getter that is still empty when they bind, before the window opens.
    if ('window' in host) notifyHost = host;
    if (host.broadcast || host.scheduleState) broadcastHost = host;
  }
  bindHost(initialHost);
  const publish = () => { (broadcastHost?.broadcast ?? broadcastHost?.scheduleState)?.(); };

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
    if (!recordSeen(seen, terminalId, key)) return false;
    const decision = { id: key, at: Number.isFinite(at) ? at : Date.now(), excerpt: body, ...(speaker && { speaker }) };
    pending.set(terminalId, [...(pending.get(terminalId) ?? []).filter(item => ofRole(item) !== ofRole(decision)), decision]);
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
    const open = pending.get(terminalId) ?? [];
    const kept = open.filter(item => at != null && at < item.at || (ofRole(item) ? leadOnly : rolesOnly));
    const cleared = kept.length < open.length;
    if (cleared) {
      if (kept.length) pending.set(terminalId, kept);
      else pending.delete(terminalId);
      publish();
    }
    if (forget) { seen.delete(terminalId); stand(terminalId, []); }
    return cleared;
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

  function hasForProject(project) {
    if (!project) return false;
    return [project.id, ...(project.terminals || []).map(item => item.id)].some(id => shown(id));
  }

  return { bindHost, observe, stand, clear, clearProject, get: shown, forProject, hasForProject };
}

function ownerDecisionsOf(sessions) {
  if (!sessions || typeof sessions !== 'object') return null;
  let tracker = trackers.get(sessions);
  if (!tracker) trackers.set(sessions, tracker = createOwnerDecisions());
  return tracker;
}

module.exports = { createOwnerDecisions, ownerDecisionsOf, notifyOwnerWaiting };
