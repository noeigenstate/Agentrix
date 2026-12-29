const { createHash } = require('node:crypto');
const { MAX_TEXT, TEXT_OMITTED, claudeText, clean: conversationClean } = require('../../conversation-record.cjs');
const { claudeToolInterrupted, commandPhrase } = require('../../agent-actions.cjs');
const { DISPLAY, savedNote, readSaved } = require('./saved-output.cjs');
const { turnResult } = require('./result.cjs');
const { savedTurnEnds } = require('./turn-end.cjs');
const LIMIT = 2000, PREVIEW = 65536, MARKER = '<secret>', MARKER_MASK = '\0'.repeat(MARKER.length), PENDING_PLAIN_LIMIT = 4, TRUNCATED = '\n[输出已截断]';
// The line that closes a text with more to it, and what a message or an answer shows, in characters (PREVIEW is a tool's): with its line
// it is the 262144 the events, their stream and a sent message all allow.
const LEFT_OUT = `\n${TEXT_OMITTED}`, MESSAGE = 262144 - LEFT_OUT.length;
// A slice can keep an oversized provider frame alive; copy when clipping.
const copyPrefix = (text, limit) => text.length <= limit ? text : Buffer.from(text.slice(0, limit), 'utf16le').toString('utf16le');
// The tools that run a command line and state its exit status, and those that change the file they name.
const SHELLS = new Set(['Bash', 'PowerShell']), EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// The shared event stream drops every picture of an event over 1 MB (native-events.cjs), so what fits is chosen here, as the
// other adapters do; a message can be sent with eight. The room left is for the rest of the payload.
const EVENT_BYTES = 1024 * 1024, EVENT_SPARE = 4096, PICTURES = 8;
// The pictures that tools read in this process may add to the stream's 4 MB, so that they do not push its messages out.
const TOOL_PICTURES = 1024 * 1024;
function inlinePicture({ source }, room) {
  if (source?.type !== 'base64' || typeof source.data !== 'string' || !/^image\/(?:png|jpeg|webp)$/.test(source.media_type)) return null;
  const image = `data:${source.media_type};base64,`;
  return image.length + source.data.length + 3 <= room && /^[A-Za-z0-9+/]+={0,2}$/.test(source.data) ? image + source.data : null;
}
// An item's content with the pictures of its blocks that fit; `imagesOmitted` where one is left out.
function withPictures(content, blocks, limit = EVENT_BYTES) {
  const pictures = blocks.filter(block => block?.type === 'image'), images = [];
  if (!pictures.length) return content;
  let room = Math.min(limit, EVENT_BYTES - EVENT_SPARE - Buffer.byteLength(JSON.stringify(content)));
  for (const block of pictures) {
    const image = images.length < PICTURES && inlinePicture(block, room);
    if (!image) continue;
    images.push(image);
    room -= image.length + 3;
  }
  return { ...content, images, ...(images.length < pictures.length ? { imagesOmitted: true } : {}) };
}
// The session's task list, from the results of the calls that changed it: TaskCreate and TaskUpdate change one task, TodoWrite
// gives the whole list. A list that was done when its turn ended is past: it stays out of the next one.
const STEPS = 100, STEP_CHARS = 200, STEP_STATUS = { pending: 'pending', in_progress: 'in-progress', completed: 'completed' };
function createTaskList() {
  const tasks = new Map(), named = value => typeof value === 'string' && value.trim() !== '';
  function put(id, step, status) {
    tasks.set(id, { step: copyPrefix(step, STEP_CHARS), status: STEP_STATUS[status] ?? 'pending', past: false });
    if (tasks.size > STEPS) tasks.delete(tasks.keys().next().value);
  }
  function update(id, { subject, status }) {
    const task = tasks.get(id);
    if (!task || !named(subject) && !status) return false;
    if (status === 'deleted') return tasks.delete(id);
    if (named(subject)) task.step = copyPrefix(subject, STEP_CHARS);
    task.status = STEP_STATUS[status] ?? task.status;
    task.past = false;
    return true;
  }
  return {
    steps: () => [...tasks.values()].filter(task => !task.past).map(({ step, status }) => ({ step, status })),
    endTurn() {
      const all = [...tasks.values()];
      if (all.every(task => task.past || task.status === 'completed')) for (const task of all) task.past = true;
    },
    // Whether the call changed the list. `input` is the item's own: cleaned JSON, cut only where it is over the item limit.
    // A saved conversation keeps no structured result, so the CLI's sentence is read there.
    apply({ name, input: json }, text, result) {
      if (!['TaskCreate', 'TaskUpdate', 'TodoWrite'].includes(name)) return false;
      let input;
      try { input = JSON.parse(json); } catch { return false; }
      if (name === 'TaskUpdate') {
        const done = typeof result?.success === 'boolean' ? result.success : /^Updated task #\d/.test(text);
        return done && update(String(input?.taskId), input);
      }
      if (name === 'TaskCreate') {
        const id = result?.task?.id ?? /^Task #(\d+) created/.exec(text)?.[1];
        if (id == null || !named(input?.subject)) return false;
        put(String(id), input.subject);
        return true;
      }
      if (!Array.isArray(input?.todos)) return false;
      tasks.clear();
      input.todos.filter(todo => named(todo?.content)).slice(0, STEPS).forEach((todo, index) => put(`todo:${index}`, todo.content, todo.status));
      return true;
    },
  };
}
// Whether a saved conversation that ends with this record was cut off there: a turn ends on words, so one whose record stops at a call or its result, or
// at Claude Code's own line for a stop, never ended, unless that call is one that ends a turn (turn-end.cjs). Undefined for a record that says nothing of
// it (thinking alone).
const STOPPED = /^\s*\[Request interrupted by user(?: for tool use)?\]\s*$/;
function cutOffAt({ type, message }, blocks) {
  if (type === 'user') return blocks.some(block => block?.type === 'tool_result') || blocks.some(block => STOPPED.test(block?.text ?? ''));
  if (message.stop_reason === 'end_turn') return false;
  const last = blocks.findLast(block => block?.type === 'tool_use' || block?.type === 'text');
  return last && last.type === 'tool_use';
}
function remember(map, key, value) {
  map.set(key, value);
  if (map.size > LIMIT) map.delete(map.keys().next().value);
}
const textOf = block => block.text ?? block.thinking ?? '';
// What a seen record or final block is remembered by: its digest, so the text itself is not kept to recognise it again.
const digest = text => createHash('sha256').update(text).digest('hex');
// The exit status a foreground shell result itself states, which the feed shows and the check observer rests on: 0 where
// the result is no error, N where an error result opens with "Exit code N". Null where it states none: a refusal or a
// timeout, a command asked into the background (input, the JSON of the call) or moved there by the CLI, and a non-zero
// status the CLI read as no error (returnCodeInterpretation, as for a grep that matched nothing).
function shellExit(record, block, text, input) {
  if (/"run_in_background":(?:true|"true")/.test(input)) return null;
  if (block.is_error) return /^Command timed out/m.test(text) ? null : Number(/^Exit code ([1-9]\d{0,2})\b/.exec(text)?.[1] ?? 0) || null;
  const result = record.tool_use_result ?? record.toolUseResult ?? {};
  const unstated = result.backgroundTaskId || result.backgroundedByUser || result.timedOutAfterMs != null || result.returnCodeInterpretation;
  return unstated || /^Command\b[^\n]*\bbackground/i.test(text) ? null : 0;
}
// savedHere: the saved output files are on this computer; an SSH session's are on its server, so no local file is ever read for it.
function createNormalizer(emit, clean = value => value, captureReply, savedHere = true) {
  const records = new Map(), messages = new Map(), tools = new Map(), taskList = createTaskList(), savedEnds = savedTurnEnds();
  let current, compacted = false, endedTurns = 0, pictureRoom = TOOL_PICTURES, cutOff = false;
  const endTurn = () => { endedTurns++; taskList.endTurn(); };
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
  // `shown` is what fits; `text` closes it with the line where something is left out.
  function clip(value, limit) {
    const raw = String(value ?? ''), cleaned = clean(raw), shown = clipCleaned(raw, cleaned, limit);
    return { cleaned, shown, text: shown.length < cleaned.length ? shown + LEFT_OUT : shown };
  }
  const preview = value => clip(value, PREVIEW).shown;
  const cleanObject = value => typeof clean.value === 'function' ? clean.value(value) : value;
  function outputText(masked) {
    const whole = conversationClean(masked, Infinity);
    return whole.length > MAX_TEXT ? copyPrefix(whole, MAX_TEXT).trimEnd() + LEFT_OUT : whole;
  }
  // `shown`: how many of the pictures travel with the item. A mark stands where one does not.
  const output = (value, shown = 0) => {
    if (typeof value === 'string') return preview(outputText(clean(value)));
    if (Array.isArray(value)) {
      const left = value.filter(block => block.type === 'image').length - shown;
      const joined = [...value.map(block => block.type === 'text' ? block.text : ''), ...Array(left).fill('[Image result]')].filter(Boolean).join('\n');
      return preview(outputText(clean(joined)));
    }
    if (value == null) return '';
    const serialized = typeof clean.value === 'function' ? JSON.stringify(clean.value(value)) : clean(JSON.stringify(value));
    return outputText(serialized);
  };
  // The whole output Claude Code saved to a file, up to the display limit. The end of a cut read may hold half a secret: `split` keeps that back.
  function savedOutput({ text, cut, rest }) {
    const cleaned = cut && typeof clean.split === 'function' ? clean.split(text).ready : clean(text);
    const after = output(rest);
    return clip(conversationClean(cleaned) + (cut || cleaned.trim().length > DISPLAY ? TRUNCATED : '') + (after && `\n${after}`), PREVIEW).text;
  }
  // The pictures of a tool's result beside its text. What a replay holds was chosen when it was read (history.cjs).
  function toolPictures(previous, block, replay) {
    if (!Array.isArray(block.content)) return {};
    const text = block.content.map(part => typeof part?.text === 'string' ? part.text.slice(0, PREVIEW) : '').join('\n').slice(0, PREVIEW);
    const found = withPictures({ ...previous?.content, output: text }, block.content, replay ? undefined : pictureRoom);
    if (!replay) for (const image of found.images ?? []) pictureRoom -= image.length + 3;
    return found;
  }
  function toolUsePayload(block) {
    const input = block.input || {}, command = typeof input.command === 'string' ? input.command : null, path = input.file_path || input.notebook_path || input.path;
    const isFile = EDITS.has(block.name), added = input.content ?? (block.name === 'NotebookEdit' ? input.new_source ?? '' : null);
    const cleanedJson = typeof input !== 'string' && typeof clean.value === 'function';
    const description = typeof input === 'string' ? input : JSON.stringify(cleanObject(input));
    const changes = isFile && typeof path === 'string'
      ? [{ path: preview(path), kind: block.name === 'Write' ? 'write' : 'edit', diff: preview(added ?? `${input.old_string || ''}\n->\n${input.new_string || ''}`) }] : null;
    return { kind: SHELLS.has(block.name) ? 'command' : isFile ? 'file-change' : 'tool', status: 'in-progress', content: {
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
    if (block.capped && !trackCapture) { block.cut = true; return ''; }
    const raw = block.pending + rawChunk;
    block.pending = '';
    if (!raw) return '';
    let ready, pending = '', forcedMarker = false;
    if (mode === 'stream' && typeof clean.split === 'function') ({ ready, pending } = clean.split(raw));
    else if (mode === 'abort' && raw.length > PENDING_PLAIN_LIMIT) { ready = MARKER; forcedMarker = true; }
    else ready = clean(raw);
    if (trackCapture && ready) capture(itemId, { text: ready });
    if (block.capped) {
      block.cut ||= ready !== '';
      block.pending = pending;
      return '';
    }
    const readyRaw = pending ? raw.slice(0, -pending.length) : raw;
    const remaining = MESSAGE - block.text.length;
    if (ready.length <= remaining) {
      block.text += ready;
      block.capped = block.text.length >= MESSAGE;
      block.cut = block.capped && !trackCapture && pending !== '';
      block.pending = block.capped && !trackCapture ? '' : pending;
      return ready;
    }
    const added = forcedMarker ? '' : clipCleaned(readyRaw, ready, remaining);
    block.text += added;
    block.capped = block.cut = true;
    block.pending = trackCapture ? pending : '';
    return added;
  }
  function emitBlock(block, index, itemId, added, publish) {
    const channel = block.type === 'thinking' ? 'reasoning-summary' : 'text';
    if (!block.emitted && !block.text.trim()) return;
    // The line goes out once and never into block.text, which the final block is matched by.
    const text = (block.emitted ? added : block.text) + (block.cut && !block.closed ? LEFT_OUT : '');
    block.emitted = true;
    block.closed = block.cut;
    if (text) publish('item.delta', { channel, text, index }, { itemId });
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
      : candidate.text + clipCleaned(candidate.pending, clean(candidate.pending), Math.max(0, MESSAGE - candidate.text.length));
    for (const block of blocks) {
      const body = textOf(block), { cleaned, shown, text: closed } = clip(body, MESSAGE), key = digest(`${block.type}|${block.id || ''}|${shown}`);
      const slot = [...state.slots].find(([, candidate]) => {
        if (candidate.matched || candidate.type !== block.type) return false;
        if (block.type === 'tool_use') return candidate.id === block.id;
        const streamed = slotText(candidate);
        return streamed === shown || streamed.trim() && shown.startsWith(streamed) || block.type === 'thinking' && !body;
      });
      if (!slot && state.finals.has(key)) {
        // Two full replies can have the same clipped preview.
        if (block.type === 'text') capture?.(`${id}:${state.finals.get(key)}`, { text: cleaned, alternate: true });
        continue;
      }
      const index = slot ? slot[0] : state.next++;
      if (slot) slot[1].matched = true;
      if (slot || block.type === 'tool_use') state.finals.set(key, index);
      if (['text', 'thinking'].includes(block.type)) {
        const itemId = `${id}:${index}`;
        if (block.type === 'text' && typeof body === 'string') capture?.(itemId, { text: cleaned, final: true });
        const text = !body && block.type === 'thinking' ? (slot ? slotText(slot[1]) + (slot[1].cut ? LEFT_OUT : '') : '') : closed;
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
      endTurn();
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
    if (message.isReplay) {
      cutOff = cutOffAt(message, blocks) ?? cutOff;
      if (message.type === 'assistant') for (const block of blocks.filter(block => block?.type === 'tool_use')) savedEnds.call(id, block);
      else if (!blocks.some(block => block?.type === 'tool_result')) savedEnds.clear();
    }
    if (message.type === 'user') {
      for (const block of blocks.filter(block => block.type === 'tool_result')) {
        const previous = tools.get(block.tool_use_id);
        const interrupted = claudeToolInterrupted(message, block), agent = ['Agent', 'Task'].includes(previous?.content.name);
        const { images, imagesOmitted } = interrupted || agent ? {} : toolPictures(previous, block, message.isReplay);
        const text = interrupted || agent ? '' : output(block.content, images?.length), shell = SHELLS.has(previous?.content.name);
        const exit = shell ? { exitCode: interrupted ? null : shellExit(message, block, text, previous.content.input) } : {};
        const payload = { kind: previous?.kind || 'tool', status: interrupted ? 'interrupted' : block.is_error ? 'failed' : 'completed',
          content: { ...previous?.content, output: text, ...exit, ...(images ? { images } : {}), ...(imagesOmitted ? { imagesOmitted } : {}) } };
        publish('item.upsert', payload, { itemId: block.tool_use_id });
        if (message.isReplay) savedEnds.result(block.tool_use_id, block.content, payload.status === 'completed');
        const listed = payload.status === 'completed' && previous && taskList.apply(previous.content, text, message.tool_use_result ?? message.toolUseResult);
        // A replay tells the list once, as it stands at its end (settleReplay).
        if (listed && !message.isReplay) publish('plan.updated', { explanation: null, steps: taskList.steps() });
        tools.delete(block.tool_use_id);
        const note = savedHere && text && !message.isReplay && savedNote(message, block, shell), turn = endedTurns;
        // The preview stands until the file is read, and for good once the turn is over: nothing may follow its end.
        if (note) void readSaved(message, note).then(whole => {
          if (whole && turn === endedTurns) publish('item.upsert', { ...payload, content: { ...payload.content, output: savedOutput(whole) } }, { itemId: block.tool_use_id });
        });
      }
      // Uncut here: the secrets are masked in the whole text before clip() cuts it.
      const text = claudeText(message, Infinity);
      if (text === null) return;
      const clientMessageId = message.uuid || id, said = withPictures({ text: clip(text, MESSAGE).text, clientMessageId }, blocks);
      if (!text && !said.images) return;
      if (message.isReplay) taskList.endTurn();
      publish('item.upsert', { kind: 'user-message', status: 'completed', content: said }, { itemId: clientMessageId });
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
    taskList.endTurn();
    const steps = taskList.steps();
    if (steps.length) emit('plan.updated', { explanation: null, steps }, { replay: true });
    for (const [itemId, payload] of tools) emit('item.upsert', { ...payload, status: 'unknown' }, { itemId, replay: true });
    tools.clear();
    if (cutOff && !savedEnds.ended()) emit('turn.completed', turnResult({}, { interrupted: true }), { replay: true });
    cutOff = false; savedEnds.clear();
  };
  normalize.settleTools = (status = 'interrupted') => {
    endTurn();
    for (const [itemId, payload] of tools) emit('item.upsert', { ...payload, status }, { itemId, occurredAtMs: null, replay: false });
    tools.clear();
  };
  return normalize;
}
module.exports = { createNormalizer };
