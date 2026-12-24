const { createHash } = require('node:crypto');
const { claudeText, clean: conversationClean } = require('../../conversation-record.cjs');
const { claudeToolInterrupted, commandPhrase } = require('../../agent-actions.cjs');
const LIMIT = 2000, PREVIEW = 65536, MARKER = '<secret>', MARKER_MASK = '\0'.repeat(MARKER.length), PENDING_PLAIN_LIMIT = 4;
// A slice can keep an oversized provider frame alive; copy when clipping.
const copyPrefix = (text, limit) => text.length <= limit ? text : Buffer.from(text.slice(0, limit), 'utf16le').toString('utf16le');
function remember(map, key, value) {
  map.set(key, value);
  if (map.size > LIMIT) map.delete(map.keys().next().value);
}
const textOf = block => block.text ?? block.thinking ?? '';
// What a seen record or final block is remembered by: its digest, so the text itself is not kept to recognise it again.
const digest = text => createHash('sha256').update(text).digest('hex');
// The exit status a foreground Bash result itself states, which the feed shows and the check observer rests on: 0 where
// the result is no error, N where an error result opens with "Exit code N". Null where it states none: a refusal or a
// timeout, a command asked into the background (input, the JSON of the call) or moved there by the CLI, and a non-zero
// status the CLI read as no error (returnCodeInterpretation, as for a grep that matched nothing).
function bashExit(record, block, text, input) {
  if (/"run_in_background":(?:true|"true")/.test(input)) return null;
  if (block.is_error) return /^Command timed out/m.test(text) ? null : Number(/^Exit code ([1-9]\d{0,2})\b/.exec(text)?.[1] ?? 0) || null;
  const result = record.tool_use_result ?? record.toolUseResult ?? {};
  const unstated = result.backgroundTaskId || result.backgroundedByUser || result.timedOutAfterMs != null || result.returnCodeInterpretation;
  return unstated || /^Command\b[^\n]*\bbackground/i.test(text) ? null : 0;
}
function createNormalizer(emit, clean = value => value, captureReply) {
  const records = new Map(), messages = new Map(), tools = new Map();
  let current, compacted = false;
  function redactedAt(raw, cleaned, start) {
    if (cleaned === raw || !cleaned.startsWith(MARKER, start)) return false;
    return !raw.includes(MARKER) || clean(raw.replaceAll(MARKER, MARKER_MASK)).startsWith(MARKER, start);
  }
  function clipCleaned(raw, cleaned, limit) {
    if (cleaned.length <= limit) return cleaned;
    let end = limit;
    // Never leave a half-redacted `<secre` marker when a redacted secret straddles the preview cap.
    for (let offset = 1; offset < MARKER.length; offset++) {
      const start = limit - offset;
      if (start >= 0 && redactedAt(raw, cleaned, start)) { end = start; break; }
    }
    return copyPrefix(cleaned, end);
  }
  const preview = value => {
    const raw = String(value ?? '');
    return clipCleaned(raw, clean(raw), PREVIEW);
  };
  const cleanObject = value => typeof clean.value === 'function' ? clean.value(value) : value;
  const cleanUserContent = value => typeof value === 'string' ? clean(value)
    : Array.isArray(value) ? value.map(block => block && typeof block.text === 'string' ? { ...block, text: clean(block.text) } : block) : value;
  const output = value => {
    if (typeof value === 'string') return preview(conversationClean(clean(value)));
    if (Array.isArray(value)) {
      const joined = value.map(block => block.type === 'text' ? block.text : block.type === 'image' ? '[Image result]' : '').filter(Boolean).join('\n');
      return preview(conversationClean(clean(joined)));
    }
    if (value == null) return '';
    const serialized = typeof clean.value === 'function' ? JSON.stringify(clean.value(value)) : clean(JSON.stringify(value));
    return copyPrefix(conversationClean(serialized), PREVIEW);
  };
  function toolUsePayload(block) {
    const input = block.input || {}, command = typeof input.command === 'string' ? input.command : null, path = input.file_path || input.path;
    const isFile = ['Edit', 'Write', 'MultiEdit'].includes(block.name);
    const cleanedJson = typeof input !== 'string' && typeof clean.value === 'function';
    const description = typeof input === 'string' ? input : JSON.stringify(cleanObject(input));
    const changes = isFile && typeof path === 'string'
      ? [{ path: preview(path), kind: block.name === 'Write' ? 'write' : 'edit', diff: preview(input.content ?? `${input.old_string || ''}\n->\n${input.new_string || ''}`) }] : null;
    return { kind: block.name === 'Bash' ? 'command' : isFile ? 'file-change' : 'tool', status: 'in-progress', content: {
      name: block.name, input: cleanedJson ? copyPrefix(description, PREVIEW) : preview(description),
      ...(command ? { command: preview(command), phrase: commandPhrase(command).phrase ?? null } : {}),
      ...(typeof path === 'string' ? { path: preview(path) } : {}), ...(changes ? { changes } : {}),
    } };
  }
  function abandon(message, publish, capture) {
    for (const [index, block] of message.slots) {
      if (block.matched) continue;
      if (block.type === 'tool_use') {
        if (block.emitted && block.id) {
          const payload = tools.get(block.id);
          tools.delete(block.id);
          publish('item.upsert', { kind: payload?.kind || 'tool', status: 'interrupted', content: { ...payload?.content, discarded: true } }, { itemId: block.id });
        }
        continue;
      }
      const itemId = `${message.id}:${index}`;
      block.text = ''; block.pending = '';
      if (block.type === 'text') capture?.(itemId, { discarded: true });
      if (block.emitted) publish('item.upsert', {
        kind: block.type === 'thinking' ? 'reasoning-summary' : 'agent-message', status: 'interrupted', content: { text: '', discarded: true },
      }, { itemId });
    }
  }
  function appendBlock(block, rawChunk, { mode = 'stream', capture = null, itemId = null } = {}) {
    const trackCapture = block.type === 'text' && !!capture;
    if (block.capped && !trackCapture) return '';
    const raw = block.pending + rawChunk;
    block.pending = '';
    if (!raw) return '';
    let ready, pending = '', forcedMarker = false;
    if (mode === 'stream' && typeof clean.split === 'function') ({ ready, pending } = clean.split(raw));
    else if (mode === 'abort' && raw.length > PENDING_PLAIN_LIMIT) { ready = MARKER; forcedMarker = true; }
    else ready = clean(raw);
    if (trackCapture && ready) capture(itemId, { text: ready });
    if (block.capped) {
      block.pending = pending;
      return '';
    }
    const readyRaw = pending ? raw.slice(0, -pending.length) : raw;
    const remaining = PREVIEW - block.text.length;
    if (ready.length <= remaining) {
      block.text += ready;
      block.capped = block.text.length >= PREVIEW;
      block.pending = block.capped && !trackCapture ? '' : pending;
      return ready;
    }
    const added = forcedMarker ? '' : clipCleaned(readyRaw, ready, remaining);
    block.text += added;
    block.capped = true;
    block.pending = trackCapture ? pending : '';
    return added;
  }
  function emitBlock(block, index, itemId, added, publish) {
    const channel = block.type === 'thinking' ? 'reasoning-summary' : 'text';
    if (!block.emitted) {
      if (!block.text.trim()) return;
      block.emitted = true;
      publish('item.delta', { channel, text: block.text, index }, { itemId });
      return;
    }
    if (added) publish('item.delta', { channel, text: added, index }, { itemId });
  }
  function flushBlock(block, index, publish, capture, mode = 'stop') {
    if (!block || block.matched || block.type === 'tool_use' || !block.pending) return;
    const itemId = `${current.id}:${index}`;
    const added = appendBlock(block, '', { mode, capture, itemId });
    emitBlock(block, index, itemId, added, publish);
  }
  function flushCurrent(publish, capture, mode = 'abort') {
    if (!current || current.ended) return;
    current.ended = true;
    for (const [index, block] of current.slots) flushBlock(block, index, publish, capture, mode);
  }
  function streamEvent(message, publish, capture) {
    const event = message.event;
    if (event?.type === 'message_start') {
      if (current && !current.ended) abandon(current, publish, capture);
      const id = event.message?.id || message.uuid;
      current = { id, slots: new Map(), finals: new Map(), next: 0, ended: false, replay: message.isReplay === true };
      remember(messages, id, current);
    }
    if (!current?.id) return;
    if (event?.type === 'message_stop') {
      flushCurrent(publish, capture, 'stop');
      return;
    }
    const itemId = `${current.id}:${event?.index}`;
    if (event?.type === 'content_block_start') {
      const initial = textOf(event.content_block);
      const block = { ...event.content_block, text: '', pending: '', capped: false, matched: false, emitted: false };
      current.slots.set(event.index, block);
      current.next = Math.max(current.next, event.index + 1);
      if (block.type !== 'tool_use' && initial) {
        const added = appendBlock(block, initial, { capture, itemId });
        emitBlock(block, event.index, itemId, added, publish);
      }
      if (block.type === 'tool_use' && typeof block.id === 'string' && block.id) {
        const payload = toolUsePayload(block);
        remember(tools, block.id, payload);
        block.emitted = true;
        publish('item.upsert', payload, { itemId: block.id });
      }
      return;
    }
    if (event?.type === 'content_block_stop') {
      flushBlock(current.slots.get(event.index), event.index, publish, capture, 'stop');
      return;
    }
    if (event?.type !== 'content_block_delta') return;
    const delta = event.delta, text = delta?.text ?? delta?.thinking;
    if (typeof text !== 'string' || !text) return;
    let block = current.slots.get(event.index);
    if (!block) {
      block = { type: delta?.type === 'thinking_delta' ? 'thinking' : 'text', text: '', pending: '', capped: false, matched: false, emitted: false };
      current.slots.set(event.index, block); current.next = Math.max(current.next, event.index + 1);
    }
    if (block.matched) return;
    const added = appendBlock(block, text, { capture, itemId });
    emitBlock(block, event.index, itemId, added, publish);
  }
  function assistantBlocks(id, blocks, publish, capture) {
    let state = messages.get(id);
    if (!state) { state = { id, slots: new Map(), finals: new Map(), next: 0 }; remember(messages, id, state); }
    const slotText = candidate => candidate.capped || !candidate.pending ? candidate.text
      : candidate.text + clipCleaned(candidate.pending, clean(candidate.pending), Math.max(0, PREVIEW - candidate.text.length));
    for (const block of blocks) {
      const body = textOf(block), shown = preview(body), key = digest(`${block.type}|${block.id || ''}|${shown}`);
      const slot = [...state.slots].find(([, candidate]) => {
        if (candidate.matched || candidate.type !== block.type) return false;
        if (block.type === 'tool_use') return candidate.id === block.id;
        const streamed = slotText(candidate);
        return streamed === shown || streamed.trim() && shown.startsWith(streamed) || block.type === 'thinking' && !body;
      });
      if (!slot && state.finals.has(key)) {
        // Two full replies can have the same clipped preview.
        if (block.type === 'text') capture?.(`${id}:${state.finals.get(key)}`, { text: clean(body), alternate: true });
        continue;
      }
      const index = slot ? slot[0] : state.next++;
      if (slot) slot[1].matched = true;
      if (slot || block.type === 'tool_use') state.finals.set(key, index);
      if (['text', 'thinking'].includes(block.type)) {
        const itemId = `${id}:${index}`;
        if (block.type === 'text' && typeof body === 'string') capture?.(itemId, { text: clean(body), final: true });
        const text = !body && block.type === 'thinking' ? (slot ? slotText(slot[1]) : '') : shown;
        // A matched slot is never read again: the streamed text it held goes with the final.
        if (slot) { slot[1].text = ''; slot[1].pending = ''; }
        if (text.trim()) publish('item.upsert', { kind: block.type === 'thinking' ? 'reasoning-summary' : 'agent-message', status: 'completed', content: { text } }, { itemId });
      } else if (block.type === 'tool_use') {
        const payload = toolUsePayload(block);
        remember(tools, block.id, payload); publish('item.upsert', payload, { itemId: block.id });
      }
    }
  }
  const normalize = message => {
    // Task lifecycle records are counted by the session before normalization. Child content has its own feed.
    if (message.parent_tool_use_id || message.isSidechain) return;
    // CLI command identity, never its translated output. The GUI already acknowledges these mutations.
    const command = message.local_command_run;
    if (message.type === 'assistant' && (command?.command === 'compact' && compacted || command?.command === 'model' && typeof command.args === 'string' && command.args.trim())) return;
    const timestamp = Date.parse(message.timestamp), occurredAtMs = Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : null;
    const publish = (type, payload, extra) => emit(type, payload, { occurredAtMs, ...extra, replay: message.isReplay === true });
    const capture = message.isReplay ? null : captureReply;
    if (message.type === 'system' && message.subtype === 'status') {
      if (!message.isReplay) publish('context.compacting', { active: message.status === 'compacting' });
      return;
    }
    if (message.type === 'system' && message.subtype === 'compact_boundary') {
      if (!message.isReplay) compacted = true;
      const meta = message.compact_metadata || {};
      publish('context.compacting', { active: false });
      publish('context.compacted', { trigger: meta.trigger === 'manual' ? 'manual' : 'auto',
        preTokens: Number.isSafeInteger(meta.pre_tokens) && meta.pre_tokens >= 0 ? meta.pre_tokens : null,
        postTokens: Number.isSafeInteger(meta.post_tokens) && meta.post_tokens >= 0 ? meta.post_tokens : null });
      return;
    }
    const local = message.type === 'system' && message.subtype === 'local_command_output' ? message.content
      : message.type === 'user' && typeof message.message?.content === 'string'
        ? /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>\s*$/.exec(message.message.content)?.[1] : null;
    // Historical machine records still follow the reading view's provenance
    // rules. Only the live command's feedback is added to the current feed.
    // Replayed user stdout is a transcript machine record, including setModel's unlabelled receipt.
    // Actual read-only command feedback arrives as a labelled live assistant/system message.
    if (!message.isReplay && typeof local === 'string' && local.trim() && message.uuid) {
      if (records.has(message.uuid)) return;
      remember(records, message.uuid, true);
      publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: output(local) } }, { itemId: `local-command:${message.uuid}` });
      return;
    }
    if (message.type === 'result') {
      flushCurrent(publish, capture, 'abort');
      publish('context.compacting', { active: false });
      for (const [itemId, payload] of tools) publish('item.upsert', { ...payload, status: 'interrupted' }, { itemId });
      tools.clear(); const context = { compacted }; compacted = false; return context;
    }
    if (message.type === 'stream_event') return streamEvent(message, publish, capture);
    if (!['assistant', 'user'].includes(message.type) || message.isMeta || message.is_meta || message.isCompactSummary) return;
    const id = message.message?.id || message.uuid;
    if (!id) return;
    const signature = message.uuid || digest(JSON.stringify([message.type, id, message.message?.content]));
    if (records.has(signature)) return;
    remember(records, signature, true);
    const content = message.message?.content;
    const blocks = Array.isArray(content) ? content : [{ type: 'text', text: content }];
    if (message.type === 'user') {
      for (const block of blocks.filter(block => block.type === 'tool_result')) {
        const previous = tools.get(block.tool_use_id);
        const interrupted = claudeToolInterrupted(message, block), agent = ['Agent', 'Task'].includes(previous?.content.name);
        const shown = interrupted || agent ? '' : output(block.content), bash = previous?.content.name === 'Bash';
        const exit = bash ? { exitCode: interrupted ? null : bashExit(message, block, shown, previous.content.input) } : {};
        publish('item.upsert', { kind: previous?.kind || 'tool', status: interrupted ? 'interrupted' : block.is_error ? 'failed' : 'completed',
          content: { ...previous?.content, output: shown, ...exit } }, { itemId: block.tool_use_id });
        tools.delete(block.tool_use_id);
      }
      const rawText = claudeText(message);
      if (rawText === null) return;
      const totalLen = typeof content === 'string' ? content.length
        : Array.isArray(content) ? content.reduce((sum, block) => sum + (typeof block?.text === 'string' ? block.text.length : 0), 0) : 0;
      const text = totalLen > 60000 ? claudeText({ ...message, message: { ...message.message, content: cleanUserContent(content) } }) ?? rawText : rawText;
      const images = blocks.filter(block => block.type === 'image' && block.source?.type === 'base64' && /^image\/(?:png|jpeg|webp)$/.test(block.source.media_type)
        && typeof block.source.data === 'string' && block.source.data.length <= 4 * 1024 * 1024).slice(0, 4)
        .map(block => `data:${block.source.media_type};base64,${block.source.data}`);
      if (!text && !images.length) return;
      const clientMessageId = message.uuid || id;
      publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: preview(text), clientMessageId, ...(images.length ? { images } : {}) } }, { itemId: clientMessageId });
      return;
    }
    if (claudeText(message) !== null) assistantBlocks(id, blocks, publish, capture);
  };
  // History is replayed into a query with no turn running: a tool call it left without a result ran in an earlier
  // process. Its result is unknown, never running and never done, and a later turn's end must not claim it.
  normalize.flushPending = () => flushCurrent(
    (type, payload, extra) => emit(type, payload, { occurredAtMs: null, ...extra, replay: current?.replay === true }),
    current?.replay ? null : captureReply,
    'abort',
  );
  normalize.settleReplay = () => {
    for (const [itemId, payload] of tools) emit('item.upsert', { ...payload, status: 'unknown' }, { itemId, replay: true });
    tools.clear();
  };
  normalize.settleTools = (status = 'interrupted') => {
    for (const [itemId, payload] of tools) emit('item.upsert', { ...payload, status }, { itemId, occurredAtMs: null, replay: false });
    tools.clear();
  };
  return normalize;
}
module.exports = { createNormalizer };
