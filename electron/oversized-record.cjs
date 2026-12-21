// Large user images, generated pictures and oversized message text are parsed with bounded fields.
const IMAGE_LIMIT = 2_800_000, RECORD_LIMIT = 16 * 1024 * 1024, TEXT_OVER = 1024 * 1024, TEXT_LIMIT = 16 * 1024;
const SHORT = 1024, HEAD = 64 * 1024;
const TEXT_OMITTED = '（内容过大，其余部分已省略）';
const IMAGE_OMITTED = Object.freeze({ omitted: true });
const DATA_IMAGE = /^data:image\/[\w.+-]+;base64,/;
const TEXT_BLOCKS = new Set(['text', 'input_text', 'output_text']), IMAGE_BLOCKS = new Set(['image', 'input_image', 'local_image']);
const QUOTE = Buffer.from('"'), NUL = Buffer.from('\\u0000');
// A waiting string stands in the skeleton as MARK and its index. Record text holds MARK only as an escape, and every
// string with that escape waits too, so no string the record keeps in the skeleton can look like one.
const MARK = '\u0000';

const highSurrogate = code => code >= 0xd800 && code <= 0xdbff;
const compact = part => part.buffer.byteLength > 65536 && part.length * 4 < part.buffer.byteLength ? Buffer.from(part) : part;
function headBytes(parts, limit) {
  const head = [];
  for (const part of parts) { if (limit <= 0) break; head.push(part.subarray(0, limit)); limit -= part.length; }
  return Buffer.concat(head);
}

// An escaped string cut at any byte decodes only its whole escapes and whole characters.
function headText(raw) {
  let end = 0;
  while (end < raw.length) {
    const byte = raw[end];
    const next = end + (byte === 92 ? (raw[end + 1] === 117 ? 6 : 2) : byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1);
    if (next > raw.length) break;
    end = next;
  }
  const text = JSON.parse(`"${raw.subarray(0, end).toString('utf8')}"`);
  return highSurrogate(text.charCodeAt(text.length - 1)) ? text.slice(0, -1) : text;
}

// The first `limit` UTF-8 bytes of text, never ending inside a character.
function headOf(text, limit) {
  let head = text.slice(0, limit);
  if (highSurrogate(head.charCodeAt(head.length - 1))) head = head.slice(0, -1);
  const bytes = Buffer.from(head);
  if (bytes.length <= limit) return head;
  let end = limit;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

const claudeBodies = record => (record.type === 'user' || record.type === 'assistant') && record.message && typeof record.message === 'object'
  ? [[record.message, 'content']] : [];
function codexBodies(record) {
  const payload = record.payload, item = payload?.item;
  if (record.type === 'event_msg' && (payload?.type === 'user_message' || payload?.type === 'agent_message')) return [[payload, 'message']];
  if (record.type === 'event_msg' && payload?.type === 'item_completed' && (item?.type === 'UserMessage' || item?.type === 'AgentMessage')) {
    return [[item, 'content'], [item, 'text']];
  }
  if (record.type === 'response_item' && payload?.type === 'message' && (payload.role === 'user' || payload.role === 'assistant')) return [[payload, 'content']];
  return null;
}
function generatedItem(record) {
  const item = record.payload?.item;
  const generated = item?.kind === 'image_gen.generation' || item?.type === 'imageGeneration';
  return generated && record.type === 'event_msg' && record.payload.type === 'item_completed' ? item : null;
}

// Message text is a string body or a text block of one, never another block that happens to carry a text key.
function textSlots(bodies) {
  const slots = [];
  for (const [owner, key] of bodies) {
    const value = owner[key];
    if (typeof value === 'string') slots.push({ owner, key });
    else if (Array.isArray(value)) {
      for (const block of value) if (TEXT_BLOCKS.has(block?.type) && typeof block.text === 'string') slots.push({ owner: block, key: 'text', block: true });
    }
  }
  return slots;
}

// Message text over 1 MiB keeps at most TEXT_LIMIT bytes from its start and one notice line; later text blocks are
// dropped. Smaller text stays whole, as it would in a line under 1 MiB.
function boundText(bodies, slots) {
  const sizes = slots.map(slot => Buffer.byteLength(slot.owner[slot.key])), hasText = sizes.some(size => size > 0);
  if (!slots.some(slot => slot.forced) && sizes.reduce((sum, size) => sum + size, 0) <= TEXT_OVER) return hasText;
  let room = TEXT_LIMIT, cut = false;
  const dropped = new Set();
  for (const [index, slot] of slots.entries()) {
    if (cut) { if (slot.block) dropped.add(slot.owner); else slot.owner[slot.key] = ''; continue; }
    if (!slot.forced && sizes[index] <= room) { room -= sizes[index]; continue; }
    const text = slot.owner[slot.key];
    const head = headOf(text, room);
    slot.owner[slot.key] = `${head}${head && !head.endsWith('\n') ? '\n' : ''}${TEXT_OMITTED}`;
    cut = true;
  }
  if (dropped.size) for (const [owner, key] of bodies) if (Array.isArray(owner[key])) owner[key] = owner[key].filter(block => !dropped.has(block));
  return hasText;
}

// Picture pixels are known from their finished object and its owner, never from the order of keys. A data URL is
// matched on its decoded start, so escaped spellings of it are pictures too.
function isImage(record, owner, key, ownerKey, parent, start) {
  if (key === 'data') {
    return ownerKey === 'source' && owner.type === 'base64' && IMAGE_BLOCKS.has(parent?.type)
      && typeof owner.media_type === 'string' && owner.media_type.startsWith('image/');
  }
  const placed = key === 'image_url' || key === 'url'
    ? IMAGE_BLOCKS.has(owner.type) || key === 'url' && ownerKey === 'image_url' && IMAGE_BLOCKS.has(parent?.type)
    : Array.isArray(owner) && (ownerKey === 'images' || ownerKey === 'local_images') && (parent === record.payload || parent === record.payload?.item);
  return placed && DATA_IMAGE.test(start());
}

// Streams a record once. Structure and short strings form a skeleton; long strings wait aside until the whole record
// is parsed, so pictures and message text are told apart by finished objects, and every byte is looked at once.
// `size` counts the record bytes still held; a waiting string counts its held bytes and its two quotes.
class ClaudeImageLine {
  constructor(start) {
    this.parts = []; this.size = 0; this.long = []; this.big = []; this.objects = []; this.expectKey = false;
    this.string = null; this.escaped = false; this.discarded = false;
    if (start?.length) this.add(start);
  }
  hold(bytes) {
    this.size += bytes;
    if (this.size > RECORD_LIMIT) this.overflow();
  }
  keep(part) {
    if (part.length) { this.parts.push(compact(part)); this.hold(part.length); }
  }
  // A cut string keeps its head and its length; keys stay whole.
  cut(string) {
    if (!string?.parts || string.key) return;
    string.head = headBytes(string.parts, HEAD);
    this.size -= string.kept - string.head.length; string.parts = null;
  }
  // Past the record limit the largest strings over the picture limit are cut first: such a picture is omitted and such
  // message text keeps its head anyway. Then the open string is cut; a record that still does not fit is dropped.
  overflow() {
    this.big.sort((a, b) => a.kept - b.kept);
    while (this.size > RECORD_LIMIT && this.big.length) this.cut(this.big.pop());
    if (this.size > RECORD_LIMIT) this.cut(this.string);
    if (this.size <= RECORD_LIMIT) return;
    this.discarded = true; this.parts = []; this.long = []; this.big = []; this.string = null; this.size = 0;
  }
  addString(part) {
    const string = this.string;
    string.size += part.length;
    if (!string.parts || !part.length) return;
    string.parts.push(compact(part)); string.kept += part.length;
    if (!string.key && string.kept > IMAGE_LIMIT && string.kept - part.length <= IMAGE_LIMIT) this.big.push(string);
    this.hold(part.length);
  }
  closeString() {
    const string = this.string, whole = string.parts && (string.key || string.size <= SHORT) && Buffer.concat(string.parts);
    this.string = null;
    if (whole && (string.key || !whole.includes(NUL))) this.parts.push(QUOTE, whole, QUOTE);
    else { this.parts.push(Buffer.from(JSON.stringify(MARK + this.long.length))); this.long.push(string); }
    this.hold(2);
  }
  add(chunk) {
    let at = 0, from = 0;
    while (at < chunk.length && !this.discarded) {
      if (this.string) {
        let end = at, escaped = this.escaped;
        for (; end < chunk.length; end++) {
          const byte = chunk[end];
          if (escaped) escaped = false; else if (byte === 92) escaped = true; else if (byte === 34) break;
        }
        this.escaped = escaped;
        this.addString(chunk.subarray(at, end));
        if (end === chunk.length || this.discarded) return;
        this.closeString();
        at = from = end + 1;
        continue;
      }
      const byte = chunk[at];
      if (byte === 34) {
        this.keep(chunk.subarray(from, at));
        this.string = { key: this.expectKey, parts: [], kept: 0, size: 0, head: null };
        this.escaped = false; at = from = at + 1;
        continue;
      }
      if (byte === 123 || byte === 91) { this.objects.push(byte === 123); this.expectKey = byte === 123; }
      else if (byte === 125 || byte === 93) { this.objects.pop(); this.expectKey = false; }
      else if (byte === 44) this.expectKey = this.objects.at(-1) === true;
      else if (byte === 58) this.expectKey = false;
      at++;
    }
    if (!this.string && !this.discarded) this.keep(chunk.subarray(from));
  }
  parse() {
    if (this.discarded || this.string) return null;
    try {
      const record = JSON.parse(Buffer.concat(this.parts).toString('utf8'));
      return record && typeof record === 'object' ? record : null;
    } catch { return null; }
  }
  waiting(value) { return typeof value === 'string' && value[0] === MARK ? this.long[value.slice(1)] : undefined; }
  start(string) { return headText(headBytes(string.head ? [string.head] : string.parts, SHORT)); }
  decode(string) { return string.head ? headText(string.head) : JSON.parse(`"${Buffer.concat(string.parts).toString('utf8')}"`); }
  // Puts every waiting string back where one walk finds it, so a value put back is never read again. Pictures over the
  // limit become markers and message text keeps its head; any other field that could not be kept whole drops the
  // record. Returns null then, else what the record holds.
  restore(record, bodies) {
    try {
      const slots = textSlots(bodies);
      for (const slot of slots) { const string = this.waiting(slot.owner[slot.key]); if (string) string.slot = slot; }
      let hasImage = false;
      const pending = [[record]];
      while (pending.length) {
        const [node, nodeKey, parent] = pending.pop();
        for (const key of Object.keys(node)) {
          const value = node[key], string = this.waiting(value);
          if (value && typeof value === 'object') pending.push([value, key, node]);
          else if (typeof value === 'string' && isImage(record, node, key, nodeKey, parent, () => string ? this.start(string) : value)) {
            hasImage = true;
            if (string) node[key] = string.head || string.size > IMAGE_LIMIT ? { ...IMAGE_OMITTED } : this.decode(string);
          } else if (string) {
            if (string.head) { if (!string.slot) return null; string.slot.forced = true; }
            node[key] = this.decode(string);
          }
        }
      }
      return { hasImage, hasText: boundText(bodies, slots) };
    } catch { return null; }
  }
  // A message keeps its pictures and bounded text; a record with neither is skipped like other oversized lines.
  message(record, bodies) {
    const found = record && bodies && this.restore(record, bodies);
    return found?.hasImage || found?.hasText ? record : null;
  }
  record() {
    const record = this.parse();
    return this.message(record, record && claudeBodies(record));
  }
}

function generatedPictureRecord(record, item) {
  const { id, status, revisedPrompt, savedPath } = item;
  if (typeof savedPath !== 'string' || !savedPath) return null;
  return { timestamp: record.timestamp, type: 'event_msg', payload: { type: 'item_completed', item: {
    type: 'Extension', kind: 'image_gen.generation', id: id ?? null, status: status ?? null, revisedPrompt: revisedPrompt ?? null, savedPath,
  } } };
}

// Rollout records keep generated pictures without their pixels, and user and assistant messages like Claude's.
class OversizedLine extends ClaudeImageLine {
  record() {
    const record = this.parse(), item = record && generatedItem(record);
    if (!item) return this.message(record, record && codexBodies(record));
    delete item.result;
    return this.restore(record, [[item, 'revisedPrompt']]) && generatedPictureRecord(record, item);
  }
}

// Both live readers retain the same byte boundary state; only their oversized record format differs.
function readTranscriptChunk(reader, chunk, onRecord, Line = OversizedLine) {
  reader.buffer = Buffer.concat([reader.buffer, chunk]);
  let newline;
  while ((newline = reader.buffer.indexOf(10)) !== -1) {
    const line = reader.buffer.subarray(0, newline);
    reader.buffer = reader.buffer.subarray(newline + 1);
    const skipping = reader.skipping, active = reader.oversized;
    reader.skipping = false; reader.oversized = null;
    let record;
    if (active || (!skipping && line.length > 1024 * 1024)) {
      const oversized = active ?? new Line(Buffer.alloc(0));
      oversized.add(line);
      record = oversized.record();
      if (!record) continue;
    } else if (!skipping) {
      try { record = JSON.parse(line.toString('utf8'), imageMetadata); } catch { continue; }
    } else continue;
    onRecord(record);
  }
  if (reader.buffer.length > 1024 * 1024) {
    if (reader.oversized) reader.oversized.add(reader.buffer); else if (!reader.skipping) reader.oversized = new Line(reader.buffer);
    reader.buffer = Buffer.alloc(0); reader.skipping = true;
  }
}

const MAX_FRAME = 64 * 1024 * 1024;

// Read only envelope scalars while draining an oversized frame, including ids after its payload.
class Envelope {
  constructor() { this.depth = 0; this.quoted = false; this.escaped = false; this.token = ''; this.key = null; this.value = {}; }
  scalar() {
    if (this.depth === 1 && this.key) {
      try { this.value[this.key] = JSON.parse(this.token); } catch {}
      this.key = null;
    }
    this.token = '';
  }
  add(buffer) {
    for (let at = 0; at < buffer.length; at++) {
      const byte = buffer[at];
      if (this.quoted) {
        if (this.escaped) { this.escaped = false; if (this.depth === 1 && this.token.length < 512) this.token += String.fromCharCode(byte); continue; }
        const quote = buffer.indexOf(34, at), slash = buffer.indexOf(92, at);
        const end = Math.min(quote < 0 ? buffer.length : quote, slash < 0 ? buffer.length : slash);
        if (this.depth === 1 && this.token.length < 512) this.token += buffer.subarray(at, Math.min(end + 1, at + 512 - this.token.length)).toString('utf8');
        if (end === buffer.length) return;
        if (buffer[end] === 92) this.escaped = true; else this.quoted = false;
        at = end;
      } else if (byte === 34) { this.quoted = true; this.token = '"'; }
      else if (byte === 58 && this.depth === 1) {
        try { const name = JSON.parse(this.token); this.key = ['id', 'requestId', 'method', 'type'].includes(name) ? name : null; } catch {}
        this.token = '';
      } else if (byte === 123 || byte === 91) { ++this.depth; this.token = ''; }
      else if (byte === 125 || byte === 93) { this.scalar(); --this.depth; }
      else if (byte === 44) this.scalar();
      else if (this.depth === 1 && byte > 32 && this.token.length < 512) this.token += String.fromCharCode(byte);
    }
  }
}

function imageMetadata(_key, value) {
  if (value && typeof value === 'object' && (value.type === 'imageGeneration' || value.kind === 'image_gen.generation')) delete value.result;
  return value;
}

function stripImageResults(value) {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object') continue;
    imageMetadata('', item);
    for (const key of Object.keys(item)) if (item[key] && typeof item[key] === 'object') pending.push(item[key]);
  }
}

function jsonFrames(receive, dropped, invalid, limit = MAX_FRAME) {
  let parts = [], bytes = 0, envelope = null, generation = 0;
  const read = chunk => {
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
    let offset = 0, epoch = generation;
    while (offset < chunk.length && epoch === generation) {
      const end = chunk.indexOf(10, offset), segment = chunk.subarray(offset, end < 0 ? chunk.length : end);
      offset = end < 0 ? chunk.length : end + 1;
      bytes += segment.length;
      if (!envelope && bytes > limit) {
        envelope = new Envelope();
        for (const part of parts) envelope.add(part);
        parts = [];
      }
      if (envelope) envelope.add(segment); else parts.push(segment);
      if (end < 0) continue;
      const size = bytes, metadata = envelope?.value;
      const line = envelope ? null : Buffer.concat(parts, bytes);
      parts = []; bytes = 0; envelope = null;
      if (metadata) { dropped(metadata, size); continue; }
      let value;
      const text = line.toString('utf8');
      try { value = JSON.parse(text); } catch { invalid('invalid_json'); return; }
      // Literal searches have no backtracking stack. Escaped keys/types are decoded
      // by the native parser before the iterative walk, separate from JSON errors.
      if (text.includes('\\u') || text.includes('imageGeneration') || text.includes('image_gen.generation')) stripImageResults(value);
      receive(value);
    }
  };
  read.end = () => { if (bytes) invalid('truncated_frame'); read.clear(); };
  read.clear = () => { ++generation; parts = []; bytes = 0; envelope = null; };
  return read;
}

module.exports = { OversizedLine, ClaudeImageLine, IMAGE_LIMIT, IMAGE_OMITTED, readTranscriptChunk, MAX_FRAME, jsonFrames, imageMetadata };
