const { claudeAction, claudeOwnRecord, claudeToolInterrupted, codexActions, codexFailed, resolvePath, roleOutput, memoryOutput } = require('./agent-actions.cjs');
const { IMAGE_LIMIT } = require('./oversized-record.cjs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { PictureThumbnails, dataImage } = require('./features/files/picture-thumbnail.cjs');
const pictureValues = require('./picture-values.json');
const { messageText, promptText, promptKey, promptCommand } = require('./prompt-queue.cjs');
const { clean, claudeText, claudeApiError, apiErrorText } = require('./conversation-record.cjs');
const { editsFiles, internalKind, noChangeReply } = require('./features/terminal-events/memory-input.cjs');
let conversationTranslator = text => text;
function setConversationTranslator(translate) { conversationTranslator = translate; }

// The conversation of a terminal's agent, for the reading view: what the user asked, what the agent
// answered (Markdown), and the tools it called in between. It is read from the records each agent already
// writes (Claude Code's transcript, Codex's rollout), the same ones the activity pane follows, so it shows
// exactly what was said, laid out properly, instead of the terminal's character grid.
//
// An entry is { id, at, role: 'user' | 'assistant' | 'tool', text?, tool? }.
const TEXT_LIMIT = 20000;
// Four small pictures at most; unavailable pixels leave a marker in the same position, never a silent omission.
let thumbnails = new PictureThumbnails();
function pictures(parts, log) {
  const found = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    if (found.length >= 4) break;
    if (!['image', 'input_image', 'local_image'].includes(part?.type)) continue;
    let src = part.image_url?.url ?? part.image_url ?? part.url;
    if (src?.omitted === true) { found.push(pictureValues.omitted); continue; }
    if (part.source?.type === 'base64') {
      const { data, media_type: mime } = part.source;
      if (data?.omitted === true || typeof data === 'string' && data.length > IMAGE_LIMIT) { found.push(pictureValues.omitted); continue; }
      src = typeof data === 'string' && /^image\/[\w.+-]+$/.test(mime || '') ? `data:${mime};base64,${data}` : null;
    }
    if (dataImage(src)) {
      found.push(thumbnails.data(src));
      continue;
    }
    found.push(thumbnails.file(part.path ?? part.image_path ?? src));
  }
  if (!found.some(value => value instanceof Promise)) return found;
  // Publish text and image slots now. A reset, a queue receipt or a more precise mirror may supersede them.
  const slots = found.map(value => typeof value === 'string' ? value : pictureValues.unavailable);
  void Promise.all(found).then(images => {
    const queued = log.queue.findIndex(entry => entry.images === slots);
    if (queued >= 0) log.queue[queued] = { ...log.queue[queued], images };
    const shown = log.list.find(entry => entry.images === slots);
    if (shown) log.put({ ...shown, images });
  });
  return slots;
}
const withImages = (entry, parts, log) => { const attached = log.pictures ? pictures(parts, log) : []; return attached.length ? { ...entry, images: attached } : entry; };

// Older Codex events carry pictures beside their text. Normalize them before the prompt provenance check too,
// so a local_image-only user message is a prompt, while system/tool records still fail that check.
function codexUserParts(content, item) {
  const parts = Array.isArray(content) ? [...content] : [{ type: 'text', text: typeof content === 'string' ? content : '' }];
  for (const values of [item.images, item.local_images]) {
    for (const value of Array.isArray(values) ? values.slice(0, 4) : []) {
      if (typeof value === 'string') parts.push(dataImage(value) ? { type: 'input_image', image_url: value } : { type: 'local_image', path: value });
      else if (value?.omitted === true) parts.push({ type: 'input_image', image_url: value });
      else if (value && typeof value === 'object') parts.push({ ...value, type: value.type || (value.path ? 'local_image' : 'input_image') });
    }
  }
  return parts.map(part => part?.type === 'local_image' ? { ...part, type: 'input_image' } : part);
}

const imageTags = /<\/?image\b[^>]*>/gi;
const imagePartsOf = parts => parts.filter(part => ['image', 'input_image'].includes(part?.type)).slice(0, 4);
function pictureSources(preferred, fallback) {
  const first = imagePartsOf(preferred), second = imagePartsOf(fallback);
  return Array.from({ length: Math.min(4, Math.max(first.length, second.length)) }, (_, index) => first[index] || second[index]);
}
function codexUserMessage(log, record, item, id, source) {
  const parts = codexUserParts(item.content ?? item.message, item);
  const textParts = parts.map(part => typeof part?.text === 'string' ? { ...part, text: part.text.replace(imageTags, '') } : part);
  const raw = messageText(textParts).trim(), reply = questionReply(raw);
  const original = reply === null ? promptText(textParts, { ...record, ...record.payload, ...item }) : raw;
  if (original === null) return;
  const text = reply ?? (promptCommand(original) || clean(original));
  const key = promptKey(text), explicitTurn = item.turn_id || record.payload.turn_id || null, turn = explicitTurn || log.codexTurn;
  const imageParts = imagePartsOf(parts);
  if (source === 'response') {
    // Codex also injects image-only user-role records for view_image. Only a canonical user event owns a bubble.
    if (!imageParts.length || !raw && !/<image\b/i.test(messageText(parts))) return;
    if (!log.pictures) return;
    const pending = { key, turn: explicitTurn, parts: imageParts };
    const previous = log.codexUser;
    const shown = previous && log.list.find(entry => entry.id === previous.id);
    if (shown && previous.key === key && (!previous.turn || !turn || previous.turn === turn) && !previous.response) {
      const attached = pictures(pictureSources(imageParts, previous.parts), log);
      log.put({ ...shown, images: attached }); previous.response = true;
    } else log.codexPictures = pending;
    return;
  }
  const pending = log.codexPictures;
  const matched = pending && pending.key === key && (!pending.turn || !turn || pending.turn === turn);
  const entry = withImages({ id: `u:${id}`, at: Date.parse(record.timestamp) || Date.now(), role: 'user', text: bounded(text), original, ...(reply !== null ? { answer: true } : {}) }, matched ? pictureSources(pending.parts, parts) : parts, log);
  if (matched) log.codexPictures = null;
  log.codexUser = { id: entry.id, key, turn, response: !!matched, parts: log.pictures ? imageParts : [] };
  if (text || entry.images) log.put(entry);
}
// A picture Codex generated (its image_gen tool) and saved under generated_images. The reading view shows a small copy
// made from the saved file (the main process sets how, see setGeneratedPreview), never the full image inline, and opens
// the file itself on a click.
const { isGeneratedImage } = require('./generated-image-path.cjs');
// A standalone transcript reader can supply a ready preview for generated images. The app uses its file capability.
let standalonePreview;
function setThumbnailer(fromFile, fromDataUrl) {
  thumbnails = new PictureThumbnails(fromFile, fromDataUrl);
  standalonePreview = process.type === 'browser' ? null : fromFile;
}
let generatedPreview = null;
function setGeneratedPreview(render) { generatedPreview = render; }
function generatedImage(item, at) {
  const kind = item?.type === 'Extension' ? item.kind : item?.type;
  if (!['image_gen.generation', 'imageGeneration'].includes(kind) || item.status !== 'completed' || !isGeneratedImage(item.savedPath)) return null;
  let src;
  try { src = generatedPreview ? generatedPreview(item)?.images?.[0] : standalonePreview?.(item.savedPath); }
  catch { return null; }
  if (!src || !generatedPreview && (!dataImage(src) || src.length - src.indexOf(',') - 1 > IMAGE_LIMIT)) return null;
  return { id: `g:${item.id}`, at, role: 'assistant', text: '', images: [src], generated: { path: item.savedPath, prompt: bounded(String(item.revisedPrompt || '')) } };
}
const bounded = text => text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}\n\n…` : text;
// A step as the reading view shows it; an edit names the files it left (not deleted ones), so the documents, pages and
// videos among them can be previewed. Keep their cwd here; the project folder may be a parent of it. A role call keeps the arguments it named.
const brief = (action, cwd = action.cwd) => ({ kind: action.kind, tool: action.tool, target: action.target, detail: action.detail, done: action.done, failed: action.failed, phrase: action.phrase, object: action.object,
  ...(action.role ? { role: action.role } : {}),
  ...(action.memory ? { memory: action.memory } : {}),
  ...(action.kind === 'edit' && action.files?.length ? { written: action.files.filter(file => file.change !== 'delete').map(file => cwd ? resolvePath(cwd, file.path.replace(/\\/g, '/')) : file.path).slice(0, 8) } : {}) });

// Entries keep their order; a later record about the same entry (a tool that finished) replaces it.
class ConversationLog {
  // cwd: the folder Codex works in (its session's and each turn's), which relative file paths in its steps start from.
  constructor(changed = () => {}, limit = 400, { pictures = true } = {}) {
    this.pictures = pictures;
    this.changed = changed; this.limit = limit; this.list = []; this.cwd = null;
    this.queue = []; this.received = new Map(); this.deliveries = []; this.internalTurn = null;
  }
  // Records still feed activity tracking during replay, but reading snapshots wait for the file tail.
  beginHistory() { this.loading = true; }
  endHistory() { if (!this.loading) return; this.loading = false; this.changed({ reset: true }); }
  snapshot() { return this.loading ? [] : this.list; }
  reset() {
    this.codexUser = null; this.codexPictures = null; this.codexTurn = null; this.codexModel = null; this.internalTurn = null;
    this.queue = []; this.received.clear(); this.deliveries = [];
    if (!this.list.length) return;
    this.list = []; this.changed({ reset: true });
  }
  // inOrder: a new entry goes before those stamped after it (and before same-ms replies for a user prompt), and the window gets the whole list again.
  put(entry, inOrder = false) {
    const index = this.list.findIndex(item => item.id === entry.id);
    if (index >= 0) { this.list[index] = entry; this.changed({ entry }); return; }
    let at = this.list.length;
    if (inOrder) {
      while (at > 0 && (this.list[at - 1].at > entry.at
        || this.list[at - 1].at === entry.at && entry.role === 'user' && this.list[at - 1].role !== 'user')) at--;
    }
    if (at === 0 && this.list.length >= this.limit) return;
    this.list.splice(at, 0, entry);
    const shifted = this.list.length > this.limit;
    if (shifted) this.list.shift();
    this.changed(at - (shifted ? 1 : 0) < this.list.length - 1 ? { reset: true, entry } : { entry });
  }
  // An entry gone (a queued message taken up): the window gets the whole list again.
  drop(id) {
    const index = this.list.findIndex(item => item.id === id);
    if (index < 0) return;
    this.list.splice(index, 1); this.changed({ reset: true });
  }
  // A tool whose result arrived. prefix: a Codex call id covers every step its script made.
  // Only an unambiguous role or memory call keeps part of the returned data.
  finish(id, failed = false, prefix = false, result = undefined) {
    const steps = this.list.filter(entry => entry.role === 'tool' && !entry.tool.done && (prefix ? entry.id.startsWith(`${id}:`) : entry.id === id));
    const output = steps.length === 1 && steps[0].tool.role ? roleOutput(result, failed, steps[0].tool.role.call) : undefined;
    for (let index = 0; index < this.list.length; index++) {
      const entry = this.list[index];
      if (!steps.includes(entry)) continue;
      const memory = !failed && steps.length === 1 && memoryOutput(entry.tool, result);
      const next = { ...entry, tool: { ...entry.tool, done: true, failed, ...(output !== undefined ? { output } : {}), ...(memory && { memory }) } };
      this.list[index] = next; this.changed({ entry: next });
    }
  }
  // A round that ended leaves nothing running.
  settle() {
    for (let index = 0; index < this.list.length; index++) {
      const entry = this.list[index];
      if (entry.role !== 'tool' || entry.tool.done) continue;
      const next = { ...entry, tool: { ...entry.tool, done: true } };
      this.list[index] = next; this.changed({ entry: next });
    }
  }
}

function dropQueued(log, index, cancelled = false, undeliveredAt) {
  const [entry] = log.queue.splice(index, 1);
  // Retire the activity queue item by ID. The reading view can still offer a message lost during resume.
  if (cancelled) log.put({ ...entry, cancelled: true, ...(undeliveredAt === undefined ? {} : { undeliveredAt }) });
  else log.drop(entry.id);
}

function retireResentPrompt(log, entry) {
  const key = promptKey(entry.original);
  const hasPicture = item => item.images?.length || /\[Image #\d+\]/.test(item.original);
  // Replace one lost card per new user message. A text-only resend cannot replace a lost picture.
  const lost = log.list.find(item => !item.undeliveredReplaced && item.undeliveredAt !== undefined && item.undeliveredAt <= entry.at
    && promptKey(item.original) === key && (!hasPicture(item) || hasPicture(entry)));
  if (lost) log.put({ ...lost, undeliveredReplaced: true });
}

// Removal and receipt can be written in either order. Keep just the unpaired signal, without retaining pictures.
// ahead: the identical cards whose enqueues were written before this one's.
function noteDelivery(log, { id, original, at, receivedAt, ignored }, received, ahead) {
  const key = promptKey(original);
  log.deliveries.push({ id, original, at, receivedAt, ignored, received, ahead: ahead.filter(card => promptKey(card.original) === key).map(card => card.id) });
  if (log.deliveries.length > 1000) log.deliveries.shift();
}

// Clocks of the enqueue and the later records can differ by less than this.
const QUEUE_SKEW_MS = 500;
const nearest = (list, test) => list.reduce((best, item, index) => test(item) && (best < 0 || item.at < list[best].at) ? index : best, -1);

// What a named removal (removal) or a receipt acknowledges: the earliest-sent waiting card, or the other half of an
// occurrence already taken up. A record sent at or before the event always wins over the skew window, or over any
// distance for queued provenance, so a later identical send waits for its own removal and receipt.
// Records can be read out of order, so candidates rank by send time, never by arrival.
function pairing(log, key, at, { removal = false, fromQueue = false } = {}) {
  const same = item => promptKey(item.original) === key, other = delivery => delivery.received === removal && same(delivery);
  const queued = nearest(log.queue, entry => entry.at <= at && same(entry));
  const exact = log.deliveries.flatMap((delivery, index) => other(delivery) && delivery.at <= at ? [index] : [])
    .sort((a, b) => log.deliveries[a].at - log.deliveries[b].at);
  if (exact.length) {
    // A removal and its receipt are written together. A receipt can follow its removal later, but not past a card sent after it.
    const recent = exact.find(index => at <= log.deliveries[index].receivedAt + QUEUE_SKEW_MS);
    const older = recent === undefined && queued >= 0 && !removal ? exact.find(index => log.queue[queued].at <= log.deliveries[index].receivedAt) : undefined;
    if (recent === undefined && queued >= 0 && older === undefined) return { queued };
    const delivery = recent ?? older ?? exact[0], half = log.deliveries[delivery];
    // Enqueues can be written out of send order. A card written before the taken one but sent after this event can own
    // the later event that took it; this event completes the earlier send, so neither card is left waiting.
    const between = nearest(log.queue, entry => half.ahead.includes(entry.id) && at < entry.at && entry.at <= half.receivedAt);
    return between >= 0 ? { queued: between } : { delivery };
  }
  if (queued >= 0) return { queued };
  const reach = item => fromQueue || item.at < at + QUEUE_SKEW_MS;
  const delivery = nearest(log.deliveries, item => other(item) && reach(item)), later = nearest(log.queue, item => same(item) && reach(item));
  if (delivery >= 0 && (later < 0 || log.deliveries[delivery].at <= log.queue[later].at)) return { delivery };
  return later >= 0 ? { queued: later } : null;
}

// Only a waiting card can be cancelled, the earliest sent first. An unpaired receipt or removal sent before the cancel
// still rules out the skew window: the cancel may belong to that occurrence, never to a newer send.
function cancelledCard(log, key, at) {
  const same = item => promptKey(item.original) === key;
  const exact = nearest(log.queue, entry => entry.at <= at && same(entry));
  if (exact >= 0 || log.deliveries.some(delivery => delivery.at <= at && same(delivery))) return exact;
  return nearest(log.queue, entry => same(entry) && entry.at < at + QUEUE_SKEW_MS);
}

// Anonymous dequeues do not identify a message: Claude selects by priority and the history tail may omit earlier
// enqueues. Only a named removal or the actual user/queued_command receipt can retire a particular queued card.
function claudeQueue(log, record, queueOnly) {
  const original = promptText(record.content, record), text = original === null ? '' : clean(original);
  if (record.operation === 'enqueue') {
    // A slash command or shell line sent while it works is not a message (the reading view's isTypedCommand).
    const command = /^\s*<command-name>/.test(original || '') || (/^\/[^\s/]+(?:\s|$)/.test(text) || text.startsWith('!')) && !/[\r\n]/.test(text);
    if (original === null || command) return;
    const id = `q:${record.uuid || createHash('sha256').update(JSON.stringify(record)).digest('hex')}`;
    if (log.queue.some(entry => entry.id === id) || log.list.some(entry => entry.id === id && entry.undeliveredAt !== undefined)) return;
    const entry = withImages({ id, at: Date.parse(record.timestamp) || Date.now(), role: 'user', text: bounded(text), original, queued: true }, record.content, log);
    log.queue.push(entry); log.put(entry);
    return;
  }
  if (record.operation === 'clear' || record.operation === 'popAll' && record.content == null) {
    while (log.queue.length) dropQueued(log, 0, true);
    return;
  }
  if (!['remove', 'dequeue', 'popAll', 'popOne'].includes(record.operation)) return;
  if (original === null) {
    receivedPrompt(log, { id: `q:${record.operation}:${record.timestamp}`, at: Date.parse(record.timestamp) || Date.now(), original: messageText(record.content) }, { ignored: true, fromRemoval: true });
    return;
  }
  const cancelled = ['popAll', 'popOne'].includes(record.operation) || ['cleared_on_cancel', 'dropped_by_hook'].includes(record.reason);
  const key = promptKey(original), at = Date.parse(record.timestamp) || Date.now();
  if (cancelled) {
    const index = cancelledCard(log, key, at);
    if (index >= 0) dropQueued(log, index, true);
    return;
  }
  const pair = pairing(log, key, at, { removal: true });
  if (pair?.delivery !== undefined) log.deliveries.splice(pair.delivery, 1);
  if (pair?.queued === undefined) return;
  const [entry] = log.queue.splice(pair.queued, 1);
  const receipt = { ...entry, receivedAt: Math.max(at, entry.at), queued: false };
  noteDelivery(log, receipt, false, log.queue.slice(0, pair.queued));
  // The named handoff is already a receipt, even when Claude never writes a user message afterward.
  // Keep its identity so that a later user record updates it without taking up another queued send.
  // A prefix receipt acknowledges the send without replaying a user turn outside the display window.
  if (queueOnly) log.put({ ...entry, cancelled: true });
  else { log.drop(entry.id); log.put(receipt); }
}

function receivedPrompt(log, entry, { inOrder = false, fromQueue = false, queueOnly = false, ignored = false, fromRemoval = false } = {}) {
  let receipt = log.received.get(entry.id);
  const replay = !!receipt;
  if (!receipt) {
    // A queued receipt may predate enqueue logging. Unrelated old turns still need the timestamp guard.
    const pair = pairing(log, promptKey(entry.original), entry.at, { removal: fromRemoval, fromQueue });
    const index = pair?.queued ?? -1;
    const source = pair?.delivery !== undefined ? log.deliveries.splice(pair.delivery, 1)[0] : index >= 0 ? log.queue[index] : entry;
    receipt = { id: source.id, at: source.at, receivedAt: Math.max(entry.receivedAt ?? entry.at, source.receivedAt ?? source.at), paired: !!pair, ignored: source.ignored };
    if (index >= 0) {
      noteDelivery(log, { ...source, receivedAt: receipt.receivedAt, ignored }, !fromRemoval, log.queue.slice(0, index));
      if (ignored) log.queue.splice(index, 1);
      else dropQueued(log, index, queueOnly);
    }
    log.received.set(entry.id, receipt);
    if (log.received.size > 1000) log.received.delete(log.received.keys().next().value);
  }
  entry = { ...entry, id: receipt.id, receivedAt: receipt.receivedAt };
  const previous = log.list.find(item => item.id === receipt.id);
  if (ignored || receipt.ignored) {
    if (!receipt.ignored && (receipt.paired || replay)) {
      log.put({ ...previous, ...entry, at: previous?.at ?? receipt.at, role: 'user', text: previous?.text ?? bounded(clean(entry.original)), queued: true, cancelled: true });
    }
    receipt.ignored = true;
    for (const delivery of log.deliveries) if (delivery.id === receipt.id) delivery.ignored = true;
    return;
  }
  if (!replay) retireResentPrompt(log, entry);
  // A workOnly observation consumes once; its later full observation must still publish the same entry.
  if (!queueOnly) { if (previous?.queued) log.drop(entry.id); log.put(entry, inOrder); }
}

const spokenBy = model => typeof model === 'string' && model && !model.startsWith('<') ? { model } : {};

// A turn a scheduled self-check started, known from its record's provenance and never from a prompt's words.
// Any other input ends it, so only that turn's no-change answers can be left out.
function trackInternalTurn(log, record, content, original) {
  log.internalTurn = original === null && internalKind(record, messageText(content)) === 'scheduled_queue' ? { edited: false } : null;
}

function claudeConversation(log, record, cwd, { queueOnly = false } = {}) {
  if (record?.type === 'queue-operation') { if (!record.isSidechain) claudeQueue(log, record, queueOnly); return; }
  if (!record || record.isSidechain) return;
  const attachment = record.type === 'attachment' ? record.attachment : null;
  if (attachment?.type === 'hook_success' && attachment.hookEvent === 'SessionStart' && attachment.hookName === 'SessionStart:resume') {
    // A resumed Claude process starts with an empty input queue. The old process can exit without recording removals.
    const resumedAt = Date.parse(record.timestamp);
    for (let index = log.queue.length - 1; index >= 0; index--) {
      if (log.queue[index].at < resumedAt) dropQueued(log, index, true, resumedAt);
    }
    return;
  }
  if (attachment?.type === 'queued_command') {
    const original = promptText(attachment.prompt, { ...record, ...attachment });
    trackInternalTurn(log, { ...record, ...attachment }, attachment.prompt, original);
    if (original === null) {
      receivedPrompt(log, { id: `u:${record.uuid || record.timestamp}`, at: Date.parse(record.timestamp) || Date.now(), original: messageText(attachment.prompt) }, { ignored: true });
      return;
    }
    const text = promptCommand(original) || clean(original);
    const entry = withImages({ id: `u:${record.uuid || record.timestamp}`, at: Date.parse(record.timestamp) || Date.now(),
      role: 'user', text: bounded(text), original }, attachment.prompt, log);
    if (text || entry.images) receivedPrompt(log, entry, { fromQueue: true, queueOnly });
    return;
  }
  if (!record.message || record.isMeta && record.type !== 'user') return;
  const content = record.message.content, at = Date.parse(record.timestamp) || Date.now(), base = String(record.uuid || at);
  if (record.type === 'user') {
    if (Array.isArray(content) && content.some(block => block.type === 'tool_result')) {
      if (record.isMeta || claudeOwnRecord(record)) return;
      for (const block of content) {
        if (block.type === 'tool_result') log.finish(String(block.tool_use_id || ''), block.is_error === true && !claudeToolInterrupted(record, block), false, block.content);
      }
      return;
    }
    const original = promptText(content, record);
    trackInternalTurn(log, record, content, original);
    if (original === null) {
      receivedPrompt(log, { id: `u:${base}`, at, original: messageText(content) }, { ignored: true });
      return;
    }
    const text = claudeText(record) ?? '';
    const entry = withImages({ id: `u:${base}`, at, role: 'user', text: bounded(text), original }, content, log);
    // A conversation's first prompt, which Claude Code writes after the reply to it, goes before that reply.
    if (text || entry.images) receivedPrompt(log, entry, { inOrder: record.parentUuid === null, fromQueue: record.promptSource === 'queued', queueOnly });
    return;
  }
  if (claudeOwnRecord(record) || record.type !== 'assistant' || !Array.isArray(content)) return;
  if (claudeApiError(record)) {
    log.put({ id: `a:${base}:0`, at, role: 'assistant', text: conversationTranslator(apiErrorText(record)) }); return;
  }
  // Each reply and step keeps the model that wrote it, so the reading view names who spoke; Claude Code's own records say <synthetic>.
  const original = messageText(content), model = spokenBy(record.message.model), internal = log.internalTurn;
  if (internal && editsFiles(content)) internal.edited = true;
  content.forEach((block, index) => {
    const text = block.type === 'text' ? clean(block.text) : '';
    if (text && internal && noChangeReply(text, internal.edited)) internal.suppressedNoChange = true;
    else if (text) log.put({ id: `a:${base}:${index}`, at, role: 'assistant', text: bounded(text), original, ...model });
    else if (block.type === 'tool_use') { const action = claudeAction(block, at, record.cwd || cwd); log.put({ id: action.id, at, role: 'tool', tool: brief(action, record.cwd || cwd), ...model }); }
  });
}

// Codex records the answers to its own questions (request_user_input) as a user message: the questions and the chosen
// answers as JSON inside <send_user_message_question_reply>. They answer it; they are not something the user asked.
// Gives the readable "question → answer" lines, '' for a reply that cannot be read, or null for any other message.
const QUESTION_REPLY = /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/;
function questionReply(text) {
  const match = QUESTION_REPLY.exec(String(text || ''));
  if (!match) return null;
  let answers; try { answers = JSON.parse(match[1]); } catch { return ''; }
  if (!Array.isArray(answers)) return '';
  const said = value => typeof value === 'string' && value.trim() ? value.trim() : '';
  return answers.map(item => [said(item?.question), said(item?.answer)]).filter(([question, answer]) => question || answer)
    .map(([question, answer]) => question && answer ? `${question}\n→ ${answer}` : question || `→ ${answer}`).join('\n\n');
}
// Legacy events have no item ID. A stable fingerprint distinguishes different messages in the same millisecond
// without letting a repeated receipt consume another queued prompt.
function legacyCodexMessageId(at, payload) {
  return `${at}:legacy:${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}`;
}

// Newer Codex reports each message once as a completed item; older versions as event messages.
function codexConversation(log, record, cwd) {
  if (!record?.payload) return;
  const payload = record.payload, at = Date.parse(record.timestamp) || Date.now();
  if (record.type === 'session_meta') { log.reset(); log.cwd = payload.cwd || cwd; return; }
  if (record.type === 'turn_context') {
    log.cwd = payload.cwd || log.cwd;
    const turn = payload.turn_id || payload.id || null;
    if (turn && log.codexTurn && turn !== log.codexTurn) log.codexUser = null;
    if (turn && log.codexPictures) {
      if (log.codexPictures.turn && log.codexPictures.turn !== turn) log.codexPictures = null;
      else log.codexPictures.turn = turn;
    }
    if (turn) log.codexTurn = turn;
    // The turn's model names the replies and steps spoken in it.
    if (typeof payload.model === 'string' && payload.model) log.codexModel = payload.model;
    return;
  }
  if (record.type === 'event_msg') {
    const picture = log.pictures && payload.type === 'item_completed' ? generatedImage(payload.item, at) : null;
    if (picture) log.put(picture);
    else if (payload.type === 'item_completed' && ['UserMessage', 'AgentMessage'].includes(payload.item?.type)) {
      if (payload.item.type === 'UserMessage') { codexUserMessage(log, record, payload.item, payload.item.id || at, 'item'); return; }
      const original = messageText(payload.item.content), text = clean(original);
      if (text) log.put({ id: `a:${payload.item.id || at}`, at, role: 'assistant', text: bounded(text), original, ...spokenBy(log.codexModel) });
    } else if (['user_message', 'agent_message'].includes(payload.type) && (typeof payload.message === 'string' || Array.isArray(payload.message) || payload.type === 'user_message' && (payload.images?.length || payload.local_images?.length))) {
      const original = messageText(payload.message), id = legacyCodexMessageId(at, payload);
      if (payload.type === 'user_message') { codexUserMessage(log, record, payload, id, 'event'); return; }
      const text = clean(original);
      if (text) log.put({ id: `a:${id}`, at, role: 'assistant', text: bounded(text), original, ...spokenBy(log.codexModel) });
    } else if (['task_complete', 'turn_completed', 'turn_aborted', 'turn_interrupted'].includes(payload.type)) { log.codexUser = null; log.codexPictures = null; log.settle(); }
    return;
  }
  if (record.type !== 'response_item') return;
  if (payload.type === 'message' && payload.role === 'user') {
    codexUserMessage(log, record, payload, payload.id, 'response');
    return;
  }
  if (['custom_tool_call_output', 'function_call_output', 'local_shell_call_output'].includes(payload.type)) {
    log.finish(String(payload.call_id || ''), codexFailed(payload), true, payload.output); return;
  }
  for (const action of codexActions(payload, at, log.cwd || cwd)) log.put({ id: action.id, at, role: 'tool', tool: brief(action), ...spokenBy(log.codexModel) });
}

module.exports = { ConversationLog, claudeConversation, codexConversation, clean, brief, generatedImage, isGeneratedImage, setThumbnailer, setGeneratedPreview, setConversationTranslator, questionReply };
