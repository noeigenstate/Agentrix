const { detectOwnerMention } = require('../features/agents/owner-mention.mjs');

const MAX_SEEN = 512;
const trackers = new WeakMap();

function notifyOwnerWaiting(host, project, { title, kind, onClick }) {
  const { window, store, Notification, t, path, root } = host || {};
  if (!window || window.isDestroyed() || window.isFocused()) return false;
  window.flashFrame(true);
  clearTimeout(host.attentionTimer);
  host.attentionTimer = setTimeout(() => {
    if (host.window && !host.window.isDestroyed()) host.window.flashFrame(false);
  }, 9000);
  host.attentionTimer.unref?.();
  if (store?.settings?.notifications && Notification?.isSupported?.()) {
    const note = new Notification({
      title: t('{name} · {kind}', { name: project.name, kind: String(kind).slice(0, 20) }),
      body: String(title).slice(0, 120),
      icon: path.join(root, 'assets/icon-alert.png'),
      silent: !store.settings.sound,
    });
    if (onClick) note.on('click', onClick);
    note.on('failed', () => {});
    note.show();
  }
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
  const pending = new Map(), seen = new Map();
  let notifyHost = null, broadcastHost = null;
  function bindHost(host) {
    if (!host) return;
    if (host.Notification || host.window) notifyHost = host;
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
    pending.set(terminalId, decision);
    publish();
    if (project && notifyHost) {
      const translate = notifyHost.t ?? (value => value);
      notifyOwnerWaiting(notifyHost, project, {
        title: decision.excerpt || translate('需要你决定'),
        kind: translate('等你决定'),
        onClick: () => notifyHost.showWindow?.(project.id),
      });
    }
    return true;
  }

  function clear(terminalId, { at, forget = false } = {}) {
    if (typeof terminalId !== 'string' || !terminalId) return false;
    const current = pending.get(terminalId);
    let cleared = false;
    if (current && (at == null || at >= current.at)) {
      pending.delete(terminalId);
      cleared = true;
      publish();
    }
    if (forget) seen.delete(terminalId);
    return cleared;
  }

  function clearProject(project, forget = false) {
    if (!project) return;
    for (const id of [project.id, ...(project.terminals || []).map(item => item.id)]) clear(id, { forget });
  }

  function forProject(ids) {
    let newest = null;
    for (const id of ids || []) {
      const item = pending.get(id);
      if (item && (!newest || item.at > newest.at)) newest = item;
    }
    return newest;
  }

  function hasForProject(project) {
    if (!project) return false;
    return [project.id, ...(project.terminals || []).map(item => item.id)].some(id => pending.has(id));
  }

  return { bindHost, observe, clear, clearProject, get: id => pending.get(id) || null, forProject, hasForProject };
}

function ownerDecisionsOf(sessions) {
  if (!sessions || typeof sessions !== 'object') return null;
  let tracker = trackers.get(sessions);
  if (!tracker) trackers.set(sessions, tracker = createOwnerDecisions());
  return tracker;
}

module.exports = { createOwnerDecisions, ownerDecisionsOf, notifyOwnerWaiting };
