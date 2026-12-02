const { createHash } = require('node:crypto');

const kinds = { owner: 'owner_ask', system: 'system_notice', unknown: 'session_input' };
const hash = value => createHash('sha256').update(value).digest('hex');
const inputReceiptPrefix = (channel, session) => `input-receipt:${channel}:${hash(session)}:`;
const inputReceiptId = (channel, session, key) => inputReceiptPrefix(channel, session) + hash(key);
const inputFields = source => ({ kind: kinds[source], speaker_kind: source });
// Same transport list as prompt-queue.cjs's promptText; SDK input stays unproven here, never internal.
const HUMAN_SOURCES = ['human', 'user', 'typed', 'queued', 'interactive', 'sdk'];
const SCHEDULED_TAG = /^\s*<(?:scheduled-task|cron-trigger|scheduled-prompt|wake-up)\b/i;
const CI_WATCH = /^\s*(?:\[Agentrix notice [\da-f-]{36}\] )?\[Agentrix\] CI watch /;

// Structured provenance of an input the CLI raised by itself: a timer or queued self-check, or an automatic continuation.
function automaticKind(record) {
  if (!record) return null;
  const origin = record.origin?.kind, turn = record.turnOrigin, prompt = record.promptSource;
  if ([origin, turn, prompt].includes('automatic')) return 'auto_continue';
  const scheduled = record.humanTurn === false || origin && !['human', 'system'].includes(origin)
    || turn && !['human', 'sdk', 'system'].includes(turn) || prompt && !HUMAN_SOURCES.includes(prompt) && prompt !== 'system';
  return scheduled ? 'scheduled_queue' : null;
}

// The internal kind of a system input, kept in its metadata so the room history can leave it out.
// known: 'role' for a proved Agentrix role notice, 'continue' for the restore continuation.
function internalKind(record, body, known) {
  if (known === 'role') return CI_WATCH.test(body) ? 'ci_watch' : 'role_wake';
  if (known === 'continue') return 'auto_continue';
  return automaticKind(record) || (SCHEDULED_TAG.test(body) ? 'scheduled_queue' : null);
}
const internalFields = kind => kind ? { internalKind: kind } : {};

const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const NO_CHANGE = new RegExp(['无变化|没有变化|无新变化|没有新的?(?:变化|进展|消息)|仍在(?:运行|进行|排队)|继续等待',
  'no (?:new )?changes?\\b|nothing (?:new|changed)|unchanged|still (?:running|in progress|pending|queued)'].join('|'), 'i');
const editsFiles = content => Array.isArray(content) && content.some(block => block?.type === 'tool_use' && EDIT_TOOLS.includes(block.name));
// Applied only to a turn a scheduled self-check started: an empty or short no-change conclusion with no file edited.
function noChangeReply(text, edited) {
  const body = String(text || '').trim();
  return !edited && (!body || [...body].length <= 280 && NO_CHANGE.test(body));
}

function transcriptSource(deps, body, record, known, startup) {
  const origin = record?.origin?.kind;
  if ([origin, record?.turnOrigin, record?.promptSource].includes('system') || automaticKind(record)) return 'system';
  if (known) return known;
  // The UI prompt filter also rejects records with unproven origin. Only use its content markers here.
  return body.trim() && (body === startup || deps.promptText?.(body) === null) ? 'system' : 'unknown';
}

function canMatchOwner(record) {
  return (!record?.origin?.kind || record.origin.kind === 'human') && (!record?.turnOrigin || record.turnOrigin === 'human')
    && (!record?.promptSource || HUMAN_SOURCES.includes(record.promptSource) && record.promptSource !== 'sdk') && record?.humanTurn !== false;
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
  if (receipt.speaker_kind === 'system') {
    if (entry.speaker_kind === 'owner') return entry;
    // Claude terminal restore needs the transcript ID recorded too, so another history read can find it.
    if (entry.id.startsWith('terminal-in:claude:') && receipt.id.startsWith('input-receipt:claude-terminal:')) {
      const metadata = { ...entry.metadata, ...internalFields(receipt.metadata?.internalKind ?? entry.metadata?.internalKind) };
      return { ...entry, ...inputFields('system'), provenance: receipt.provenance, provisional_id: receipt.id, metadata };
    }
    return receipt;
  }
  if (entry.speaker_kind === 'system' && receipt.speaker_kind === 'owner') return entry;
  const source = receipt.speaker_kind === 'owner' ? receipt : entry;
  return { ...entry, ...inputFields(source.speaker_kind), provenance: source.provenance, provisional_id: receipt.id };
}

function inputLookup(channel, session, key, { time = false, only = false } = {}) {
  return { prefix: inputReceiptPrefix(channel, session), id: typeof key === 'string' && key ? inputReceiptId(channel, session, key) : null, time, only,
    ...(channel === 'claude-native' && { boundFrom: { session, prefix: 'input-receipt:claude-native-unbound:' } }) };
}

module.exports = { canMatchOwner, editsFiles, inputFields, inputLookup, inputReceiptId, internalFields, internalKind, mergeInputReceipt,
  noChangeReply, takeOwnerSubmission, transcriptSource };
