const { randomUUID } = require('node:crypto');
const { agentIds } = require('../features/cli-adapters/registry.mjs');
const { createRoomSegments, sameProvider } = require('./room-segments.cjs');
const { annotateRoomEntry, hasOwnerMention } = require('../features/agents/owner-mention.mjs');
const { replicaOfSeat, formatReplicaName } = require('../features/routing/seat-rules.mjs');
const { seatOf } = require('./room-launch.cjs');

const agents = new Set(agentIds());
const token = value => typeof value === 'string' && /^[\w:.-]{1,160}$/.test(value);
const owner = { kind: 'owner' }, unconfirmed = { kind: 'unconfirmed_input' };
const systemNotice = { kind: 'system', source: 'notice' };
const provenanceOf = { ipc_send: 'owner_ipc', hook_user_prompt: 'owner_hook', native_event: 'runtime_event', transcript_backfill: 'transcript' };
// The rows of the current conversation a page holds; one more is read to know whether older ones are left.
const PAGE_ROWS = 100;
const order = (a, b) => (a.at ?? -1) - (b.at ?? -1) || a.seq - b.seq;

function agentSpeaker(agent, seatId, seatName, model, role = 'lead', runId = null) {
  const verified = typeof model === 'string' && !!model && !/^(unreported|unknown|<)/i.test(model);
  const name = seatName == null ? null : formatReplicaName(seatName, replicaOfSeat(seatId));
  return { kind: 'agent', role, seatId: seatId ?? null, seatName: name, agent: agents.has(agent) ? agent : null,
    model: verified ? model : null, modelVerified: verified, runId };
}

function segmentOf(spec, at, { host, model, roles = [], runIds = [] } = {}) {
  const seatId = spec.memorySeat ?? host?.memorySeat ?? null;
  const names = Object.fromEntries(roles.filter(role => token(role.id) && typeof role.name === 'string').map(role => [role.id, role.name.slice(0, 200)]));
  return { id: spec.runtimeSessionId || randomUUID(), agent: spec.agent, providerSessionId: spec.providerSessionId ?? null,
    cwd: spec.cwd, startedAt: Number.isSafeInteger(at) ? at : null, endedAt: null, reason: null,
    model: model ?? null, seatId, seatName: names[seatId] ?? null, seatNames: names, runIds: [...new Set(runIds.filter(token))] };
}

function publicSegment(segment) {
  const { id, agent, providerSessionId, startedAt, endedAt, seatId, seatName, model } = segment;
  return { id, agent, providerSessionId, startedAt, endedAt, speaker: agentSpeaker(agent, seatId, seatName, model) };
}

function roomEntry(roomId, segment, id, at, turnId, speaker, provenance, blocks) {
  return { id: `${segment.id}:${id}`, roomId, segmentId: segment.id, turnId, at, speaker, provenance, blocks };
}

function timelineEntry(roomId, segment, row) {
  const durableOwner = row.kind === 'owner_ask' && row.speaker_kind === 'owner' && ['ipc_send', 'hook_user_prompt'].includes(row.provenance);
  const role = row.kind === 'role_finding';
  const system = row.is_internal === 1 || row.kind === 'system_notice' && row.speaker_kind === 'system';
  const input = row.kind === 'owner_ask' || row.kind === 'session_input' || row.kind === 'system_notice';
  const seatId = row.speaker_seat ?? (!role && !input ? segment.seatId : null);
  const speaker = input ? durableOwner ? owner : system ? systemNotice : unconfirmed
    : agentSpeaker(row.speaker_agent, seatId, segment.seatNames[seatOf(seatId, Object.keys(segment.seatNames))], row.speaker_model, role ? 'role' : 'lead', row.run_id);
  const blocks = row.body ? [{ kind: 'text', text: row.body }] : [];
  if (input && row.image_count > 0) blocks.push({ kind: 'images', items: [], omitted: true });
  const entry = roomEntry(roomId, segment, `record:${row.id}`, row.occurred_at, row.turn_id, speaker,
    speaker === unconfirmed ? 'unconfirmed' : provenanceOf[row.provenance] ?? 'memory', blocks);
  return speaker.kind === 'agent' && hasOwnerMention(row.body) ? { ...entry, mentionsOwner: true } : entry;
}

function snapshotEntry(roomId, segment, item) {
  // A wake-up or notice Agentrix sent stays as an unshown system marker so the reply to it starts its own round.
  const speaker = item.actor === 'agent' ? agentSpeaker(segment.agent, segment.seatId, segment.seatName, item.model)
    : item.actor === 'owner' ? owner : item.actor === 'system' || item.internal === true ? systemNotice : unconfirmed;
  const entry = roomEntry(roomId, segment, `snapshot:${item.id}`, item.at, item.turnId, speaker, item.provenance, item.blocks);
  return item.actor === 'agent' && (item.mentionsOwner === true || item.blocks.some(block => block.kind === 'text' && hasOwnerMention(block.text)))
    ? { ...entry, mentionsOwner: true } : entry;
}

function mergePage(terminalId, segment, snapshot, timeline, before) {
  const matches = new Map(), overlays = new Map(), items = [];
  for (const [id, row] of timeline.matches) {
    if (!row) continue;
    matches.set(id, row.id);
    for (const itemId of row.otherItems ?? []) matches.set(itemId, row.id);
  }
  for (const [index, item] of snapshot.entries()) {
    const rowId = matches.get(item.id);
    if (rowId) {
      const picture = item.blocks.find(block => block.kind === 'images' && block.items.length);
      if (picture) {
        if (!overlays.has(rowId)) overlays.set(rowId, []);
        overlays.get(rowId).push(picture);
      }
      continue;
    }
    const entry = snapshotEntry(terminalId, segment, item);
    if (!entry) continue;
    const position = { at: entry.at, seq: index - snapshot.length };
    if (!before || order(position, before) < 0) items.push({ entry, ...position });
  }
  for (const row of timeline.rows) {
    const entry = timelineEntry(terminalId, segment, row), pictures = overlays.get(row.id);
    if (pictures) entry.blocks = [...entry.blocks.filter(block => block.kind !== 'images'), ...pictures];
    items.push({ entry, at: entry.at, seq: row.seq });
  }
  return items.sort((a, b) => order(b, a));
}

function switchEntry(roomId, from, to) {
  return roomEntry(roomId, from, `switch:${to.id}`, from.endedAt, null, { kind: 'system', source: 'switch' }, 'runtime_event',
    [{ kind: 'seam', reason: from.reason, from: publicSegment(from).speaker, to: publicSegment(to).speaker }]);
}

function activeFor(room, live, saved, legacyAgent) {
  const last = room.active;
  if (live) {
    const liveId = live.nativeRuntimeSessionId, agent = live.agent ?? live.nativeSpec?.agent;
    const providerSessionId = live.claudeSessionId || live.cliProviderId || live.nativeSpec?.providerSessionId || null;
    if (last && (last.id === liveId || !providerSessionId && last.agent === agent)) return last;
    if (agents.has(agent) && providerSessionId) return room.segments.findLast(segment => sameProvider(segment, { agent, providerSessionId }))
      ?? segmentOf({ agent, providerSessionId, runtimeSessionId: liveId || providerSessionId }, live.activitySince);
  }
  if (!live && saved?.threadId) {
    const agent = saved.agent || legacyAgent;
    if (agents.has(agent)) return room.segments.findLast(segment => sameProvider(segment, { agent, providerSessionId: saved.threadId }))
      ?? segmentOf({ agent, providerSessionId: saved.threadId, runtimeSessionId: saved.threadId }, null);
  }
  return last ?? null;
}

// A failed workspace read leaves an empty store that cannot prove any pane was closed.
function isWorkspaceLoaded(store) {
  return !!store && !store.readOnly;
}

function createRoomHistory({ userData, memory, findTerminal, getSession, legacyAgent = 'claude', report, readRoomRecords = () => ({ available: true }),
  publish = () => {}, loaded = () => true }) {
  const journal = createRoomSegments(userData, report), cursors = new Map(), openPages = new Map();
  const forgetting = new Set(), closedAtStartup = new Set();
  function release(terminalId) {
    if (forgetting.delete(terminalId)) journal.forgetTerminal(terminalId, findTerminal(terminalId));
  }
  function historyScope(projectId, terminalId) {
    if (!loaded()) throw Object.assign(new Error('工作区尚未加载。'), { notReady: true });
    const found = findTerminal(terminalId);
    if (found?.project?.id !== projectId) throw Object.assign(new Error('项目或窗格已关闭。'), { roomClosed: true });
    const room = journal.room(projectId, terminalId, found.record);
    const active = activeFor(room, getSession(terminalId), found.record?.restore, legacyAgent);
    return { project: found.project, room, active };
  }
  async function timelinePage(project, terminalId, segment, snapshot, before, limit) {
    const matches = snapshot.filter(item => item.match && Number.isSafeInteger(item.at)).map(item => ({
      id: item.id, inputId: item.inputId, at: item.at, turnId: item.turnId, actor: item.actor,
      text: item.matchText ?? item.blocks.find(block => block.kind === 'text')?.text ?? '',
    }));
    const result = segment.providerSessionId || segment.runIds.length
      ? await memory.openProjectMemory(project, 'room-timeline', { segment, terminalId, before, limit, matches }, segment.cwd)
      : { available: true };
    return { available: result?.available === true, rows: result?.rows ?? [], matches: result?.matches ?? [] };
  }
  const roomRecords = (project, terminalId, segment, before, limit) => readRoomRecords(project, {
    terminalId, segmentId: segment.id, before, limit,
  }, segment.cwd);
  // The live entries may be reading the same newest page at this moment (sharePage).
  function newestPage(project, terminalId, segment) {
    const page = openPages.get(terminalId);
    const same = page?.project === project && page.segmentId === segment.id && page.cwd === segment.cwd;
    return same ? page.read : roomRecords(project, terminalId, segment, undefined, PAGE_ROWS + 1);
  }
  async function history(projectId, terminalId, cursor = null, limit = 40) {
    if (!token(projectId) || !token(terminalId) || cursor !== null && !token(cursor) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error('无效的房间历史请求。');
    }
    const { project, room, active } = historyScope(projectId, terminalId), revision = room.revision;
    const historyStart = active?.historyStart ?? active?.id;
    const prior = room.segments.filter(segment => segment.historyStart === historyStart && segment !== active && segment.endedAt != null && !sameProvider(segment, active));
    const recorded = (row, segment) => ({ ...annotateRoomEntry(row.entry), conversation: segment.conversation ?? segment.id });
    const start = cursor && cursors.get(cursor), activeId = active?.id ?? null;
    if (cursor && (!start || start.room !== room || start.revision !== revision || start.activeId !== activeId)) throw new Error('房间历史已变化，请刷新后重试。');
    const groups = [];
    let index = start?.index ?? prior.length - 1, before = start?.before ?? null;
    let remaining = limit, timelineAvailable = true;
    const activeRecords = !active || cursor && !start.activeBefore ? null
      : await (cursor ? roomRecords(project, terminalId, active, start.activeBefore, PAGE_ROWS + 1) : newestPage(project, terminalId, active));
    const activeRows = activeRecords?.rows ?? [], last = activeRows[PAGE_ROWS - 1];
    const activeEntries = activeRows.slice(0, PAGE_ROWS).map(row => recorded(row, active)).reverse();
    const activeBefore = activeRows.length > PAGE_ROWS ? { at: last.at ?? -1, seq: last.seq } : null;
    if (activeRecords) timelineAvailable &&= activeRecords.available === true;
    for (; !activeBefore && index >= 0 && remaining > 0; index--, before = null) {
      const segment = prior[index];
      const snapshot = room.latest?.id === segment.id ? room.latest.entries : [];
      const [timeline, records] = await Promise.all([
        timelinePage(project, terminalId, segment, snapshot, before, remaining + 1),
        roomRecords(project, terminalId, segment, before, remaining + 1),
      ]);
      const current = historyScope(projectId, terminalId);
      if (current.project !== project || room.revision !== revision || (current.active?.id ?? null) !== activeId) throw new Error('房间历史已变化，请刷新后重试。');
      timelineAvailable &&= timeline.available && records?.available === true;
      const items = mergePage(terminalId, segment, snapshot, timeline, before)
        .concat((records?.rows ?? []).map(row => ({ ...row, entry: recorded(row, segment) }))).sort((a, b) => order(b, a));
      const chosen = items.slice(0, remaining);
      const next = prior[index + 1] ?? active;
      groups.unshift({ segment: publicSegment(segment), entries: chosen.map(item => item.entry).reverse(),
        switchAfter: !before && next && segment.nextId === next.id ? switchEntry(terminalId, segment, next) : null });
      if (items.length > remaining) {
        const { at, seq } = chosen.at(-1);
        before = { at: at ?? -1, seq };
        break;
      }
      remaining -= Math.max(1, chosen.length);
    }
    let nextCursor = null;
    if (index >= 0 || activeBefore) {
      if (cursors.size >= 256) cursors.delete(cursors.keys().next().value);
      nextCursor = randomUUID();
      cursors.set(nextCursor, { room, revision, activeId, index, before, activeBefore });
    }
    return { activeSegment: active ? publicSegment(active) : null, activeEntries, segments: groups, nextCursor, timelineAvailable };
  }
  return {
    // Only a read still under way is shared, and only until this app writes to the pane's records (pageChanged).
    sharePage({ project, terminalId, segmentId, cwd }, read) {
      const page = { project, segmentId, cwd, read }, done = () => { if (openPages.get(terminalId) === page) openPages.delete(terminalId); };
      openPages.set(terminalId, page);
      read.then(done, done);
      return read;
    },
    pageChanged(terminalId) { openPages.delete(terminalId); },
    history, pendingDirectory: require('node:path').join(userData, 'room-pending'),
    recoverClosed(projects) {
      if (!loaded()) return Promise.resolve();
      // Reopening a primary can clear the workspace mark before the first pending-mail scan.
      for (const project of projects) if (project.primaryTerminalClosed) closedAtStartup.add(project.id);
      return journal.recoverClosed(projects);
    },
    flush() {
      forgetting.forEach(release);
      return journal.flush();
    },
    forgetTerminal(terminalId) {
      for (const [id, entry] of cursors) if (entry.room?.terminalId === terminalId) cursors.delete(id);
      // terminal:close updates the workspace just after disposal. Quitting also disposes panes but leaves them open.
      forgetting.add(terminalId);
      queueMicrotask(() => release(terminalId));
    },
    projectIdOf(terminalId) {
      if (!loaded()) return null;
      return findTerminal(terminalId)?.project?.id ?? null;
    },
    context(projectId, terminalId) {
      const { active, project, room } = historyScope(projectId, terminalId), session = getSession(terminalId);
      const conversation = active?.conversation ?? active?.id;
      const segments = room.segments.filter(segment => segment.conversation === conversation);
      // The first segment can itself be the one the owner has just reopened.
      const segmentIds = active ? [...new Set([conversation, ...segments.map(segment => segment.id)])] : [];
      return { project, session, terminalId, segmentId: active?.id, segmentIds, cwd: active?.cwd ?? session?.agentCwd ?? project.path,
        lead: active ? publicSegment(active).speaker : null, closedAtStartup: closedAtStartup.has(terminalId) };
    },
    // The last segment of each earlier conversation this pane's lead had with that CLI, as { id, cwd }. A run's own conversation is never one,
    // so a record that cannot say which those are gives no list.
    async earlier(projectId, terminalId, agent) {
      const { project, room, active } = historyScope(projectId, terminalId), last = new Map();
      const chainOf = segment => segment?.conversation ?? segment?.id;
      for (const segment of room.segments) last.set(chainOf(segment), segment);
      last.delete(chainOf(active));
      const here = [active, ...room.segments.filter(segment => chainOf(segment) === chainOf(active))];
      const segments = [...last.values()].filter(segment => segment.agent === agent && segment.providerSessionId
        && !here.some(current => sameProvider(current, segment)));
      if (!segments.length) return [];
      const members = await memory.openProjectMemory(project, 'worker-sessions', { agent }, active?.cwd ?? project.path);
      if (members?.available !== true || !Array.isArray(members.sessions)) throw new Error('没能读取以前的对话。');
      return segments.filter(segment => !members.sessions.includes(segment.providerSessionId))
        .map(({ providerSessionId, cwd }) => ({ id: providerSessionId, cwd }));
    },
    observe(spec, at, details) {
      if (spec.owner === 'gui' && agents.has(spec.agent)) journal.observe(spec.projectId, spec.terminalId, segmentOf(spec, at, details), at ?? Date.now(), details?.selected);
    },
    commit(source, target, at, { snapshot, sourceRoles, targetRoles, targetHost, targetModel, recovering, runIds, newConversation, selected }) {
      const from = segmentOf(source.spec, source.record?.roomStartedAt ?? source.identity?.activitySince, {
        host: source.identity, model: snapshot?.model, roles: sourceRoles, runIds,
      });
      const to = segmentOf(target, at, { host: targetHost, roles: targetRoles, model: targetModel });
      journal.switched(target.projectId, target.terminalId, { from, to, at, recovering,
        reason: newConversation ? 'new-conversation' : 'lead-switch', ...(newConversation ? { clearHistory: true } : {}), ...(selected && { selected }) },
        snapshot?.entries ?? []);
      // Every open pane drops the old conversation's live entries; a lead switch keeps them.
      // One the owner went back to keeps its own name, under which the pane asks for its records again.
      if (!newConversation) return;
      const { conversation } = journal.room(target.projectId, target.terminalId).active;
      publish({ projectId: target.projectId, terminalId: target.terminalId, conversation, entries: [], replace: true });
    },
  };
}

module.exports = { createRoomHistory, isWorkspaceLoaded, PAGE_ROWS };
