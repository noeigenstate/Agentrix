const { detectOwnerMention } = require('../features/agents/owner-mention.mjs');

// The ends a role reports on; a stopped run is a change of task (run-stop), with nothing handed back.
const HANDED_BACK = new Set(['done', 'failed']);
const HANDBACK_SUMMARY_LIMIT = 16000;
const excerpt = (text, limit) => String(text ?? '').trim().slice(0, limit);

function safeBoundaryCut(value, limit) {
  let open = null, lastNewline = -1, lastSpace = -1, rawNewline = -1, rawSpace = -1;
  for (let i = 0; i < limit; i++) {
    if (value[i] === '`') {
      let end = i;
      while (end < value.length && value[end] === '`') end++;
      if (end > limit) { open ??= { len: end - i, index: i }; break; }
      const len = end - i;
      if (!open) open = { len, index: i };
      else if (open.len >= 3 ? len >= open.len : len === open.len) open = null;
      i = end - 1;
      continue;
    }
    if (value[i] === '\n') { rawNewline = i; if (!open) lastNewline = i; }
    if (/\s/.test(value[i])) { rawSpace = i; if (!open) lastSpace = i; }
  }
  if (!open && /\s/.test(value[limit] ?? '')) return limit;
  const nearOpen = open && open.index >= Math.floor(limit * 0.5);
  const nl = open && !nearOpen ? rawNewline : lastNewline;
  const sp = open && !nearOpen ? rawSpace : lastSpace;
  const floor = Math.floor((nearOpen ? open.index : limit) * 0.8);
  if (nl >= floor) return nl;
  if (sp > 0) return sp;
  if (nearOpen && open.index > 0) return open.index;
  return (value.charCodeAt(limit - 1) & 0xfc00) === 0xd800 ? limit - 1 : limit;
}

function handbackSummary(text, limit = HANDBACK_SUMMARY_LIMIT) {
  const value = String(text ?? '').trim();
  if (value.length <= limit) return value;
  const trimmed = value.slice(0, safeBoundaryCut(value, limit)).trimEnd();
  if (trimmed) return trimmed;
  const safe = (value.charCodeAt(limit - 1) & 0xfc00) === 0xd800 ? limit - 1 : limit;
  return value.slice(0, safe);
}

function entryFor(room, key, at, speaker, block) {
  return { id: `${room.segmentId}:room:${key}`, roomId: room.terminalId, segmentId: room.segmentId, turnId: null,
    at, speaker, provenance: 'runtime_event', blocks: [block] };
}

function createRoomEntries({ save, load, publish, deferReply, deferredReplies = () => [], said = () => {}, ownerMention = () => {} }) {
  const pending = new Map();
  function serialize(room, action) {
    const key = room.terminalId;
    const next = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(action);
    pending.set(key, next);
    void next.finally(() => { if (pending.get(key) === next) pending.delete(key); }).catch(() => {});
    return next;
  }

  async function put(room, entry, source) {
    const saved = await save(room, entry, source);
    if (saved === true || saved?.changed) publish({ projectId: room.project.id, terminalId: room.terminalId, entries: [entry] });
    return saved === true || saved?.accepted === true;
  }

  async function run(room, row) {
    const { id, seat, title, state, readOnly, startedAt, endedAt, speaker, question, handback, stop } = row;
    // speaker: the role sent, so the window draws its answer in its own name and model from the first second.
    const block = { kind: 'dispatch', runId: id, seat, title, state: state === 'starting' ? 'running' : state,
      readOnly: !!readOnly, startedAt, endedAt: endedAt ?? null, ...(speaker && { speaker }), ...(row.toOwner && { toOwner: true }) };
    const { question: _question, handback: _handback, stop: _stop, ...binding } = row;
    const source = { run: binding, revision: row.revision };
    if (!row.ownerStarted) await put(room, entryFor(room, `dispatch:${id}`, startedAt, room.lead, block), source);
    if (question?.text) await put(room, entryFor(room, `question:${id}:${question.id ?? question.at ?? startedAt}`, question.at ?? startedAt, speaker,
      { kind: 'role-question', runId: id, text: question.text, awaiting: question.awaiting }));
    // A run stopped midway hands nothing back: its end is the task's change, never the role's report.
    if (state === 'stopped' && stop) await put(room, entryFor(room, `stop:${id}`, endedAt, speaker,
      { kind: 'run-stop', runId: id, seat, title, startedAt, endedAt: endedAt ?? null, ...stop }), source);
    if (HANDED_BACK.has(state) && handback && !(await load(room, { key: `handback:${id}` })).length) {
      const { mentionsOwner: flagged, ownerMentionExcerpt, ...handbackBody } = handback;
      const summary = handbackSummary(handbackBody.summary);
      const mention = detectOwnerMention(summary);
      const mentionsOwner = !!(flagged || mention);
      const entry = { ...entryFor(room, `handback:${id}`, endedAt, speaker,
        { kind: 'handback', runId: id, ...handbackBody, summary }), ...(mentionsOwner && { mentionsOwner: true }) };
      if (await put(room, entry, source) && mentionsOwner) {
        ownerMention(room, { key: `role:handback:${id}`, at: endedAt, text: mention ? summary : undefined,
          excerpt: mention?.excerpt ?? ownerMentionExcerpt ?? '', speaker });
      }
    }
  }

  async function message(room, event, from, to) {
    if (!event.text || from?.kind !== 'agent' || from.role !== 'role' || !from.runId) return false;
    const { id, kind, at, text, replyTo } = event;
    if (kind === 'role-ask' && to?.runId && to.runId !== from.runId) {
      if ((await load(room, { key: `talk:${id}` })).length) return false;
      const mention = detectOwnerMention(text);
      const entry = { ...entryFor(room, `talk:${id}`, at, from, { kind: 'role-talk', askId: id, from, to, question: text, answer: null,
        ...(event.woke === true && { woke: true }) }),
        ...(mention && { mentionsOwner: true }) };
      if (!await put(room, entry, event)) throw new Error('角色发言暂时无法保存。');
      said(room, { id, at, from, to, text });
      if (mention) ownerMention(room, { key: event.decisionKey ?? `role:message:${id}`, at, text, speaker: from });
      for (const deferred of await deferredReplies(room, id)) await message(room, deferred.event, deferred.from, deferred.to);
      return true;
    }
    if (kind === 'role-reply' && replyTo && to?.runId) {
      const [previous] = await load(room, { key: `talk:${replyTo}` });
      if (!previous) return deferReply?.(room, { event, from, to }) ?? false;
      const block = previous?.blocks[0];
      if (block?.kind !== 'role-talk' || block.to.runId !== from.runId || block.from.runId !== to.runId || block.answer !== null) return false;
      const mention = detectOwnerMention(text);
      const updated = { ...previous, ...(mention && { mentionsOwner: true }), blocks: [{ ...block, answer: text, answeredAt: at ?? null }] };
      if (!await put(room, updated, event)) throw new Error('角色回答暂时无法保存。');
      said(room, { id, at, from, to, text });
      if (mention) ownerMention(room, { key: event.decisionKey ?? `role:message:${id}`, at, text, speaker: from });
      return true;
    }
    if (kind === 'owner-reply' && replyTo && to?.kind === 'owner') {
      const replyKey = `reply:${replyTo}:${from.runId}`;
      if ((await load(room, { key: replyKey })).length || (await load(room, { key: `reply:${id}` })).length) return false;
      const [previous] = await load(room, { key: replyTo });
      if (previous?.speaker.kind !== 'owner' || previous.delivery === 'failed' || !await room.provesTarget?.(replyTo, from.runId, previous)) return false;
      const mention = detectOwnerMention(text);
      const replyAt = Number.isSafeInteger(previous.at) && (!Number.isSafeInteger(at) || at <= previous.at) ? previous.at + 1 : at;
      const entry = { ...entryFor({ ...room, segmentId: previous.segmentId }, replyKey, replyAt, from, { kind: 'text', text }),
        ...(mention && { mentionsOwner: true }),
        replyTo: { entryId: previous.id, excerpt: excerpt(previous.blocks.find(block => block.kind === 'text')?.text, 240) } };
      if (!await put(room, entry, event)) throw new Error('角色答复暂时无法保存。');
      said(room, { id, at, from, to, text });
      if (mention) ownerMention(room, { key: event.decisionKey ?? `role:message:${id}`, at, text, speaker: from });
      return true;
    }
    return false;
  }

  return { put, run: (room, row) => serialize(room, () => run(room, row)), message: (...args) => serialize(args[0], () => message(...args)) };
}

module.exports = { createRoomEntries };
