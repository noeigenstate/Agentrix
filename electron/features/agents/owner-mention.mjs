// Single source of truth for recognizing owner-decision @ mentions (@主人 / @Owner) across roles, orchestrators, and history.
const OWNER_MENTIONS = Object.freeze({ zh: '@主人', en: '@Owner' });

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const OWNER_LINE = /^ {0,3}(@主人|@Owner)(?=$|[\s:：,，!！?？—–\-;；、。])/;
const EXCERPT_LIMIT = 240;

function isFenceOpen(match) {
  return !(match[1][0] === '`' && match[2].includes('`'));
}

function isFenceClose(match, fence) {
  return match[1][0] === fence[0] && match[1].length >= fence.length && !match[2].trim();
}

// Says of each line in turn whether it is fenced code, the fences themselves included.
function createFenceReader() {
  let fence = null;
  return line => {
    const match = FENCE.exec(line);
    if (!match) return !!fence;
    if (!fence) { if (isFenceOpen(match)) fence = match[1]; }
    else if (isFenceClose(match, fence)) fence = null;
    return true;
  };
}

function paragraphExcerpt(lines, start) {
  const parts = [];
  let length = 0;
  for (let i = start; i < lines.length && length < EXCERPT_LIMIT; i++) {
    const raw = lines[i], trimmed = raw.trim();
    if (i > start) {
      if (!trimmed || /^ {0,3}>/.test(raw) || /^ {0,3}#/.test(raw)) break;
      const fence = FENCE.exec(raw);
      if (fence && isFenceOpen(fence)) break;
    }
    parts.push(trimmed);
    length += trimmed.length + 1;
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, EXCERPT_LIMIT);
}

function detectOwnerMention(text) {
  if (typeof text !== 'string' || !text.includes('@')) return null;
  const lines = text.split(/\r?\n/), inFence = createFenceReader();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inFence(line) || /^(?: {4}|\t)/.test(line) || /^ {0,3}>/.test(line)) continue;
    const match = OWNER_LINE.exec(line);
    if (match) return { matched: true, token: match[1], excerpt: paragraphExcerpt(lines, i) };
  }
  return null;
}

const hasOwnerMention = text => !!detectOwnerMention(text);

function annotateConversationEntry(entry) {
  if (!entry || entry.role !== 'assistant' || entry.mentionsOwner === true) return entry;
  return hasOwnerMention(entry.text) ? { ...entry, mentionsOwner: true } : entry;
}

function roomBlockMentionsOwner(block) {
  if (!block || typeof block !== 'object') return false;
  if (block.kind === 'text') return hasOwnerMention(block.text);
  if (block.kind === 'handback') return hasOwnerMention(block.summary);
  if (block.kind === 'role-question') return hasOwnerMention(block.text);
  if (block.kind === 'role-talk') return hasOwnerMention(block.question) || hasOwnerMention(block.answer);
  return false;
}

function annotateRoomEntry(entry) {
  if (!entry || entry.speaker?.kind !== 'agent' || entry.mentionsOwner === true) return entry;
  return Array.isArray(entry.blocks) && entry.blocks.some(roomBlockMentionsOwner) ? { ...entry, mentionsOwner: true } : entry;
}

export { OWNER_MENTIONS, OWNER_LINE, createFenceReader, detectOwnerMention, hasOwnerMention, annotateConversationEntry, annotateRoomEntry };
