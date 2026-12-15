const { createHash } = require('node:crypto');
const { claudeText, clean: conversationClean } = require('../../conversation-record.cjs');
const { claudeToolInterrupted, commandPhrase } = require('../../agent-actions.cjs');
const LIMIT = 2000, PREVIEW = 65536;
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
  const preview = value => clean(String(value ?? '')).slice(0, PREVIEW);
  const output = value => preview(conversationClean(typeof value === 'string' ? value : Array.isArray(value)
    ? value.map(block => block.type === 'text' ? block.text : block.type === 'image' ? '[Image result]' : '').filter(Boolean).join('\n')
    : value == null ? '' : JSON.stringify(value)));
  function abandon(message, publish, capture) {
    for (const [index, block] of message.slots) {
      if (block.matched) continue;
      const itemId = `${message.id}:${index}`;
      if (block.type === 'text') capture?.(itemId, { discarded: true });
      if (block.emitted) publish('item.upsert', {
        kind: block.type === 'thinking' ? 'reasoning-summary' : 'agent-message', status: 'interrupted', content: { text: '', discarded: true },
      }, { itemId });
    }
  }
  function streamEvent(message, publish, capture) {
    const event = message.event;
    if (event?.type === 'message_start') {
      if (current && !current.ended) abandon(current, publish, capture);
      const id = event.message?.id || message.uuid;
      current = { id, slots: new Map(), finals: new Map(), next: 0, ended: false }; remember(messages, id, current);
    }
    if (!current?.id) return;
    if (event?.type === 'message_stop') current.ended = true;
    const itemId = `${current.id}:${event?.index}`;
    if (event?.type === 'content_block_start') {
      const block = { ...event.content_block, text: textOf(event.content_block), matched: false, emitted: false };
      current.slots.set(event.index, block);
      current.next = Math.max(current.next, event.index + 1);
      if (block.type === 'text' && typeof block.text === 'string' && block.text) capture?.(itemId, { text: block.text });
    }
    if (event?.type !== 'content_block_delta') return;
    const delta = event.delta, text = delta?.text ?? delta?.thinking;
    let block = current.slots.get(event.index);
    if (!block) { block = { type: delta?.type === 'thinking_delta' ? 'thinking' : 'text', text: '' }; current.slots.set(event.index, block); current.next = Math.max(current.next, event.index + 1); }
    if (typeof text !== 'string' || block.matched) return;
    if (block.type === 'text') capture?.(itemId, { text });
    block.text = (block.text + text).slice(0, PREVIEW);
    if (!block.text.trim()) return;
    const visible = block.emitted ? text : block.text; block.emitted = true;
    publish('item.delta', { channel: block.type === 'thinking' ? 'reasoning-summary' : 'text', text: preview(visible), index: event.index }, { itemId });
  }
  function assistantBlocks(id, blocks, publish, capture) {
    let state = messages.get(id);
    if (!state) { state = { id, slots: new Map(), finals: new Map(), next: 0 }; remember(messages, id, state); }
    for (const block of blocks) {
      const body = textOf(block), shown = preview(body), key = digest(`${block.type}|${block.id || ''}|${shown}`);
      const slot = [...state.slots].find(([, candidate]) => !candidate.matched && candidate.type === block.type &&
        (block.type === 'tool_use' ? candidate.id === block.id : preview(candidate.text) === shown
          || candidate.text?.trim() && shown.startsWith(preview(candidate.text)) || block.type === 'thinking' && !body));
      if (!slot && state.finals.has(key)) {
        // Two full replies can have the same clipped preview.
        if (block.type === 'text') capture?.(`${id}:${state.finals.get(key)}`, { text: body, alternate: true });
        continue;
      }
      const index = slot ? slot[0] : state.next++;
      if (slot) slot[1].matched = true;
      if (slot || block.type === 'tool_use') state.finals.set(key, index);
      if (['text', 'thinking'].includes(block.type)) {
        const itemId = `${id}:${index}`;
        if (block.type === 'text' && typeof body === 'string') capture?.(itemId, { text: body, final: true });
        const text = !body && block.type === 'thinking' ? preview(slot?.[1].text) : shown;
        // A matched slot is never read again: the streamed text it held goes with the final.
        if (slot) slot[1].text = '';
        if (text.trim()) publish('item.upsert', { kind: block.type === 'thinking' ? 'reasoning-summary' : 'agent-message', status: 'completed', content: { text } }, { itemId });
      } else if (block.type === 'tool_use') {
        const input = block.input || {}, command = typeof input.command === 'string' ? input.command : null, path = input.file_path || input.path;
        const isFile = ['Edit', 'Write', 'MultiEdit'].includes(block.name);
        const description = typeof input === 'string' ? input : JSON.stringify(input);
        const payload = { kind: block.name === 'Bash' ? 'command' : isFile ? 'file-change' : 'tool', status: 'in-progress', content: {
          name: block.name, input: preview(description), ...(command ? { command: preview(command), phrase: commandPhrase(command).phrase ?? null } : {}),
          ...(typeof path === 'string' ? { path: preview(path) } : {}),
          ...(isFile && typeof path === 'string' ? { changes: [{ path: preview(path), kind: block.name === 'Write' ? 'write' : 'edit', diff: preview(input.content ?? `${input.old_string || ''}\n->\n${input.new_string || ''}`) }] } : {}),
        } };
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
      const text = claudeText(message);
      if (text === null) return;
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
  normalize.settleReplay = () => {
    for (const [itemId, payload] of tools) emit('item.upsert', { ...payload, status: 'unknown' }, { itemId, replay: true });
    tools.clear();
  };
  return normalize;
}
module.exports = { createNormalizer };
