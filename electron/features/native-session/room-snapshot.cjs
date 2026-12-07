const { hasOwnerMention } = require('../agents/owner-mention.mjs');

const SNAPSHOT_ENTRIES = 120;
const SNAPSHOT_BYTES = 1024 * 1024;
const previews = new Map([['claude-sdk', 64 * 1024], ['codex-app-server', 256 * 1024]]);
const text = (value, cap) => typeof value === 'string' ? value.slice(0, cap) : '';
const knownModel = model => typeof model === 'string' && model.length > 0 && !/^(unreported|unknown|<)/i.test(model) ? model : null;
const modelOf = ({ payload, transport }) => knownModel(payload.observed?.model ?? (transport === 'codex-app-server' ? payload.effective?.model : null));
const inlineImage = /^data:image\/(png|jpeg|webp|gif);base64,/;
const previewImage = /^project-preview:\/\/[a-f\d]{48}\//i;

function imageBlock(images, omitted, generated) {
  const items = (Array.isArray(images) ? images.slice(0, 8) : []).filter(src => typeof src === 'string' && (inlineImage.test(src) || generated && previewImage.test(src)))
    .map(src => ({ status: 'ready', src }));
  if (generated?.path && items[0]) items[0].generated = { path: text(generated.path, 4096), prompt: text(generated.prompt, 4096) };
  return items.length || omitted ? { kind: 'images', items, ...(omitted && { omitted: true }) } : null;
}

function tools(kind, label, status, detail, output) {
  return { kind: 'tool-group', entries: [{ kind, label: text(label, 1024) || kind, status, detail: text(detail, 1024), output: text(output, 4096) }] };
}

function nativeItem(event, record) {
  const { payload: { kind, status, content = {} }, itemId, turnId, transport } = event;
  const user = kind === 'user-message', internal = content.internal === true;
  const inputId = content.clientMessageId || itemId, owner = user && !internal && record.roomInputs?.get(inputId);
  if (content.discarded || content.unsent || internal && !user || user && ['queued', 'rejected'].includes(record.inputs.get(inputId))) return null;
  const body = text(content.text, previews.get(transport) ?? 262144);
  const images = internal ? null : imageBlock(content.images?.length ? content.images : owner?.images, content.imagesOmitted || owner?.imagesOmitted, content.generated);
  let blocks;
  if (user || kind === 'agent-message' || kind === 'plan') {
    blocks = [body && { kind: 'text', text: body }, images].filter(Boolean);
  } else if (['command', 'tool', 'file-change', 'web'].includes(kind)) {
    const label = Array.isArray(content.command) ? content.command.slice(0, 16).join(' ')
      : content.command || content.name || content.tool || content.path || content.changes?.slice(0, 8).map(change => change.path).join(', ') || body;
    blocks = [tools(kind, label, status, content.phrase, content.output)];
  } else return null;
  if (!blocks.length) return null;
  const proved = owner && (owner.text === body || body.length && owner.text.startsWith(body) && body.length === previews.get(transport));
  const mentionsOwner = !user && (kind === 'agent-message' || kind === 'plan') && (content.mentionsOwner === true || hasOwnerMention(body));
  return { id: itemId, inputId, at: event.occurredAtMs ?? event.receivedAtMs, turnId, blocks,
    actor: user ? internal ? 'system' : proved ? 'owner' : 'unconfirmed_input' : 'agent', model: record.roomModels?.get(itemId) ?? null,
    provenance: user && !internal ? proved ? 'owner_ipc' : 'unconfirmed' : event.replay ? 'transcript' : 'runtime_event',
    match: user || kind === 'agent-message' && !content.generated && !!body,
    ...(internal && { internal: true }), ...(mentionsOwner && { mentionsOwner: true }) };
}

// A pane's last native items, for the room record of a conversation that ends with a switch.
function captureRoomSnapshot(session, stream) {
  const { record, spec } = session;
  const source = stream?.snapshot().events ?? [];
  const entries = [];
  let bytes = 0, model = record.roomModel ?? null;
  for (let i = source.length - 1; i >= 0 && entries.length < SNAPSHOT_ENTRIES; i--) {
    const item = source[i];
    const entry = item.type === 'item.upsert' && item.itemId && item.providerSessionId === spec.providerSessionId && nativeItem(item, record);
    if (!entry) continue;
    model ||= entry.model;
    if (entry.blocks.some(block => block.kind === 'images' && block.items.some(item => item.src.length > SNAPSHOT_BYTES))) break;
    const size = Buffer.byteLength(JSON.stringify(entry));
    if (bytes + size > SNAPSHOT_BYTES) break;
    bytes += size;
    entries.push(entry);
  }
  return { entries: entries.reverse(), model, bytes };
}

function rememberRoomInput(record, { clientMessageId, text, images }) {
  const inputs = record.roomInputs ||= new Map();
  inputs.set(clientMessageId, { text, images });
  while (inputs.size > SNAPSHOT_ENTRIES) inputs.delete(inputs.keys().next().value);
  // Keep the references needed by Codex receipts within the same byte ceiling as the snapshot.
  let remaining = SNAPSHOT_BYTES;
  for (const input of [...inputs.values()].reverse()) {
    input.images = input.images?.filter(src => {
      if (src.length > remaining) { input.imagesOmitted = true; return false; }
      remaining -= src.length;
      return true;
    });
  }
}

module.exports = { captureRoomSnapshot, modelOf, rememberRoomInput, SNAPSHOT_ENTRIES, SNAPSHOT_BYTES };
