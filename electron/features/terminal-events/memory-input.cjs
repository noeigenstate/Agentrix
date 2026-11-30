const { createHash } = require('node:crypto');

const kinds = { owner: 'owner_ask', system: 'system_notice', unknown: 'session_input' };
const hash = value => createHash('sha256').update(value).digest('hex');
const inputReceiptPrefix = (channel, session) => `input-receipt:${channel}:${hash(session)}:`;
const inputReceiptId = (channel, session, key) => inputReceiptPrefix(channel, session) + hash(key);
const inputFields = source => ({ kind: kinds[source], speaker_kind: source });

function matchesTerminalHandoff(session, providerSessionId, body, at, preview = false) {
  const handoff = session.leadHandoffActivity;
  if (!handoff?.provider || handoff.provider !== providerSessionId || !body || !Number.isFinite(at)
    || at < handoff.at - 500 || at > handoff.at + 30_000 || (session.activityInputAt || 0) > (handoff.ownerAt || 0)) return false;
  return preview ? handoff.prompt.startsWith(body) : handoff.prompt === body;
}

function transcriptSource(deps, body, record, known, startup) {
  const origin = record?.origin?.kind;
  if ([origin, record?.turnOrigin, record?.promptSource].some(value => value === 'system' || value === 'automatic')) return 'system';
  if (known) return known;
  // The UI prompt filter also rejects records with unproven origin. Only use its content markers here.
  return body.trim() && (body === startup || deps.promptText?.(body) === null) ? 'system' : 'unknown';
}

function canMatchOwner(record) {
  return (!record?.origin?.kind || record.origin.kind === 'human') && (!record?.turnOrigin || record.turnOrigin === 'human')
    && !['sdk', 'system', 'automatic'].includes(record?.promptSource) && record?.humanTurn !== false;
}

function takeOwnerSubmission(session, body, at, preview = false) {
  const sent = session.memoryOwnerSubmissions;
  const text = body.trim();
  const matches = sent?.filter(item => (preview ? item.text.startsWith(text) : item.text === text) && item.at >= at - 30000 && item.at <= at + 500);
  if (!matches?.length || preview && matches.length !== 1) return null;
  return sent.splice(sent.indexOf(matches[0]), 1)[0];
}

function mergeInputReceipt(entry, receipt) {
  if (!receipt || receipt.body !== entry.body || receipt.provider_session_id !== entry.provider_session_id) return entry;
  // A system receipt already names the notice. Reuse that entry verbatim when its transcript arrives.
  if (receipt.speaker_kind === 'system') return receipt;
  if (entry.speaker_kind === 'system' && receipt.speaker_kind === 'owner') return entry;
  const source = receipt.speaker_kind === 'owner' ? receipt : entry;
  return { ...entry, ...inputFields(source.speaker_kind), provenance: source.provenance, provisional_id: receipt.id };
}

function inputLookup(channel, session, key, { time = false, only = false } = {}) {
  return { prefix: inputReceiptPrefix(channel, session), id: typeof key === 'string' && key ? inputReceiptId(channel, session, key) : null, time, only,
    ...(channel === 'claude-native' && { boundFrom: { session, prefix: 'input-receipt:claude-native-unbound:' } }) };
}

module.exports = { canMatchOwner, inputFields, inputLookup, inputReceiptId, matchesTerminalHandoff, mergeInputReceipt, takeOwnerSubmission, transcriptSource };
