// What this process ran itself, kept so history paging (history-pages.cjs) can leave those turns out of older pages.
// Desktop only: a dispatched role never pages history, so the SSH dispatch runtime does not carry this file.
function createLiveTurns({ echoFingerprint }) {
  const itemIds = new Set(), clientIds = new Set(), turns = new Map();
  let sequence = 0, pending = false, pendingFingerprint = null, current = null;
  const newRecord = active => ({ key: ++sequence, active, itemIds: new Set(), clientIds: new Set(), fingerprints: new Set(), empty: false });
  function track(id, record) {
    if (typeof id !== 'string' || !id) return;
    const list = turns.get(id);
    if (!list) turns.set(id, [record]);
    else if (!list.includes(record)) list.push(record);
  }
  const trackTurn = turn => { track(turn?.id, current); track(turn?.rootTurnId, current); };
  function noteInput(clientId, fingerprint) {
    if (typeof clientId !== 'string' || !clientId) return;
    current.clientIds.add(clientId);
    if (fingerprint) current.fingerprints.add(fingerprint);
  }
  return {
    itemIds, clientIds, echoFingerprint,
    turnsById: id => turns.get(id) || null, isStarting: () => pending, startingFingerprint: () => pendingFingerprint,
    starting(fingerprint = null) { pending = true; pendingFingerprint = fingerprint; },
    settled() { pending = false; pendingFingerprint = null; },
    begin(turn, clientId, fingerprint) { current = newRecord(true); noteInput(clientId, fingerprint); trackTurn(turn); },
    // The same turn can be announced again under its other id.
    again(turn) { if (current) trackTurn(turn); },
    sent(clientId, fingerprint, steering) {
      clientIds.add(clientId);
      if (steering && current) noteInput(clientId, fingerprint);
    },
    item(params) {
      const itemId = params.item?.id ?? params.itemId, { turnId } = params;
      if (typeof itemId !== 'string' || !itemId) return;
      itemIds.add(itemId);
      if (typeof turnId !== 'string' || !turnId) { current?.itemIds.add(itemId); return; }
      if (!turns.has(turnId)) track(turnId, newRecord(false));
      turns.get(turnId).at(-1).itemIds.add(itemId);
    },
    finish(id, turn) {
      const record = turns.get(id)?.at(-1) || current;
      if (record) {
        record.active = false;
        if (Array.isArray(turn.items)) {
          for (const item of turn.items) if (typeof item?.id === 'string' && item.id) { itemIds.add(item.id); record.itemIds.add(item.id); }
          if (turn.items.length === 0 && record.itemIds.size === 0) record.empty = true;
        }
      }
      if (current === record) current = null;
    },
    clear() { itemIds.clear(); clientIds.clear(); turns.clear(); current = null; pending = false; pendingFingerprint = null; },
  };
}

module.exports = { createLiveTurns };
